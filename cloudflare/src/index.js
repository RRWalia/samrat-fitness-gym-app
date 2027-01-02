import { Hono } from 'hono';
import {
  ROLES,
  ALL_ROLES,
  ROLE_SELECTION_OPTIONS,
  isFullAccessRole,
  roleDetails,
  actorTypeForRole,
  validateRoleSelection
} from './lib/roles.js';
import { gymToday, gymNowSql, addDaysYmd, addMonthsYmd, diffDaysYmd } from './lib/date.js';
import { QR_WINDOW_MS, sha256Hex, signJwt, verifyJwt, timingSafeEqualStr, qrTokenForWindow, isCurrentQrToken, portalTokenFor, verifyPortalToken } from './lib/crypto.js';
import { logAudit, ensureOwnerBootstrap, verifyGoogleIdToken } from './lib/db.js';
import { paiseToRupees } from './lib/money.js';
import { checkRateLimit } from './lib/rateLimit.js';
import { getSettings, recordAttendance } from './services/checkin.js';
import { runDailyNoShowScan, runRenewalScan, processPaymentVerification } from './services/automation.js';
import { buildSampleTemplateCsv, buildImportPreview, commitImport, summarizeRows, previewIssues, ROW_PREVIEW_LIMIT, MAX_CSV_ROWS } from './services/csvImport.js';
import { buildMemberProfile } from './services/memberProfile.js';

export const app = new Hono();

// Never cache API operational responses at edge or browser; add baseline
// security headers to every API response.
app.use('/api/*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
});

// Public health probe
app.get('/api/health', (c) => {
  return c.json({
    status: 'OK',
    runtime: 'cloudflare-workers',
    app: 'Samrat Fitness King API',
    time: new Date().toISOString()
  });
});

// ---------- Auth Middleware ----------
async function requireAuth(c, next) {
  const authHeader = c.req.header('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return c.json({ success: false, error: 'Authentication required.', code: 'AUTH_REQUIRED' }, 401);
  }
  const secret = c.env.JWT_SECRET;
  if (!secret) {
    return c.json({ success: false, error: 'Server auth secret is not configured.' }, 500);
  }
  const payload = await verifyJwt(match[1], secret);
  if (!payload || !payload.sub || !payload.jti) {
    return c.json({ success: false, error: 'Invalid or expired session.', code: 'INVALID_TOKEN' }, 401);
  }
  const jtiHash = await sha256Hex(payload.jti);
  const session = await c.env.DB.prepare(
    'SELECT * FROM AuthSessions WHERE jti_hash = ? AND revoked_at IS NULL'
  ).bind(jtiHash).first();
  if (!session || new Date(session.expires_at).getTime() < Date.now()) {
    return c.json({ success: false, error: 'Session expired or revoked.', code: 'SESSION_REVOKED' }, 401);
  }
  const user = await c.env.DB.prepare(
    'SELECT id, email, full_name, role, trainer_id, phone, active, token_version FROM Users WHERE id = ?'
  ).bind(payload.sub).first();
  if (!user || !user.active || Number(user.token_version) !== Number(payload.tv || 0)) {
    return c.json({ success: false, error: 'Account inactive or session invalidated.', code: 'UNAUTHORIZED' }, 401);
  }
  c.set('user', {
    id: user.id,
    email: user.email,
    fullName: user.full_name,
    role: user.role,
    trainerId: user.trainer_id,
    phone: user.phone,
    jtiHash
  });
  await next();
}

function authorizeRoles(...allowedRoles) {
  return async (c, next) => {
    const user = c.get('user');
    if (!user || !allowedRoles.includes(user.role)) {
      return c.json({ success: false, error: 'You do not have permission for this action.', code: 'FORBIDDEN' }, 403);
    }
    await next();
  };
}

const fullAccess = authorizeRoles(ROLES.OWNER, ROLES.MANAGER);
const attendanceAccess = authorizeRoles(ROLES.OWNER, ROLES.MANAGER, ROLES.FRONT_DESK);
const memberLookupAccess = authorizeRoles(ROLES.OWNER, ROLES.MANAGER, ROLES.FRONT_DESK, ROLES.TRAINER);
const trainerAccess = authorizeRoles(ROLES.OWNER, ROLES.MANAGER, ROLES.TRAINER);

function publicUser(u) {
  return {
    id: u.id,
    email: u.email,
    fullName: u.full_name || u.fullName,
    role: u.role,
    trainerId: u.trainer_id ?? u.trainerId ?? null,
    phone: u.phone || null,
    ...roleDetails(u.role)
  };
}

// ---------- Auth Routes ----------
app.get('/api/auth/config', (c) => {
  const clientId = String(c.env.GOOGLE_CLIENT_ID || '').trim() || null;
  // Match the Express backend's contract (backend/src/controllers/auth.controller.js):
  // the login screen reads result.googleSignIn.{configured,clientId}. Keep the
  // flat googleClientId/gymName/roleOptions fields for other consumers.
  c.header('Cache-Control', 'no-store');
  return c.json({
    success: true,
    googleSignIn: {
      configured: Boolean(clientId),
      clientId
    },
    googleClientId: clientId,
    gymName: c.env.GYM_NAME || 'Samrat Fitness King',
    roleOptions: ROLE_SELECTION_OPTIONS
  });
});

