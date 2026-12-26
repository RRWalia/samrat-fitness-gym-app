-- Samrat Fitness King — member portal (magic-link) freeze requests
-- Members open /member?token=SFKMP_... and can request a membership freeze;
-- staff review the request in the Member 360° drawer.

CREATE TABLE IF NOT EXISTS MemberPortalRequests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL,
  request_type TEXT NOT NULL CHECK(request_type IN ('Freeze')),
  start_date TEXT NOT NULL,
  days INTEGER NOT NULL CHECK(days > 0 AND days <= 90),
  reason TEXT,
  status TEXT NOT NULL CHECK(status IN ('Pending', 'Approved', 'Rejected')) DEFAULT 'Pending',
  created_at TEXT DEFAULT (datetime('now')),
  reviewed_at TEXT,
  reviewed_by INTEGER,
  FOREIGN KEY (member_id) REFERENCES Members(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_portal_requests_member ON MemberPortalRequests(member_id);
CREATE INDEX IF NOT EXISTS idx_portal_requests_status ON MemberPortalRequests(status, created_at DESC);
