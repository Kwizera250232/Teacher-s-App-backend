const pool = require('../db');

const LEAVE_TYPES = {
  sick: { label: 'Sick', weight: 6, kind: 'illness' },
  wedding: { label: 'Wedding', weight: 2, kind: 'family event' },
  family: { label: 'Family matter', weight: 2, kind: 'a family matter' },
  emergency: { label: 'Emergency', weight: 5, kind: 'an emergency' },
  study: { label: 'Study / training', weight: 0, kind: 'training' },
  personal: { label: 'Personal', weight: 0, kind: 'personal reasons' },
  other: { label: 'Other', weight: -4, kind: 'another reason' },
};

const days = (a, b) => Math.round((new Date(b) - new Date(a)) / 86400000) + 1;

/**
 * Explainable leave-request scoring for the HT — not a black box.
 * Returns { score: 5-97, verdict, factors: [{text, delta}], suggested_comment }.
 */
async function analyzeLeaveRequest(lr, todayStr) {
  const factors = [];
  let score = 78; // neutral-lean-positive baseline

  const nDays = days(lr.from_date, lr.to_date);
  const notice = days(todayStr, lr.from_date) - 1; // can be negative (retroactive)

  // length of leave
  if (nDays > 7) { score -= 20; factors.push({ text: `${nDays} days is a long absence`, delta: -20 }); }
  else if (nDays > 3) { score -= 8; factors.push({ text: `${nDays} days away`, delta: -8 }); }
  else { score += 4; factors.push({ text: `Short leave (${nDays} day${nDays > 1 ? 's' : ''})`, delta: 4 }); }

  // notice given
  if (notice < 0) { score -= 15; factors.push({ text: 'Asked after the fact (retroactive)', delta: -15 }); }
  else if (notice === 0) { score -= 5; factors.push({ text: 'Same-day request — no cover time', delta: -5 }); }
  else if (notice >= 3) { score += 5; factors.push({ text: `Asked ${notice} days ahead`, delta: 5 }); }

  // teacher's own attendance last 30 days (only if the HT has been marking)
  const att = (await pool.query(
    `SELECT COUNT(*) FILTER (WHERE status IN ('present','late','excused')) AS good, COUNT(*) AS total
     FROM staff_attendance WHERE staff_id = $1 AND attendance_date >= $2::date - INTERVAL '30 days'`,
    [lr.teacher_id, todayStr]
  )).rows[0];
  const attPct = Number(att.total) ? Math.round((Number(att.good) / Number(att.total)) * 100) : null;
  if (attPct !== null) {
    if (attPct >= 90) { score += 8; factors.push({ text: `Present ${attPct}% of the last 30 days`, delta: 8 }); }
    else if (attPct < 70) { score -= 15; factors.push({ text: `Only ${attPct}% present in the last 30 days`, delta: -15 }); }
  }

  // leave already used this year
  const used = (await pool.query(
    `SELECT COALESCE(SUM(to_date - from_date + 1), 0)::int AS d
     FROM leave_requests WHERE teacher_id = $1 AND status = 'approved' AND id != $2
       AND EXTRACT(YEAR FROM from_date) = EXTRACT(YEAR FROM $3::date)`,
    [lr.teacher_id, lr.id, lr.from_date]
  )).rows[0].d;
  if (used > 15) { score -= 15; factors.push({ text: `Already used ${used} leave days this year`, delta: -15 }); }
  else if (used > 7) { score -= 8; factors.push({ text: `${used} leave days already used this year`, delta: -8 }); }
  else if (used === 0) { score += 4; factors.push({ text: 'No leave used yet this year', delta: 4 }); }

  // reason type + vagueness
  const meta = LEAVE_TYPES[lr.leave_type] || LEAVE_TYPES.other;
  if (meta.weight) factors.push({ text: `Reason: ${meta.label.toLowerCase()}`, delta: meta.weight });
  score += meta.weight;
  if (lr.leave_type === 'other' && String(lr.reason || '').trim().length < 15) {
    score -= 8;
    factors.push({ text: '"Other" with almost no detail', delta: -8 });
  }

  // classes left uncovered
  const affected = Array.isArray(lr.affected_classes) ? lr.affected_classes : [];
  if (affected.length > 3) { score -= 10; factors.push({ text: `${affected.length} classes need cover`, delta: -10 }); }
  else if (affected.length > 0) { score -= 4; factors.push({ text: `${affected.length} class${affected.length > 1 ? 'es' : ''} affected`, delta: -4 }); }

  score = Math.max(5, Math.min(97, score));
  const verdict = score >= 70 ? 'approve' : score >= 40 ? 'review' : 'caution';
  const verdictLabel = verdict === 'approve' ? 'Recommended: approve' : verdict === 'review' ? 'Review carefully' : 'Recommended: be cautious';

  const names = affected.map((c) => c.name).slice(0, 4).join(', ');
  const suggested_comment =
    `${nDays} day${nDays > 1 ? 's' : ''} off for ${meta.kind}` +
    (attPct !== null ? ` — attendance ${attPct}%` : '') +
    (used ? `, ${used} day${used > 1 ? 's' : ''} already used this year` : ', first leave this year') +
    (affected.length ? `. Ask a colleague to cover ${names}.` : '.') +
    (verdict === 'approve' ? ' Looks reasonable to approve.' : verdict === 'review' ? ' Worth a quick word before deciding.' : ' Consider asking for more detail or a shorter window.');

  return { score, verdict, verdict_label: verdictLabel, factors, suggested_comment, days: nDays, notice, attendance_pct: attPct, used_days: used };
}

module.exports = { LEAVE_TYPES, analyzeLeaveRequest };
