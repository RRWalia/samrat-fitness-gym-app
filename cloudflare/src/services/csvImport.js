// Pure-JS CSV bulk import service for Cloudflare Workers + D1.
// Response shapes mirror backend/src/controllers/members.import.controller.js:
// per-row issue ARRAYS, summary {total,new,update,skip,error}, duplicateMode
// ('update' | 'skip-existing'), DD/MM/YYYY + YYYY-MM-DD date parsing, status
// aliases, and truncation reporting instead of a hard row-count error.

import { gymToday, gymNowSql, addMonthsYmd } from '../lib/date.js';
import { actorTypeForRole } from '../lib/roles.js';
import { logAudit } from '../lib/db.js';

export const MAX_CSV_ROWS = 500;
export const MAX_CSV_BYTES = 2 * 1024 * 1024;

const HEADER_ALIASES = {
  name: ['name', 'member_name', 'full_name', 'member'],
  phone: ['phone', 'mobile', 'phone_number', 'mobile_number', 'contact'],
  email: ['email', 'email_address', 'mail'],
  plan: ['plan', 'plan_name', 'membership_plan', 'package'],
  join_date: ['join_date', 'start_date', 'joined', 'registration_date'],
  expiry_date: ['expiry_date', 'end_date', 'valid_until', 'expires'],
  status: ['status', 'member_status', 'membership_status'],
  consent: ['consent', 'marketing_consent', 'whatsapp_consent']
};

const MEMBER_STATUSES = ['Active', 'Paused', 'Expired', 'Cancelled', 'Blocked'];
const STATUS_ALIASES = {
  active: 'Active',
  paid: 'Active',
  ongoing: 'Active',
  running: 'Active',
  paused: 'Paused',
  hold: 'Paused',
  'on hold': 'Paused',
  frozen: 'Paused',
  expired: 'Expired',
  lapsed: 'Expired',
  cancelled: 'Cancelled',
  canceled: 'Cancelled',
  blocked: 'Blocked',
  blacklisted: 'Blocked'
};

// Member status -> membership row status, mirroring the member status toggle rules.
const MEMBERSHIP_STATUS_FOR_MEMBER = {
  Active: 'Active',
  Paused: 'Frozen',
  Expired: 'Expired',
  Cancelled: 'Cancelled',
  Blocked: 'Active'
};

const ERROR_PREVIEW_LIMIT = 100;
const ROW_PREVIEW_LIMIT = 200;

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  const src = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && next === '\n') i += 1;
      row.push(cell.trim());
      if (row.some((v) => v.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some((v) => v.length > 0)) rows.push(row);
  return rows;
}

function resolveCanonicalHeader(raw) {
  const normalized = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  for (const [canonical, aliases] of Object.entries(HEADER_ALIASES)) {
    if (aliases.includes(normalized)) return canonical;
  }
  return null;
}

// Mirrors backend/src/auth/phone.js normalizePhone(): normalised +E.164-ish
// form, bare 10-digit Indian mobiles get the +91 prefix.
function normalizePhone(input) {
  const cleaned = String(input || '').replace(/[^0-9+]/g, '');
  if (!cleaned) return null;
  const hasPlus = cleaned.startsWith('+');
  const digits = cleaned.replace(/\+/g, '');
  if (!/^[0-9]+$/.test(digits) || digits.length < 7 || digits.length > 15) return null;
  if (!hasPlus) {
    if (digits.length === 10) return `+91${digits}`;
    if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  }
  return `+${digits}`;
}

function isValidYmd(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(str || ''))) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function formatYmd(date) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// Accepts DD/MM/YYYY (Indian sheets) and YYYY-MM-DD (exports), rejects
// impossible dates — mirrors members.import.controller.js parseImportDate().
function parseImportDate(value) {
  const text = String(value || '').trim();
  if (!text) return null;

  const isoMatch = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  const localMatch = text.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);

  let year;
  let month;
  let day;
  if (isoMatch) {
    [, year, month, day] = isoMatch;
  } else if (localMatch) {
    [, day, month, year] = localMatch;
    if (year.length === 2) year = `20${year}`;
  } else {
    return { error: 'Use DD/MM/YYYY or YYYY-MM-DD.' };
  }

  const parsed = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    parsed.getUTCFullYear() !== Number(year) ||
    parsed.getUTCMonth() !== Number(month) - 1 ||
    parsed.getUTCDate() !== Number(day)
  ) {
    return { error: 'Date does not exist on the calendar.' };
  }
  return { iso: formatYmd(parsed) };
}

function parseConsent(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const v = String(raw).trim().toLowerCase();
  return ['1', 'true', 'yes', 'y'].includes(v) ? 1 : 0;
}

