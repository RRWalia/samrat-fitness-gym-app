-- Samrat Fitness King — starter plan catalog for a FRESH database.
-- Prices are INTEGRAL PAISE (₹1 = 100). Edit names/prices to match the gym's
-- real rate card, then apply ONCE:
--   npx wrangler d1 execute DB --remote --file seed/plans.example.sql
-- (safe to re-run: inserts nothing when plans already exist)

INSERT INTO Plans (name, duration_months, base_price, discount, benefits, active)
SELECT name, duration_months, base_price, discount, benefits, 1 FROM (
  SELECT 'Monthly' AS name, 1 AS duration_months, 120000 AS base_price, 0 AS discount, 'Gym floor access' AS benefits
  UNION ALL SELECT 'Quarterly', 3, 260000, 10000, 'Gym floor access + diet chart'
  UNION ALL SELECT 'Half-Yearly', 6, 420000, 20000, 'Gym floor access + diet chart'
  UNION ALL SELECT 'Annual', 12, 680000, 30000, 'Gym floor access + diet chart + 1 PT session'
) WHERE NOT EXISTS (SELECT 1 FROM Plans LIMIT 1);
