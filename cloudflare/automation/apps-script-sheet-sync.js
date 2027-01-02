/**
 * Samrat Fitness King — Google Sheets sync + daily report (FREE, no n8n).
 *
 * HOW TO SET UP (one time, ~3 minutes):
 * 1. Open (or create) your Google Sheet, e.g. "Samrat Fitness — Members".
 * 2. Extensions → Apps Script. Delete the sample code, paste this file in.
 * 3. Set the three CONFIG values below (WORKER_URL, HOOK_SECRET, OWNER_EMAIL).
 *    Get the secret from the Worker: `npx wrangler secret put AUTOMATION_HOOK_SECRET`
 *    (run this in cloudflare/ and use the SAME value here).
 * 4. Run syncNewMembers once → approve the OAuth permission prompts
 *    (UrlFetchApp connects to your Worker, MailApp sends from your Gmail).
 * 5. Clock icon (Triggers) → Add Trigger:
 *      • function: syncNewMembers     → time-driven, every 15 minutes
 *      • function: sendDailyReport    → time-driven, day timer, 7–8 am
 * Done. New members appear in the "Members" tab automatically, and your
 * Gmail gets the daily closing report every morning. Everything runs on
 * Google's free quota (Sheets/Scripts free, ~100 free emails/day).
 */

const CONFIG = {
  WORKER_URL: 'https://samrat-fitness-gym-app.randeepr-walia.workers.dev', // your Workers URL, no trailing slash
  HOOK_SECRET: 'PASTE-YOUR-AUTOMATION-HOOK-SECRET-HERE',
  OWNER_EMAIL: 'your-gmail@gmail.com', // daily report inbox
  MEMBER_SHEET: 'Members',             // tab created automatically
  REPORT_SHEET: 'Daily Reports'        // tab created automatically
};

function hookGet(path, params) {
  const query = params ? '?' + Object.entries(params).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&') : '';
  const res = UrlFetchApp.fetch(CONFIG.WORKER_URL + path + query, {
    headers: { 'X-Hook-Secret': CONFIG.HOOK_SECRET },
    muteHttpExceptions: true
  });
  const body = JSON.parse(res.getContentText());
  if (!body.success) throw new Error(path + ' failed: ' + (body.error || res.getResponseCode()));
  return body;
}

function getOrCreateSheet(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  return sheet;
}

// Trigger: every 15 minutes. Appends only NEW members (created_at after the
// last successful run) to the "Members" tab.
function syncNewMembers() {
  const props = PropertiesService.getScriptProperties();
  const lastRun = props.getProperty('lastSyncAt') || '';
  const data = hookGet('/api/hooks/new-members', lastRun ? { since: lastRun } : null);

  if (data.count > 0) {
    const sheet = getOrCreateSheet(CONFIG.MEMBER_SHEET);
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(['Member ID', 'Name', 'Phone', 'Email', 'Plan', 'Join Date', 'Expiry Date', 'Membership Status', 'Registered At']);
      sheet.getRange(1, 1, 1, 9).setFontWeight('bold');
    }
    for (const m of data.members) {
      sheet.appendRow([m.id, m.name, m.phone, m.email || '', m.plan_name || '', m.join_date, m.expiry_date || '', m.membership_status || '', m.created_at]);
    }
  }
  props.setProperty('lastSyncAt', new Date().toISOString().replace('T', ' ').slice(0, 19));
}

// Trigger: day timer (7–8 am). Emails the daily closing report from your Gmail
// and keeps a copy in the "Daily Reports" tab.
function sendDailyReport() {
  const r = hookGet('/api/hooks/daily-report');
  const expiring = r.expiringThisWeek || [];
  const pending = r.pendingPayments || [];

  let html = '<p>Active members: <b>' + r.activeMembers + '</b> · Check-ins today: <b>' + r.todayCheckins + '</b> · New members: <b>' + r.newMembersToday + '</b></p>'
    + '<p>Renewals collected: <b>₹' + r.renewalsCollectedRupees + '</b> · Add-ons: <b>₹' + r.addonSoldRupees + '</b> · Follow-ups done: <b>' + r.followUpsDone + '</b> · New no-show cases: <b>' + r.newNoShow + '</b></p>';

  if (expiring.length > 0) {
    html += '<p><b>Expiring this week:</b></p><ul>' + expiring.map(function (e) {
      return '<li>' + e.name + ' (' + e.phone + ') — ' + e.plan_name + ', expires ' + e.expiry_date + '</li>';
    }).join('') + '</ul>';
  }
  if (pending.length > 0) {
    html += '<p><b>Pending payments (self-registered, collect at counter):</b></p><ul>' + pending.map(function (p) {
      return '<li>' + p.name + ' (' + p.phone + ') — ₹' + p.amount_rupees + ' due</li>';
    }).join('') + '</ul>';
  }

  MailApp.sendEmail({
    to: CONFIG.OWNER_EMAIL,
    subject: 'Samrat Fitness — Daily Report ' + r.date,
    htmlBody: html
  });

  const sheet = getOrCreateSheet(CONFIG.REPORT_SHEET);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(['Date', 'Active Members', 'Check-ins', 'New Members', 'Renewals ₹', 'Add-ons ₹', 'Follow-ups Done', 'New No-Show Cases']);
    sheet.getRange(1, 1, 1, 8).setFontWeight('bold');
  }
  sheet.appendRow([r.date, r.activeMembers, r.todayCheckins, r.newMembersToday, r.renewalsCollectedRupees, r.addonSoldRupees, r.followUpsDone, r.newNoShow]);
}
