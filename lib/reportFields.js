/**
 * Canonical UCLASS field vocabulary for report-card templating.
 * Used by the template mapper UI (right column), the {{placeholder}} engine,
 * and report-data assembly. Keys are stable API identifiers.
 */

const SCALAR_FIELDS = [
  { key: 'school_name', label: 'School name' },
  { key: 'school_district', label: 'School district' },
  { key: 'school_logo', label: 'School logo (URL)' },
  { key: 'student_name', label: 'Student full name' },
  { key: 'student_id', label: 'Student ID' },
  { key: 'student_email', label: 'Student email' },
  { key: 'student_date_of_birth', label: 'Student date of birth' },
  { key: 'student_photo', label: 'Student photo (image)' },
  { key: 'class_name', label: 'Class name' },
  { key: 'class_code', label: 'Class code' },
  { key: 'level', label: 'Level / division' },
  { key: 'academic_year', label: 'Academic year' },
  { key: 'term_name', label: 'Term' },
  { key: 'period_name', label: 'Reporting period name' },
  { key: 'report_type', label: 'Report type' },
  { key: 'class_teacher', label: 'Class teacher name' },
  { key: 'head_teacher', label: 'Head teacher name' },
  { key: 'date_today', label: 'Generation date' },
  { key: 'total_marks', label: 'Total marks obtained' },
  { key: 'maximum_marks', label: 'Maximum marks' },
  { key: 'overall_average', label: 'Overall average (%)' },
  { key: 'overall_grade', label: 'Overall grade' },
  { key: 'class_position', label: 'Class position' },
  { key: 'class_size', label: 'Class size' },
  { key: 'attendance_present', label: 'Days present' },
  { key: 'attendance_total', label: 'School days (total)' },
  { key: 'attendance_percent', label: 'Attendance (%)' },
  { key: 'conduct', label: 'Conduct / behaviour' },
  { key: 'promotion_status', label: 'Promotion status' },
  { key: 'class_teacher_comment', label: 'Class teacher remark' },
  { key: 'head_teacher_comment', label: 'Head teacher remark' },
  { key: 'next_steps', label: 'Next steps' },
];

const SUBJECT_FIELDS = [
  { key: 'subject_name', label: 'Subject name' },
  { key: 'subject_order', label: 'Subject # (row number)' },
  { key: 'marks_obtained', label: 'CAT mark (average)' },
  { key: 'exam_marks', label: 'Exam mark' },
  { key: 'total_marks', label: 'Subject total' },
  { key: 'maximum_marks', label: 'Subject max marks' },
  { key: 'percentage', label: 'Subject percentage' },
  { key: 'grade', label: 'Subject grade' },
  { key: 'teacher_comment', label: 'Subject comment' },
];

/** Yearly reports: one column per term average */
const TERM_FIELDS = [
  { key: 'term1_average', label: 'Term I average' },
  { key: 'term2_average', label: 'Term II average' },
  { key: 'term3_average', label: 'Term III average' },
];

/** Grouped-column cards (e.g. TERM 1 → EU/ET/TOT/%/GR) — per-term detail cells */
const TERM_COL_FIELDS = [];
for (const n of [1, 2, 3, 4]) {
  for (const [k, l] of [['cat', 'CAT/assessment'], ['exam', 'exam'], ['total', 'total'], ['pct', '%'], ['grade', 'grade'], ['max', 'max']]) {
    TERM_COL_FIELDS.push({ key: `term${n}_${k}`, label: `Term ${n} ${l}` });
  }
}
for (const [k, l] of [['total', 'total'], ['max', 'max'], ['pct', '%'], ['grade', 'grade'], ['cat', 'CAT'], ['exam', 'exam'], ['comment', 'comment']]) {
  TERM_COL_FIELDS.push({ key: `annual_${k}`, label: `Annual ${l}` });
}
for (const n of [1, 2, 3, 4]) TERM_COL_FIELDS.push({ key: `term${n}_comment`, label: `Term ${n} comment` });
// 'TERM ___' group (blank term) = the reporting period; MAXIMUM group = denominators per component
for (const [k, l] of [['cat', 'CAT'], ['exam', 'exam'], ['total', 'total'], ['pct', '%'], ['grade', 'grade'], ['max', 'max'], ['comment', 'comment']]) {
  TERM_COL_FIELDS.push({ key: `period_${k}`, label: `Period ${l}` });
}
TERM_COL_FIELDS.push({ key: 'max_cat', label: 'Max: CAT component' });
TERM_COL_FIELDS.push({ key: 'max_exam', label: 'Max: exam component' });

