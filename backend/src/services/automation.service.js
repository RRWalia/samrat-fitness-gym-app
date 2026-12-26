const { db, logAudit } = require('../config/database');
const { actorTypeForRole } = require('../auth/roles');
const { gymToday, gymNowSql, addDaysYmd, addMonthsYmd, diffDaysYmd } = require('../utils/date');

class AutomationService {
  /**
   * 1. Daily No-Show Detection Engine
   * Finds members who have been absent for >= no_show_threshold days (default: 10 days)
   */
  static runDailyNoShowScan() {
    const settings = db.prepare('SELECT * FROM Settings ORDER BY id DESC LIMIT 1').get() || { no_show_threshold: 10 };
    const thresholdDays = settings.no_show_threshold || 10;
    const todayYmd = gymToday();
    const nowSql = gymNowSql();
    const tomorrowYmd = addDaysYmd(todayYmd, 1);

    // Fetch active members whose active membership has not expired
    const activeMembers = db.prepare(`
      SELECT m.id, m.name, m.phone, m.email, m.risk_state, ms.expiry_date, ms.status as membership_status
      FROM Members m
      JOIN Memberships ms ON m.id = ms.member_id
      WHERE m.status = 'Active' AND ms.status = 'Active' AND ms.expiry_date >= ?
    `).all(todayYmd);

    let newCasesCount = 0;
    const detectedCases = [];

    const getLatestAttendance = db.prepare(`
      SELECT check_in_time FROM Attendance 
      WHERE member_id = ? 
      ORDER BY check_in_time DESC 
      LIMIT 1
    `);

    const checkExistingCase = db.prepare(`
      SELECT id, status FROM NoShowCases 
      WHERE member_id = ? AND status IN ('Open', 'Contacted', 'Follow-up due')
      ORDER BY id DESC LIMIT 1
    `);

    const createCase = db.prepare(`
      INSERT INTO NoShowCases (member_id, threshold_date, risk_days, owner_id, status, next_action_date)
      VALUES (?, ?, ?, 1, 'Open', ?)
    `);

    const updateMemberRisk = db.prepare(`
      UPDATE Members 
      SET risk_state = ?, updated_at = ?
      WHERE id = ?
    `);

    const createNotification = db.prepare(`
      INSERT INTO Notifications (member_id, template, channel, message_content, scheduled_time, delivery_status)
      VALUES (?, 'No-show Care Message', 'WhatsApp', ?, ?, 'Scheduled')
    `);

    for (const member of activeMembers) {
      const lastAtt = getLatestAttendance.get(member.id);
      let daysAbsent = 0;

      if (lastAtt && lastAtt.check_in_time) {
        daysAbsent = Math.max(0, diffDaysYmd(todayYmd, String(lastAtt.check_in_time).slice(0, 10)));
      } else {
        // If no check-in recorded yet, calculate from join_date
        const joinMember = db.prepare('SELECT join_date FROM Members WHERE id = ?').get(member.id);
        daysAbsent = Math.max(0, diffDaysYmd(todayYmd, String(joinMember.join_date).slice(0, 10)));
      }

      if (daysAbsent >= thresholdDays) {
        const existingCase = checkExistingCase.get(member.id);
        const riskLabel = `Risk-${daysAbsent}`;

        if (!existingCase) {
          const res = createCase.run(member.id, todayYmd, daysAbsent, tomorrowYmd);
          updateMemberRisk.run(riskLabel, nowSql, member.id);

          // Queue No-Show Care notification
          const msg = `Hi ${member.name}, your last gym check-in was ${daysAbsent} days ago. Everything okay? If you need help with timing, pause, or trainer support, reply here to connect with Samrat Fitness.`;
          createNotification.run(member.id, msg, nowSql);

          logAudit(1, 'System', 'Open No-Show Case', 'NoShowCases', res.lastInsertRowid, null, {
            memberId: member.id,
            memberName: member.name,
            daysAbsent
          });

          newCasesCount++;
          detectedCases.push({
            caseId: res.lastInsertRowid,
            memberId: member.id,
            name: member.name,
            daysAbsent,
            status: 'Open'
          });
        } else {
          // Update risk days and state
          db.prepare(`UPDATE NoShowCases SET risk_days = ?, updated_at = ? WHERE id = ?`).run(daysAbsent, nowSql, existingCase.id);
          updateMemberRisk.run(riskLabel, nowSql, member.id);
        }
      }
    }

    return {
      success: true,
      scannedMembers: activeMembers.length,
      thresholdDays,
      newCasesCount,
      detectedCases
    };
  }

