/** Seed field mappings for an uploaded template version from its analysis. */
const pool = require('../db');

/** Suggestions at 0.7+ are auto-confirmed — the head teacher can still correct
 *  any mapping in Templates → Map fields. Existing mappings are never replaced. */
async function seedMappings(versionId, analysis) {
  const rows = [];
  for (const sug of analysis.suggested_mappings || []) {
    const confirmed = sug.confidence >= 0.7 && !!sug.suggested_field;
    rows.push([versionId, sug.doc_field, sug.suggested_field || null, sug.confidence || 0, confirmed, sug.context || null, null]);
  }
  const st = analysis.subjects_table;
  if (st) {
    rows.push([versionId, `__subjects_table:${st.table_index}`, 'subjects', 0.95, true, `table:${st.table_index}`, null]);
    for (const [ci, field] of Object.entries(st.columns || {})) {
      const header = st.colLabels?.[ci] || analysis.tables?.[st.table_index]?.preview?.[st.headerRow]?.[ci] || `Column ${Number(ci) + 1}`;
      rows.push([versionId, `Table ${st.table_index + 1} — "${header}"`, field, 0.9, true, `table:${st.table_index}`, Number(ci)]);
    }
  }
  for (const r of rows) {
    await pool.query(
      `INSERT INTO report_template_mappings (version_id, doc_field, uclass_field, confidence, confirmed, context, column_index)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (version_id, doc_field) DO NOTHING`, r
    );
  }
}

module.exports = { seedMappings };
