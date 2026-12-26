import { gymToday, gymNowSql, gymTimeDisplay, diffDaysYmd, isoWeekKey } from '../lib/date.js';
import { logAudit } from '../lib/db.js';

export async function getSettings(env) {
  const row = await env.DB.prepare('SELECT * FROM Settings ORDER BY id DESC LIMIT 1').first();
  return row || {
    gym_name: env.GYM_NAME || 'Samrat Fitness King',
    timezone: env.TIMEZONE || 'Asia/Kolkata',
    no_show_threshold: 10,
    streak_rule: 'Weekly',
    renewal_reminder_days: '[14, 7, 3, 0]',
    duplicate_scan_window_minutes: 30
  };
}

export function nextStreakValue(streak, todayYmd, ruleType) {
  const lastYmd = streak.last_update ? String(streak.last_update).slice(0, 10) : null;
  if (!lastYmd) return 1;
  if (ruleType === 'Visit') return streak.current_value + 1;
  if (ruleType === 'Calendar') {
    const gap = diffDaysYmd(todayYmd, lastYmd);
    if (gap <= 0) return streak.current_value;
    return gap === 1 ? streak.current_value + 1 : 1;
  }
  if (isoWeekKey(todayYmd) === isoWeekKey(lastYmd)) return streak.current_value;
  return diffDaysYmd(todayYmd, lastYmd) <= 14 ? streak.current_value + 1 : 1;
}

export async function recordAttendance(env, { member, source, qrSession, correctionReason, actorId, actorType, staffActorId }) {
  const nowDate = new Date();
  const nowSql = gymNowSql(env, nowDate);
  const todayYmd = gymToday(env, nowDate);
  const settings = await getSettings(env);
  const configuredRule = settings.streak_rule || 'Weekly';

  const attRes = await env.DB.prepare(`
    INSERT INTO Attendance (member_id, check_in_time, source, qr_session, correction_reason, staff_actor_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(member.id, nowSql, source, qrSession || null, correctionReason || null, staffActorId ?? null).run();

  let streak = await env.DB.prepare('SELECT * FROM Streaks WHERE member_id = ?').bind(member.id).first();
  if (!streak) {
    await env.DB.prepare(`
      INSERT INTO Streaks (member_id, rule_type, target, current_value, best_value, last_update)
      VALUES (?, ?, 4, 1, 1, ?)
    `).bind(member.id, configuredRule, todayYmd).run();
    streak = { rule_type: configuredRule, target: 4, current_value: 1, best_value: 1, last_update: todayYmd };
  } else {
    const ruleType = streak.rule_type || configuredRule;
    const newCurrent = nextStreakValue(streak, todayYmd, ruleType);
    const newBest = Math.max(streak.best_value, newCurrent);
    await env.DB.prepare(`
      UPDATE Streaks SET current_value = ?, best_value = ?, last_update = ? WHERE member_id = ?
    `).bind(newCurrent, newBest, todayYmd, member.id).run();
    streak = { ...streak, current_value: newCurrent, best_value: newBest, last_update: todayYmd };
  }

  const openCase = await env.DB.prepare(`
    SELECT id FROM NoShowCases
    WHERE member_id = ? AND status IN ('Open', 'Contacted', 'Follow-up due')
    ORDER BY id DESC LIMIT 1
  `).bind(member.id).first();

  let caseResolved = false;
  if (openCase) {
    await env.DB.batch([
      env.DB.prepare(`UPDATE NoShowCases SET status = 'Returned', updated_at = ? WHERE id = ?`).bind(nowSql, openCase.id),
      env.DB.prepare(`
        INSERT INTO FollowUps (case_id, channel, outcome, notes, staff_id, timestamp)
        VALUES (?, 'Call', 'Will return', 'Member returned and checked in successfully at gym gate!', ?, ?)
      `).bind(openCase.id, actorId ?? 0, nowSql)
    ]);
    caseResolved = true;
  }

  await env.DB.prepare(`UPDATE Members SET risk_state = 'Normal', updated_at = ? WHERE id = ?`).bind(nowSql, member.id).run();

  await logAudit(env, actorId ?? null, actorType || 'System', 'Gym Check-in', 'Attendance', attRes.meta?.last_row_id || 0, null, {
    memberName: member.name,
    source,
    memberOriginated: actorType === 'Member',
    streak: streak.current_value,
    noShowCaseResolved: caseResolved
  });

  // Shape mirrors backend/src/services/checkin.service.js recordAttendance():
  // the React MemberCheckIn screen reads member.name, checkInTime,
  // streak.{current,best} and noShowCaseResolved from it.
  return {
    attendanceId: attRes.meta?.last_row_id,
    checkInTime: gymTimeDisplay(env, nowDate),
    member: {
      id: member.id,
      name: member.name,
      phone: member.phone,
      status: member.status
    },
    streak: {
      current: streak.current_value,
      best: streak.best_value,
      target: streak.target || 4
    },
    noShowCaseResolved: caseResolved
  };
}