app.post('/api/auth/google', async (c) => {
  try {
    await ensureOwnerBootstrap(c.env);
    const body = await c.req.json().catch(() => ({}));
    const idToken = body.credential || body.idToken;
    const rememberMe = Boolean(body.rememberMe);
    const selectedRole = body.selectedRole;

    const profile = await verifyGoogleIdToken(idToken, c.env.GOOGLE_CLIENT_ID);
    const user = await c.env.DB.prepare('SELECT * FROM Users WHERE LOWER(email) = LOWER(?)').bind(profile.email).first();
    if (!user || !user.active) {
      return c.json({ success: false, error: 'This Google account is not registered for staff access.' }, 403);
    }

    const roleCheck = validateRoleSelection(user.role, selectedRole);
    if (!roleCheck.valid) {
      return c.json({ success: false, error: roleCheck.error, code: 'ROLE_MISMATCH' }, 403);
    }

    const ttlSeconds = Number(rememberMe ? (c.env.JWT_REMEMBER_TTL_SECONDS || 2592000) : (c.env.JWT_TTL_SECONDS || 28800));
    const jti = crypto.randomUUID();
    const jtiHash = await sha256Hex(jti);
    const issuedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE Users SET google_sub = COALESCE(google_sub, ?), last_login_at = ?, updated_at = ? WHERE id = ?')
        .bind(profile.sub, issuedAt, issuedAt, user.id),
      c.env.DB.prepare(`
        INSERT INTO AuthSessions (user_id, jti_hash, remember_me, issued_at, expires_at, last_seen_at, user_agent)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).bind(user.id, jtiHash, rememberMe ? 1 : 0, issuedAt, expiresAt, issuedAt, (c.req.header('user-agent') || '').slice(0, 250))
    ]);

    const token = await signJwt(
      { sub: user.id, role: user.role, jti, tv: user.token_version || 0, exp: Math.floor(Date.now() / 1000) + ttlSeconds },
      c.env.JWT_SECRET
    );

    await logAudit(c.env, user.id, actorTypeForRole(user.role), 'Staff Sign In', 'Users', user.id, null, { provider: 'google', rememberMe });
    return c.json({ success: true, token, expiresAt, user: publicUser(user) });
  } catch (err) {
    return c.json({ success: false, error: err.message || 'Sign-in failed.' }, 401);
  }
});

app.get('/api/auth/me', requireAuth, (c) => {
  return c.json({ success: true, user: publicUser(c.get('user')) });
});

app.patch('/api/auth/profile/phone', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const rawPhone = typeof body.phone === 'string' ? body.phone.trim() : '';
  const phone = rawPhone ? rawPhone.replace(/\s+/g, '') : null;
  if (phone && phone.replace(/\D/g, '').length < 6) {
    return c.json({ success: false, error: 'Enter a valid mobile number.' }, 400);
  }
  if (phone) {
    const taken = await c.env.DB.prepare('SELECT id FROM Users WHERE phone = ? AND id != ?').bind(phone, user.id).first();
    if (taken) return c.json({ success: false, error: 'That mobile number is already linked to another staff account.' }, 409);
  }
  await c.env.DB.prepare('UPDATE Users SET phone = ?, updated_at = ? WHERE id = ?').bind(phone, new Date().toISOString(), user.id).run();
  await logAudit(c.env, user.id, actorTypeForRole(user.role), 'Update Own Phone', 'Users', user.id, { phone: user.phone }, { phone });
  return c.json({ success: true, message: 'Phone number updated.', user: publicUser({ ...user, phone }) });
});

app.post('/api/auth/logout', requireAuth, async (c) => {
  const user = c.get('user');
  await c.env.DB.prepare('UPDATE AuthSessions SET revoked_at = ? WHERE jti_hash = ?').bind(new Date().toISOString(), user.jtiHash).run();
  return c.json({ success: true, message: 'Signed out.' });
});

app.post('/api/auth/logout-all', requireAuth, async (c) => {
  const user = c.get('user');
  const now = new Date().toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE Users SET token_version = token_version + 1, updated_at = ? WHERE id = ?').bind(now, user.id),
    c.env.DB.prepare('UPDATE AuthSessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').bind(now, user.id)
  ]);
  return c.json({ success: true, message: 'Signed out from all devices.' });
});

// ---------- Public Member QR Check-in ----------
app.post('/api/public/member-checkin', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const token = typeof body.token === 'string' ? body.token : '';
    const phone = typeof body.phone === 'string' ? body.phone.replace(/\s+/g, '').trim() : '';
    const digits = phone.replace(/\D/g, '');

    // Rate limits (public endpoint): 30/hour per IP, then 5/hour per phone.
    const clientIp = (c.req.header('cf-connecting-ip') || '').trim() || 'unknown';
    const ipLimit = await checkRateLimit(c.env, `checkin:ip:${clientIp}`, 30, 3600);
    if (!ipLimit.allowed) {
      c.header('Retry-After', String(ipLimit.retryAfterSeconds));
      return c.json({ success: false, error: 'Too many attempts. Please try again in a few minutes.' }, 429);
    }

    if (!(await isCurrentQrToken(c.env, token))) {
      return c.json({ success: false, error: 'This QR code is invalid or has expired. Please scan the current kiosk code at the front desk.' }, 400);
    }
    if (!phone || phone.length < 6) {
      return c.json({ success: false, error: 'Please enter your registered mobile number to check in.' }, 400);
    }

    const phoneLimit = await checkRateLimit(c.env, `checkin:phone:${digits}`, 5, 3600);
    if (!phoneLimit.allowed) {
      c.header('Retry-After', String(phoneLimit.retryAfterSeconds));
      return c.json({ success: false, error: 'Too many attempts. Please try again in a few minutes.' }, 429);
    }

    // Members type their number by hand, so match normalized digits in either
    // form: a stored "+919812345678" must be found when the member types
    // "9812345678", and a bare 10-digit stored number when they type the
    // +91-prefixed form.
    const typedDigits = digits.startsWith('91') && digits.length === 12 ? [digits, digits.slice(2)] : [digits, `91${digits}`];
    const member = await c.env.DB.prepare(
      `SELECT * FROM Members WHERE REPLACE(REPLACE(phone, ' ', ''), '+', '') IN (?, ?) LIMIT 1`
    ).bind(typedDigits[0], typedDigits[1]).first();
    if (!member) {
      return c.json({ success: false, error: 'No member found with this mobile number. Please check the number or visit the front desk.', needsRegistration: true }, 404);
    }
    if (member.status === 'Blocked' || member.status === 'Cancelled') {
      return c.json({ success: false, error: `Member access is ${member.status}. Please contact the front desk.` }, 403);
    }

    const todayYmd = gymToday(c.env);
    const activeMs = await c.env.DB.prepare(`
      SELECT * FROM Memberships WHERE member_id = ? AND status = 'Active' AND expiry_date >= ?
      ORDER BY expiry_date DESC LIMIT 1
    `).bind(member.id, todayYmd).first();
    if (!activeMs) {
      // Deliberately does NOT echo memberId/memberName: this endpoint is
      // anonymous, and those fields would let anyone with a phone number
      // confirm a member's identity or membership status.
      return c.json({
        success: false,
        error: 'Membership is expired or inactive. Please renew to check in via QR.',
        needsRenewal: true
      }, 400);
    }

    const settings = await getSettings(c.env);
    const windowMinutes = settings.duplicate_scan_window_minutes || 30;
    const lastAtt = await c.env.DB.prepare(
      'SELECT check_in_time FROM Attendance WHERE member_id = ? ORDER BY check_in_time DESC LIMIT 1'
    ).bind(member.id).first();
    if (lastAtt?.check_in_time) {
      const diffMinutes = Math.floor((Date.now() - new Date(String(lastAtt.check_in_time).replace(' ', 'T') + '+05:30').getTime()) / 60000);
      if (diffMinutes >= 0 && diffMinutes < windowMinutes) {
        return c.json({
          success: false,
          error: `You already checked in ${diffMinutes} min(s) ago.`,
          alreadyCheckedIn: true,
          lastCheckInTime: lastAtt.check_in_time
        }, 429);
      }
    }

    const result = await recordAttendance(c.env, {
      member,
      source: 'QR',
      qrSession: token,
      actorId: member.id,
      actorType: 'Member',
      staffActorId: null
    });

    return c.json({
      success: true,
      message: `Welcome to Samrat Fitness King, ${member.name}! 🎉`,
      ...result
    });
  } catch (err) {
    console.error('Public check-in error:', err);
    return c.json({ success: false, error: 'Unable to process check-in.' }, 500);
  }
});

// ---------- Public Member Self-Registration (kiosk QR gated) ----------
// A member scans the front-desk kiosk QR and can register themselves when
// their number is unknown: name, mobile, optional email, plan, WhatsApp
// consent. Creates Member + Streaks + Active membership + a PENDING payment
// record (no gateway is wired; the front desk collects cash/UPI in person),
// then checks the new member in immediately. Already-registered numbers are
// pointed back to the check-in flow.

function normalizePhoneInput(rawPhone) {
  // Mirrors backend/src/auth/phone.js normalizePhone(): +E.164-ish form,
  // bare 10-digit Indian mobiles get the +91 prefix.
  const cleaned = String(rawPhone || '').replace(/[^0-9+]/g, '');
  if (!cleaned) return null;
  const hasPlus = cleaned.startsWith('+');
  const digits = cleaned.replace(/\+/g, '');
  if (!/^[0-9]+$/.test(digits) || digits.length < 7 || digits.length > 15) return null;
  if (!hasPlus) {
    if (digits.length === 10) return `+91${digits}`;
    if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  }
  return `+${digits}`;
}

app.get('/api/public/registration-options', async (c) => {
  const token = c.req.query('token') || '';
  if (!(await isCurrentQrToken(c.env, token))) {
    return c.json({ success: false, error: 'This QR code is invalid or has expired. Please scan the current kiosk code at the front desk.' }, 400);
  }
  const clientIp = (c.req.header('cf-connecting-ip') || '').trim() || 'unknown';
  const limit = await checkRateLimit(c.env, `regopt:ip:${clientIp}`, 30, 3600);
  if (!limit.allowed) {
    c.header('Retry-After', String(limit.retryAfterSeconds));
    return c.json({ success: false, error: 'Too many attempts. Please try again in a few minutes.' }, 429);
  }
  const { results } = await c.env.DB.prepare(
    'SELECT id, name, duration_months, base_price, discount, benefits FROM Plans WHERE active = 1 ORDER BY duration_months ASC'
  ).all();
  const plans = (results || []).map((p) => ({
    id: p.id,
    name: p.name,
    durationMonths: p.duration_months,
    amount: paiseToRupees(Math.max(0, p.base_price - (p.discount || 0))),
    benefits: p.benefits
  }));
  return c.json({ success: true, plans });
});

app.post('/api/public/member-register', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const token = typeof body.token === 'string' ? body.token : '';
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
    const phone = normalizePhoneInput(body.phone);
    const email = typeof body.email === 'string' && body.email.trim() ? body.email.trim().slice(0, 200) : null;
    const planId = Number(body.plan_id);
    const consent = body.consent === true || body.consent === 1 || body.consent === '1' ? 1 : 0;

    if (!(await isCurrentQrToken(c.env, token))) {
      return c.json({ success: false, error: 'This QR code is invalid or has expired. Please scan the current kiosk code at the front desk.' }, 400);
    }

    const clientIp = (c.req.header('cf-connecting-ip') || '').trim() || 'unknown';
    const limit = await checkRateLimit(c.env, `register:ip:${clientIp}`, 10, 3600);
    if (!limit.allowed) {
      c.header('Retry-After', String(limit.retryAfterSeconds));
      return c.json({ success: false, error: 'Too many attempts. Please try again in a few minutes.' }, 429);
    }

    if (!name) {
      return c.json({ success: false, error: 'Please enter your full name.' }, 400);
    }
    if (!phone) {
      return c.json({ success: false, error: 'Please enter a valid mobile number (7–15 digits).' }, 400);
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return c.json({ success: false, error: 'That email address does not look right. Leave it blank or fix it.' }, 400);
    }
    if (!planId || !Number.isInteger(planId)) {
      return c.json({ success: false, error: 'Please choose a membership plan.' }, 400);
    }

    // Already registered? Send them to the check-in flow instead.
    // Digit-suffix tolerant: stored "+919812345678" must match a member typing
    // "9812345678" and vice versa.
    const typedDigits = phone.replace(/\D/g, '');
    const candidates = typedDigits.startsWith('91') && typedDigits.length === 12
      ? [typedDigits, typedDigits.slice(2)]
      : [typedDigits, `91${typedDigits}`];
    const existing = await c.env.DB.prepare(
      `SELECT id FROM Members WHERE REPLACE(REPLACE(phone, ' ', ''), '+', '') IN (?, ?) LIMIT 1`
    ).bind(candidates[0], candidates[1]).first();
    if (existing) {
      return c.json({ success: false, alreadyRegistered: true, error: 'This mobile number is already registered. Please check in with it instead.' }, 409);
    }

    const plan = await c.env.DB.prepare('SELECT * FROM Plans WHERE id = ? AND active = 1').bind(planId).first();
    if (!plan) {
      return c.json({ success: false, error: 'That plan is not available. Please ask at the front desk.' }, 400);
    }

    const todayYmd = gymToday(c.env);
    const nowSql = gymNowSql(c.env);
    const expiryDate = addMonthsYmd(todayYmd, plan.duration_months);
    const amount = Math.max(0, plan.base_price - (plan.discount || 0)); // integral paise

    const memRes = await c.env.DB.prepare(`
      INSERT INTO Members (name, phone, email, consent, join_date, status, risk_state, assigned_trainer_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'Active', 'Normal', NULL, ?, ?)
    `).bind(name, phone, email, consent, todayYmd, nowSql, nowSql).run();
    const memberId = memRes.meta?.last_row_id;

    const msRes = await c.env.DB.prepare(`
      INSERT INTO Memberships (member_id, plan_id, start_date, expiry_date, status, renewal_source)
      VALUES (?, ?, ?, ?, 'Active', 'Self_Registration')
    `).bind(memberId, plan.id, todayYmd, expiryDate).run();

    // No Streaks row here: recordAttendance() creates it at current=1/best=1
    // for the registration check-in. Pre-inserting 0/0 would keep the streak
    // at 0 (same-week rule counts the row as already counted).
    await c.env.DB.prepare(`
      INSERT INTO Payments (member_id, order_id, provider_reference, amount, status, created_at)
      VALUES (?, ?, ?, ?, 'Pending', ?)
    `).bind(memberId, msRes.meta?.last_row_id, `SELFREG_${Date.now()}`, amount, nowSql).run();

    await logAudit(c.env, memberId, 'Member', 'Member Self Registration', 'Members', memberId, null, {
      memberId, name, phone, planName: plan.name, amountDue: paiseToRupees(amount), validTill: expiryDate
    });

    const result = await recordAttendance(c.env, {
      member: { id: memberId, name, phone, status: 'Active' },
      source: 'QR',
      qrSession: token,
      actorId: memberId,
      actorType: 'Member',
      staffActorId: null
    });

    return c.json({
      success: true,
      message: `Welcome to Samrat Fitness King, ${name}! 🎉`,
      ...result,
      membership: {
        planName: plan.name,
        startDate: todayYmd,
        validTill: expiryDate,
        amountDue: paiseToRupees(amount)
      }
    });
  } catch (err) {
    console.error('Public member registration error:', err);
    return c.json({ success: false, error: 'Unable to complete registration right now. Please try again or visit the front desk.' }, 500);
  }
});

// ---------- Protected API ----------
app.use('/api/attendance/*', requireAuth);
app.get('/api/attendance/qr-session', attendanceAccess, async (c) => {
  const timestamp = Date.now();
  const qrToken = await qrTokenForWindow(c.env, Math.floor(timestamp / QR_WINDOW_MS));
  return c.json({
    success: true,
    qrToken,
    expiresInSeconds: Math.floor(QR_WINDOW_MS / 1000) - Math.floor((timestamp % QR_WINDOW_MS) / 1000),
    gymName: c.env.GYM_NAME || 'Samrat Fitness King'
  });
});

app.post('/api/attendance/check-in', attendanceAccess, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const { member_id, phone, source = 'QR', qr_session, correction_reason } = body;

  if (!['QR', 'Assisted', 'Manual'].includes(source)) {
    return c.json({ success: false, error: 'Invalid check-in source.' }, 400);
  }
  if (user.role === ROLES.FRONT_DESK && !['QR', 'Assisted'].includes(source)) {
    return c.json({ success: false, error: 'Front desk accounts may record assisted or QR check-ins only.', code: 'FORBIDDEN' }, 403);
  }
  if (source === 'QR' && !(await isCurrentQrToken(c.env, qr_session))) {
    return c.json({ success: false, error: 'This QR code is invalid or has expired. Please scan the current kiosk code.' }, 400);
  }
  if (source === 'Assisted' && (!correction_reason || String(correction_reason).trim().length < 3)) {
    return c.json({ success: false, error: 'A reason is required for assisted check-in.' }, 400);
  }

  let member;
  if (member_id) {
    member = await c.env.DB.prepare('SELECT * FROM Members WHERE id = ?').bind(member_id).first();
  } else if (phone) {
    member = await c.env.DB.prepare('SELECT * FROM Members WHERE phone = ?').bind(phone).first();
  }

  if (!member) {
    return c.json({ error: 'Member not found. Please verify member ID or phone.' }, 404);
  }

  if (member.status === 'Blocked' || member.status === 'Cancelled') {
    return c.json({ error: `Member access is ${member.status}. Please contact front desk.` }, 403);
  }

  // Check active membership (QR check-ins require an unexpired membership)
  const activeMembership = await c.env.DB.prepare(`
    SELECT * FROM Memberships
    WHERE member_id = ? AND status = 'Active' AND expiry_date >= ?
    ORDER BY expiry_date DESC LIMIT 1
  `).bind(member.id, gymToday(c.env)).first();

  if (!activeMembership && source === 'QR') {
    return c.json({
      error: 'Membership is expired or inactive. Please renew to check-in via QR.',
      memberId: member.id,
      memberName: member.name,
      needsRenewal: true
    }, 400);
  }

  // Duplicate scan prevention (QR source only, mirroring Express)
  const settings = await getSettings(c.env);
  const windowMinutes = settings.duplicate_scan_window_minutes || 30;
  const lastCheckIn = await c.env.DB.prepare(
    'SELECT check_in_time FROM Attendance WHERE member_id = ? ORDER BY check_in_time DESC LIMIT 1'
  ).bind(member.id).first();

  if (lastCheckIn?.check_in_time && source === 'QR') {
    const lastTime = new Date(String(lastCheckIn.check_in_time).replace(' ', 'T') + '+05:30').getTime();
    const diffMinutes = Math.floor((Date.now() - lastTime) / (1000 * 60));
    if (diffMinutes >= 0 && diffMinutes < windowMinutes) {
      return c.json({
        error: `Duplicate scan rejected. Already checked in ${diffMinutes} min(s) ago. Window is ${windowMinutes} mins.`,
        alreadyCheckedIn: true,
        lastCheckInTime: lastCheckIn.check_in_time
      }, 429);
    }
  }

  const result = await recordAttendance(c.env, {
    member,
    source,
    qrSession: qr_session,
    correctionReason: correction_reason,
    actorId: user.id,
    actorType: actorTypeForRole(user.role),
    staffActorId: user.id
  });

  return c.json({
    success: true,
    message: `Welcome to Samrat Fitness King, ${member.name}! 🎉`,
    ...result
  });
});

app.get('/api/attendance/history', attendanceAccess, async (c) => {
  const memberId = c.req.query('member_id');
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(c.req.query('limit'), 10) || 50));

  let query = `
    SELECT a.id, a.check_in_time, a.source, a.correction_reason,
           m.id as member_id, m.name as member_name, m.phone as member_phone,
           m.risk_state, s.current_value as current_streak
    FROM Attendance a
    JOIN Members m ON a.member_id = m.id
    LEFT JOIN Streaks s ON m.id = s.member_id
  `;
  const params = [];
  if (memberId) {
    query += ' WHERE a.member_id = ? ';
    params.push(memberId);
  }
  query += ' ORDER BY a.check_in_time DESC LIMIT ? ';
  params.push(safeLimit);

  const { results } = await c.env.DB.prepare(query).bind(...params).all();
  return c.json({ success: true, count: (results || []).length, data: results || [] });
});

// Red-list / No-Show
app.use('/api/red-list*', requireAuth, fullAccess);
app.get('/api/red-list', async (c) => {
  const band = c.req.query('band');
  const status = c.req.query('status');

  let query = `
    SELECT c.id as case_id, c.member_id, c.threshold_date, c.risk_days, c.status as case_status,
           c.next_action_date, c.created_at, c.updated_at,
           m.name as member_name, m.phone as member_phone, m.email as member_email,
           m.risk_state, m.status as member_status,
           p.name as plan_name, ms.expiry_date as membership_expiry,
           (SELECT MAX(check_in_time) FROM Attendance WHERE member_id = m.id) as last_attendance_time
    FROM NoShowCases c
    JOIN Members m ON c.member_id = m.id
    LEFT JOIN Memberships ms ON m.id = ms.member_id AND ms.status = 'Active'
    LEFT JOIN Plans p ON ms.plan_id = p.id
    WHERE 1=1
  `;
  const params = [];

  if (status && status !== 'All') {
    query += ' AND c.status = ? ';
    params.push(status);
  }
  if (band === '10-14') {
    query += ' AND c.risk_days >= 10 AND c.risk_days <= 14 ';
  } else if (band === '15-21') {
    query += ' AND c.risk_days >= 15 AND c.risk_days <= 21 ';
  } else if (band === '22+') {
    query += ' AND c.risk_days >= 22 ';
  }
  query += ' ORDER BY c.risk_days DESC, c.updated_at DESC ';

  const { results: cases } = await c.env.DB.prepare(query).bind(...params).all();
  const caseRows = cases || [];

  // Attach latest follow-ups for each case (latest first, like Express).
  let followUpsByCase = new Map();
  if (caseRows.length > 0) {
    const placeholders = caseRows.map(() => '?').join(',');
    const fuRes = await c.env.DB.prepare(`
      SELECT id, case_id, channel, outcome, notes, staff_id, timestamp, next_action_date
      FROM FollowUps
      WHERE case_id IN (${placeholders})
      ORDER BY timestamp DESC
    `).bind(...caseRows.map((r) => r.case_id)).all();
    followUpsByCase = new Map();
    for (const fu of fuRes.results || []) {
      if (!followUpsByCase.has(fu.case_id)) followUpsByCase.set(fu.case_id, []);
      followUpsByCase.get(fu.case_id).push({
        id: fu.id, channel: fu.channel, outcome: fu.outcome, notes: fu.notes,
        staff_id: fu.staff_id, timestamp: fu.timestamp, next_action_date: fu.next_action_date
      });
    }
  }

  const data = caseRows.map((row) => ({
    ...row,
    followUps: followUpsByCase.get(row.case_id) || []
  }));

  return c.json({ success: true, count: data.length, data });
});
app.post('/api/red-list/scan', async (c) => c.json(await runDailyNoShowScan(c.env)));
app.post('/api/red-list/follow-up', async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const { case_id, channel, outcome, notes, next_action_date } = body;
  const staff_id = user.id;

  if (!case_id || !channel || !outcome) {
    return c.json({ error: 'Missing required follow-up fields: case_id, channel, outcome.' }, 400);
  }

  const gymCase = await c.env.DB.prepare('SELECT * FROM NoShowCases WHERE id = ?').bind(case_id).first();
  if (!gymCase) {
    return c.json({ error: 'No-show case not found.' }, 404);
  }

  // Determine new case status (mirrors RedListController.recordFollowUp)
  let newStatus = 'Contacted';
  if (outcome === 'Cancelled') {
    newStatus = 'Closed';
  } else if (next_action_date) {
    newStatus = 'Follow-up due';
  }

  const nowSql = gymNowSql(c.env);
  const fuRes = await c.env.DB.prepare(`
    INSERT INTO FollowUps (case_id, channel, outcome, notes, staff_id, timestamp, next_action_date)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(case_id, channel, outcome, notes || '', staff_id, nowSql, next_action_date || null).run();

  await c.env.DB.prepare(`
    UPDATE NoShowCases
    SET status = ?, next_action_date = ?, updated_at = ?
    WHERE id = ?
  `).bind(newStatus, next_action_date || null, nowSql, case_id).run();

  await logAudit(c.env, staff_id, actorTypeForRole(user.role), 'Record No-Show Follow-up', 'NoShowCases', case_id, { status: gymCase.status }, {
    status: newStatus,
    channel,
    outcome,
    notes,
    next_action_date
  });

  return c.json({
    success: true,
    message: `Follow-up logged via ${channel} (${outcome})`,
    followUpId: fuRes.meta?.last_row_id,
    newStatus
  });
});

// Plans
app.get('/api/plans', requireAuth, fullAccess, async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM Plans WHERE active = 1 ORDER BY duration_months ASC').all();
  const data = (results || []).map((p) => ({
    ...p,
    base_price: paiseToRupees(p.base_price),
    discount: paiseToRupees(p.discount || 0)
  }));
  return c.json({ success: true, count: data.length, data });
});

// Members
app.use('/api/members*', requireAuth);
app.get('/api/members', memberLookupAccess, async (c) => {
  const user = c.get('user');
  const { status, risk, search } = c.req.query();
  const fullAccess = isFullAccessRole(user.role);
  const trainerAccess = user.role === ROLES.TRAINER;

  const selectFields = fullAccess
    ? `m.*, ms.id AS membership_id, ms.plan_id, ms.start_date, ms.expiry_date,
       ms.status AS membership_status, p.name AS plan_name,
       s.current_value AS current_streak, s.best_value AS best_streak, s.target AS streak_target,
       (SELECT MAX(check_in_time) FROM Attendance WHERE member_id = m.id) AS last_attendance,
       (SELECT COUNT(*) FROM Attendance WHERE member_id = m.id AND check_in_time >= ?) AS past_7d_checkins`
    : `m.id, m.name, m.phone, m.status, m.risk_state, m.assigned_trainer_id,
       ms.id AS membership_id, ms.start_date, ms.expiry_date, ms.status AS membership_status,
       p.name AS plan_name, s.current_value AS current_streak,
       (SELECT MAX(check_in_time) FROM Attendance WHERE member_id = m.id) AS last_attendance`;

  let query = `
    SELECT ${selectFields}
    FROM Members m
    LEFT JOIN Memberships ms ON ms.id = (
      SELECT inner_ms.id FROM Memberships inner_ms
      WHERE inner_ms.member_id = m.id
      ORDER BY (inner_ms.status = 'Active') DESC, inner_ms.expiry_date DESC, inner_ms.id DESC
      LIMIT 1
    )
    LEFT JOIN Plans p ON ms.plan_id = p.id
    LEFT JOIN Streaks s ON m.id = s.member_id
    WHERE 1=1
  `;
  const params = [];
  if (fullAccess) params.push(gymNowSql(c.env, new Date(Date.now() - 7 * 86400000)));

  if (trainerAccess) {
    query += ` AND (
      m.assigned_trainer_id = ? OR EXISTS (
        SELECT 1 FROM AddOnOrders ao
        JOIN AddOns a ON a.id = ao.addon_id
        WHERE ao.member_id = m.id AND a.type = 'PT'
          AND COALESCE(ao.trainer_product_id, a.trainer_id) = ?
      )
    ) `;
    params.push(user.trainerId, user.trainerId);
  }
  if (status && status !== 'All') {
    query += ' AND m.status = ? ';
    params.push(status);
  }
  if (risk && risk !== 'All') {
    if (risk === 'Risk') query += " AND m.risk_state LIKE 'Risk-%' ";
    else {
      query += ' AND m.risk_state = ? ';
      params.push(risk);
    }
  }
  if (search) {
    query += ' AND (m.name LIKE ? OR m.phone LIKE ? ';
    if (fullAccess) query += ' OR m.email LIKE ? ';
    query += ') ';
    const term = `%${String(search).slice(0, 80)}%`;
    params.push(term, term);
    if (fullAccess) params.push(term);
  }
  query += ' ORDER BY m.name ASC ';

  const { results } = await c.env.DB.prepare(query).bind(...params).all();
  const members = results || [];
  return c.json({
    success: true,
    count: members.length,
    accessScope: fullAccess ? 'full' : (trainerAccess ? 'assigned_pt_clients' : 'assisted_lookup'),
    data: members
  });
});

app.post('/api/members', fullAccess, async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const { name, phone, email, plan_id, consent = 0, assigned_trainer_id = null } = body;
  const joinDate = body.join_date || gymToday(c.env);
  if (!name || !phone || !plan_id) return c.json({ success: false, error: 'Name, phone and plan_id are required.' }, 400);
  const plan = await c.env.DB.prepare('SELECT * FROM Plans WHERE id = ?').bind(plan_id).first();
  if (!plan) return c.json({ success: false, error: 'Selected plan not found.' }, 400);
  if (await c.env.DB.prepare('SELECT id FROM Members WHERE phone = ?').bind(phone).first()) {
    return c.json({ success: false, error: 'Phone number already registered.' }, 409);
  }
  const consentValue = consent === true || consent === 1 || consent === '1' ? 1 : 0;
  const nowSql = gymNowSql(c.env);
  const memRes = await c.env.DB.prepare(`
    INSERT INTO Members (name, phone, email, consent, join_date, status, risk_state, assigned_trainer_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'Active', 'Normal', ?, ?, ?)
  `).bind(String(name).trim(), String(phone).trim(), email ? String(email).trim() : null, consentValue, joinDate, assigned_trainer_id || null, nowSql, nowSql).run();
  const memberId = memRes.meta?.last_row_id;
  const expiryDate = addMonthsYmd(joinDate, plan.duration_months);
  const msRes = await c.env.DB.prepare(`
    INSERT INTO Memberships (member_id, plan_id, start_date, expiry_date, status, renewal_source)
    VALUES (?, ?, ?, ?, 'Active', 'New_Registration')
  `).bind(memberId, plan.id, joinDate, expiryDate).run();
  // Money columns hold integral paise; the audit payload reports rupees.
  const amount = Math.max(0, plan.base_price - (plan.discount || 0));
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO Streaks (member_id, rule_type, target, current_value, best_value, last_update) VALUES (?, ?, 4, 0, 0, ?)').bind(memberId, 'Weekly', joinDate),
    c.env.DB.prepare("INSERT INTO Payments (member_id, order_id, provider_reference, amount, status, verified_time, created_at) VALUES (?, ?, ?, ?, 'Paid', ?, ?)")
      .bind(memberId, msRes.meta?.last_row_id, `REG_${Date.now()}`, amount, gymNowSql(c.env), nowSql)
  ]);
  await logAudit(c.env, user.id, actorTypeForRole(user.role), 'Register New Member', 'Members', memberId, null, { name, phone, planName: plan.name, amount: paiseToRupees(amount), expiryDate, consent: consentValue });
  return c.json({ success: true, message: 'Member registered successfully.', data: { memberId, name, phone, planName: plan.name, expiryDate, consent: consentValue } }, 201);
});