export async function buildSampleTemplateCsv(env) {
  const { results: plans } = await env.DB.prepare('SELECT name FROM Plans WHERE active = 1 ORDER BY duration_months ASC').all();
  const samplePlan = plans?.[0]?.name || 'Monthly Gold';
  const today = gymToday(env);
  const expiry = addMonthsYmd(today, 1);
  return [
    'name,phone,email,plan,join_date,expiry_date,status,consent',
    `Aarav Patel,+91 98765 43210,aarav@example.com,${samplePlan},${today},${expiry},Active,0`
  ].join('\n');
}

function normalizePlanKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function inferPlanDuration(planName) {
  const text = String(planName || '').toLowerCase();
  const monthMatch = text.match(/(\d{1,2})\s*(?:mo|month)/);
  if (monthMatch) return Number(monthMatch[1]);
  if (/\bannual\b|\byearly\b|12\s*mo/.test(text)) return 12;
  if (/\bhalf[- ]?year\b|6\s*mo/.test(text)) return 6;
  if (/\bquarter|3\s*mo/.test(text)) return 3;
  if (/\bmonthly\b|1\s*mo/.test(text)) return 1;
  return null;
}

function resolvePlan(planName, plans) {
  const wanted = normalizePlanKey(planName);
  if (!wanted) return { plan: plans.find((entry) => entry.isShortest)?.plan || plans[0]?.plan || null, reason: null };

  const exact = plans.find((entry) => entry.key === wanted);
  if (exact) return { plan: exact.plan, reason: null };

  const byDuration = inferPlanDuration(planName);
  if (byDuration) {
    const candidates = plans.filter((entry) => entry.plan.duration_months === byDuration);
    if (candidates.length === 1) return { plan: candidates[0].plan, reason: `matched by ${byDuration}-month duration` };
    if (candidates.length > 1) {
      return { plan: null, reason: `${candidates.length} plans are ${byDuration} months long` };
    }
  }
  return { plan: null, reason: null };
}

