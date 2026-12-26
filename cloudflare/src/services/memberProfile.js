// Member 360° profile builder for Cloudflare Workers + D1.
// Mirrors role redaction, attendance heatmap, and explainable churn risk scoring.

import { gymToday, addDaysYmd, diffDaysYmd } from '../lib/date.js';
import { ROLES, isFullAccessRole } from '../lib/roles.js';

export async function buildMemberProfile(env, user, memberId) {
  const member = await env.DB.prepare('SELECT * FROM Members WHERE id = ?').bind(memberId).first();
  if (!member) return { status: 404, error: 'Member not found.' };

  if (user.role === ROLES.TRAINER && Number(member.assigned_trainer_id) !== Number(user.trainerId)) {
    return { status: 403, error: 'This member is not assigned to your trainer account.' };
  }

  const todayYmd = gymToday(env);
  const fullAccess = isFullAccessRole(user.role);

  const [membershipsRes, attendanceRes, streakRow, addOnsRes, noShowRes] = await Promise.all([
    env.DB.prepare(`
      SELECT ms.*, p.name AS plan_name, p.duration_months
      FROM Memberships ms LEFT JOIN Plans p ON ms.plan_id = p.id
      WHERE ms.member_id = ? ORDER BY ms.expiry_date DESC, ms.id DESC
    `).bind(memberId).all(),
    env.DB.prepare('SELECT * FROM Attendance WHERE member_id = ? ORDER BY check_in_time DESC LIMIT 90').bind(memberId).all(),
    env.DB.prepare('SELECT * FROM Streaks WHERE member_id = ?').bind(memberId).first(),
    env.DB.prepare(`
      SELECT ao.*, a.title, a.type
      FROM AddOnOrders ao JOIN AddOns a ON ao.addon_id = a.id
      WHERE ao.member_id = ? ORDER BY ao.created_at DESC
    `).bind(memberId).all(),
    env.DB.prepare('SELECT * FROM NoShowCases WHERE member_id = ? ORDER BY id DESC LIMIT 10').bind(memberId).all()
  ]);

  const memberships = membershipsRes.results || [];
  const attendance = attendanceRes.results || [];
  const activeMs = memberships.find((m) => m.status === 'Active' && String(m.expiry_date).slice(0, 10) >= todayYmd) || memberships[0] || null;

  // Build 30-day attendance heatmap
  const countsByDay = new Map();
  for (const row of attendance) {
    const day = String(row.check_in_time).slice(0, 10);
    countsByDay.set(day, (countsByDay.get(day) || 0) + 1);
  }
  const heatmap = [];
  for (let i = 29; i >= 0; i -= 1) {
    const date = addDaysYmd(todayYmd, -i);
    heatmap.push({ date, count: countsByDay.get(date) || 0 });
  }

  // Explainable churn risk score (0..100)
  const lastAtt = attendance[0];
  const daysSinceVisit = lastAtt
    ? Math.max(0, diffDaysYmd(todayYmd, String(lastAtt.check_in_time).slice(0, 10)))
    : Math.max(0, diffDaysYmd(todayYmd, String(member.join_date).slice(0, 10)));
  const factors = [];
  let score = 0;

  if (daysSinceVisit >= 14) {
    score += 45;
    factors.push({ label: 'Extended absence', impact: 45, detail: `No visit in ${daysSinceVisit} days` });
  } else if (daysSinceVisit >= 7) {
    score += 25;
    factors.push({ label: 'Recent absence', impact: 25, detail: `Last visit was ${daysSinceVisit} days ago` });
  }

  const openCases = (noShowRes.results || []).filter((c) => ['Open', 'Contacted', 'Follow-up due'].includes(c.status));
  if (openCases.length > 0) {
    score += 25;
    factors.push({ label: 'Open no-show case', impact: 25, detail: `${openCases.length} active follow-up case(s)` });
  }

  if (activeMs) {
    const daysLeft = diffDaysYmd(String(activeMs.expiry_date).slice(0, 10), todayYmd);
    if (daysLeft < 0) {
      score += 30;
      factors.push({ label: 'Membership expired', impact: 30, detail: `Expired ${Math.abs(daysLeft)} day(s) ago` });
    } else if (daysLeft <= 7) {
      score += 15;
      factors.push({ label: 'Expiring soon', impact: 15, detail: `${daysLeft} day(s) remaining` });
    }
  }

  const churnScore = Math.min(100, score);
  const churnRisk = {
    score: churnScore,
    level: churnScore >= 70 ? 'High' : (churnScore >= 35 ? 'Medium' : 'Low'),
    daysSinceVisit,
    factors
  };

  if (!fullAccess) {
    return {
      status: 200,
      payload: {
        success: true,
        accessScope: user.role === ROLES.TRAINER ? 'assigned_pt_client' : 'front_desk_redacted',
        data: {
          member: {
            id: member.id,
            name: member.name,
            phone: member.phone,
            status: member.status,
            risk_state: member.risk_state,
            join_date: member.join_date
          },
          activeMembership: activeMs,
          streak: streakRow || { rule_type: 'Weekly', current_value: 0, best_value: 0, target: 4 },
          churnRisk,
          heatmap,
          attendance: attendance.slice(0, 20),
          addOns: addOnsRes.results || []
        }
      }
    };
  }

  const [paymentsRes, notificationsRes] = await Promise.all([
    env.DB.prepare('SELECT * FROM Payments WHERE member_id = ? ORDER BY created_at DESC LIMIT 20').bind(memberId).all(),
    env.DB.prepare('SELECT * FROM Notifications WHERE member_id = ? ORDER BY created_at DESC LIMIT 20').bind(memberId).all()
  ]);

  return {
    status: 200,
    payload: {
      success: true,
      accessScope: 'full',
      data: {
        member,
        activeMembership: activeMs,
        memberships,
        streak: streakRow || { rule_type: 'Weekly', current_value: 0, best_value: 0, target: 4 },
        churnRisk,
        heatmap,
        attendance: attendance.slice(0, 30),
        addOns: addOnsRes.results || [],
        noShowCases: noShowRes.results || [],
        payments: paymentsRes.results || [],
        notifications: notificationsRes.results || []
      }
    }
  };
}