// Freeze the member's currently active membership (used by staff pause and by
// member-portal freeze approvals). Opens a freeze interval today; the expiry
// extends by the frozen days when the membership is resumed.
async function freezeActiveMembership(env, memberId, todayYmd) {
  const activeMs = await env.DB.prepare(
    "SELECT * FROM Memberships WHERE member_id = ? AND status = 'Active' ORDER BY expiry_date DESC, id DESC LIMIT 1"
  ).bind(memberId).first();
  if (!activeMs) return false;
  let intervals = [];
  try { const p = JSON.parse(activeMs.freeze_dates || '[]'); if (Array.isArray(p)) intervals = p; } catch {}
  intervals.push({ pausedAt: todayYmd, resumedAt: null });
  await env.DB.prepare("UPDATE Memberships SET status = 'Frozen', freeze_dates = ? WHERE id = ?").bind(JSON.stringify(intervals), activeMs.id).run();
  return true;
}

app.patch('/api/members/:id/status', fullAccess, async (c) => {
  const user = c.get('user');
  const memberId = Number(c.req.param('id'));
  const { status, reason } = await c.req.json();
  if (!['Paused', 'Active', 'Cancelled', 'Blocked'].includes(status)) {
    return c.json({ success: false, error: 'Select a valid member status.' }, 400);
  }
  const member = await c.env.DB.prepare('SELECT * FROM Members WHERE id = ?').bind(memberId).first();
  if (!member) return c.json({ success: false, error: 'Member not found.' }, 404);
  const todayYmd = gymToday(c.env);
  const nowSql = gymNowSql(c.env);
  await c.env.DB.prepare('UPDATE Members SET status = ?, risk_state = ?, updated_at = ? WHERE id = ?')
    .bind(status, status === 'Paused' ? 'Paused' : (status === 'Active' ? 'Normal' : status), nowSql, memberId).run();

  let extendedDays = 0;
  if (status === 'Paused') {
    await freezeActiveMembership(c.env, memberId, todayYmd);
  } else if (status === 'Active') {
    const frozenMs = await c.env.DB.prepare(
      "SELECT * FROM Memberships WHERE member_id = ? AND status = 'Frozen' ORDER BY expiry_date DESC, id DESC LIMIT 1"
    ).bind(memberId).first();
    if (frozenMs) {
      let intervals = [];
      try { const p = JSON.parse(frozenMs.freeze_dates || '[]'); if (Array.isArray(p)) intervals = p; } catch {}
      let newExpiry = frozenMs.expiry_date;
      const openInterval = [...intervals].reverse().find((i) => i && i.pausedAt && !i.resumedAt);
      if (openInterval) {
        extendedDays = Math.max(0, diffDaysYmd(todayYmd, openInterval.pausedAt));
        openInterval.resumedAt = todayYmd;
        if (extendedDays > 0) newExpiry = addDaysYmd(frozenMs.expiry_date, extendedDays);
      }
      await c.env.DB.prepare("UPDATE Memberships SET status = 'Active', expiry_date = ?, freeze_dates = ? WHERE id = ?")
        .bind(newExpiry, JSON.stringify(intervals), frozenMs.id).run();
    }
  }
  await logAudit(c.env, user.id, actorTypeForRole(user.role), `Update Member Status to ${status}`, 'Members', memberId, { previous: member.status }, { new: status, reason, extendedDays });
  return c.json({ success: true, message: `Member status updated to ${status}.`, extendedDays });
});