export async function buildImportPreview(env, csvText, duplicateMode = 'update') {
  if (!csvText || typeof csvText !== 'string' || !csvText.trim()) {
    throw new Error('Attach the CSV content as a "csv" string.');
  }
  if (csvText.length > MAX_CSV_BYTES) {
    throw new Error(`CSV file exceeds ${MAX_CSV_BYTES / (1024 * 1024)} MB limit.`);
  }
  const matrix = parseCsv(csvText);
  if (matrix.length === 0) {
    throw new Error('The CSV file is empty.');
  }
  const headerCells = matrix[0];
  if (!headerCells.map(resolveCanonicalHeader).includes('name') || !headerCells.map(resolveCanonicalHeader).includes('phone')) {
    throw new Error('The CSV header must contain "name" and "phone" columns.');
  }
  const headers = headerCells.map(resolveCanonicalHeader);
  const totalDataRows = matrix.length - 1;
  if (totalDataRows < 1) {
    throw new Error('CSV must contain a header row and at least one data row.');
  }
  // Express reports truncation instead of failing the whole upload.
  const truncated = totalDataRows > MAX_CSV_ROWS;
  const dataRows = matrix.slice(1, MAX_CSV_ROWS + 1);

  const [{ results: plans }, { results: members }] = await Promise.all([
    env.DB.prepare('SELECT * FROM Plans WHERE active = 1 ORDER BY duration_months ASC, id ASC').all(),
    env.DB.prepare('SELECT id, phone, name FROM Members').all()
  ]);

  const shortest = (plans || []).reduce((best, plan) => (!best || plan.duration_months < best.duration_months ? plan : best), null);
  const planIndex = (plans || []).map((plan) => ({
    plan,
    key: normalizePlanKey(plan.name),
    isShortest: Boolean(shortest && plan.id === shortest.id)
  }));
  const availablePlanNames = (plans || []).map((p) => p.name);
  const membersByPhone = new Map();
  for (const row of members || []) {
    const key = normalizePhone(row.phone) || row.phone;
    if (!membersByPhone.has(key)) membersByPhone.set(key, row);
  }
  const seenPhones = new Set();
  const resolvedDuplicateMode = duplicateMode === 'skip-existing' ? 'skip-existing' : 'update';
  const today = gymToday(env);

  const summary = { total: dataRows.length, new: 0, update: 0, skip: 0, error: 0 };
  const rows = [];

  for (let i = 0; i < dataRows.length; i += 1) {
    const rawArr = dataRows[i];
    const record = { rowNumber: i + 2 };
    headers.forEach((key, idx) => {
      if (key) record[key] = String(rawArr[idx] ?? '').trim();
    });

    // Mirrors validateRecord() in members.import.controller.js
    const issues = [];
    const name = record.name;
    const rawPhone = record.phone;

    if (!name) issues.push('Name is missing.');

    const phone = normalizePhone(rawPhone);
    if (rawPhone && !phone) issues.push(`Phone "${rawPhone}" is not a valid 7–15 digit number.`);
    if (!rawPhone) issues.push('Phone is missing.');

    let email = record.email ? record.email : null;
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      issues.push(`Email "${email}" is not valid.`);
      email = null;
    }

    let status = 'Active';
    if (record.status) {
      const mapped = STATUS_ALIASES[normalizePlanKey(record.status)] || STATUS_ALIASES[String(record.status).trim().toLowerCase()];
      if (mapped) {
        status = mapped;
      } else {
        issues.push(`Status "${record.status}" is not recognised (use ${MEMBER_STATUSES.join(', ')}).`);
      }
    }

    let joinDate = today;
    if (record.join_date) {
      const parsed = parseImportDate(record.join_date);
      if (!parsed || parsed.error) issues.push(`Join date "${record.join_date}" is invalid. ${(parsed && parsed.error) || 'Use DD/MM/YYYY or YYYY-MM-DD.'}`);
      else joinDate = parsed.iso;
    }

    const planLookup = resolvePlan(record.plan, planIndex);
    let plan = planLookup.plan;
    if (!plan) {
      const detail = planLookup.reason ? ` (${planLookup.reason})` : '';
      issues.push(`Plan "${record.plan || '(blank)'}" was not found${detail}. Available plans: ${availablePlanNames.join(', ') || 'none active'}.`);
    }

    let expiryDate = null;
    if (record.expiry_date) {
      const parsed = parseImportDate(record.expiry_date);
      if (!parsed || parsed.error) issues.push(`Expiry date "${record.expiry_date}" is invalid. ${(parsed && parsed.error) || 'Use DD/MM/YYYY or YYYY-MM-DD.'}`);
      else expiryDate = parsed.iso;
    } else if (plan) {
      expiryDate = addMonthsYmd(joinDate, plan.duration_months);
    }

    if (expiryDate && joinDate && expiryDate < joinDate) {
      issues.push(`Expiry date ${expiryDate} is before the join date ${joinDate}.`);
    }

    const existing = phone ? membersByPhone.get(phone) || null : null;
    const duplicatedInFile = phone ? seenPhones.has(phone) : false;
    if (phone && !duplicatedInFile) seenPhones.add(phone);

    if (issues.length > 0) {
      summary.error += 1;
      rows.push({ rowNumber: record.rowNumber, name, phone: phone || rawPhone || null, action: 'error', issues });
      continue;
    }

    if (duplicatedInFile) {
      summary.skip += 1;
      rows.push({
        rowNumber: record.rowNumber,
        name,
        phone,
        action: 'skip',
        issues: [`Phone ${phone} appears more than once in this file. Only the first row was kept.`]
      });
      continue;
    }

    if (existing && resolvedDuplicateMode === 'skip-existing') {
      summary.skip += 1;
      rows.push({
        rowNumber: record.rowNumber,
        name: existing.name,
        phone,
        action: 'skip',
        issues: [`Phone ${phone} is already registered as "${existing.name}".`]
      });
      continue;
    }

    if (existing) summary.update += 1;
    else summary.new += 1;
    rows.push({
      rowNumber: record.rowNumber,
      name,
      phone,
      email,
      status,
      joinDate,
      expiryDate,
      planId: plan.id,
      planName: plan.name,
      planAmount: Math.max(0, plan.base_price - (plan.discount || 0)),
      membershipStatus: MEMBERSHIP_STATUS_FOR_MEMBER[status],
      existingMemberId: existing ? existing.id : null,
      action: existing ? 'update' : 'new',
      issues: []
    });
  }

  return {
    rows,
    summary,
    truncated,
    ignoredRows: Math.max(0, totalDataRows - dataRows.length),
    detectedColumns: [...new Set(headers.filter(Boolean))],
    availablePlanNames,
    duplicateMode: resolvedDuplicateMode
  };
}

// Mirrors summarizeRows() in members.import.controller.js.
function summarizeRows(rows) {
  return rows.map((row) => ({
    row: row.rowNumber,
    name: row.name || null,
    phone: row.phone || null,
    action: row.action,
    plan: row.planName || null,
    joinDate: row.joinDate || null,
    expiryDate: row.expiryDate || null,
    status: row.status || null,
    issues: row.issues && row.issues.length ? row.issues : undefined
  }));
}

function previewIssues(rows) {
  return summarizeRows(rows).filter((row) => row.issues).slice(0, ERROR_PREVIEW_LIMIT);
}

export { summarizeRows, previewIssues, ROW_PREVIEW_LIMIT, ERROR_PREVIEW_LIMIT };