  /**
   * 2. Renewal Scan Engine
   * Detects memberships expiring on configured reminder windows (default: 14d, 7d, 3d, 0d)
   */
  static runRenewalScan() {
    const settings = db.prepare('SELECT * FROM Settings ORDER BY id DESC LIMIT 1').get() || { renewal_reminder_days: '[14, 7, 3, 0]' };
    let reminderDays = [14, 7, 3, 0];
    try {
      const parsed = JSON.parse(settings.renewal_reminder_days);
      if (Array.isArray(parsed)) reminderDays = parsed.map(Number).filter(Number.isFinite);
    } catch (e) {}

    const todayYmd = gymToday();
    const nowSql = gymNowSql();

    const upcomingMemberships = db.prepare(`
      SELECT ms.id as membership_id, ms.member_id, ms.expiry_date, ms.status,
             m.name, m.phone, m.email,
             p.id as plan_id, p.name as plan_name, p.base_price, p.discount
      FROM Memberships ms
      JOIN Members m ON ms.member_id = m.id
      JOIN Plans p ON ms.plan_id = p.id
      WHERE ms.status = 'Active' AND m.status = 'Active' AND ms.expiry_date >= ?
    `).all(todayYmd);

    const remindersSent = [];

    const insertNotification = db.prepare(`
      INSERT INTO Notifications (member_id, template, channel, message_content, scheduled_time, delivery_status)
      VALUES (?, 'Renewal Reminder', 'WhatsApp', ?, ?, 'Scheduled')
    `);

    for (const item of upcomingMemberships) {
      const daysUntilExpiry = diffDaysYmd(item.expiry_date, todayYmd);

      if (reminderDays.includes(daysUntilExpiry)) {
        // Check if reminder was already queued today (gym-local date)
        const existingToday = db.prepare(`
          SELECT id FROM Notifications
          WHERE member_id = ? AND template = 'Renewal Reminder' AND substr(created_at, 1, 10) = ?
        `).get(item.member_id, todayYmd);

        if (!existingToday) {
          const finalAmount = Math.max(0, item.base_price - item.discount);
          const msg = `Hi ${item.name}, your ${item.plan_name} membership expires in ${daysUntilExpiry} days (${item.expiry_date}). Renew today for ₹${finalAmount} with your loyalty discount!`;
          insertNotification.run(item.member_id, msg, nowSql);

          remindersSent.push({
            memberId: item.member_id,
            name: item.name,
            plan: item.plan_name,
            expiryDate: item.expiry_date,
            daysUntilExpiry,
            deliveryStatus: 'Scheduled'
          });

          logAudit(1, 'System', 'Schedule Renewal Reminder', 'Memberships', item.membership_id, null, {
            memberId: item.member_id,
            daysUntilExpiry,
            amount: finalAmount
          });
        }
      }
    }

    return {
      success: true,
      scannedCount: upcomingMemberships.length,
      remindersSentCount: remindersSent.length,
      remindersSent
    };
  }