// ---------- Member Portal (magic-link) ----------
const PORTAL_LINK_TTL_DAYS = 30;

// Staff: mint a fresh magic-link for one member (share via WhatsApp).
app.get('/api/members/:id/portal-link', fullAccess, async (c) => {
  if (!c.env.MEMBER_PORTAL_SECRET) {
    return c.json({ success: false, error: 'Member portal is not configured (missing MEMBER_PORTAL_SECRET).' }, 503);
  }
  const user = c.get('user');
  const memberId = Number(c.req.param('id'));
  const member = await c.env.DB.prepare('SELECT id, name, status FROM Members WHERE id = ?').bind(memberId).first();
  if (!member) return c.json({ success: false, error: 'Member not found.' }, 404);
  const token = await portalTokenFor(c.env, memberId, PORTAL_LINK_TTL_DAYS);
  const origin = new URL(c.req.url).origin;
  const url = `${origin}/member?token=${token}`;
  await logAudit(c.env, user.id, actorTypeForRole(user.role), 'Generate Member Portal Link', 'Members', memberId, null, { ttlDays: PORTAL_LINK_TTL_DAYS });
  return c.json({
    success: true,
    url,
    expiresAt: new Date(Date.now() + PORTAL_LINK_TTL_DAYS * 86400000).toISOString(),
    whatsappText: `Hi ${member.name}! Here is your Samrat Fitness King member page — check your plan, receipts and gym timings, and request a freeze: ${url} (link valid ${PORTAL_LINK_TTL_DAYS} days).`
  });
});

// Staff: this member's portal requests (freeze requests newest/pending first).
app.get('/api/members/:id/portal-requests', fullAccess, async (c) => {
  const memberId = Number(c.req.param('id'));
  const rows = await c.env.DB.prepare(
    "SELECT id, request_type, start_date, days, reason, status, created_at, reviewed_at FROM MemberPortalRequests WHERE member_id = ? ORDER BY (status = 'Pending') DESC, id DESC LIMIT 20"
  ).bind(memberId).all();
  return c.json({ success: true, requests: rows.results || [] });
});

// Staff: approve or reject a member-submitted freeze request. Approving freezes
// the membership from today (the requested start_date is advisory); the expiry
// extends automatically when the membership is resumed.
app.post('/api/portal/freeze-requests/:id/review', fullAccess, async (c) => {
  const user = c.get('user');
  const requestId = Number(c.req.param('id'));
  const body = await c.req.json().catch(() => ({}));
  const action = body.action;
  if (!['approve', 'reject'].includes(action)) {
    return c.json({ success: false, error: 'Action must be approve or reject.' }, 400);
  }
  const request = await c.env.DB.prepare(
    "SELECT * FROM MemberPortalRequests WHERE id = ? AND status = 'Pending'"
  ).bind(requestId).first();
  if (!request) return c.json({ success: false, error: 'Request not found or already reviewed.' }, 404);

  const nowSql = gymNowSql(c.env);
  if (action === 'reject') {
    await c.env.DB.prepare("UPDATE MemberPortalRequests SET status = 'Rejected', reviewed_at = ?, reviewed_by = ? WHERE id = ?")
      .bind(nowSql, user.id, requestId).run();
    await logAudit(c.env, user.id, actorTypeForRole(user.role), 'Reject Member Freeze Request', 'MemberPortalRequests', requestId, { status: 'Pending' }, { status: 'Rejected' });
    return c.json({ success: true, message: 'Freeze request rejected.' });
  }

  const todayYmd = gymToday(c.env);
  await c.env.DB.prepare('UPDATE Members SET status = ?, risk_state = ?, updated_at = ? WHERE id = ?')
    .bind('Paused', 'Paused', nowSql, request.member_id).run();
  const frozen = await freezeActiveMembership(c.env, request.member_id, todayYmd);
  await c.env.DB.prepare("UPDATE MemberPortalRequests SET status = 'Approved', reviewed_at = ?, reviewed_by = ? WHERE id = ?")
    .bind(nowSql, user.id, requestId).run();
  await logAudit(c.env, user.id, actorTypeForRole(user.role), 'Approve Member Freeze Request', 'MemberPortalRequests', requestId, { status: 'Pending' }, { status: 'Approved', membershipFrozen: frozen, startDate: request.start_date, days: request.days });
  return c.json({ success: true, message: frozen
    ? 'Approved — membership frozen from today. Expiry extends automatically when resumed.'
    : 'Approved — but no active membership was found to freeze.' });
});

// Resolve the member behind a portal token, or null when the token is invalid,
// expired, or the membership can no longer be shown (blocked/cancelled/deleted).
// Also applies the public-endpoint rate limit (per member id, before any other
// DB work); a rate-limited caller is signalled via { rateLimited: true }.
async function portalMemberForToken(c) {
  const data = await verifyPortalToken(c.env, c.req.param('token'));
  if (!data) return null;
  const limit = await checkRateLimit(c.env, `portal:mid:${data.mid}`, 20, 3600);
  if (!limit.allowed) {
    c.header('Retry-After', String(limit.retryAfterSeconds));
    return { rateLimited: true };
  }
  const member = await c.env.DB.prepare('SELECT id, name, status FROM Members WHERE id = ?').bind(data.mid).first();
  if (!member || ['Blocked', 'Cancelled'].includes(member.status)) return null;
  return member;
}

// Public (token-authenticated): the member's own plan, receipts and gym info.
app.get('/api/member-portal/:token', async (c) => {
  if (!c.env.MEMBER_PORTAL_SECRET) {
    return c.json({ success: false, error: 'Member portal is not configured.' }, 503);
  }
  const member = await portalMemberForToken(c);
  if (member && member.rateLimited) {
    return c.json({ success: false, error: 'Too many attempts. Please try again in a few minutes.' }, 429);
  }
  if (!member) {
    return c.json({ success: false, error: 'This member link is invalid or has expired. Please ask the front desk for a fresh link.', code: 'PORTAL_LINK_INVALID' }, 403);
  }
  const membership = await c.env.DB.prepare(
    'SELECT m.id, m.start_date, m.expiry_date, m.status, m.freeze_dates, p.name AS plan_name FROM Memberships m JOIN Plans p ON p.id = m.plan_id WHERE m.member_id = ? ORDER BY m.expiry_date DESC, m.id DESC LIMIT 1'
  ).bind(member.id).first();
  const payments = await c.env.DB.prepare(
    'SELECT amount, status, created_at, verified_time FROM Payments WHERE member_id = ? ORDER BY id DESC LIMIT 10'
  ).bind(member.id).all();
  const streak = await c.env.DB.prepare('SELECT rule_type, current_value, best_value FROM Streaks WHERE member_id = ?').bind(member.id).first();
  const settings = await c.env.DB.prepare('SELECT gym_name, gym_address, gym_hours FROM Settings LIMIT 1').first();
  const pendingRequest = await c.env.DB.prepare(
    "SELECT id, start_date, days, created_at FROM MemberPortalRequests WHERE member_id = ? AND status = 'Pending' ORDER BY id DESC LIMIT 1"
  ).bind(member.id).first();

  return c.json({
    success: true,
    member: { name: member.name, status: member.status },
    membership: membership || null,
    payments: (payments.results || []).map((p) => ({ ...p, amount: paiseToRupees(p.amount) })),
    streak: streak || null,
    settings: settings || null,
    pendingFreezeRequest: pendingRequest || null
  });
});

// Public (token-authenticated): submit a freeze request for staff review.
app.post('/api/member-portal/:token/freeze-request', async (c) => {
  if (!c.env.MEMBER_PORTAL_SECRET) {
    return c.json({ success: false, error: 'Member portal is not configured.' }, 503);
  }
  const member = await portalMemberForToken(c);
  if (member && member.rateLimited) {
    return c.json({ success: false, error: 'Too many attempts. Please try again in a few minutes.' }, 429);
  }
  if (!member) {
    return c.json({ success: false, error: 'This member link is invalid or has expired.', code: 'PORTAL_LINK_INVALID' }, 403);
  }
  const body = await c.req.json().catch(() => ({}));
  const days = Number(body.days);
  const startDate = String(body.startDate || '').trim();
  const reason = String(body.reason || '').trim().slice(0, 300);
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    return c.json({ success: false, error: 'Freeze length must be between 1 and 90 days.' }, 400);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
    return c.json({ success: false, error: 'Choose a valid start date.' }, 400);
  }
  const todayYmd = gymToday(c.env);
  if (startDate < todayYmd) {
    return c.json({ success: false, error: 'The freeze start date cannot be in the past.' }, 400);
  }
  const membership = await c.env.DB.prepare(
    "SELECT id FROM Memberships WHERE member_id = ? AND status = 'Active' ORDER BY expiry_date DESC, id DESC LIMIT 1"
  ).bind(member.id).first();
  if (!membership) {
    return c.json({ success: false, error: 'A freeze needs an active membership. Please visit the front desk.' }, 409);
  }
  const existing = await c.env.DB.prepare(
    "SELECT id FROM MemberPortalRequests WHERE member_id = ? AND status = 'Pending' LIMIT 1"
  ).bind(member.id).first();
  if (existing) {
    return c.json({ success: false, error: 'You already have a pending freeze request.' }, 409);
  }
  const ins = await c.env.DB.prepare(
    "INSERT INTO MemberPortalRequests (member_id, request_type, start_date, days, reason) VALUES (?, 'Freeze', ?, ?, ?)"
  ).bind(member.id, startDate, days, reason || null).run();
  await logAudit(c.env, null, 'Member', 'Submit Freeze Request', 'MemberPortalRequests', ins.meta?.last_row_id, null, { memberId: member.id, startDate, days });
  return c.json({ success: true, message: 'Freeze request submitted — the front desk will review it shortly.' });
});

