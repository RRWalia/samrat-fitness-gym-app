-- Samrat Fitness King — audit fixes (money units, timestamps, indexes, rate limiting)
-- See README "Parity Notes" for the full rationale.
--
-- !! NEVER apply this file with `wrangler d1 execute DB --file ...`. !!
-- It is NOT idempotent: sections 1 and 2 transform values in place (money
-- x100, timestamps +330 min). Re-running multiplies AGAIN. It is already
-- recorded in d1_migrations; `d1 migrations apply` is the only safe path.
-- (2026-12-26: a second --file run x100'd Plans prices; restored by hand.)

-- ---------------------------------------------------------------------------
-- 1. Money -> integral paise.
-- All money columns now hold INTEGERS in paise (₹1 = 100). The columns keep
-- their REAL affinity (rebuilding tables under enforced foreign keys is too
-- risky on a live DB), but integer values are exact in IEEE-754 and all
-- arithmetic is integer arithmetic. The Worker converts to integral rupees at
-- the API boundary. Idempotent for fresh/empty DBs.
-- ---------------------------------------------------------------------------
UPDATE Plans SET base_price = CAST(ROUND(base_price * 100) AS INTEGER), discount = CAST(ROUND(discount * 100) AS INTEGER);
UPDATE AddOns SET price = CAST(ROUND(price * 100) AS INTEGER);
UPDATE Payments SET amount = CAST(ROUND(amount * 100) AS INTEGER);
UPDATE RenewalOrders SET amount = CAST(ROUND(amount * 100) AS INTEGER), discount = CAST(ROUND(discount * 100) AS INTEGER);
UPDATE AddOnOrders SET amount = CAST(ROUND(amount * 100) AS INTEGER);

-- ---------------------------------------------------------------------------
-- 2. Timestamps -> gym-local (Asia/Kolkata).
-- Express wrote business timestamps with datetime('now','localtime'); the D1
-- defaults wrote UTC. Shift the UTC-era created_at rows forward by the IST
-- offset (+5:30) so day/month revenue boundaries match the gym's calendar.
-- Excluded: rows the Worker already wrote in IST (CSV-import Payments,
-- AuditLogs, check_in_time, FollowUps.timestamp, MemberPortalRequests).
-- The Worker now writes created_at explicitly (IST) on every insert path.
-- ---------------------------------------------------------------------------
UPDATE Payments SET created_at = datetime(created_at, '+330 minutes')
  WHERE created_at IS NOT NULL AND (provider_reference IS NULL OR provider_reference NOT LIKE 'IMP%');
UPDATE RenewalOrders SET created_at = datetime(created_at, '+330 minutes') WHERE created_at IS NOT NULL;
UPDATE AddOnOrders SET created_at = datetime(created_at, '+330 minutes') WHERE created_at IS NOT NULL;
UPDATE NoShowCases SET created_at = datetime(created_at, '+330 minutes'), updated_at = datetime(updated_at, '+330 minutes')
  WHERE created_at IS NOT NULL;
UPDATE Notifications SET created_at = datetime(created_at, '+330 minutes') WHERE created_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. Enforce idempotency at the schema level + missing hot-path indexes.
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_provider_reference ON Payments(provider_reference) WHERE provider_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payments_member ON Payments(member_id);
CREATE INDEX IF NOT EXISTS idx_renewal_orders_membership ON RenewalOrders(membership_id);
CREATE INDEX IF NOT EXISTS idx_renewal_orders_payment ON RenewalOrders(payment_id);
CREATE INDEX IF NOT EXISTS idx_memberships_member ON Memberships(member_id);
CREATE INDEX IF NOT EXISTS idx_members_status ON Members(status);
CREATE INDEX IF NOT EXISTS idx_no_show_cases_member ON NoShowCases(member_id);
CREATE INDEX IF NOT EXISTS idx_follow_ups_case ON FollowUps(case_id);
CREATE INDEX IF NOT EXISTS idx_addon_orders_member ON AddOnOrders(member_id);
CREATE INDEX IF NOT EXISTS idx_addon_orders_addon ON AddOnOrders(addon_id);
CREATE INDEX IF NOT EXISTS idx_notifications_member ON Notifications(member_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON AuditLogs(timestamp);

-- ---------------------------------------------------------------------------
-- 4. Rate limiting for the public endpoints (QR member check-in, member
-- portal). Fixed-window counters, keyed by bucket (e.g. "checkin:ip:1.2.3.4").
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS RateLimitCounters (
  key TEXT PRIMARY KEY,
  window_start TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0
);