export async function commitImport(env, user, csvText, duplicateMode = 'update') {
  const preview = await buildImportPreview(env, csvText, duplicateMode);
  const importable = preview.rows.filter((r) => r.action === 'new' || r.action === 'update');
  if (importable.length === 0) {
    return { ok: false, summary: preview.summary, issues: previewIssues(preview.rows) };
  }

  const nowSql = gymNowSql(env);
  const stamp = Date.now();
  const counts = { created: 0, updated: 0 };
  const affected = [];

  for (const row of importable) {
    if (row.action === 'new') {
      const mRes = await env.DB.prepare(`
        INSERT INTO Members (name, phone, email, consent, join_date, status, risk_state, assigned_trainer_id, created_at, updated_at)
        VALUES (?, ?, ?, 0, ?, ?, ?, NULL, ?, ?)
      `).bind(row.name, row.phone, row.email, row.joinDate, row.status, row.status === 'Paused' ? 'Paused' : 'Normal', nowSql, nowSql).run();
      const memberId = mRes.meta?.last_row_id;

      const msRes = await env.DB.prepare(`
        INSERT INTO Memberships (member_id, plan_id, start_date, expiry_date, status, renewal_source)
        VALUES (?, ?, ?, ?, ?, 'CSV_Import')
      `).bind(memberId, row.planId, row.joinDate, row.expiryDate, row.membershipStatus).run();

      await env.DB.batch([
        env.DB.prepare("INSERT INTO Streaks (member_id, rule_type, target, current_value, best_value, last_update) VALUES (?, 'Weekly', 4, 0, 0, ?)").bind(memberId, row.joinDate),
        env.DB.prepare("INSERT INTO Payments (member_id, order_id, provider_reference, amount, status, verified_time, created_at) VALUES (?, ?, ?, ?, 'Paid', ?, ?)")
          .bind(memberId, msRes.meta?.last_row_id, `IMP_${stamp}_${memberId}`, row.planAmount, nowSql, nowSql)
      ]);
      counts.created += 1;
      affected.push({ memberId, name: row.name, action: 'new' });
    } else {
      await env.DB.prepare(`
        UPDATE Members
        SET name = ?, email = COALESCE(?, email), status = ?,
            risk_state = CASE WHEN ? = 'Paused' THEN 'Paused' WHEN ? = 'Active' THEN 'Normal' ELSE risk_state END,
            updated_at = ?
        WHERE id = ?
      `).bind(row.name, row.email, row.status, row.status, row.status, nowSql, row.existingMemberId).run();

      // Prevent overlapping Active memberships when replacing with a new imported row
      if (row.membershipStatus === 'Active') {
        await env.DB.prepare("UPDATE Memberships SET status = 'Expired' WHERE member_id = ? AND status = 'Active'")
          .bind(row.existingMemberId).run();
      } else {
        await env.DB.prepare(`
          UPDATE Memberships SET status = ?
          WHERE member_id = ? AND id = (
            SELECT inner_ms.id FROM Memberships inner_ms WHERE inner_ms.member_id = ?
            ORDER BY (inner_ms.status = 'Active') DESC, inner_ms.expiry_date DESC, inner_ms.id DESC LIMIT 1
          )
        `).bind(row.membershipStatus, row.existingMemberId, row.existingMemberId).run();
      }

      const msRes = await env.DB.prepare(`
        INSERT INTO Memberships (member_id, plan_id, start_date, expiry_date, status, renewal_source)
        VALUES (?, ?, ?, ?, ?, 'CSV_Import')
      `).bind(row.existingMemberId, row.planId, row.joinDate, row.expiryDate, row.membershipStatus).run();

      if (row.planAmount > 0) {
        await env.DB.prepare("INSERT INTO Payments (member_id, order_id, provider_reference, amount, status, verified_time, created_at) VALUES (?, ?, ?, ?, 'Paid', ?, ?)")
          .bind(row.existingMemberId, msRes.meta?.last_row_id, `IMP_UPD_${stamp}_${row.existingMemberId}_${msRes.meta?.last_row_id}`, row.planAmount, nowSql, nowSql).run();
      }
      counts.updated += 1;
      affected.push({ memberId: row.existingMemberId, name: row.name, action: 'update' });
    }
  }

  await logAudit(env, user.id, actorTypeForRole(user.role), 'CSV Bulk Import', 'Members', affected[0].memberId, null, {
    file: 'csv-upload',
    created: counts.created,
    updated: counts.updated,
    skipped: preview.summary.skip,
    failed: preview.summary.error
  });

  return {
    ok: true,
    message: `${counts.created} member(s) created and ${counts.updated} updated.`,
    summary: {
      created: counts.created,
      updated: counts.updated,
      skipped: preview.summary.skip,
      failed: preview.summary.error,
      total: preview.summary.total
    },
    imported: affected,
    issues: previewIssues(preview.rows)
  };
}
