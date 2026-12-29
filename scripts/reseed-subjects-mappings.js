/**
 * Re-analyze every active template version's docx and refresh:
 *   1. report_template_versions.analysis  (new grouped-header detection)
 *   2. table:* mapping rows               (old column guesses replaced)
 * Scalar/paragraph label mappings (school name, student name, remarks...) are
 * left untouched — only context LIKE 'table:%' rows are reseeded.
 *
 * Usage: node scripts/reseed-subjects-mappings.js [schoolId]
 */
const fs = require('fs');
const pool = require('../db');
const { analyzeDocx } = require('../lib/docxTemplateAnalysis');

(async () => {
  const schoolId = process.argv[2] ? Number(process.argv[2]) : null;
  const versions = (await pool.query(
    `SELECT v.id, v.file_path, t.school_id, t.report_type
     FROM report_template_versions v
     JOIN report_card_templates t ON t.id = v.template_id
     WHERE v.is_active AND t.is_active ${schoolId ? 'AND t.school_id = $1' : ''}
     ORDER BY v.id`,
    schoolId ? [schoolId] : []
  )).rows;

  for (const v of versions) {
    if (!v.file_path || !fs.existsSync(v.file_path)) {
      console.log(`v${v.id}: file missing — skipped`);
      continue;
    }
    const analysis = analyzeDocx(fs.readFileSync(v.file_path));
    await pool.query('UPDATE report_template_versions SET analysis=$2 WHERE id=$1', [v.id, JSON.stringify(analysis)]);
    await pool.query(`DELETE FROM report_template_mappings WHERE version_id=$1 AND context LIKE 'table:%'`, [v.id]);

    // label cells inside tables ('AGGREGATE / AVERAGE', 'POSITION IN CLASS', …)
    for (const sug of analysis.suggested_mappings || []) {
      if (!/^table:\d+:row:\d+:cell:\d+$/.test(sug.context || '')) continue;
      const confirmed = (sug.confidence || 0) >= 0.7 && !!sug.suggested_field;
      await pool.query(
        `INSERT INTO report_template_mappings (version_id, doc_field, uclass_field, confidence, confirmed, context, column_index)
         VALUES ($1,$2,$3,$4,$5,$6,NULL) ON CONFLICT (version_id, doc_field) DO NOTHING`,
        [v.id, sug.doc_field, sug.suggested_field || null, sug.confidence || 0, confirmed, sug.context]
      );
    }

    const st = analysis.subjects_table;
    if (!st) {
      console.log(`v${v.id} (${v.report_type}): analysis updated, no subjects table detected`);
      continue;
    }
    await pool.query(
      `INSERT INTO report_template_mappings (version_id, doc_field, uclass_field, confidence, confirmed, context, column_index)
       VALUES ($1,$2,'subjects',0.95,true,$3,NULL) ON CONFLICT (version_id, doc_field) DO NOTHING`,
      [v.id, `__subjects_table:${st.table_index}`, `table:${st.table_index}`]
    );
    for (const [ci, field] of Object.entries(st.columns || {})) {
      const header = st.colLabels?.[ci] || analysis.tables?.[st.table_index]?.preview?.[st.headerRow]?.[ci] || `Column ${Number(ci) + 1}`;
      await pool.query(
        `INSERT INTO report_template_mappings (version_id, doc_field, uclass_field, confidence, confirmed, context, column_index)
         VALUES ($1,$2,$3,0.9,true,$4,$5) ON CONFLICT (version_id, doc_field) DO NOTHING`,
        [v.id, `Table ${st.table_index + 1} — "${header}"`, field, `table:${st.table_index}`, Number(ci)]
      );
    }
    console.log(`v${v.id} (${v.report_type}): reseeded ${Object.keys(st.columns).length} columns, templateRow=${st.templateRow}`);
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
