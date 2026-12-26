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
import { QR_WINDOW_MS, sha256Hex, signJwt, verifyJwt, qrTokenForWindow, isCurrentQrToken } from './lib/crypto.js';
import { logAudit, ensureOwnerBootstrap, verifyGoogleIdToken } from './lib/db.js';
import { getSettings, recordAttendance } from './services/checkin.js';
import { runDailyNoShowScan, runRenewalScan, processPaymentVerification } from './services/automation.js';

export const app = new Hono();

// Never cache API operational responses at edge or browser.
app.use('/api/*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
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
  return c.json({
    success: true,
    googleClientId: c.env.GOOGLE_CLIENT_ID || null,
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

    if (!(await isCurrentQrToken(c.env, token))) {
      return c.json({ success: false, error: 'This QR code is invalid or has expired. Please scan the current kiosk code at the front desk.' }, 400);
    }
    if (!phone || phone.length < 6) {
      return c.json({ success: false, error: 'Please enter your registered mobile number to check in.' }, 400);
    }

    const digits = phone.replace(/\D/g, '');
    const member = await c.env.DB.prepare(
      `SELECT * FROM Members WHERE REPLACE(REPLACE(phone, ' ', ''), '+', '') = ? LIMIT 1`
    ).bind(digits).first();
    if (!member) {
      return c.json({ success: false, error: 'No member found with this mobile number. Please check the number or visit the front desk.' }, 404);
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
      return c.json({
        success: false,
        error: 'Membership is expired or inactive. Please renew to check in via QR.',
        memberId: member.id,
        memberName: member.name,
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
          alreadyCheckedIn: true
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
      message: `Welcome, ${member.name}! You're checked in.`,
      member: { id: member.id, name: member.name },
      ...result
    });
  } catch (err) {
    console.error('Public check-in error:', err);
    return c.json({ success: false, error: 'Unable to process check-in.' }, 500);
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
  const source = body.source || 'Assisted';
  if (!['QR', 'Assisted', 'Manual'].includes(source)) {
    return c.json({ success: false, error: 'Invalid check-in source.' }, 400);
  }
  const member = body.member_id
    ? await c.env.DB.prepare('SELECT * FROM Members WHERE id = ?').bind(body.member_id).first()
    : await c.env.DB.prepare("SELECT * FROM Members WHERE REPLACE(REPLACE(phone, ' ', ''), '+', '') = ?").bind(String(body.phone || '').replace(/\D/g, '')).first();
  if (!member) return c.json({ success: false, error: 'Member not found.' }, 404);

  const result = await recordAttendance(c.env, {
    member,
    source,
    qrSession: body.qr_session || null,
    correctionReason: body.correction_reason || null,
    actorId: user.id,
    actorType: actorTypeForRole(user.role),
    staffActorId: user.id
  });
  return c.json({ success: true, message: `Checked in ${member.name}.`, data: result });
});

app.get('/api/attendance/history', attendanceAccess, async (c) => {
  const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') || 50)));
  const { results } = await c.env.DB.prepare(`
    SELECT a.*, m.name AS member_name, m.phone AS member_phone
    FROM Attendance a JOIN Members m ON a.member_id = m.id
    ORDER BY a.check_in_time DESC LIMIT ?
  `).bind(limit).all();
  return c.json({ success: true, count: (results || []).length, data: results || [] });
});

// Red-list / No-Show
app.use('/api/red-list*', requireAuth, fullAccess);
app.get('/api/red-list', async (c) => {
  const { results } = await c.env.DB.prepare(`
    SELECT nc.*, m.name, m.phone, m.risk_state
    FROM NoShowCases nc JOIN Members m ON nc.member_id = m.id
    WHERE nc.status IN ('Open', 'Contacted', 'Follow-up due')
    ORDER BY nc.risk_days DESC
  `).all();
  return c.json({ success: true, count: (results || []).length, data: results || [] });
});
app.post('/api/red-list/scan', async (c) => c.json(await runDailyNoShowScan(c.env)));
app.post('/api/red-list/follow-up', async (c) => {
  const user = c.get('user');
  const { case_id, channel, outcome, notes, next_action_date } = await c.req.json();
  const nowSql = gymNowSql(c.env);
  await c.env.DB.batch([
    envRun(c.env, 'INSERT INTO FollowUps (case_id, channel, outcome, notes, staff_id, timestamp, next_action_date) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [case_id, channel, outcome || null, notes || null, user.id, nowSql, next_action_date || null]),
    envRun(c.env, 'UPDATE NoShowCases SET status = ?, next_action_date = COALESCE(?, next_action_date), updated_at = ? WHERE id = ?',
      [outcome === 'Cancelled' ? 'Closed' : 'Contacted', next_action_date || null, nowSql, case_id])
  ]);
  return c.json({ success: true, message: 'Follow-up recorded.' });
});

function envRun(env, sql, params) {
  return env.DB.prepare(sql).bind(...params);
}

// Plans
app.get('/api/plans', requireAuth, fullAccess, async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM Plans WHERE active = 1 ORDER BY duration_months ASC').all();
  return c.json({ success: true, count: (results || []).length, data: results || [] });
});

// Members
app.use('/api/members*', requireAuth);
app.get('/api/members', memberLookupAccess, async (c) => {
  const user = c.get('user');
  const search = (c.req.query('search') || '').trim();
  const like = `%${search}%`;
  let stmt;
  if (user.role === ROLES.TRAINER) {
    stmt = c.env.DB.prepare(
      'SELECT id, name, phone, status, risk_state, join_date FROM Members WHERE assigned_trainer_id = ? AND (name LIKE ? OR phone LIKE ?) ORDER BY id DESC'
    ).bind(user.trainerId, like, like);
  } else if (isFullAccessRole(user.role)) {
    stmt = c.env.DB.prepare(
      'SELECT * FROM Members WHERE name LIKE ? OR phone LIKE ? ORDER BY id DESC'
    ).bind(like, like);
  } else {
    stmt = c.env.DB.prepare(
      'SELECT id, name, phone, status, risk_state, join_date FROM Members WHERE name LIKE ? OR phone LIKE ? ORDER BY id DESC'
    ).bind(like, like);
  }
  const { results } = await stmt.all();
  return c.json({ success: true, count: (results || []).length, data: results || [] });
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
  const memRes = await c.env.DB.prepare(`
    INSERT INTO Members (name, phone, email, consent, join_date, status, risk_state, assigned_trainer_id)
    VALUES (?, ?, ?, ?, ?, 'Active', 'Normal', ?)
  `).bind(String(name).trim(), String(phone).trim(), email ? String(email).trim() : null, consentValue, joinDate, assigned_trainer_id || null).run();
  const memberId = memRes.meta?.last_row_id;
  const expiryDate = addMonthsYmd(joinDate, plan.duration_months);
  const msRes = await c.env.DB.prepare(`
    INSERT INTO Memberships (member_id, plan_id, start_date, expiry_date, status, renewal_source)
    VALUES (?, ?, ?, ?, 'Active', 'New_Registration')
  `).bind(memberId, plan.id, joinDate, expiryDate).run();
  const amount = Math.max(0, plan.base_price - (plan.discount || 0));
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO Streaks (member_id, rule_type, target, current_value, best_value, last_update) VALUES (?, ?, 4, 0, 0, ?)').bind(memberId, 'Weekly', joinDate),
    c.env.DB.prepare("INSERT INTO Payments (member_id, order_id, provider_reference, amount, status, verified_time) VALUES (?, ?, ?, ?, 'Paid', ?)")
      .bind(memberId, msRes.meta?.last_row_id, `REG_${Date.now()}`, amount, gymNowSql(c.env))
  ]);
  await logAudit(c.env, user.id, actorTypeForRole(user.role), 'Register New Member', 'Members', memberId, null, { name, phone, planName: plan.name, amount, expiryDate, consent: consentValue });
  return c.json({ success: true, message: 'Member registered successfully.', data: { memberId, name, phone, planName: plan.name, expiryDate, consent: consentValue } }, 201);
});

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
    const activeMs = await c.env.DB.prepare(
      "SELECT * FROM Memberships WHERE member_id = ? AND status = 'Active' ORDER BY expiry_date DESC, id DESC LIMIT 1"
    ).bind(memberId).first();
    if (activeMs) {
      let intervals = [];
      try { const p = JSON.parse(activeMs.freeze_dates || '[]'); if (Array.isArray(p)) intervals = p; } catch {}
      intervals.push({ pausedAt: todayYmd, resumedAt: null });
      await c.env.DB.prepare("UPDATE Memberships SET status = 'Frozen', freeze_dates = ? WHERE id = ?").bind(JSON.stringify(intervals), activeMs.id).run();
    }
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

