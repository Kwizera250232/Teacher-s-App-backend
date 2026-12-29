// Shared report-card rendering: resolve the school's uploaded template for a
// class level and render one student's filled .docx — used by the preview
// endpoint AND by the legacy report-folder/send flows so every document the
// system produces comes from the head teacher's uploaded card.
const fs = require('fs');
const pool = require('../db');
const rd = require('./reportData');
const { generateReportDocx } = require('./reportGenerator');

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

/** Mappings that actually drive generation: confirmed ones only. */
function activeMappings(mappings) {
  return mappings.filter((m) => m.confirmed && m.uclass_field);
}

/** Active template version for a school + report type, preferring the class level's division. */
async function resolveTemplateVersion(schoolId, reportType, versionId, level = null) {
  if (versionId) {
    const v = (await pool.query(
      `SELECT v.*, t.school_id, t.report_type FROM report_template_versions v
       JOIN report_card_templates t ON t.id = v.template_id WHERE v.id = $1`, [versionId]
    )).rows[0];
    if (v && v.school_id === schoolId) return v;
    return null;
  }
  return (await pool.query(
    `SELECT v.* FROM report_template_versions v
     JOIN report_card_templates t ON t.id = v.template_id
     WHERE t.school_id = $1 AND t.report_type = $2 AND t.is_active AND v.is_active
       AND ($3::text IS NULL OR lower(t.division) = $3 OR t.division IS NULL OR t.division = '')
     ORDER BY (t.division IS NULL OR t.division = ''), v.version DESC LIMIT 1`,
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
  const { levelKey } = await rd.subjectsForClass(classId);
  const version = await resolveTemplateVersion(schoolId, period.report_type, null, levelKey);
  if (!version) return null;
  const buf = versionBuffer(version);
  if (!buf) return null;
  const cfg = await rd.getGradingConfig(schoolId);
  const mappings = activeMappings(await loadMappings(version.id));
  const { data } = await rd.buildReportData({ classId, studentId, period, gradingConfig: cfg });
  if (teacherComment) data.class_teacher_comment = String(teacherComment);
  const { buffer, warnings } = generateReportDocx(buf, mappings, version.analysis, data, cfg);
  return { buffer, warnings, data, version };
}

module.exports = {
  versionBuffer,
  loadMappings,
  activeMappings,
  resolveTemplateVersion,
  renderCardForStudent,
};
