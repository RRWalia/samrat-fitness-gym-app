// Money is stored in the database as INTEGRAL PAISE (integer) so all
// arithmetic is exact; the API returns integral RUPEES, matching the Express
// controllers' shapes (the React components render `₹${amount}` directly).
//
// Note: the money columns keep their REAL column affinity (SQLite table
// rebuilds under enforced foreign keys are too risky for a live DB), but every
// stored value is an integer — exact in IEEE-754 far beyond any realistic
// paise total — and all arithmetic is integer arithmetic.

export function paiseToRupees(paise) {
  const n = Number(paise) || 0;
  return Math.round(n) / 100;
}

export function rupeesToPaise(rupees) {
  return Math.round((Number(rupees) || 0) * 100);
}