app.get('/api/members/:id', memberLookupAccess, async (c) => {
  const memberId = Number(c.req.param('id'));
  const member = await c.env.DB.prepare('SELECT * FROM Members WHERE id = ?').bind(memberId).first();
  if (!member) return c.json({ success: false, error: 'Member not found.' }, 404);
  const user = c.get('user');
  if (user.role === ROLES.TRAINER && Number(member.assigned_trainer_id) !== Number(user.trainerId)) {
    return c.json({ success: false, error: 'Not authorized for this member.' }, 403);
  }
  if (!isFullAccessRole(user.role)) {
    return c.json({ success: true, data: { id: member.id, name: member.name, phone: member.phone, status: member.status, risk_state: member.risk_state, join_date: member.join_date } });
  }
  const [ms, att, addOns] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM Memberships WHERE member_id = ? ORDER BY expiry_date DESC').bind(memberId).all(),
    c.env.DB.prepare('SELECT * FROM Attendance WHERE member_id = ? ORDER BY check_in_time DESC LIMIT 20').bind(memberId).all(),
    c.env.DB.prepare('SELECT ao.*, a.title, a.type FROM AddOnOrders ao JOIN AddOns a ON ao.addon_id = a.id WHERE ao.member_id = ? ORDER BY ao.created_at DESC').bind(memberId).all()
  ]);
  return c.json({ success: true, data: { ...member, memberships: ms.results || [], attendance: att.results || [], addOns: addOns.results || [] } });
});

