// Shared attendance core used by both the staff check-in endpoint and the
// public, member-originated QR check-in endpoint. Validation (token, member
// lookup, membership status, duplicate-scan window) lives in each controller;
// this module performs the authoritative write: attendance insert, streak
// update, no-show resolution, risk-state reset, and audit logging.

const { db, logAudit } = require('../config/database');
const { gymToday, gymNowSql, gymTimeDisplay, diffDaysYmd, isoWeekKey } = require('../utils/date');

function settings() {
  return (
    db
      .prepare('SELECT duplicate_scan_window_minutes, streak_rule FROM Settings ORDER BY id DESC LIMIT 1')
      .get() || { duplicate_scan_window_minutes: 30, streak_rule: 'Weekly' }
  );
}

function nextStreakValue(streak, todayYmd, ruleType) {
  const lastYmd = streak.last_update ? String(streak.last_update).slice(0, 10) : null;
  if (!lastYmd) return 1;

  if (ruleType === 'Visit') {
    return streak.current_value + 1;
  }

  if (ruleType === 'Calendar') {
    const gap = diffDaysYmd(todayYmd, lastYmd);
    if (gap <= 0) return streak.current_value; // already counted today
    if (gap === 1) return streak.current_value + 1;
    return 1; // missed a day, reset streak
  }

  // Default: Weekly — count once per gym-local ISO week; reset if more than 1 week skipped.
  const currentWeek = isoWeekKey(todayYmd);
  const lastWeek = isoWeekKey(lastYmd);
  if (currentWeek === lastWeek) return streak.current_value;
  const gap = diffDaysYmd(todayYmd, lastYmd);
  return gap <= 14 ? streak.current_value + 1 : 1;
}

/**
 * @param {object} params
 * @param {object} params.member            Full Members row from the DB.
 * @param {'QR'|'Assisted'|'Manual'} params.source
 * @param {string} [params.qrSession]        QR token for QR-source check-ins.
 * @param {string} [params.correctionReason] Reason for assisted check-ins.
 * @param {number|null} params.actorId        Audit/follow-up actor (staff id or member id).
 * @param {'Member'|'Staff'|'Owner'|'System'} params.actorType
 * @param {number|null} params.staffActorId   Value written to Attendance.staff_actor_id.
 */
function recordAttendance({ member, source, qrSession, correctionReason, actorId, actorType, staffActorId }) {
  const nowDate = new Date();
  const nowSql = gymNowSql(nowDate);
  const todayYmd = gymToday(nowDate);

  const attRes = db
    .prepare(`
      INSERT INTO Attendance (member_id, check_in_time, source, qr_session, correction_reason, staff_actor_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    .run(member.id, nowSql, source, qrSession || null, correctionReason || null, staffActorId ?? null);

  // Streak engine (rule-aware and gym-timezone anchored)
  const configuredRule = settings().streak_rule || 'Weekly';
  let streak = db.prepare('SELECT * FROM Streaks WHERE member_id = ?').get(member.id);
  if (!streak) {
    db.prepare(
      `INSERT INTO Streaks (member_id, rule_type, target, current_value, best_value, last_update)
       VALUES (?, ?, 4, 1, 1, ?)`
    ).run(member.id, configuredRule, todayYmd);
    streak = db.prepare('SELECT * FROM Streaks WHERE member_id = ?').get(member.id);
  } else {
    const ruleType = streak.rule_type || configuredRule;
    const newCurrent = nextStreakValue(streak, todayYmd, ruleType);
    const newBest = Math.max(streak.best_value, newCurrent);
    db.prepare(
      `UPDATE Streaks SET current_value = ?, best_value = ?, last_update = ? WHERE member_id = ?`
    ).run(newCurrent, newBest, todayYmd, member.id);
    streak.current_value = newCurrent;
    streak.best_value = newBest;
    streak.last_update = todayYmd;
  }

  // OPERATING LOOP KEY LINK: Resolve open No-Show cases automatically upon check-in!
  const openCase = db
    .prepare(
      `SELECT id FROM NoShowCases
       WHERE member_id = ? AND status IN ('Open', 'Contacted', 'Follow-up due')
       ORDER BY id DESC LIMIT 1`
    )
    .get(member.id);

  let caseResolved = false;
  if (openCase) {
    db.prepare(`UPDATE NoShowCases SET status = 'Returned', updated_at = ? WHERE id = ?`).run(
      nowSql,
      openCase.id
    );
    db.prepare(
      `INSERT INTO FollowUps (case_id, channel, outcome, notes, staff_id, timestamp)
       VALUES (?, 'Call', 'Will return', 'Member returned and checked in successfully at gym gate!', ?, ?)`
    ).run(openCase.id, actorId ?? null, nowSql);
    caseResolved = true;
  }

  // Reset member risk_state to Normal
  db.prepare(`UPDATE Members SET risk_state = 'Normal', updated_at = ? WHERE id = ?`).run(
    nowSql,
    member.id
  );

  logAudit(actorId ?? null, actorType || 'System', 'Gym Check-in', 'Attendance', attRes.lastInsertRowid, null, {
    memberName: member.name,
    source,
    memberOriginated: actorType === 'Member',
    streak: streak.current_value,
    noShowCaseResolved: caseResolved
  });

  const checkInTime = gymTimeDisplay(nowDate);

  return {
    attendanceId: attRes.lastInsertRowid,
    checkInTime,
    member: {
      id: member.id,
      name: member.name,
      phone: member.phone,
      status: member.status
    },
    streak: {
      current: streak.current_value,
      best: streak.best_value,
      target: streak.target
    },
    noShowCaseResolved: caseResolved
  };
}

module.exports = { recordAttendance, settings };