const ALL_FIELDS = [...SCALAR_FIELDS, ...TERM_FIELDS];
const FIELD_KEYS = new Set(ALL_FIELDS.map((f) => f.key).concat(SUBJECT_FIELDS.map((f) => f.key), TERM_COL_FIELDS.map((f) => f.key)));

/** Keyword hints used by template analysis to suggest a mapping. */
const FIELD_HINTS = [
  // comment/remark labels first — must win over 'term'/'overall' keyword matches
  // ('Term 1 comment' → remark cell, never term_name; 'Overall comment' → remark)
  [/remark|comment|observation|appreciation|avis/i, 'class_teacher_comment'],
  [/school\s*code|school\s*id\b/i, null],            // no school-code field — leave the blank empty
  [/registration|sdms/i, null],                      // official number, not the UCLASS id — leave it blank
  [/number\s*of\s*(students|learners|pupils)/i, 'class_size'],
  [/^\s*level\b|division|cycle|niveau/i, 'level'],
  [/school|college|academy|ecole/i, 'school_name'],
  [/district|province|sector|location/i, 'school_district'],
  [/student'?s?\s*(full)?\s*name|name\s*of\s*(the\s*)?(student|learner|pupil)|learner'?s?\s*name|pupil'?s?\s*name/i, 'student_name'],
  [/student\s*(id|no|number|code)|admission/i, 'student_id'],
  [/date\s*of\s*birth|d\.?o\.?b/i, 'student_date_of_birth'],
  [/photo|picture|passport|portrait/i, 'student_photo'],
  [/class|grade|level|section/i, 'class_name'],
  [/academic\s*year|school\s*year|annee|year/i, 'academic_year'],
  [/reporting\s*period/i, 'period_name'],
  [/term|semester|trimester|trimestre/i, 'term_name'],
  [/class\s*teacher|form\s*teacher|homeroom|titulaire/i, 'class_teacher'],
  [/head\s*(teacher|master|mistress)|principal|director/i, 'head_teacher'],
  [/date/i, 'date_today'],
  [/aggregate\s*\/\s*average/i, 'overall_average'],
  [/total\s*marks|grand\s*total|aggregate/i, 'total_marks'],
  [/average|moyenne|mean|overall|percentage|percent/i, 'overall_average'],
  [/position|rank|place/i, 'class_position'],
  [/attendance|presence|days\s*present|absence/i, 'attendance_present'],
  [/conduct|behavio?r|discipline|discipline/i, 'conduct'],
  [/promotion|promoted|admitted|repeat/i, 'promotion_status'],
  [/signature/i, null],
];

const SUBJECT_HINTS = [
  [/term\s*(i{3}|iii|3|three|troisieme|3e)\b|third\s*term|3rd/i, 'term3_average'],
  [/term\s*(i{2}|ii|2|two|deuxieme|2e)\b|second\s*term|2nd/i, 'term2_average'],
  [/term\s*(i|1|one|premier|1er)\b|first\s*term|1st/i, 'term1_average'],
  [/subject|course|discipline|matiere/i, 'subject_name'],
  // exam first — 'end term assessment' / 'term test' must never fall into the CAT bucket
  [/exams?|examination|examens?|\bet\b|e\.t\.?|eot\b|end\s*term|term\s*(test|assessment|exam)|epreuve|trimestriel|summat|final\s*(exam|assessment|mark)/i, 'exam_marks'],
  [/cat|ca\b|\beu\b|e\.u\.?|end\s*unit|\bunit|continuous|class\s*work|course\s*work|assessment|tests?|quiz|eval|formatif|usuelle|devoir|homework|assignment/i, 'marks_obtained'],
  [/^max(imum)?(\s*marks)?$|\bmax\b|max\s*\/|\/\s*max|out\s*of|denom/i, 'maximum_marks'],
  [/total|grand\s*tot|combined/i, 'total_marks'],
  [/%|percent|percentage|moyenne|average|avg/i, 'percentage'],
  [/grade|mention|level/i, 'grade'],
  [/comment|remark|appreciation/i, 'teacher_comment'],
];

module.exports = { SCALAR_FIELDS, SUBJECT_FIELDS, TERM_FIELDS, ALL_FIELDS, FIELD_KEYS, FIELD_HINTS, SUBJECT_HINTS };
