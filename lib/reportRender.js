// Shared report-card rendering: resolve the school's uploaded template for a
// class level and render one student's filled .docx — used by the preview
// endpoint AND by the legacy report-folder/send flows so every document the
// system produces comes from the head teacher's uploaded card.
const fs = require('fs');
const pool = require('../db');
const rd = require('./reportData');
const PizZip = require('pizzip');
const { generateReportDocx } = require('./reportGenerator');
const { tableRanges, tableToMatrix, makeSubjectLookup, decodeXml, printedGradeScale, NOT_A_SUBJECT, pickCardPage } = require('./docxEngine');

function versionBuffer(version) {
  if (!version?.file_path) return null;
  const p = version.file_path;
  return fs.existsSync(p) ? fs.readFileSync(p) : null;
}

async function loadMappings(versionId) {
  return (await pool.query(
    'SELECT * FROM report_template_mappings WHERE version_id = $1 ORDER BY id', [versionId]
  )).rows;
}

/** Grading config with the grade scale the card itself prints, when it prints one. */
function withCardGrades(cfg, buf) {
  const grades = buf ? printedGradeScale(new PizZip(buf).file('word/document.xml').asText()) : null;
  return grades ? { ...cfg, grades: grades.sort((a, b) => b.min - a.min) } : cfg;
}

/** Mappings that actually drive generation: confirmed ones only. */
function activeMappings(mappings) {
  return mappings.filter((m) => m.confirmed && m.uclass_field);
}

/** Active template version for a school + report type. The class level's own card wins over
 *  a level-less one; a card for this exact type wins over an 'all reports' card; then the newest. */
async function resolveTemplateVersion(schoolId, reportType, versionId, level = null) {
  // Callers sometimes forward a client value that isn't a scalar (array/object) —
  // binding that to v.id fails with `invalid input syntax for type integer: "{...}"`.
  const vid = Number.isInteger(versionId) ? versionId : parseInt(versionId, 10);
  if (vid) {
    const v = (await pool.query(
      `SELECT v.*, t.school_id, t.report_type FROM report_template_versions v
       JOIN report_card_templates t ON t.id = v.template_id WHERE v.id = $1`, [vid]
    )).rows[0];
    if (v && v.school_id === schoolId) return v;
    return null;
  }
  return (await pool.query(
    `SELECT v.* FROM report_template_versions v
     JOIN report_card_templates t ON t.id = v.template_id
     WHERE t.school_id = $1 AND t.report_type IN ($2, 'all') AND t.is_active AND v.is_active
       AND ($3::text IS NULL OR lower(t.division) = $3 OR t.division IS NULL OR t.division = '')
     ORDER BY (t.division IS NULL OR t.division = ''), (t.report_type = 'all'), t.id DESC, v.version DESC LIMIT 1`,
    [schoolId, reportType, level]
  )).rows[0] || null;
}

/**
 * Render one student's card inside the school's uploaded template.
 * Returns null when the school has no matching template — callers decide the
 * fallback (legacy collectors fall back to their built-in layout).
 * period: { report_type, term_label, academic_year, ... } (a saved reporting_periods row or ad-hoc).
 */
async function renderCardForStudent({ classId, studentId, period, schoolId, teacherComment }) {
  const { subjects, levelKey } = await rd.subjectsForClass(classId);
  const version = await resolveTemplateVersion(schoolId, period.report_type, null, levelKey);
  if (!version) return null;
  const buf = versionBuffer(version);
  if (!buf) return null;
  const cfg = withCardGrades(await rd.getGradingConfig(schoolId), buf);
  const mappings = activeMappings(await loadMappings(version.id));
  const ranks = cfg.show_position ? await rd.classPositions({ classId, period, gradingConfig: cfg, subjects }) : null;
  const { data } = await rd.buildReportData({
    classId, studentId, period, gradingConfig: cfg,
    position: ranks && { pos: ranks.pos[studentId], size: ranks.size },
  });
  if (teacherComment) data.class_teacher_comment = String(teacherComment);
  const { buffer, warnings } = generateReportDocx(buf, mappings, version.analysis, data, cfg);
  return { buffer, warnings, data, version };
}

