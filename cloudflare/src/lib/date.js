// Gym-local date/time helpers for Cloudflare Workers (V8 runtime).
// Default timezone: Asia/Kolkata (override via env.TIMEZONE).

const DEFAULT_TIMEZONE = 'Asia/Kolkata';

export function getGymTimeZone(env) {
  return env?.TIMEZONE || DEFAULT_TIMEZONE;
}

function getDateParts(date = new Date(), timeZone = DEFAULT_TIMEZONE) {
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

export function gymToday(env, date = new Date()) {
  const p = getDateParts(date, getGymTimeZone(env));
  return `${p.year}-${p.month}-${p.day}`;
}

export function gymNowSql(env, date = new Date()) {
  const p = getDateParts(date, getGymTimeZone(env));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

export function gymTimeDisplay(env, date = new Date()) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: getGymTimeZone(env),
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

export function addDaysYmd(ymd, days) {
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function addMonthsYmd(ymd, months) {
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + months, d)).toISOString().slice(0, 10);
}

export function diffDaysYmd(laterYmd, earlierYmd) {
  const [y1, m1, d1] = String(laterYmd).slice(0, 10).split('-').map(Number);
  const [y2, m2, d2] = String(earlierYmd).slice(0, 10).split('-').map(Number);
  return Math.round((Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2)) / 86400000);
}

export function isoWeekKey(ymd) {
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((dt - yearStart) / 86400000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}