app.get('/api/members/import/sample', fullAccess, async (c) => {
  const csv = await buildSampleTemplateCsv(c.env);
  c.header('Content-Type', 'text/csv; charset=utf-8');
  c.header('Content-Disposition', 'attachment; filename="samrat-members-template.csv"');
  return c.body(csv);
});

app.post('/api/members/import/preview', fullAccess, async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const preview = await buildImportPreview(c.env, body.csv || body.content, body.duplicateMode || 'update');
    // Response shape mirrors MembersImportController.previewImport()
    return c.json({
      success: true,
      summary: { ...preview.summary, importable: preview.summary.new + preview.summary.update },
      duplicateMode: preview.duplicateMode,
      detectedColumns: preview.detectedColumns,
      availablePlans: preview.availablePlanNames,
      truncated: preview.truncated,
      ignoredRows: preview.ignoredRows,
      maxRows: MAX_CSV_ROWS,
      rows: summarizeRows(preview.rows).slice(0, ROW_PREVIEW_LIMIT),
      issues: previewIssues(preview.rows)
    });
  } catch (err) {
    return c.json({ success: false, error: err.message || 'Unable to read that CSV file.' }, 400);
  }
});

app.post('/api/members/import', fullAccess, async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const result = await commitImport(c.env, c.get('user'), body.csv || body.content, body.duplicateMode || 'update');
    if (!result.ok) {
      // Mirrors MembersImportController.importMembers() 422 response
      return c.json({
        success: false,
        error: 'No rows could be imported. Fix the reported issues and upload the file again.',
        summary: result.summary,
        issues: result.issues
      }, 422);
    }
    return c.json({
      success: true,
      message: result.message,
      summary: result.summary,
      imported: result.imported.slice(0, ROW_PREVIEW_LIMIT),
      issues: result.issues
    }, 201);
  } catch (err) {
    return c.json({ success: false, error: 'Import failed. No changes were saved.' }, 500);
  }
});

app.get('/api/members/:id/profile', memberLookupAccess, async (c) => {
  const memberId = Number(c.req.param('id'));
  if (!Number.isInteger(memberId) || memberId <= 0) {
    return c.json({ success: false, error: 'Invalid member id.' }, 400);
  }
  const result = await buildMemberProfile(c.env, c.get('user'), memberId);
  if (result.error) return c.json({ success: false, error: result.error }, result.status);
  return c.json(result.payload, result.status);
});

async function trainerCanAccessMemberDB(env, trainerId, memberId) {
  if (!trainerId) return false;
  const row = await env.DB.prepare(`
    SELECT 1
    FROM Members m
    WHERE m.id = ? AND (
      m.assigned_trainer_id = ? OR EXISTS (
        SELECT 1
        FROM AddOnOrders ao
        JOIN AddOns a ON a.id = ao.addon_id
        WHERE ao.member_id = m.id
          AND a.type = 'PT'
          AND COALESCE(ao.trainer_product_id, a.trainer_id) = ?
      )
    )
    LIMIT 1
  `).bind(memberId, trainerId, trainerId).first();
  return Boolean(row);
}

app.get('/api/members/:id', memberLookupAccess, async (c) => {
  const memberId = Number(c.req.param('id'));
  const user = c.get('user');
  const fullAccess = isFullAccessRole(user.role);
  const trainerAccess = user.role === ROLES.TRAINER;

  if (trainerAccess && !(await trainerCanAccessMemberDB(c.env, user.trainerId, memberId))) {
    return c.json({ success: false, error: 'This member is not assigned to your trainer account.', code: 'FORBIDDEN' }, 403);
  }

  const memberFields = fullAccess ? 'm.*' : 'm.id, m.name, m.phone, m.status, m.risk_state, m.join_date, m.assigned_trainer_id';
  const member = await c.env.DB.prepare(`
    SELECT ${memberFields}, s.current_value AS current_streak, s.best_value AS best_streak,
           s.target AS streak_target, s.rule_type AS streak_rule
    FROM Members m
    LEFT JOIN Streaks s ON m.id = s.member_id
    WHERE m.id = ?
  `).bind(memberId).first();
  if (!member) return c.json({ success: false, error: 'Member not found.' }, 404);

  const attRes = await c.env.DB.prepare(`
    SELECT id, check_in_time, source, correction_reason
    FROM Attendance WHERE member_id = ?
    ORDER BY check_in_time DESC LIMIT 15
  `).bind(memberId).all();
  const attendance = attRes.results || [];

  if (!fullAccess) {
    if (trainerAccess) {
      const ptRes = await c.env.DB.prepare(`
        SELECT ao.id, ao.usage, ao.max_usage, ao.status, ao.created_at,
               a.title, a.type, a.qualifications
        FROM AddOnOrders ao
        JOIN AddOns a ON a.id = ao.addon_id
        WHERE ao.member_id = ? AND a.type = 'PT'
          AND COALESCE(ao.trainer_product_id, a.trainer_id) = ?
        ORDER BY ao.created_at DESC
      `).bind(memberId, user.trainerId).all();
      return c.json({
        success: true,
        accessScope: 'assigned_pt_client',
        data: { ...member, attendance, ptOrders: ptRes.results || [] }
      });
    }

    const activeMembership = await c.env.DB.prepare(`
      SELECT ms.id, ms.start_date, ms.expiry_date, ms.status, p.name AS plan_name
      FROM Memberships ms
      JOIN Plans p ON p.id = ms.plan_id
      WHERE ms.member_id = ?
      ORDER BY (ms.status = 'Active') DESC, ms.expiry_date DESC LIMIT 1
    `).bind(memberId).first() || null;
    return c.json({
      success: true,
      accessScope: 'assisted_lookup',
      data: { ...member, activeMembership, attendance }
    });
  }

  const [msRes, addOnsRes, noShowRes, notificationsRes] = await Promise.all([
    c.env.DB.prepare(`
      SELECT ms.*, p.name AS plan_name, p.duration_months, p.base_price
      FROM Memberships ms
      JOIN Plans p ON ms.plan_id = p.id
      WHERE ms.member_id = ?
      ORDER BY ms.expiry_date DESC
    `).bind(memberId).all(),
    c.env.DB.prepare(`
      SELECT ao.*, a.title, a.type, a.description, a.price
      FROM AddOnOrders ao
      JOIN AddOns a ON ao.addon_id = a.id
      WHERE ao.member_id = ?
      ORDER BY ao.id DESC
    `).bind(memberId).all(),
    c.env.DB.prepare('SELECT * FROM NoShowCases WHERE member_id = ? ORDER BY id DESC').bind(memberId).all(),
    c.env.DB.prepare('SELECT * FROM Notifications WHERE member_id = ? ORDER BY created_at DESC LIMIT 10').bind(memberId).all()
  ]);

  return c.json({
    success: true,
    accessScope: 'full',
    data: {
      ...member,
      memberships: (msRes.results || []).map((row) => ({ ...row, base_price: paiseToRupees(row.base_price) })),
      attendance,
      addOns: (addOnsRes.results || []).map((row) => ({ ...row, price: paiseToRupees(row.price), amount: paiseToRupees(row.amount) })),
      noShowCases: noShowRes.results || [],
      notifications: notificationsRes.results || []
    }
  });
});

// Renewals & Receipts
app.use('/api/renewals*', requireAuth, fullAccess);
app.get('/api/renewals/expiring', async (c) => {
  const { timeframe = 'all' } = c.req.query(); // '7days', '14days', '30days', 'expired', 'all'
  const todayYmd = gymToday(c.env);

  let query = `
    SELECT ms.id as membership_id, ms.member_id, ms.start_date, ms.expiry_date, ms.status as membership_status,
           m.name as member_name, m.phone as member_phone, m.email as member_email, m.risk_state,
           p.id as plan_id, p.name as plan_name, p.duration_months, p.base_price, p.discount,
           CAST((julianday(ms.expiry_date) - julianday(?)) AS INTEGER) as days_to_expiry,
           (SELECT MAX(check_in_time) FROM Attendance WHERE member_id = m.id) as last_check_in
    FROM Memberships ms
    JOIN Members m ON ms.member_id = m.id
    JOIN Plans p ON ms.plan_id = p.id
    WHERE m.status IN ('Active', 'Expired')
  `;
  const params = [todayYmd];

  if (timeframe === '7days') {
    query += ' AND ms.expiry_date >= ? AND ms.expiry_date <= ? ';
    params.push(todayYmd, addDaysYmd(todayYmd, 7));
  } else if (timeframe === '14days') {
    query += ' AND ms.expiry_date >= ? AND ms.expiry_date <= ? ';
    params.push(todayYmd, addDaysYmd(todayYmd, 14));
  } else if (timeframe === '30days') {
    query += ' AND ms.expiry_date >= ? AND ms.expiry_date <= ? ';
    params.push(todayYmd, addDaysYmd(todayYmd, 30));
  } else if (timeframe === 'expired') {
    query += ' AND ms.expiry_date < ? ';
    params.push(todayYmd);
  }

  query += ' ORDER BY ms.expiry_date ASC ';

  const { results } = await c.env.DB.prepare(query).bind(...params).all();
  // Money columns are integral paise; rows report integral rupees (Express shape).
  const data = (results || []).map((row) => ({
    ...row,
    base_price: paiseToRupees(row.base_price),
    discount: paiseToRupees(row.discount || 0)
  }));
  return c.json({ success: true, count: data.length, data });
});

app.get('/api/renewals/offers/:memberId', async (c) => {
  const memberId = Number(c.req.param('memberId'));
  const member = await c.env.DB.prepare('SELECT * FROM Members WHERE id = ?').bind(memberId).first();
  if (!member) return c.json({ error: 'Member not found' }, 404);

  const { results: plans } = await c.env.DB.prepare('SELECT * FROM Plans WHERE active = 1 ORDER BY duration_months ASC').all();

  // Check current membership
  const current = await c.env.DB.prepare(`
    SELECT ms.*, p.name as plan_name
    FROM Memberships ms
    JOIN Plans p ON ms.plan_id = p.id
    WHERE ms.member_id = ?
    ORDER BY ms.expiry_date DESC LIMIT 1
  `).bind(memberId).first() || null;

  const offers = (plans || []).map((p) => {
    // Loyalty discount: ₹200 extra discount for renewing members. DB money is
    // integral paise; the API returns integral rupees (Express shape).
    const loyaltyBonus = 200;
    const finalPayable = Math.max(0, p.base_price - (p.discount || 0) - loyaltyBonus * 100);
    return {
      planId: p.id,
      name: p.name,
      durationMonths: p.duration_months,
      basePrice: paiseToRupees(p.base_price),
      standardDiscount: paiseToRupees(p.discount || 0),
      loyaltyBonus,
      finalPayable: paiseToRupees(finalPayable),
      benefits: p.benefits
    };
  });

  return c.json({
    success: true,
    member: { id: member.id, name: member.name, phone: member.phone },
    currentMembership: current,
    offers
  });
});

