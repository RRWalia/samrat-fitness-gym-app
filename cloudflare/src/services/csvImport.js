// Pure-JS CSV bulk import service for Cloudflare Workers + D1.
// Defaults consent to 0, prevents overlapping active memberships on update,
// and writes a Payments row on both create and update when planAmount > 0.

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

function normalizePhoneDigits(phone) {
  return String(phone || '').replace(/\D/g, '');
}

function isValidYmd(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(str || ''))) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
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

export async function buildImportPreview(env, csvText, duplicateMode = 'update') {
  if (!csvText || typeof csvText !== 'string') {
    throw new Error('CSV content is required.');
  }
  if (csvText.length > MAX_CSV_BYTES) {
    throw new Error(`CSV file exceeds ${MAX_CSV_BYTES / (1024 * 1024)} MB limit.`);
  }
  const matrix = parseCsv(csvText);
  if (matrix.length < 2) {
    throw new Error('CSV must contain a header row and at least one data row.');
  }
  const headers = matrix[0].map(resolveCanonicalHeader);
  if (!headers.includes('name') || !headers.includes('phone') || !headers.includes('plan')) {
    throw new Error('CSV header must include name, phone, and plan columns.');
  }
  const dataRows = matrix.slice(1);
  if (dataRows.length > MAX_CSV_ROWS) {
    throw new Error(`CSV exceeds maximum of ${MAX_CSV_ROWS} rows per import.`);
  }

  const [{ results: plans }, { results: members }] = await Promise.all([
    env.DB.prepare('SELECT * FROM Plans WHERE active = 1').all(),
    env.DB.prepare('SELECT id, phone FROM Members').all()
  ]);

  const planByName = new Map((plans || []).map((p) => [p.name.trim().toLowerCase(), p]));
  const memberByDigits = new Map((members || []).map((m) => [normalizePhoneDigits(m.phone), m.id]));
  const seenDigits = new Set();
  const today = gymToday(env);

  const summary = { total: dataRows.length, new: 0, update: 0, skip: 0, error: 0 };
  const rows = [];

  for (let i = 0; i < dataRows.length; i += 1) {
    const rawArr = dataRows[i];
    const obj = {};
    headers.forEach((key, idx) => {
      if (key) obj[key] = rawArr[idx] ?? '';
    });

    const issues = [];
    const name = String(obj.name || '').trim();
    const phone = String(obj.phone || '').trim();
    const digits = normalizePhoneDigits(phone);
    const email = obj.email ? String(obj.email).trim() : null;
    const planKey = String(obj.plan || '').trim().toLowerCase();
    const plan = planByName.get(planKey);
    const joinDate = obj.join_date ? String(obj.join_date).trim() : today;
    const statusRaw = String(obj.status || 'Active').trim();
    const status = ['Active', 'Paused', 'Expired', 'Cancelled', 'Blocked'].includes(statusRaw) ? statusRaw : 'Active';
    const membershipStatus = status === 'Paused' ? 'Frozen' : (status === 'Active' ? 'Active' : status);
    const consent = parseConsent(obj.consent);

    if (!name) issues.push('Missing member name');
    if (digits.length < 6) issues.push('Invalid phone number');
    if (digits && seenDigits.has(digits)) issues.push('Duplicate phone within CSV');
    if (!plan) issues.push(`Unknown plan "${obj.plan || ''}"`);
    if (!isValidYmd(joinDate)) issues.push(`Invalid join_date "${joinDate}"`);

    let expiryDate = obj.expiry_date ? String(obj.expiry_date).trim() : '';
    if (!expiryDate && plan && isValidYmd(joinDate)) {
      expiryDate = addMonthsYmd(joinDate, plan.duration_months);
    } else if (expiryDate && !isValidYmd(expiryDate)) {
      issues.push(`Invalid expiry_date "${expiryDate}"`);
    } else if (expiryDate && isValidYmd(joinDate) && expiryDate < joinDate) {
      issues.push('expiry_date cannot be before join_date');
    }

    if (digits) seenDigits.add(digits);
    const existingMemberId = memberByDigits.get(digits) || null;
    const planAmount = plan ? Math.max(0, plan.base_price - (plan.discount || 0)) : 0;

    let action = 'new';
    if (issues.length > 0) {
      action = 'error';
      summary.error += 1;
    } else if (existingMemberId) {
      if (duplicateMode === 'skip') {
        action = 'skip';
        summary.skip += 1;
      } else {
        action = 'update';
        summary.update += 1;
      }
    } else {
      summary.new += 1;
    }

    rows.push({
      rowNumber: i + 2,
      action,
      issues: issues.length > 0 ? issues.join('; ') : null,
      existingMemberId,
      name,
      phone,
      email,
      consent,
      joinDate,
      expiryDate,
      status,
      membershipStatus,
      planId: plan?.id || null,
      planName: plan?.name || obj.plan || '',
      planAmount
    });
  }

  return { summary, rows };
}

export async function commitImport(env, user, csvText, duplicateMode = 'update') {
  const preview = await buildImportPreview(env, csvText, duplicateMode);
  const importable = preview.rows.filter((r) => r.action === 'new' || r.action === 'update');
  if (importable.length === 0) {
    return { ok: false, summary: preview.summary, issues: preview.rows.filter((r) => r.issues).slice(0, 25) };
  }

  const nowSql = gymNowSql(env);
  const stamp = Date.now();
  const counts = { created: 0, updated: 0 };
  const affected = [];

  for (const row of importable) {
    if (row.action === 'new') {
      const mRes = await env.DB.prepare(`
        INSERT INTO Members (name, phone, email, consent, join_date, status, risk_state, assigned_trainer_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      `).bind(row.name, row.phone, row.email, row.consent, row.joinDate, row.status, row.status === 'Paused' ? 'Paused' : 'Normal', nowSql, nowSql).run();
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
        SET name = ?, email = COALESCE(?, email), consent = CASE WHEN ? = 1 THEN 1 ELSE consent END, status = ?,
            risk_state = CASE WHEN ? = 'Paused' THEN 'Paused' WHEN ? = 'Active' THEN 'Normal' ELSE risk_state END,
            updated_at = ?
        WHERE id = ?
      `).bind(row.name, row.email, row.consent, row.status, row.status, row.status, nowSql, row.existingMemberId).run();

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
    created: counts.created,
    updated: counts.updated,
    skipped: preview.summary.skip,
    failed: preview.summary.error
  });

  return {
    ok: true,
    summary: {
      created: counts.created,
      updated: counts.updated,
      skipped: preview.summary.skip,
      failed: preview.summary.error,
      total: preview.summary.total
    },
    affected
  };
}
