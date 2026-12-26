import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { QR_WINDOW_MS, sha256Hex, signJwt, verifyJwt, qrTokenForWindow, isCurrentQrToken, portalTokenFor, verifyPortalToken } from '../src/lib/crypto.js';
import { gymToday, addDaysYmd, addMonthsYmd, diffDaysYmd, isoWeekKey } from '../src/lib/date.js';
import { nextStreakValue } from '../src/services/checkin.js';
import { parseCsv } from '../src/services/csvImport.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

test('Web Crypto JWT sign, verify, tamper rejection, and expiry', async () => {
  const secret = 'test-secret-with-at-least-thirty-two-chars';
  const token = await signJwt({ sub: 1, role: 'owner', jti: 'abc', exp: Math.floor(Date.now() / 1000) + 60 }, secret);
  const payload = await verifyJwt(token, secret);
  assert.equal(payload.sub, 1);
  assert.equal(payload.role, 'owner');

  assert.equal(await verifyJwt(token, 'wrong-secret'), null);
  assert.equal(await verifyJwt(`${token}tampered`, secret), null);

  const expired = await signJwt({ sub: 1, exp: Math.floor(Date.now() / 1000) - 10 }, secret);
  assert.equal(await verifyJwt(expired, secret), null);

  const digest = await sha256Hex('hello');
  assert.equal(digest.length, 64);
});

test('HMAC-SHA256 rotating QR token verification', async () => {
  const env = { QR_TOKEN_SECRET: 'qr-secret-for-samrat-fitness-kiosk' };
  const nowMs = Date.now();
  const currentWindow = Math.floor(nowMs / QR_WINDOW_MS);
  const currentToken = await qrTokenForWindow(env, currentWindow);
  const previousToken = await qrTokenForWindow(env, currentWindow - 1);
  const oldToken = await qrTokenForWindow(env, currentWindow - 2);

  assert.ok(currentToken.startsWith('SFK_'));
  assert.equal(await isCurrentQrToken(env, currentToken, nowMs), true);
  assert.equal(await isCurrentQrToken(env, previousToken, nowMs), true);
  assert.equal(await isCurrentQrToken(env, oldToken, nowMs), false);
  assert.equal(await isCurrentQrToken(env, 'SFK_forgedtoken000000000000', nowMs), false);
  assert.equal(await isCurrentQrToken({ QR_TOKEN_SECRET: 'other-secret' }, currentToken, nowMs), false);
});

test('Asia/Kolkata timezone date helpers and streak rules', () => {
  const env = { TIMEZONE: 'Asia/Kolkata' };
  // 2026-12-25T20:00:00Z is 2026-12-26 01:30 IST
  assert.equal(gymToday(env, new Date('2026-12-25T20:00:00Z')), '2026-12-26');
  assert.equal(addDaysYmd('2026-12-26', 10), '2027-01-05');
  assert.equal(addMonthsYmd('2026-01-15', 3), '2026-04-15');
  assert.equal(diffDaysYmd('2026-12-26', '2026-12-16'), 10);
  assert.equal(isoWeekKey('2026-12-26'), isoWeekKey('2026-12-27'));

  // Visit rule increments every check-in
  assert.equal(nextStreakValue({ current_value: 3, last_update: '2026-12-26' }, '2026-12-26', 'Visit'), 4);
  // Calendar rule counts consecutive days, keeps same day, resets after gap
  assert.equal(nextStreakValue({ current_value: 3, last_update: '2026-12-26' }, '2026-12-26', 'Calendar'), 3);
  assert.equal(nextStreakValue({ current_value: 3, last_update: '2026-12-25' }, '2026-12-26', 'Calendar'), 4);
  assert.equal(nextStreakValue({ current_value: 3, last_update: '2026-12-20' }, '2026-12-26', 'Calendar'), 1);
  // Weekly rule keeps same week, increments next week, resets after >14 days
  assert.equal(nextStreakValue({ current_value: 2, last_update: '2026-12-22' }, '2026-12-26', 'Weekly'), 2);
  assert.equal(nextStreakValue({ current_value: 2, last_update: '2026-12-18' }, '2026-12-26', 'Weekly'), 3);
  assert.equal(nextStreakValue({ current_value: 2, last_update: '2026-12-01' }, '2026-12-26', 'Weekly'), 1);
});

test('D1 initial schema SQL executes cleanly and defaults consent to 0', () => {
  const Database = require('../../backend/node_modules/better-sqlite3');
  const sqlPath = path.join(__dirname, '../migrations/0001_initial_schema.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  const db = new Database(':memory:');
  db.exec(sql);

  const settings = db.prepare('SELECT timezone, no_show_threshold, streak_rule FROM Settings LIMIT 1').get();
  assert.equal(settings.timezone, 'Asia/Kolkata');
  assert.equal(settings.no_show_threshold, 10);
  assert.equal(settings.streak_rule, 'Weekly');

  db.prepare("INSERT INTO Members (name, phone, join_date) VALUES ('Test', '+919999999999', '2026-12-26')").run();
  const member = db.prepare("SELECT consent FROM Members WHERE phone = '+919999999999'").get();
  assert.equal(member.consent, 0);
  db.close();
});

test('CSV parser handles BOM, CRLF, and quoted fields with commas', () => {
  const input = '\uFEFFname,phone,plan\r\n"Patel, Aarav",+91 98765 43210,"Monthly Gold"\r\n\r\n';
  const rows = parseCsv(input);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], ['name', 'phone', 'plan']);
  assert.deepEqual(rows[1], ['Patel, Aarav', '+91 98765 43210', 'Monthly Gold']);
});

test('Member portal magic-link tokens sign, verify, and reject tampering/expiry', async () => {
  const env = { MEMBER_PORTAL_SECRET: 'portal-secret-for-samrat-fitness-members' };
  const token = await portalTokenFor(env, 42, 30);
  assert.ok(token.startsWith('SFKMP_'));

  const payload = await verifyPortalToken(env, token);
  assert.equal(payload.mid, 42);
  assert.ok(payload.exp > Math.floor(Date.now() / 1000));

  assert.equal(await verifyPortalToken({ MEMBER_PORTAL_SECRET: 'other-secret' }, token), null);
  assert.equal(await verifyPortalToken(env, `${token}x`), null);
  assert.equal(await verifyPortalToken(env, token.replace('SFKMP_', 'SFKMP_!')), null);
  assert.equal(await verifyPortalToken(env, 'SFKMP_garbage.nosig'), null);

  const expired = await portalTokenFor({ MEMBER_PORTAL_SECRET: env.MEMBER_PORTAL_SECRET }, 7, -1);
  assert.equal(await verifyPortalToken(env, expired), null);
});