app.post('/api/renewals/scan', async (c) => c.json(await runRenewalScan(c.env)));
app.post('/api/renewals/process', async (c) => {
  const user = c.get('user');
  const { member_id, plan_id } = await c.req.json().catch(() => ({}));

  if (!member_id || !plan_id) {
    return c.json({ success: false, error: 'member_id and plan_id are required.' }, 400);
  }
  const member = await c.env.DB.prepare('SELECT id FROM Members WHERE id = ?').bind(member_id).first();
  const plan = await c.env.DB.prepare('SELECT * FROM Plans WHERE id = ? AND active = 1').bind(plan_id).first();
  if (!member || !plan) {
    return c.json({ success: false, error: 'Member or active plan not found.' }, 404);
  }

  if (c.env.NODE_ENV === 'production' && c.env.PAYMENT_MODE !== 'demo') {
    return c.json({ success: false, code: 'PAYMENT_GATEWAY_NOT_CONFIGURED', error: 'Live payment verification is not configured. Connect a payment gateway webhook or set PAYMENT_MODE=demo for testing.' }, 503);
  }

  // Never trust a browser-supplied payable amount. DB money is integral paise
  // (₹200 loyalty bonus = 20000 paise).
  const amount = Math.max(0, plan.base_price - (plan.discount || 0) - 20000);
  const result = await processPaymentVerification(c.env, {
    memberId: member_id,
    orderType: 'RENEWAL',
    planId: plan_id,
    amount,
    providerReference: `DEMO_REN_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    staffId: user.id,
    staffRole: user.role
  });
  return c.json({ success: true, simulated: true, message: 'Renewal recorded in simulated demo mode.', data: { ...result, amount: paiseToRupees(result.amount) } });
});

app.get('/api/receipts/renewal/:paymentId', requireAuth, fullAccess, async (c) => {
  const paymentId = Number(c.req.param('paymentId'));
  const payment = await c.env.DB.prepare(`
    SELECT p.*, m.name as member_name, m.phone as member_phone, m.email as member_email
    FROM Payments p JOIN Members m ON p.member_id = m.id WHERE p.id = ?
  `).bind(paymentId).first();
  if (!payment) return c.json({ success: false, error: 'Receipt not found' }, 404);
  const renewal = await c.env.DB.prepare(`
    SELECT ro.*, pl.name as plan_name, pl.duration_months, ms.start_date, ms.expiry_date
    FROM RenewalOrders ro JOIN Plans pl ON ro.selected_plan_id = pl.id JOIN Memberships ms ON ro.membership_id = ms.id
    WHERE ro.payment_id = ?
  `).bind(paymentId).first();
  const addon = payment.order_id
    ? await c.env.DB.prepare('SELECT ao.*, ad.title as addon_title, ad.type as addon_type FROM AddOnOrders ao JOIN AddOns ad ON ao.addon_id = ad.id WHERE ao.id = ?').bind(payment.order_id).first()
    : null;
  const settings = await getSettings(c.env);
  return c.json({
    success: true,
    receipt: {
      receiptNumber: `REC-${payment.id}-${String(payment.created_at || gymToday(c.env)).slice(0, 4)}`,
      paymentDate: payment.verified_time || payment.created_at,
      amount: paiseToRupees(payment.amount),
      status: payment.status,
      providerReference: payment.provider_reference,
      member: { name: payment.member_name, phone: payment.member_phone, email: payment.member_email },
      gym: settings,
      itemDetails: renewal
        ? { type: 'Membership Renewal', name: renewal.plan_name, duration: `${renewal.duration_months} Months`, validity: `${renewal.start_date} to ${renewal.expiry_date}` }
        : addon
          ? { type: 'Add-on Purchase', name: addon.addon_title, category: addon.addon_type, quantity: addon.quantity }
          : { type: 'Gym Service', name: 'Standard Fee' }
    }
  });
});

// Add-ons
app.use('/api/addons*', requireAuth);
app.get('/api/addons', fullAccess, async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM AddOns WHERE active = 1 ORDER BY type ASC, price DESC').all();
  const data = (results || []).map((a) => ({ ...a, price: paiseToRupees(a.price) }));
  return c.json({ success: true, count: data.length, data });
});
app.post('/api/addons/purchase', fullAccess, async (c) => {
  const user = c.get('user');
  const { member_id, addon_id } = await c.req.json();
  if (c.env.NODE_ENV === 'production' && c.env.PAYMENT_MODE !== 'demo') {
    return c.json({ success: false, code: 'PAYMENT_GATEWAY_NOT_CONFIGURED', error: 'Live payment verification is not configured. Connect a payment gateway webhook or set PAYMENT_MODE=demo for testing.' }, 503);
  }
  const addon = await c.env.DB.prepare('SELECT * FROM AddOns WHERE id = ? AND active = 1').bind(addon_id).first();
  if (!addon) return c.json({ success: false, error: 'Add-on not found.' }, 404);
  const result = await processPaymentVerification(c.env, {
    memberId: member_id,
    orderType: 'ADDON',
    addonId: addon_id,
    amount: addon.price,
    providerReference: `DEMO_ADD_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    staffId: user.id,
    staffRole: user.role
  });
  return c.json({ success: true, simulated: true, message: `Recorded simulated purchase for ${addon.title}.`, data: { ...result, amount: paiseToRupees(result.amount) } });
});
app.post('/api/addons/log-usage', trainerAccess, async (c) => {
  const user = c.get('user');
  const { order_id, notes } = await c.req.json();
  if (!order_id) return c.json({ success: false, error: 'order_id is required.' }, 400);
  const order = await c.env.DB.prepare(`
    SELECT ao.*, a.title AS addon_title, a.type AS addon_type, a.trainer_id AS addon_trainer_id,
           m.name AS member_name, m.assigned_trainer_id
    FROM AddOnOrders ao
    JOIN AddOns a ON ao.addon_id = a.id
    JOIN Members m ON ao.member_id = m.id
    WHERE ao.id = ?
  `).bind(order_id).first();
  if (!order) return c.json({ success: false, error: 'PT package order not found.' }, 404);
  if (user.role === ROLES.TRAINER) {
    const assignedTrainerId = order.trainer_product_id || order.addon_trainer_id || order.assigned_trainer_id;
    if (order.addon_type !== 'PT' || !user.trainerId || Number(assignedTrainerId) !== Number(user.trainerId)) {
      return c.json({ success: false, error: 'This PT client is not assigned to your trainer account.', code: 'FORBIDDEN' }, 403);
    }
  }
  if (order.addon_type !== 'PT') {
    return c.json({ success: false, error: 'Session usage can only be logged for PT packages.' }, 400);
  }
  if (order.usage >= order.max_usage) {
    return c.json({ success: false, error: 'All sessions in this package have already been used.' }, 400);
  }
  const newUsage = order.usage + 1;
  const isCompleted = newUsage >= order.max_usage;
  const newStatus = isCompleted ? 'Completed' : 'Active';
  await c.env.DB.prepare('UPDATE AddOnOrders SET usage = ?, status = ? WHERE id = ?').bind(newUsage, newStatus, order_id).run();
  await logAudit(c.env, user.id, actorTypeForRole(user.role), 'Log PT Session Usage', 'AddOnOrders', order_id,
    { previousUsage: order.usage },
    { newUsage, total: order.max_usage, member: order.member_name, notes: String(notes || 'PT workout completed').slice(0, 1000) });
  return c.json({
    success: true,
    message: `Session logged (${newUsage}/${order.max_usage}).${isCompleted ? ' Package completed!' : ''}`,
    usage: newUsage,
    maxUsage: order.max_usage,
    status: newStatus
  });
});
app.get('/api/addons/active-orders', trainerAccess, async (c) => {
  const user = c.get('user');
  const query = user.role === ROLES.TRAINER
    ? c.env.DB.prepare(`
        SELECT ao.id, ao.member_id, ao.addon_id, ao.usage, ao.max_usage, ao.status, ao.created_at, a.title, a.type, m.name AS member_name, m.phone AS member_phone
        FROM AddOnOrders ao JOIN AddOns a ON ao.addon_id = a.id JOIN Members m ON ao.member_id = m.id
        WHERE a.type = 'PT' AND COALESCE(ao.trainer_product_id, a.trainer_id, m.assigned_trainer_id) = ? ORDER BY ao.created_at DESC
      `).bind(user.trainerId)
    : c.env.DB.prepare(`
        SELECT ao.*, a.title, a.type, m.name AS member_name, m.phone AS member_phone
        FROM AddOnOrders ao JOIN AddOns a ON ao.addon_id = a.id JOIN Members m ON ao.member_id = m.id ORDER BY ao.created_at DESC
      `);
  const { results } = await query.all();
  return c.json({ success: true, count: (results || []).length, data: results || [] });
});

// ---------- Walk-ins (free trials + paid day passes) ----------
// Staff-recorded walk-ins, mirroring Fitness360's FreeTrialVisit: FREE_TRIAL
// is free with a lifetime cap of 2 per phone; DAY_PASS records whatever amount
// was collected at the counter. Money: API rupees in/out, DB integral paise.
app.use('/api/walk-ins*', requireAuth);
app.get('/api/walk-ins', attendanceAccess, async (c) => {
  const date = c.req.query('date');
  const safeLimit = Math.min(200, Math.max(1, Number(c.req.query('limit')) || 50));
  let query = 'SELECT id, kind, name, phone, visit_date, amount, notes, created_by, created_at FROM WalkInVisits';
  const params = [];
  if (/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    query += ' WHERE visit_date = ?';
    params.push(date);
  }
  query += ' ORDER BY id DESC LIMIT ?';
  params.push(safeLimit);

  const { results } = await c.env.DB.prepare(query).bind(...params).all();
  const data = (results || []).map((row) => ({ ...row, amount: paiseToRupees(row.amount) }));
  return c.json({ success: true, count: data.length, data });
});

