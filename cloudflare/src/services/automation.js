import { gymToday, gymNowSql, addDaysYmd, addMonthsYmd, diffDaysYmd } from '../lib/date.js';
import { actorTypeForRole } from '../lib/roles.js';
import { logAudit } from '../lib/db.js';
import { paiseToRupees } from '../lib/money.js';
import { getSettings } from './checkin.js';

export async function runDailyNoShowScan(env) {
  const settings = await getSettings(env);
  const thresholdDays = settings.no_show_threshold || 10;
  const todayYmd = gymToday(env);
  const nowSql = gymNowSql(env);
  const tomorrowYmd = addDaysYmd(todayYmd, 1);

  const { results: activeMembers } = await env.DB.prepare(`
    SELECT m.id, m.name, m.phone, m.email, m.join_date, m.risk_state, ms.expiry_date
    FROM Members m
    JOIN Memberships ms ON m.id = ms.member_id
    WHERE m.status = 'Active' AND ms.status = 'Active' AND ms.expiry_date >= ?
  `).bind(todayYmd).all();

  let newCasesCount = 0;
  const detectedCases = [];

  for (const member of activeMembers || []) {
    const lastAtt = await env.DB.prepare(
      'SELECT check_in_time FROM Attendance WHERE member_id = ? ORDER BY check_in_time DESC LIMIT 1'
    ).bind(member.id).first();

    const refDate = lastAtt?.check_in_time ? String(lastAtt.check_in_time).slice(0, 10) : String(member.join_date).slice(0, 10);
    const daysAbsent = Math.max(0, diffDaysYmd(todayYmd, refDate));
    if (daysAbsent < thresholdDays) continue;

    const existingCase = await env.DB.prepare(`
      SELECT id FROM NoShowCases
      WHERE member_id = ? AND status IN ('Open', 'Contacted', 'Follow-up due')
      ORDER BY id DESC LIMIT 1
    `).bind(member.id).first();

    const riskLabel = `Risk-${daysAbsent}`;
    if (!existingCase) {
      const res = await env.DB.prepare(`
        INSERT INTO NoShowCases (member_id, threshold_date, risk_days, owner_id, status, next_action_date, created_at, updated_at)
        VALUES (?, ?, ?, 1, 'Open', ?, ?, ?)
      `).bind(member.id, todayYmd, daysAbsent, tomorrowYmd, nowSql, nowSql).run();

      const msg = `Hi ${member.name}, your last gym check-in was ${daysAbsent} days ago. Everything okay? If you need help with timing, pause, or trainer support, reply here to connect with Samrat Fitness.`;
      await env.DB.batch([
        env.DB.prepare('UPDATE Members SET risk_state = ?, updated_at = ? WHERE id = ?').bind(riskLabel, nowSql, member.id),
        env.DB.prepare(`
          INSERT INTO Notifications (member_id, template, channel, message_content, scheduled_time, delivery_status, created_at)
          VALUES (?, 'No-show Care Message', 'WhatsApp', ?, ?, 'Scheduled', ?)
        `).bind(member.id, msg, nowSql, nowSql)
      ]);

      await logAudit(env, 1, 'System', 'Open No-Show Case', 'NoShowCases', res.meta?.last_row_id || 0, null, {
        memberId: member.id,
        memberName: member.name,
        daysAbsent
      });

      newCasesCount += 1;
      detectedCases.push({
        caseId: res.meta?.last_row_id,
        memberId: member.id,
        name: member.name,
        daysAbsent,
        status: 'Open'
      });
    } else {
      await env.DB.batch([
        env.DB.prepare('UPDATE NoShowCases SET risk_days = ?, updated_at = ? WHERE id = ?').bind(daysAbsent, nowSql, existingCase.id),
        env.DB.prepare('UPDATE Members SET risk_state = ?, updated_at = ? WHERE id = ?').bind(riskLabel, nowSql, member.id)
      ]);
    }
  }

  return {
    success: true,
    scannedMembers: (activeMembers || []).length,
    thresholdDays,
    newCasesCount,
    detectedCases
  };
}