// Renewals & Receipts
app.use('/api/renewals*', requireAuth, fullAccess);
app.get('/api/renewals/expiring', async (c) => {
  const todayYmd = gymToday(c.env);
  const cutoffYmd = addDaysYmd(todayYmd, 30);
  const { results } = await c.env.DB.prepare(`
    SELECT ms.*, m.name, m.phone, p.name AS plan_name, p.base_price, p.discount
    FROM Memberships ms JOIN Members m ON ms.member_id = m.id JOIN Plans p ON ms.plan_id = p.id
    WHERE ms.status = 'Active' AND ms.expiry_date <= ? ORDER BY ms.expiry_date ASC
  `).bind(cutoffYmd).all();
  return c.json({ success: true, count: (results || []).length, data: results || [] });
});
app.post('/api/renewals/scan', async (c) => c.json(await runRenewalScan(c.env)));
app.post('/api/renewals/process', async (c) => {
  const user = c.get('user');
  const { member_id, plan_id } = await c.req.json();
  if (!member_id || !plan_id) return c.json({ success: false, error: 'member_id and plan_id are required.' }, 400);
  if (c.env.NODE_ENV === 'production' && c.env.PAYMENT_MODE !== 'demo') {
    return c.json({ success: false, code: 'PAYMENT_GATEWAY_NOT_CONFIGURED', error: 'Live payment verification is not configured. Connect a payment gateway webhook or set PAYMENT_MODE=demo for testing.' }, 503);
  }
  const plan = await c.env.DB.prepare('SELECT * FROM Plans WHERE id = ? AND active = 1').bind(plan_id).first();
  if (!plan) return c.json({ success: false, error: 'Active plan not found.' }, 404);
  const amount = Math.max(0, plan.base_price - (plan.discount || 0) - 200);
  const result = await processPaymentVerification(c.env, {
    memberId: member_id,
    orderType: 'RENEWAL',
    planId: plan_id,
    amount,
    providerReference: `DEMO_REN_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    staffId: user.id,
    staffRole: user.role
  });
  return c.json({ success: true, simulated: true, message: 'Renewal recorded in simulated demo mode.', data: result });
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
      amount: payment.amount,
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
  return c.json({ success: true, count: (results || []).length, data: results || [] });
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
  return c.json({ success: true, simulated: true, message: `Recorded simulated purchase for ${addon.title}.`, data: result });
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

// Dashboard
app.use('/api/dashboard/*', requireAuth, fullAccess);
app.get('/api/dashboard/stats', async (c) => {
  const todayYmd = gymToday(c.env);
  const monthPrefix = todayYmd.slice(0, 7);
  const [activeMembers, checkinsToday, openCases, monthlyRev, onTimeRen, totalPaidRen] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) as count FROM Members WHERE status = 'Active'").first(),
    c.env.DB.prepare('SELECT COUNT(DISTINCT member_id) as count FROM Attendance WHERE substr(check_in_time, 1, 10) = ?').bind(todayYmd).first(),
    c.env.DB.prepare("SELECT COUNT(*) as count FROM NoShowCases WHERE status IN ('Open', 'Contacted', 'Follow-up due')").first(),
    c.env.DB.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM Payments WHERE status = 'Paid' AND substr(created_at, 1, 7) = ?").bind(monthPrefix).first(),
    c.env.DB.prepare("SELECT COUNT(*) as count FROM RenewalOrders ro JOIN Memberships ms ON ro.membership_id = ms.id WHERE ro.status = 'Paid' AND substr(ro.created_at, 1, 10) <= ms.start_date").first(),
    c.env.DB.prepare("SELECT COUNT(*) as count FROM RenewalOrders WHERE status = 'Paid'").first()
  ]);
  const totalRen = totalPaidRen?.count || 0;
  return c.json({
    success: true,
    stats: {
      activeMembersCount: activeMembers?.count || 0,
      checkinsToday: checkinsToday?.count || 0,
      openNoShowCases: openCases?.count || 0,
      monthlyRevenue: monthlyRev?.total || 0,
      onTimeRenewalRate: totalRen > 0 ? Math.round(((onTimeRen?.count || 0) / totalRen) * 100) : 0
    }
  });
});

app.get('/api/dashboard/settings', async (c) => c.json({ success: true, data: await getSettings(c.env) }));
app.get('/api/dashboard/audit-logs', async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM AuditLogs ORDER BY id DESC LIMIT 100').all();
  return c.json({ success: true, data: results || [] });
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

app.all('/api/*', (c) => c.json({ success: false, error: 'API route not found.', code: 'NOT_FOUND' }, 404));

// Fall through to Cloudflare Workers Static Assets (React/Vite SPA)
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
