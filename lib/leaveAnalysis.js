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
 * Reads the teacher's written reason — fair in BOTH directions:
 *  - "Personal"/"Other" with a real explanation is treated as a good request
 *    (teachers deserve privacy; the label alone isn't punished).
 *  - Vague text ("personal issues", one word, generic phrases) is flagged
 *    honestly so the HT can use "Ask explanation" instead of guessing.
 *  - For named types (sick, wedding, …) a written detail is a small bonus.
 * Heuristic only — it never claims to verify facts, it judges clarity.
 */
const GENERIC_PHRASES = [
  'personal reason', 'personal issue', 'private', 'some things', 'something',
  'family issue', 'need permission', 'ask leave', 'asking leave', 'days off',
  'day off', 'problems', 'stuff', 'busy', 'permission', 'leave', 'issues',
];
const SPECIFIC_WORDS = [
  'hospital', 'clinic', 'appointment', 'doctor', 'funeral', 'burial', 'wedding',
  'marriage', 'visa', 'passport', 'court', 'bank', 'interview', 'examination',
  'graduation', 'baptism', 'mother', 'father', 'child', 'son', 'daughter',
  'wife', 'husband', 'brother', 'sister', 'malaria', 'fever', 'surgery',
  'operation', 'death', 'died', 'accident', 'travel', 'kigali', 'district',
  'ministry', 'university', 'church', 'land', 'house', 'rent',
];

function assessReasonText(text, leaveType) {
  const t = String(text || '').trim().toLowerCase();
  if (!t) return { clarity: 'missing', note: 'no explanation written' };
  const words = t.split(/\s+/).filter(Boolean).length;
  const wordSet = new Set(t.split(/[^a-z0-9']+/).filter(Boolean));
  const hasSpecific = SPECIFIC_WORDS.some((w) => (w.includes(' ') ? t.includes(w) : wordSet.has(w)));
  const genericOnly = GENERIC_PHRASES.some((p) => t.replace(/[^a-z\s]/g, '').trim() === p)
    || (GENERIC_PHRASES.some((p) => t.includes(p)) && !hasSpecific && t.length < 40);
  if (t.length < 12 || (words < 4 && !hasSpecific)) return { clarity: 'vague', note: 'almost no detail written' };
  if (genericOnly) return { clarity: 'vague', note: 'only a generic phrase, nothing concrete' };
  if (hasSpecific || t.length >= 45) return { clarity: 'clear', note: 'clearly explained in writing' };
  return { clarity: 'thin', note: 'brief — some detail, could be clearer' };
}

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

  // reason type + what the teacher actually wrote (the fair check)
  const meta = LEAVE_TYPES[lr.leave_type] || LEAVE_TYPES.other;
  if (meta.weight) factors.push({ text: `Reason: ${meta.label.toLowerCase()}`, delta: meta.weight });
  score += meta.weight;
  const textCheck = assessReasonText(lr.reason, lr.leave_type);
  if (lr.leave_type === 'personal' || lr.leave_type === 'other') {
    // the label is vague — the written note decides how honest this reads
    if (textCheck.clarity === 'clear') { score += 5; factors.push({ text: `"${meta.label}" — but ${textCheck.note}`, delta: 5 }); }
    else if (textCheck.clarity === 'thin') { score -= 6; factors.push({ text: `"${meta.label}" — ${textCheck.note}`, delta: -6 }); }
    else { score -= 14; factors.push({ text: `"${meta.label}" with ${textCheck.note} — unclear`, delta: -14 }); }
  } else if (textCheck.clarity === 'clear' && String(lr.reason || '').trim().length >= 20) {
    score += 3;
    factors.push({ text: 'Written detail supports the reason', delta: 3 });
  } else if (textCheck.clarity === 'missing') {
    score -= 5;
    factors.push({ text: 'No explanation written under the reason', delta: -5 });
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
    (textCheck.clarity === 'vague' || textCheck.clarity === 'missing'
      ? ' The written reason is unclear — an "Ask explanation" reply would be fair before deciding.'
      : verdict === 'approve' ? ' Looks reasonable to approve.'
      : verdict === 'review' ? ' Worth a quick word before deciding.'
      : ' Consider asking for more detail or a shorter window.');

  return {
    score, verdict, verdict_label: verdictLabel, factors, suggested_comment,
    days: nDays, notice, attendance_pct: attPct, used_days: used, reason_clarity: textCheck.clarity,
  };
}

module.exports = { LEAVE_TYPES, analyzeLeaveRequest, assessReasonText };