app.post('/api/walk-ins', attendanceAccess, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const kind = body.kind;
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
  const phone = normalizePhoneInput(body.phone);
  const notes = typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim().slice(0, 300) : null;

  if (!['FREE_TRIAL', 'DAY_PASS'].includes(kind)) {
    return c.json({ success: false, error: 'kind must be FREE_TRIAL or DAY_PASS.' }, 400);
  }
  if (!name) {
    return c.json({ success: false, error: "Please enter the visitor's name." }, 400);
  }
  if (!phone) {
    return c.json({ success: false, error: 'Please enter a valid mobile number (7–15 digits).' }, 400);
  }

  const todayYmd = gymToday(c.env);
  let amountPaise = 0;
  if (kind === 'DAY_PASS') {
    const rupees = Number(body.amount);
    if (!Number.isFinite(rupees) || rupees < 0) {
      return c.json({ success: false, error: 'Day pass amount must be a number (₹).' }, 400);
    }
    amountPaise = Math.round(rupees * 100);
  }

  // Digit-suffix tolerant phone match (same convention as the kiosk check-in):
  // stored "+919812345678" and typed "9812345678" must hit the same counter.
  const digits = phone.replace(/\D/g, '');
  const candidates = digits.startsWith('91') && digits.length === 12 ? [digits, digits.slice(2)] : [digits, `91${digits}`];

  let trialsUsed = 0;
  if (kind === 'FREE_TRIAL') {
    const used = await c.env.DB.prepare(`
      SELECT COUNT(*) AS count FROM WalkInVisits
      WHERE kind = 'FREE_TRIAL' AND (
        REPLACE(REPLACE(phone, ' ', ''), '+', '') IN (?, ?) OR phone IN (?, ?)
      )
    `).bind(candidates[0], candidates[1], phone, `+${digits}`).first();
    trialsUsed = used?.count || 0;
    if (trialsUsed >= 2) {
      return c.json({ success: false, error: 'This number has already used its 2 free trials. Offer a day pass instead.' }, 409);
    }
  }

  const res = await c.env.DB.prepare(`
    INSERT INTO WalkInVisits (kind, name, phone, visit_date, amount, notes, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(kind, name, phone, todayYmd, amountPaise, notes, user.id, gymNowSql(c.env)).run();

  await logAudit(c.env, user.id, actorTypeForRole(user.role),
    kind === 'FREE_TRIAL' ? 'Walk-in Free Trial' : 'Walk-in Day Pass',
    'WalkInVisits', res.meta?.last_row_id || 0, null,
    { name, phone, kind, amountRupees: paiseToRupees(amountPaise) });

  return c.json({
    success: true,
    message: kind === 'FREE_TRIAL'
      ? `Free trial recorded for ${name}.`
      : `Day pass recorded for ${name} (₹${paiseToRupees(amountPaise)}).`,
    freeTrialsLeft: kind === 'FREE_TRIAL' ? 2 - (trialsUsed + 1) : undefined,
    visit: { id: res.meta?.last_row_id, kind, name, phone, visit_date: todayYmd, amount: paiseToRupees(amountPaise), notes }
  }, 201);
});

// Dashboard
app.use('/api/dashboard/*', requireAuth, fullAccess);
app.get('/api/dashboard/stats', async (c) => {
  const todayYmd = gymToday(c.env);
  const monthPrefix = todayYmd.slice(0, 7);
  const sevenDaysAgoSql = gymNowSql(c.env, new Date(Date.now() - 7 * 86400000));

  const [
    activeMembers,
    totalMembers,
    checkinsToday,
    sevenDayActive,
    openCases,
    returnedCases,
    contactedOrReturned,
    renewalsDue7d,
    renewalRevenue,
    addonRevenue,
    membersWithAddons,
    onTimeRen,
    totalPaidRen,
    expiredWithoutAction,
    outOfStock,
    attendanceTrendRes
  ] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) as count FROM Members WHERE status = 'Active'").first(),
    c.env.DB.prepare('SELECT COUNT(*) as count FROM Members').first(),
    c.env.DB.prepare('SELECT COUNT(DISTINCT member_id) as count FROM Attendance WHERE substr(check_in_time, 1, 10) = ?').bind(todayYmd).first(),
    c.env.DB.prepare('SELECT COUNT(DISTINCT member_id) as count FROM Attendance WHERE check_in_time >= ?').bind(sevenDaysAgoSql).first(),
    c.env.DB.prepare("SELECT COUNT(*) as count FROM NoShowCases WHERE status IN ('Open', 'Contacted', 'Follow-up due')").first(),
    c.env.DB.prepare("SELECT COUNT(*) as count FROM NoShowCases WHERE status = 'Returned'").first(),
    c.env.DB.prepare("SELECT COUNT(*) as count FROM NoShowCases WHERE status IN ('Contacted', 'Follow-up due', 'Returned', 'Closed')").first(),
    c.env.DB.prepare(`
      SELECT COUNT(*) as count
      FROM Memberships ms
      JOIN Members m ON ms.member_id = m.id
      WHERE ms.status = 'Active' AND m.status = 'Active'
        AND ms.expiry_date >= ? AND ms.expiry_date <= ?
    `).bind(todayYmd, addDaysYmd(todayYmd, 7)).first(),
    c.env.DB.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM RenewalOrders WHERE status = 'Paid' AND substr(created_at, 1, 7) = ?").bind(monthPrefix).first(),
    c.env.DB.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM AddOnOrders WHERE status IN ('Paid', 'Active', 'Completed') AND substr(created_at, 1, 7) = ?").bind(monthPrefix).first(),
    c.env.DB.prepare("SELECT COUNT(DISTINCT member_id) as count FROM AddOnOrders WHERE status IN ('Paid', 'Active', 'Completed')").first(),
    c.env.DB.prepare("SELECT COUNT(*) as count FROM RenewalOrders ro JOIN Memberships ms ON ro.membership_id = ms.id WHERE ro.status = 'Paid' AND substr(ro.created_at, 1, 10) <= ms.start_date").first(),
    c.env.DB.prepare("SELECT COUNT(*) as count FROM RenewalOrders WHERE status = 'Paid'").first(),
    c.env.DB.prepare("SELECT COUNT(*) as count FROM Memberships WHERE status = 'Active' AND expiry_date < ?").bind(todayYmd).first(),
    c.env.DB.prepare("SELECT title FROM AddOns WHERE type = 'Product' AND stock <= 0").all(),
    c.env.DB.prepare(`
      SELECT substr(check_in_time, 1, 10) as check_date, COUNT(DISTINCT member_id) as count
      FROM Attendance
      WHERE check_in_time >= ?
      GROUP BY substr(check_in_time, 1, 10)
      ORDER BY check_date ASC
    `).bind(addDaysYmd(todayYmd, -6)).all()
  ]);

  const activeMembersCount = activeMembers?.count || 0;
  const totalMembersCount = totalMembers?.count || 0;
  const sevenDayActiveCount = sevenDayActive?.count || 0;
  const attendanceActivityRate = activeMembersCount > 0 ? Math.round((sevenDayActiveCount / activeMembersCount) * 100) : 0;

  const returnedCasesCount = returnedCases?.count || 0;
  const contactedOrReturnedCount = contactedOrReturned?.count || 0;
  const recoveryRate = contactedOrReturnedCount > 0 ? Math.round((returnedCasesCount / contactedOrReturnedCount) * 100) : 0;

  const membersWithAddonsCount = membersWithAddons?.count || 0;
  const addonConversionRate = activeMembersCount > 0 ? Math.round((membersWithAddonsCount / activeMembersCount) * 100) : 0;

  const totalPaidRenewals = totalPaidRen?.count || 0;
  const onTimeRenewalRate = totalPaidRenewals > 0 ? Math.round(((onTimeRen?.count || 0) / totalPaidRenewals) * 100) : 0;

  // Data Quality Checks (mirrors DashboardController.getStats)
  const dataAlerts = [];
  if ((expiredWithoutAction?.count || 0) > 0) {
    dataAlerts.push({ severity: 'warning', message: `${expiredWithoutAction.count} memberships past expiry date still marked Active.` });
  }
  const outOfStockItems = outOfStock.results || [];
  if (outOfStockItems.length > 0) {
    dataAlerts.push({ severity: 'info', message: `Stock alert: ${outOfStockItems.map((i) => i.title).join(', ')} is out of stock.` });
  }

  return c.json({
    success: true,
    summary: {
      activeMembersCount,
      totalMembersCount,
      todayCheckinsCount: checkinsToday?.count || 0,
      sevenDayActiveCount,
      attendanceActivityRate, // Target: >80%
      openNoShowCasesCount: openCases?.count || 0,
      returnedCasesCount,
      recoveryRate, // Target: >50%
      renewalsDue7dCount: renewalsDue7d?.count || 0,
      renewalRevenueThisMonth: paiseToRupees(renewalRevenue?.total || 0),
      onTimeRenewalRate, // Target: >80%
      addonRevenueThisMonth: paiseToRupees(addonRevenue?.total || 0),
      addonConversionRate, // Target: >20%
      dataAlerts,
      attendanceTrend: attendanceTrendRes.results || []
    }
  });
});

// Daily Closing Owner Summary (mirrors DashboardController.getDailySummary)
app.get('/api/dashboard/daily-summary', async (c) => {
  const today = new Date().toISOString().split('T')[0];
  const todayYmd = gymToday(c.env);

  const [todayCheckins, newNoShow, followUpsDone, renewalsCollected, addonSold, tomorrowPt, walkInsToday, dayPassCollected] = await Promise.all([
    c.env.DB.prepare('SELECT COUNT(DISTINCT member_id) as count FROM Attendance WHERE substr(check_in_time, 1, 10) = ?').bind(todayYmd).first(),
    c.env.DB.prepare('SELECT COUNT(*) as count FROM NoShowCases WHERE substr(created_at, 1, 10) = ?').bind(todayYmd).first(),
    c.env.DB.prepare('SELECT COUNT(*) as count FROM FollowUps WHERE substr(timestamp, 1, 10) = ?').bind(todayYmd).first(),
    c.env.DB.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM RenewalOrders WHERE status = 'Paid' AND substr(created_at, 1, 10) = ?").bind(todayYmd).first(),
    c.env.DB.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM AddOnOrders WHERE status IN ('Paid', 'Active') AND substr(created_at, 1, 10) = ?").bind(todayYmd).first(),
    c.env.DB.prepare('SELECT COUNT(*) as count FROM AddOnOrders WHERE status = \'Active\' AND usage < max_usage').first(),
    c.env.DB.prepare("SELECT COUNT(*) as count FROM WalkInVisits WHERE visit_date = ?").bind(todayYmd).first(),
    c.env.DB.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM WalkInVisits WHERE visit_date = ? AND kind = 'DAY_PASS'").bind(todayYmd).first()
  ]);

  return c.json({
    success: true,
    date: today,
    gymName: c.env.GYM_NAME || 'Samrat Fitness King',
    todayCheckins: todayCheckins?.count || 0,
    newNoShow: newNoShow?.count || 0,
    followUpsDone: followUpsDone?.count || 0,
    renewalsCollected: paiseToRupees(renewalsCollected?.total || 0),
    addonSold: paiseToRupees(addonSold?.total || 0),
    tomorrowPtCount: tomorrowPt?.count || 0,
    walkInsToday: walkInsToday?.count || 0,
    dayPassCollected: paiseToRupees(dayPassCollected?.total || 0)
  });
});

app.get('/api/dashboard/settings', async (c) => c.json({ success: true, data: await getSettings(c.env) }));
app.put('/api/dashboard/settings', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const { gym_name, gym_address, gym_hours, no_show_threshold, streak_rule, renewal_reminder_days, duplicate_scan_window_minutes } = body;
  if (gym_name !== undefined && (!String(gym_name).trim() || String(gym_name).length > 100)) {
    return c.json({ success: false, error: 'Gym name must be between 1 and 100 characters.' }, 400);
  }
  if (no_show_threshold !== undefined && (!Number.isInteger(Number(no_show_threshold)) || Number(no_show_threshold) < 1 || Number(no_show_threshold) > 90)) {
    return c.json({ success: false, error: 'No-show threshold must be between 1 and 90 days.' }, 400);
  }
  if (duplicate_scan_window_minutes !== undefined && (!Number.isInteger(Number(duplicate_scan_window_minutes)) || Number(duplicate_scan_window_minutes) < 1 || Number(duplicate_scan_window_minutes) > 240)) {
    return c.json({ success: false, error: 'Duplicate scan window must be between 1 and 240 minutes.' }, 400);
  }
  if (streak_rule !== undefined && !['Visit', 'Weekly', 'Calendar'].includes(streak_rule)) {
    return c.json({ success: false, error: 'Select a valid streak rule.' }, 400);
  }
  const reminderStr = renewal_reminder_days === undefined
    ? null
    : (typeof renewal_reminder_days === 'object' ? JSON.stringify(renewal_reminder_days) : String(renewal_reminder_days));
  await c.env.DB.prepare(`
    UPDATE Settings
    SET gym_name = COALESCE(?, gym_name),
        gym_address = COALESCE(?, gym_address),
        gym_hours = COALESCE(?, gym_hours),
        no_show_threshold = COALESCE(?, no_show_threshold),
        streak_rule = COALESCE(?, streak_rule),
        renewal_reminder_days = COALESCE(?, renewal_reminder_days),
        duplicate_scan_window_minutes = COALESCE(?, duplicate_scan_window_minutes)
    WHERE id = 1
  `).bind(
    gym_name ?? null,
    gym_address ?? null,
    gym_hours ?? null,
    no_show_threshold ?? null,
    streak_rule ?? null,
    reminderStr,
    duplicate_scan_window_minutes ?? null
  ).run();
  await logAudit(c.env, user.id, actorTypeForRole(user.role), 'Update Gym Settings', 'Settings', 1, null, body);
  return c.json({ success: true, message: 'Settings updated successfully', data: await getSettings(c.env) });
});

app.get('/api/dashboard/audit-logs', async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM AuditLogs ORDER BY timestamp DESC LIMIT 50').all();
  return c.json({ success: true, count: (results || []).length, data: results || [] });
});

// Users
app.use('/api/users*', requireAuth, fullAccess);
app.get('/api/users', async (c) => {
  const { results } = await c.env.DB.prepare('SELECT id, email, full_name, role, trainer_id, phone, active, last_login_at FROM Users ORDER BY id ASC').all();
  return c.json({ success: true, data: (results || []).map(publicUser) });
});
app.post('/api/users', async (c) => {
  const { email, full_name, role, trainer_id, phone } = await c.req.json();
  if (!email || !full_name || !ALL_ROLES.includes(role)) {
    return c.json({ success: false, error: 'Valid email, full_name, and role are required.' }, 400);
  }
  const res = await c.env.DB.prepare('INSERT INTO Users (email, full_name, role, trainer_id, phone, active) VALUES (?, ?, ?, ?, ?, 1)')
    .bind(String(email).trim().toLowerCase(), String(full_name).trim(), role, trainer_id || null, phone || null).run();
  return c.json({ success: true, data: { id: res.meta?.last_row_id, email, fullName: full_name, role } }, 201);
});
app.patch('/api/users/:id', async (c) => {
  const actor = c.get('user');
  const userId = Number(c.req.param('id'));
  const existing = await c.env.DB.prepare('SELECT * FROM Users WHERE id = ?').bind(userId).first();
  if (!existing) return c.json({ success: false, error: 'Staff user not found.' }, 404);
  const body = await c.req.json();

  const fullName = body.fullName !== undefined ? String(body.fullName).trim() : (body.full_name !== undefined ? String(body.full_name).trim() : existing.full_name);
  const role = body.role !== undefined ? String(body.role) : existing.role;
  const active = body.active !== undefined ? Boolean(body.active) : Boolean(existing.active);
  const trainerId = body.trainerId !== undefined ? (body.trainerId ? Number(body.trainerId) : null) : existing.trainer_id;
  const email = body.email !== undefined ? (String(body.email).trim().toLowerCase() || null) : existing.email;
  const phone = body.phone !== undefined ? (String(body.phone).trim().replace(/\s+/g, '') || null) : existing.phone;

  if (!fullName || fullName.length > 100) return c.json({ success: false, error: 'Full name is required and must be under 100 characters.' }, 400);
  if (!ALL_ROLES.includes(role)) return c.json({ success: false, error: 'Select a valid staff role.' }, 400);
  if (userId === actor.id && !active) return c.json({ success: false, error: 'You cannot deactivate your own account.' }, 400);

  if (existing.role === ROLES.OWNER && existing.active && (!active || role !== ROLES.OWNER)) {
    const owners = await c.env.DB.prepare("SELECT COUNT(*) AS count FROM Users WHERE role = 'owner' AND active = 1").first();
    if ((owners?.count || 0) <= 1) return c.json({ success: false, error: 'At least one active owner account is required.' }, 400);
  }
  if (email && await c.env.DB.prepare('SELECT id FROM Users WHERE LOWER(email) = LOWER(?) AND id != ?').bind(email, userId).first()) {
    return c.json({ success: false, error: 'That Gmail is already registered to another staff account.' }, 409);
  }
  if (phone && await c.env.DB.prepare('SELECT id FROM Users WHERE phone = ? AND id != ?').bind(phone, userId).first()) {
    return c.json({ success: false, error: 'That mobile number is already linked to another staff account.' }, 409);
  }

  const emailChanged = (existing.email ?? null) !== email;
  const scopeChanged = existing.role !== role || Number(existing.trainer_id || 0) !== Number(trainerId || 0) || Boolean(existing.active) !== active || emailChanged;
  const nowIso = new Date().toISOString();

  await c.env.DB.prepare(`
    UPDATE Users
    SET email = ?, google_sub = CASE WHEN ? = 1 THEN NULL ELSE google_sub END,
        full_name = ?, role = ?, trainer_id = ?, phone = ?, active = ?,
        token_version = token_version + ?, updated_at = ?
    WHERE id = ?
  `).bind(email, emailChanged ? 1 : 0, fullName, role, trainerId, phone, active ? 1 : 0, scopeChanged ? 1 : 0, nowIso, userId).run();

  if (scopeChanged) {
    await c.env.DB.prepare('UPDATE AuthSessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').bind(nowIso, userId).run();
  }
  await logAudit(c.env, actor.id, actorTypeForRole(actor.role), 'Update Staff User', 'Users', userId,
    { email: existing.email, role: existing.role, active: Boolean(existing.active) },
    { email, role, active, sessionsRevoked: scopeChanged });
  const updated = await c.env.DB.prepare('SELECT id, email, full_name, role, trainer_id, phone, active, last_login_at FROM Users WHERE id = ?').bind(userId).first();
  return c.json({
    success: true,
    message: scopeChanged ? 'Staff access updated; existing sessions were revoked.' : 'Staff access updated.',
    data: publicUser(updated)
  });
});

// ---------- Automation hooks (free stack: Google Apps Script / Sheets) ----------
// n8n-free automation surface for the owner's Google Sheet. Apps Script polls
// these with the shared secret (header X-Hook-Secret or ?secret=) and handles
// the Sheets mirror + daily Gmail report; WhatsApp delivery stays one-tap
// wa.me (Meta charges for business-initiated template messages).
function hookSecretOk(c) {
  const expected = c.env.AUTOMATION_HOOK_SECRET;
  if (!expected) return false; // hooks stay disabled until the secret is set
  const provided = c.req.header('X-Hook-Secret') || c.req.query('secret') || '';
  return timingSafeEqualStr(provided, expected);
}

app.get('/api/hooks/new-members', async (c) => {
  if (!hookSecretOk(c)) return c.json({ success: false, error: 'Invalid hook secret.' }, 401);
  // Accepts an ISO datetime or YYYY-MM-DD; defaults to the last 24h.
  let since = c.req.query('since') || '';
  if (!/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/.test(since)) {
    since = gymNowSql(c.env, new Date(Date.now() - 86400000));
  }
  const { results } = await c.env.DB.prepare(`
    SELECT m.id, m.name, m.phone, m.email, m.join_date, m.status, m.created_at,
           p.name AS plan_name, p.duration_months, ms.start_date, ms.expiry_date, ms.status AS membership_status
    FROM Members m
    LEFT JOIN Memberships ms ON ms.id = (
      SELECT inner_ms.id FROM Memberships inner_ms
      WHERE inner_ms.member_id = m.id
      ORDER BY inner_ms.id DESC LIMIT 1
    )
    LEFT JOIN Plans p ON p.id = ms.plan_id
    WHERE m.created_at > ?
    ORDER BY m.id ASC
  `).bind(since).all();
  return c.json({ success: true, since, count: (results || []).length, members: results || [] });
});

app.get('/api/hooks/expiring', async (c) => {
  if (!hookSecretOk(c)) return c.json({ success: false, error: 'Invalid hook secret.' }, 401);
  const days = Math.min(30, Math.max(0, Number.parseInt(c.req.query('days'), 10) || 3));
  const todayYmd = gymToday(c.env);
  const { results } = await c.env.DB.prepare(`
    SELECT ms.id as membership_id, ms.member_id, ms.expiry_date,
           m.name, m.phone, p.name AS plan_name, p.base_price, p.discount
    FROM Memberships ms
    JOIN Members m ON ms.member_id = m.id
    JOIN Plans p ON ms.plan_id = p.id
    WHERE ms.status = 'Active' AND m.status = 'Active' AND ms.expiry_date >= ? AND ms.expiry_date <= ?
    ORDER BY ms.expiry_date ASC
  `).bind(todayYmd, addDaysYmd(todayYmd, days)).all();

  const members = (results || []).map((row) => {
    const daysToExpiry = diffDaysYmd(row.expiry_date, todayYmd);
    const renewalRupees = paiseToRupees(Math.max(0, row.base_price - (row.discount || 0)));
    const digits = String(row.phone || '').replace(/\D/g, '');
    const message = `Hi ${row.name}, your ${row.plan_name} membership at Samrat Fitness King expires in ${daysToExpiry} day(s) (${row.expiry_date}). Renew today for ₹${renewalRupees} with your ₹200 loyalty discount!`;
    return {
      membership_id: row.membership_id,
      member_id: row.member_id,
      name: row.name,
      phone: row.phone,
      wa_digits: digits,
      plan_name: row.plan_name,
      expiry_date: row.expiry_date,
      days_to_expiry: daysToExpiry,
      renewal_rupees: renewalRupees,
      reminder_message: message,
      wa_me_link: `https://wa.me/${digits}?text=${encodeURIComponent(message)}`
    };
  });
  return c.json({ success: true, days, count: members.length, members });
});