/** Subject names printed in the card's marks table, in the card's order.
 *  band: {pnum, levelKey} picks the matching page of a band-pack card. */
function printedSubjects(buf, analysis, band) {
  const pageSel = pickCardPage(analysis?.card_pages, band);
  const st = pageSel ? pageSel.subjects_table : analysis?.subjects_table;
  if (!st) return [];
  const xml = new PizZip(buf).file('word/document.xml').asText();
  const table = tableRanges(xml)[st.table_index];
  if (!table) return [];
  const col = Number(Object.keys(st.columns || {}).find((k) => st.columns[k] === 'subject_name') ?? 0);
  return tableToMatrix(table.xml).slice(st.templateRow ?? 1)
    .map((row) => decodeXml(row[col] || '').replace(/\s+/g, ' ').trim())
    .filter((s) => /[a-z]{2}/i.test(s) && !/\{\{/.test(s) && !NOT_A_SUBJECT.test(s));
}

/**
 * What the uploaded card will show for one student: its own subjects with the
 * marks recorded for the reported term. Null when no card is active.
 */
async function cardSubjectsForStudent({ classId, studentId, period, schoolId }) {
  const { levelKey } = await rd.subjectsForClass(classId);
  const version = await resolveTemplateVersion(schoolId, period.report_type, null, levelKey);
  const buf = versionBuffer(version);
  if (!buf) return null;
  const template = (await pool.query('SELECT id, name, report_type FROM report_card_templates WHERE id = $1', [version.template_id])).rows[0];
  const cfg = await rd.getGradingConfig(schoolId);
  const { subjects: classSubjects, pnum } = await rd.subjectsForClass(classId);
  const ranks = cfg.show_position ? await rd.classPositions({ classId, period, gradingConfig: cfg, subjects: classSubjects }) : null;
  const { data } = await rd.buildReportData({
    classId, studentId, period, gradingConfig: cfg,
    position: ranks && { pos: ranks.pos[studentId], size: ranks.size },
  });
  const lookup = makeSubjectLookup(data.subjects);
  const printed = printedSubjects(buf, version.analysis, { levelKey, pnum });
  const pairs = printed.length
    ? printed.map((label) => [label, lookup(label)])
    : data.subjects.map((r) => [r.subject_name, r]);
  // the card's own bottom rows (CLASS POSITION / CLASS TEACHER'S COMMENT / TOTAL…)
  // are shown to the teacher with their live values — never as mark-entry rows
  const kindOf = (label) => {
    if (/rank|rang|position|place|classem/i.test(label)) return 'position';
    if (/remar|comment|observation|appreciation|avis|d[ée]cision|conduite/i.test(label)) return 'comment';
    if (/total|percent|pourc|moyenne|average|aggregate/i.test(label)) return 'total';
    return 'subject';
  };
  return {
    template,
    weights: { cat: Number(cfg.cat_weight) || 1, exam: Number(cfg.exam_weight) || 1 },
    summary: {
      class_position: data.class_position,
      class_size: data.class_size,
      total_marks: data.total_marks,
      maximum_marks: data.maximum_marks,
      overall_average: data.overall_average,
      class_teacher_comment: data.class_teacher_comment,
    },
    subjects: pairs.map(([label, r]) => ({
      label,
      kind: kindOf(label),
      subject: r?.recorded_name || label,
      cat: r?.period?.cat_out ? { raw: r.period.cat, out_of: r.period.cat_out } : null,
      exam: r?.period?.exam_out ? { raw: r.period.exam, out_of: r.period.exam_out } : null,
      percentage: r?.percentage ?? null,
    })),
  };
}

/** Is a report card active for this class and report type? */
async function hasActiveCard(classId, reportType) {
  const { levelKey } = await rd.subjectsForClass(classId);
  return Boolean(versionBuffer(await resolveTemplateVersion(await rd.schoolIdForClass(classId), reportType, null, levelKey)));
}

module.exports = {
  withCardGrades,
  hasActiveCard,
  printedSubjects,
  cardSubjectsForStudent,
  versionBuffer,
  loadMappings,
  activeMappings,
  resolveTemplateVersion,
  renderCardForStudent,
};