export async function runRenewalScan(env) {
  const settings = await getSettings(env);
  let reminderDays = [14, 7, 3, 0];
  try {
    const parsed = JSON.parse(settings.renewal_reminder_days);
    if (Array.isArray(parsed)) reminderDays = parsed.map(Number).filter(Number.isFinite);
  } catch {}

  const todayYmd = gymToday(env);
  const nowSql = gymNowSql(env);

  const { results: upcoming } = await env.DB.prepare(`
    SELECT ms.id as membership_id, ms.member_id, ms.expiry_date, ms.status,
           m.name, m.phone, m.email,
           p.id as plan_id, p.name as plan_name, p.base_price, p.discount
    FROM Memberships ms
    JOIN Members m ON ms.member_id = m.id
    JOIN Plans p ON ms.plan_id = p.id
    WHERE ms.status = 'Active' AND m.status = 'Active' AND ms.expiry_date >= ?
  `).bind(todayYmd).all();

  const remindersSent = [];
  for (const item of upcoming || []) {
    const daysUntilExpiry = diffDaysYmd(item.expiry_date, todayYmd);
    if (!reminderDays.includes(daysUntilExpiry)) continue;

    const existingToday = await env.DB.prepare(`
      SELECT id FROM Notifications
      WHERE member_id = ? AND template = 'Renewal Reminder' AND substr(created_at, 1, 10) = ?
    `).bind(item.member_id, todayYmd).first();
    if (existingToday) continue;

    const finalAmount = Math.max(0, item.base_price - (item.discount || 0)); // paise
    const msg = `Hi ${item.name}, your ${item.plan_name} membership expires in ${daysUntilExpiry} days (${item.expiry_date}). Renew today for ₹${paiseToRupees(finalAmount)} with your loyalty discount!`;
    await env.DB.prepare(`
      INSERT INTO Notifications (member_id, template, channel, message_content, scheduled_time, delivery_status, created_at)
      VALUES (?, 'Renewal Reminder', 'WhatsApp', ?, ?, 'Scheduled', ?)
    `).bind(item.member_id, msg, nowSql, nowSql).run();

    remindersSent.push({
      memberId: item.member_id,
      name: item.name,
      plan: item.plan_name,
      expiryDate: item.expiry_date,
      daysUntilExpiry,
      deliveryStatus: 'Scheduled'
    });

    await logAudit(env, 1, 'System', 'Schedule Renewal Reminder', 'Memberships', item.membership_id, null, {
      memberId: item.member_id,
      daysUntilExpiry,
      amount: paiseToRupees(finalAmount)
    });
  }

  return {
    success: true,
    scannedCount: (upcoming || []).length,
    remindersSentCount: remindersSent.length,
    remindersSent
  };
}