app.get('/api/hooks/daily-report', async (c) => {
  if (!hookSecretOk(c)) return c.json({ success: false, error: 'Invalid hook secret.' }, 401);
  const todayYmd = gymToday(c.env);

  const [todayCheckins, newNoShow, followUpsDone, renewalsCollected, addonSold] = await Promise.all([
    c.env.DB.prepare('SELECT COUNT(DISTINCT member_id) as count FROM Attendance WHERE substr(check_in_time, 1, 10) = ?').bind(todayYmd).first(),
    c.env.DB.prepare('SELECT COUNT(*) as count FROM NoShowCases WHERE substr(created_at, 1, 10) = ?').bind(todayYmd).first(),
    c.env.DB.prepare('SELECT COUNT(*) as count FROM FollowUps WHERE substr(timestamp, 1, 10) = ?').bind(todayYmd).first(),
    c.env.DB.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM RenewalOrders WHERE status = 'Paid' AND substr(created_at, 1, 10) = ?").bind(todayYmd).first(),
    c.env.DB.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM AddOnOrders WHERE status IN ('Paid', 'Active') AND substr(created_at, 1, 10) = ?").bind(todayYmd).first()
  ]);

  const [expiringRes, pendingRes, newMembersRes, activeMembers, walkInsRes] = await Promise.all([
    c.env.DB.prepare(`
      SELECT m.name, m.phone, p.name AS plan_name, ms.expiry_date
      FROM Memberships ms JOIN Members m ON ms.member_id = m.id JOIN Plans p ON ms.plan_id = p.id
      WHERE ms.status = 'Active' AND m.status = 'Active' AND ms.expiry_date >= ? AND ms.expiry_date <= ?
      ORDER BY ms.expiry_date ASC
    `).bind(todayYmd, addDaysYmd(todayYmd, 7)).all(),
    c.env.DB.prepare(`
      SELECT p.amount, p.provider_reference, p.created_at, m.name, m.phone
      FROM Payments p JOIN Members m ON p.member_id = m.id
      WHERE p.status = 'Pending' ORDER BY p.id DESC LIMIT 50
    `).all(),
    c.env.DB.prepare('SELECT COUNT(*) as count FROM Members WHERE substr(created_at, 1, 10) = ?').bind(todayYmd).first(),
    c.env.DB.prepare("SELECT COUNT(*) as count FROM Members WHERE status = 'Active'").first(),
    c.env.DB.prepare("SELECT kind, COUNT(*) as count, COALESCE(SUM(amount), 0) as total FROM WalkInVisits WHERE visit_date = ? GROUP BY kind").bind(todayYmd).all()
  ]);

  const walkIns = walkInsRes.results || [];
  const trialsToday = walkIns.filter((r) => r.kind === 'FREE_TRIAL').reduce((sum, r) => sum + (r.count || 0), 0);
  const dayPassesToday = walkIns.filter((r) => r.kind === 'DAY_PASS').reduce((sum, r) => sum + (r.count || 0), 0);
  const dayPassRupees = walkIns.filter((r) => r.kind === 'DAY_PASS').reduce((sum, r) => sum + (r.total || 0), 0);

  return c.json({
    success: true,
    date: todayYmd,
    gymName: c.env.GYM_NAME || 'Samrat Fitness King',
    activeMembers: activeMembers?.count || 0,
    todayCheckins: todayCheckins?.count || 0,
    newMembersToday: newMembersRes?.count || 0,
    newNoShow: newNoShow?.count || 0,
    followUpsDone: followUpsDone?.count || 0,
    renewalsCollectedRupees: paiseToRupees(renewalsCollected?.total || 0),
    addonSoldRupees: paiseToRupees(addonSold?.total || 0),
    trialsToday,
    dayPassesToday,
    dayPassCollectedRupees: paiseToRupees(dayPassRupees),
    expiringThisWeek: (expiringRes.results || []).map((r) => ({
      name: r.name, phone: r.phone, plan_name: r.plan_name, expiry_date: r.expiry_date
    })),
    pendingPayments: (pendingRes.results || []).map((r) => ({
      name: r.name, phone: r.phone, amount_rupees: paiseToRupees(r.amount), provider_reference: r.provider_reference, created_at: r.created_at
    }))
  });
});

// Fall through to Cloudflare Workers Static Assets (React/Vite SPA)
app.all('/api/*', (c) => c.json({ success: false, error: 'API route not found.', code: 'NOT_FOUND' }, 404));
app.get('*', async (c) => {
  if (c.env?.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text('Samrat Fitness King Worker API is running.', 200);
});

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  async scheduled(controller, env, ctx) {
    // 00:30 UTC (06:00 IST) -> No-Show Scan; 01:30 UTC (07:00 IST) -> Renewal Scan
    const job = controller.cron === '30 1 * * *' ? runRenewalScan(env) : runDailyNoShowScan(env);
    ctx.waitUntil(job);
  }
};
