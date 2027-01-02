// D1-backed fixed-window rate limiter for the public, unauthenticated
// endpoints (QR member check-in and the member portal). A single atomic
// upsert ... RETURNING keeps the counter race-free without transactions.

export async function checkRateLimit(env, key, limit, windowSeconds) {
  const nowSec = Math.floor(Date.now() / 1000);
  const windowStart = new Date(Math.floor(nowSec / windowSeconds) * windowSeconds * 1000).toISOString();

  const row = await env.DB.prepare(`
    INSERT INTO RateLimitCounters (key, window_start, count)
    VALUES (?, ?, 1)
    ON CONFLICT(key) DO UPDATE SET
      count = CASE WHEN window_start = excluded.window_start THEN count + 1 ELSE 1 END,
      window_start = excluded.window_start
    RETURNING count
  `).bind(key, windowStart).first();

  // Opportunistic cleanup of stale windows (~2% of calls).
  if (Math.random() < 0.02) {
    await env.DB.prepare('DELETE FROM RateLimitCounters WHERE window_start < ?')
      .bind(new Date((nowSec - 86400) * 1000).toISOString()).run();
  }

  const count = row?.count || 0;
  return {
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    retryAfterSeconds: Math.max(1, windowSeconds - (nowSec % windowSeconds))
  };
}