export async function processPaymentVerification(env, { memberId, orderType, orderId, planId, addonId, amount, providerReference, staffId, staffRole }) {
  const existing = await env.DB.prepare('SELECT * FROM Payments WHERE provider_reference = ?').bind(providerReference).first();
  if (existing && existing.status === 'Paid') {
    return { alreadyProcessed: true, payment: existing, message: 'Payment already processed with this reference.' };
  }

  const todayYmd = gymToday(env);
  const nowSql = gymNowSql(env);

  const payRes = await env.DB.prepare(`
    INSERT INTO Payments (member_id, order_id, provider_reference, amount, status, verified_time, created_at)
    VALUES (?, ?, ?, ?, 'Paid', ?, ?)
  `).bind(memberId, orderId || null, providerReference, amount, nowSql, nowSql).run();
  const paymentId = payRes.meta?.last_row_id;

  let fulfillment = {};
  if (orderType === 'RENEWAL' || planId) {
    const plan = await env.DB.prepare('SELECT * FROM Plans WHERE id = ?').bind(planId).first();
    if (!plan) throw new Error('Selected plan not found.');

    const currentMs = await env.DB.prepare('SELECT * FROM Memberships WHERE member_id = ? ORDER BY id DESC LIMIT 1').bind(memberId).first();
    const newStartDate = currentMs && currentMs.status === 'Active' && String(currentMs.expiry_date).slice(0, 10) > todayYmd
      ? String(currentMs.expiry_date).slice(0, 10)
      : todayYmd;
    const newExpiryDate = addMonthsYmd(newStartDate, plan.duration_months);

    // Express wraps the fulfilment writes in db.transaction(); the D1
    // equivalent is db.batch() (atomic). The new membership is created and the
    // previous Active membership(s) are expired in one atomic batch so the
    // member never carries two Active rows (same rule the CSV import applies;
    // Express instead leaves the old row Active and stacks the new start date).
    const msRes = await env.DB.batch([
      env.DB.prepare("UPDATE Memberships SET status = 'Expired' WHERE member_id = ? AND status = 'Active'").bind(memberId),
      env.DB.prepare(`
        INSERT INTO Memberships (member_id, plan_id, start_date, expiry_date, status, renewal_source)
        VALUES (?, ?, ?, ?, 'Active', 'Online_Renewal')
      `).bind(memberId, plan.id, newStartDate, newExpiryDate)
    ]);
    const membershipId = msRes[1].meta?.last_row_id;

    const msg = `✅ ₹${paiseToRupees(amount)} payment received for ${plan.name}. Your membership is now active until ${newExpiryDate}. Receipt: /api/receipts/renewal/${paymentId}`;
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO RenewalOrders (membership_id, selected_plan_id, amount, discount, payment_id, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'Paid', ?)
      `).bind(membershipId, plan.id, amount, plan.discount || 0, paymentId, nowSql),
      env.DB.prepare(`UPDATE Members SET status = 'Active', risk_state = 'Normal', updated_at = ? WHERE id = ?`).bind(nowSql, memberId),
      env.DB.prepare(`
        INSERT INTO Notifications (member_id, template, channel, message_content, scheduled_time, delivery_status, created_at)
        VALUES (?, 'Payment Success', 'WhatsApp', ?, ?, 'Scheduled', ?)
      `).bind(memberId, msg, nowSql, nowSql)
    ]);

    await logAudit(env, staffId || null, staffId ? actorTypeForRole(staffRole) : 'System', 'Membership Renewal Payment', 'Memberships', membershipId, null, {
      memberId, planName: plan.name, amount: paiseToRupees(amount), newExpiryDate, paymentRef: providerReference
    });

    fulfillment = {
      type: 'RENEWAL',
      planName: plan.name,
      startDate: newStartDate,
      newExpiryDate,
      receiptNumber: `REC-REN-${paymentId}-${Date.now().toString().slice(-4)}`
    };
  } else if (orderType === 'ADDON' || addonId) {
    const addon = await env.DB.prepare('SELECT * FROM AddOns WHERE id = ?').bind(addonId).first();
    if (!addon) throw new Error('Add-on item not found.');

    if (addon.type === 'Product' && addon.stock > 0) {
      await env.DB.prepare('UPDATE AddOns SET stock = stock - 1 WHERE id = ?').bind(addon.id).run();
    }

    const maxUsage = addon.capacity || 1;
    const orderRes = await env.DB.prepare(`
      INSERT INTO AddOnOrders (member_id, addon_id, trainer_product_id, quantity, amount, usage, max_usage, status, created_at)
      VALUES (?, ?, ?, 1, ?, 0, ?, 'Active', ?)
    `).bind(memberId, addon.id, addon.trainer_id, amount, maxUsage, nowSql).run();
    const newOrderId = orderRes.meta?.last_row_id;

    const msg = `✅ ₹${paiseToRupees(amount)} payment received for ${addon.title}. You have access to ${maxUsage > 1 ? maxUsage + ' sessions' : 'your add-on package'}.`;
    await env.DB.batch([
      env.DB.prepare('UPDATE Payments SET order_id = ? WHERE id = ?').bind(newOrderId, paymentId),
      env.DB.prepare(`
        INSERT INTO Notifications (member_id, template, channel, message_content, scheduled_time, delivery_status, created_at)
        VALUES (?, 'Add-on Purchase Success', 'WhatsApp', ?, ?, 'Scheduled', ?)
      `).bind(memberId, msg, nowSql, nowSql)
    ]);

    await logAudit(env, staffId || null, staffId ? actorTypeForRole(staffRole) : 'System', 'Add-on Purchase Payment', 'AddOnOrders', newOrderId, null, {
      memberId, addonTitle: addon.title, amount: paiseToRupees(amount), paymentRef: providerReference
    });

    fulfillment = {
      type: 'ADDON',
      addonTitle: addon.title,
      addonType: addon.type,
      capacity: maxUsage,
      orderId: newOrderId,
      receiptNumber: `REC-ADD-${paymentId}-${Date.now().toString().slice(-4)}`
    };
  }

  return { paymentId, memberId, amount, providerReference, status: 'Paid', fulfillment };
}