  /**
   * 3. Idempotent Payment Processor & Automatic Fulfillment
   */
  static processPaymentVerification({ memberId, orderType, orderId, planId, addonId, amount, providerReference, staffId, staffRole }) {
    // Check if providerReference already processed (Idempotency check)
    const existingPayment = db.prepare('SELECT * FROM Payments WHERE provider_reference = ?').get(providerReference);
    if (existingPayment && existingPayment.status === 'Paid') {
      return {
        alreadyProcessed: true,
        payment: existingPayment,
        message: 'Payment already processed with this reference.'
      };
    }

    const todayYmd = gymToday();
    const nowSql = gymNowSql();

    const dbTx = db.transaction(() => {
      // 1. Record or update Payment
      const paymentRes = db.prepare(`
        INSERT INTO Payments (member_id, order_id, provider_reference, amount, status, verified_time)
        VALUES (?, ?, ?, ?, 'Paid', ?)
      `).run(memberId, orderId || null, providerReference, amount, nowSql);
      const paymentId = paymentRes.lastInsertRowid;

      let fulfillmentDetails = {};

      if (orderType === 'RENEWAL' || planId) {
        // Find Plan
        const plan = db.prepare('SELECT * FROM Plans WHERE id = ?').get(planId);
        if (!plan) throw new Error('Selected plan not found.');

        // Find active or latest membership
        let currentMembership = db.prepare('SELECT * FROM Memberships WHERE member_id = ? ORDER BY id DESC LIMIT 1').get(memberId);

        let newStartDate;
        if (currentMembership && currentMembership.status === 'Active' && String(currentMembership.expiry_date).slice(0, 10) > todayYmd) {
          // If current membership is still active, extend from existing expiry date
          newStartDate = String(currentMembership.expiry_date).slice(0, 10);
        } else {
          // If expired or new, start from gym-local today
          newStartDate = todayYmd;
        }

        const newExpiryDate = addMonthsYmd(newStartDate, plan.duration_months);

        // Create or update Membership
        const newMembershipRes = db.prepare(`
          INSERT INTO Memberships (member_id, plan_id, start_date, expiry_date, status, renewal_source)
          VALUES (?, ?, ?, ?, 'Active', 'Online_Renewal')
        `).run(memberId, plan.id, newStartDate, newExpiryDate);

        // Record Renewal Order
        db.prepare(`
          INSERT INTO RenewalOrders (membership_id, selected_plan_id, amount, discount, payment_id, status)
          VALUES (?, ?, ?, ?, ?, 'Paid')
        `).run(newMembershipRes.lastInsertRowid, plan.id, amount, plan.discount || 0, paymentId);

        // Update Member status to Active
        db.prepare(`
          UPDATE Members SET status = 'Active', risk_state = 'Normal', updated_at = ?
          WHERE id = ?
        `).run(nowSql, memberId);

        // Queue payment confirmation notification (no outbound provider wired yet)
        const receiptLink = `/api/receipts/renewal/${paymentId}`;
        const msg = `✅ ₹${amount} payment received for ${plan.name}. Your membership is now active until ${newExpiryDate}. Receipt: ${receiptLink}`;
        db.prepare(`
          INSERT INTO Notifications (member_id, template, channel, message_content, scheduled_time, delivery_status)
          VALUES (?, 'Payment Success', 'WhatsApp', ?, ?, 'Scheduled')
        `).run(memberId, msg, nowSql);

        logAudit(staffId || null, staffId ? actorTypeForRole(staffRole) : 'System', 'Membership Renewal Payment', 'Memberships', newMembershipRes.lastInsertRowid, null, {
          memberId,
          planName: plan.name,
          amount,
          newExpiryDate,
          paymentRef: providerReference
        });

        fulfillmentDetails = {
          type: 'RENEWAL',
          planName: plan.name,
          startDate: newStartDate,
          newExpiryDate,
          receiptNumber: `REC-REN-${paymentId}-${Date.now().toString().slice(-4)}`
        };
      } else if (orderType === 'ADDON' || addonId) {
        const addon = db.prepare('SELECT * FROM AddOns WHERE id = ?').get(addonId);
        if (!addon) throw new Error('Add-on item not found.');

        // Stock deduction for products
        if (addon.type === 'Product' && addon.stock > 0) {
          db.prepare('UPDATE AddOns SET stock = stock - 1 WHERE id = ?').run(addon.id);
        }

        const maxUsage = addon.capacity || 1;
        const addonOrderRes = db.prepare(`
          INSERT INTO AddOnOrders (member_id, addon_id, trainer_product_id, quantity, amount, usage, max_usage, status)
          VALUES (?, ?, ?, 1, ?, 0, ?, 'Active')
        `).run(memberId, addon.id, addon.trainer_id, amount, maxUsage);

        // Link payment row to the newly created AddOnOrders row so receipts resolve item details.
        db.prepare('UPDATE Payments SET order_id = ? WHERE id = ?').run(addonOrderRes.lastInsertRowid, paymentId);

        const msg = `✅ ₹${amount} payment received for ${addon.title}. You have access to ${maxUsage > 1 ? maxUsage + ' sessions' : 'your add-on package'}.`;
        db.prepare(`
          INSERT INTO Notifications (member_id, template, channel, message_content, scheduled_time, delivery_status)
          VALUES (?, 'Add-on Purchase Success', 'WhatsApp', ?, ?, 'Scheduled')
        `).run(memberId, msg, nowSql);

        logAudit(staffId || null, staffId ? actorTypeForRole(staffRole) : 'System', 'Add-on Purchase Payment', 'AddOnOrders', addonOrderRes.lastInsertRowid, null, {
          memberId,
          addonTitle: addon.title,
          amount,
          paymentRef: providerReference
        });

        fulfillmentDetails = {
          type: 'ADDON',
          addonTitle: addon.title,
          addonType: addon.type,
          capacity: maxUsage,
          orderId: addonOrderRes.lastInsertRowid,
          receiptNumber: `REC-ADD-${paymentId}-${Date.now().toString().slice(-4)}`
        };
      }

      return {
        paymentId,
        memberId,
        amount,
        providerReference,
        status: 'Paid',
        fulfillment: fulfillmentDetails
      };
    });

    return dbTx();
  }
}

module.exports = AutomationService;
