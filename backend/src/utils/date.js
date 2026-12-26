// Gym-local date/time helpers anchored to process.env.TIMEZONE (default: Asia/Kolkata).
// Prevents server UTC/local timezone differences from shifting check-in days,
// streak calculations, renewal windows, and expiry checks.

const DEFAULT_TIMEZONE = 'Asia/Kolkata';

function getGymTimeZone() {
  return process.env.TIMEZONE || DEFAULT_TIMEZONE;
}

function getDateParts(date = new Date(), timeZone = getGymTimeZone()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return parts;
}

function gymToday(date = new Date(), timeZone = getGymTimeZone()) {
  const p = getDateParts(date, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

function gymNowSql(date = new Date(), timeZone = getGymTimeZone()) {
  const p = getDateParts(date, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

function gymTimeDisplay(date = new Date(), timeZone = getGymTimeZone()) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

function addDaysYmd(ymd, days) {
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function addMonthsYmd(ymd, months) {
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, d));
  return dt.toISOString().slice(0, 10);
}

function diffDaysYmd(laterYmd, earlierYmd) {
  const [y1, m1, d1] = String(laterYmd).slice(0, 10).split('-').map(Number);
  const [y2, m2, d2] = String(earlierYmd).slice(0, 10).split('-').map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((t1 - t2) / (1000 * 60 * 60 * 24));
}

function isoWeekKey(ymd) {
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((dt - yearStart) / 86400000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

module.exports = {
  getGymTimeZone,
  gymToday,
  gymNowSql,
  gymTimeDisplay,
  addDaysYmd,
  addMonthsYmd,
  diffDaysYmd,
  isoWeekKey
};
