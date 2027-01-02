-- Samrat Fitness King — walk-in visits (free trials + paid day passes).
-- Mirrors Fitness360's FreeTrialVisit: FREE_TRIAL is free with a lifetime cap
-- of 2 per phone; DAY_PASS is a flexible amount collected at the counter.
-- Money follows the integral-paise convention (₹1 = 100).

CREATE TABLE IF NOT EXISTS WalkInVisits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT CHECK(kind IN ('FREE_TRIAL', 'DAY_PASS')) NOT NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  visit_date TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  notes TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (created_by) REFERENCES Users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_walkin_visits_phone ON WalkInVisits(phone);
CREATE INDEX IF NOT EXISTS idx_walkin_visits_visit_date ON WalkInVisits(visit_date);
CREATE INDEX IF NOT EXISTS idx_walkin_visits_kind_date ON WalkInVisits(kind, visit_date);
