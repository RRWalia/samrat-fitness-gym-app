import { gymNowSql } from './date.js';

export async function logAudit(env, actorId, actorType, action, recordType, recordId, beforeSummary = null, afterSummary = null) {
  try {
    await env.DB.prepare(`
      INSERT INTO AuditLogs (actor_id, actor_type, action, record_type, record_id, before_summary, after_summary, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      actorId ?? null,
      actorType || 'System',
      action,
      recordType,
      recordId || 0,
      beforeSummary ? JSON.stringify(beforeSummary) : null,
      afterSummary ? JSON.stringify(afterSummary) : null,
      gymNowSql(env)
    ).run();
  } catch (err) {
    console.error('Audit log error:', err);
  }
}

export async function ensureOwnerBootstrap(env) {
  const email = (env.INITIAL_OWNER_EMAIL || '').trim().toLowerCase();
  if (!email) return;
  const existing = await env.DB.prepare('SELECT COUNT(*) AS count FROM Users').first();
  if (existing && existing.count > 0) return;
  await env.DB.prepare(`
    INSERT INTO Users (email, full_name, role, active)
    VALUES (?, ?, 'owner', 1)
  `).bind(email, (env.INITIAL_OWNER_NAME || 'Owner').trim()).run();
}

export async function verifyGoogleIdToken(idToken, expectedClientId) {
  if (!idToken || typeof idToken !== 'string') {
    throw new Error('Missing Google ID token.');
  }
  const url = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error('Invalid Google ID token.');
  }
  const claims = await res.json();
  if (expectedClientId && claims.aud !== expectedClientId) {
    throw new Error('Google token audience mismatch.');
  }
  if (claims.email_verified !== 'true' && claims.email_verified !== true) {
    throw new Error('Google account email is not verified.');
  }
  return {
    sub: claims.sub,
    email: String(claims.email || '').trim().toLowerCase(),
    name: claims.name || claims.email
  };
}
