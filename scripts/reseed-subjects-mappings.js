/**
 * Re-analyze every template version (active or not, so a card switched back on
 * later is never stale). Marks-column mappings are rebuilt only when the detected
 * marks table changed; other mappings are kept and only missing ones are added.
 *
 * Usage: node scripts/reseed-subjects-mappings.js [schoolId]
 */
const fs = require('fs');
const pool = require('../db');
const { analyzeDocx } = require('../lib/docxTemplateAnalysis');
const { seedMappings } = require('../lib/templateMappings');

(async () => {
  const schoolId = process.argv[2] ? Number(process.argv[2]) : null;
  const versions = (await pool.query(
    `SELECT v.id, v.file_path, v.file_name, v.analysis, t.report_type
     FROM report_template_versions v JOIN report_card_templates t ON t.id = v.template_id
     WHERE $1::int IS NULL OR t.school_id = $1 ORDER BY v.id`, [schoolId]
  )).rows;
  const shape = (a) => {
    const st = a?.subjects_table;
    return st ? JSON.stringify([st.table_index, st.templateRow, Object.entries(st.columns || {}).sort()]) : '';
  };
  for (const v of versions) {
    if (!v.file_path || !fs.existsSync(v.file_path)) {
      console.log(`v${v.id}: file missing — skipped`);
      continue;
    }
    const analysis = analyzeDocx(fs.readFileSync(v.file_path), v.file_name);
    if (!analysis.ok) { console.log(`v${v.id}: ${analysis.error} — skipped`); continue; }
    const changed = shape(v.analysis) !== shape(analysis);
    if (changed) {
      await pool.query(`DELETE FROM report_template_mappings WHERE version_id = $1 AND context ~ '^table:[0-9]+$'`, [v.id]);
    }
    await pool.query('UPDATE report_template_versions SET analysis = $2 WHERE id = $1', [v.id, JSON.stringify(analysis)]);
    await seedMappings(v.id, changed ? analysis : { ...analysis, subjects_table: null });
    console.log(`v${v.id} (${v.report_type}): ${changed ? 'marks columns rebuilt' : 'marks columns kept'}`);
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
