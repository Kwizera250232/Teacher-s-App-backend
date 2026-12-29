/**
 * Analyse an uploaded .docx report-card template:
 *  - all text (body + headers/footers), joined across split runs
 *  - {{placeholder}} tokens (incl. {{#section}}/{{/section}} and {{#each x}})
 *  - tables → cell matrices; marks-table detection via header keywords
 *  - label fields ("Student Name:", "Class:", …) → suggested UCLASS fields
 *  - warnings (merged cells, images, multiple parts, no fillable points)
 */
const PizZip = require('pizzip');
const {
  paragraphRanges, fragmentText, tableRanges, tableToMatrix, textNodes, rowRanges, cellRanges,
} = require('./docxEngine');
const { FIELD_HINTS, SUBJECT_HINTS, FIELD_KEYS } = require('./reportFields');

const CONTENT_PART_RE = /^word\/(document|header\d+|footer\d+)\.xml$/;
const PLACEHOLDER_RE = /\{\{\s*([#\/^]?)([A-Za-z0-9_.]+)\s*\}\}/g;
const EACH_RE = /\{\{\s*#each\s+([A-Za-z0-9_.]+)\s*\}\}/g;

function normalize(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

/** Suggest a uclass scalar field for a label; returns {field, confidence}. */
function suggestField(label) {
  for (const [re, field] of FIELD_HINTS) {
    if (re.test(label)) return { field, confidence: field ? 0.7 : 0 };
  }
  // placeholder names that already match canonical fields
  const k = normalize(label).toLowerCase().replace(/[\s-]+/g, '_');
  if (FIELD_KEYS.has(k)) return { field: k, confidence: 0.95 };
  return { field: null, confidence: 0 };
}

function suggestSubjectField(header) {
  for (const [re, field] of SUBJECT_HINTS) {
    if (re.test(header)) return { field, confidence: 0.75 };
  }
  const k = normalize(header).toLowerCase().replace(/[\s-]+/g, '_');
  if (FIELD_KEYS.has(k)) return { field: k, confidence: 0.9 };
  return { field: null, confidence: 0 };
}

/** Sub-header labels under a grouped header (EU/ET/TOT/%/GR, CAT/EXAM/…). */
const SUB_COL = [
  [/^(eu|cat|ca|assessment|evaluation|eval)\b/i, 'cat'],
  [/^(et|exam|examination|epreuve)\b/i, 'exam'],
  [/^(tot|total)\b/i, 'total'],
  [/^%|percent|pct/i, 'pct'],
  [/^(gr|grade)\b/i, 'grade'],
  [/^(max|maximum|denom)/i, 'max'],
  [/comment|remark|avis/i, 'comment'],
];

const TERM_GROUP = (g) => {
  const m = String(g || '').match(/term\s*(i{1,3}|iv|[1-4])|trimestre\s*([1-3])/i);
  if (!m) return 0;
  const v = (m[1] || m[2] || '').toLowerCase();
  return { i: 1, ii: 2, iii: 3, iv: 4 }[v] ?? Number(v) ?? 0;
};

/** A header row whose cells span several grid columns each (merged groups). */
function expandedHeader(cellsWithSpan) {
  const out = [];
  for (const c of cellsWithSpan) for (let i = 0; i < (c.span || 1); i++) out.push(c.text);
  return out;
}

/** Resolve a column's field from its group label (TERM 1 / TERM ___ / ANNUAL / MAXIMUM) + sub label. */
function groupedColumnField(group, sub) {
  const g = String(group || '').toLowerCase();
  const s = String(sub || '').trim();
  if (/subject|matiere|course|discipline/i.test(g)) return 'subject_name';
  if (/^\s*#|no\.?|n°|sn/i.test(g)) return 'subject_order';
  let subKey = null;
  for (const [re, key] of SUB_COL) if (re.test(s)) { subKey = key; break; }
  const tn = TERM_GROUP(g);
  if (tn) return subKey ? `term${tn}_${subKey}` : null;
  // 'TERM ___' (blank term) = the period being reported, whichever term it is
  if (/^\s*term\b|^\s*trimestre\b/i.test(g)) return subKey ? `period_${subKey}` : null;
  if (/annual|annee|year|annuel|tot/i.test(g)) return subKey ? `annual_${subKey}` : 'annual_total';
  // 'MAXIMUM' group — printed denominators per mark component
  if (/max|denom|out\s*of/i.test(g)) {
    if (subKey === 'cat') return 'max_cat';
    if (subKey === 'exam') return 'max_exam';
    return 'maximum_marks';
  }
  return null;
}

/** Detect a marks/subjects table: ≥2 columns whose headers match subject-field hints.
 *  rowsWithSpans: rows of [{text, span}] so merged group headers expand correctly. */
function detectSubjectsTable(matrix, rowsWithSpans) {
  if (!matrix.length) return null;
  for (let ri = 0; ri < Math.min(3, matrix.length); ri++) {
    const header = matrix[ri];
    if (header.length < 2) continue;
    const cols = {};
    const colLabels = {};
    let hits = 0;
    let subjectCol = -1;

    // — grouped header? this row has merged cells, the next has more (sub-)cells —
    const spans = rowsWithSpans?.[ri];
    const nextSpans = rowsWithSpans?.[ri + 1];
    if (spans && nextSpans && nextSpans.length > spans.length) {
      const groups = expandedHeader(spans);
      const subs = expandedHeader(nextSpans);
      const n = Math.min(groups.length, subs.length);
      let groupedHits = 0;
      for (let ci = 0; ci < n; ci++) {
        const f = groupedColumnField(groups[ci], subs[ci]);
        if (f) {
          cols[ci] = f;
          colLabels[ci] = [groups[ci], subs[ci]].filter(Boolean).join(' · ') || `Column ${ci + 1}`;
          groupedHits += 1;
          if (f === 'subject_name') subjectCol = ci;
        }
      }
      if (subjectCol >= 0 && groupedHits >= 2) {
        return { headerRow: ri, subHeaderRow: ri + 1, templateRow: ri + 2, columns: cols, colLabels };
      }
    }

    header.forEach((h, ci) => {
      const { field } = suggestSubjectField(h);
      if (field) {
        cols[ci] = field;
        hits += 1;
        if (field === 'subject_name') subjectCol = ci;
      }
      if (/^\s*#|no\.?|n°|sn/i.test(h)) cols[ci] = 'subject_order';
    });
    if (subjectCol >= 0 && hits >= 2) {
      return { headerRow: ri, templateRow: ri + 1, columns: cols };
    }
  }
  return null;
}

/**
 * Analyse a docx buffer → structured result.
 */
function analyzeDocx(buffer, fileName) {
  const warnings = [];
  let zip;
  try {
    zip = new PizZip(buffer);
  } catch (e) {
    return { ok: false, error: 'File is not a valid .docx (cannot unzip).', warnings: [] };
  }
  if (!zip.file('word/document.xml')) {
    return { ok: false, error: 'File is not a valid .docx (missing word/document.xml).', warnings: [] };
  }
  // legacy .doc renamed to .docx fails above — good.
  const parts = {};
  for (const name of Object.keys(zip.files)) {
    if (CONTENT_PART_RE.test(name)) parts[name] = zip.file(name).asText();
  }
  const docXml = parts['word/document.xml'];

  // ── text ──
  const paragraphs = paragraphRanges(docXml).map((p) => normalize(fragmentText(p.xml))).filter(Boolean);
  const fullText = paragraphs.join('\n');

  // ── placeholders (in all content parts) ──
  const placeholders = new Map(); // name → {kind, part}
  const loops = new Set();
  for (const [partName, xml] of Object.entries(parts)) {
    // tokens may be split across runs: test each paragraph's joined text
    const texts = paragraphRanges(xml).map((p) => fragmentText(p.xml)).join('\n');
    let m;
    const re = new RegExp(PLACEHOLDER_RE);
    while ((m = re.exec(texts))) {
      const [, sigil, name] = m;
      if (sigil === '#') loops.add(name);
      else if (sigil === '/') { /* close */ }
      else if (!placeholders.has(name)) {
        placeholders.set(name, { kind: 'scalar', part: partName });
      }
    }
    const reEach = new RegExp(EACH_RE);
    while ((m = reEach.exec(texts))) loops.add(m[1]);
  }

  // ── tables ──
  const matrices = [];
  const tables = tableRanges(docXml).map((t, i) => {
    const matrix = tableToMatrix(t.xml).map((row) => row.map(normalize));
    matrices.push(matrix);
    const rowsWithSpans = rowRanges(t.xml).map((r) =>
      cellRanges(r.xml).map((c) => ({ text: normalize(fragmentText(c.xml)), span: c.span || 1 })));
    const subjects = detectSubjectsTable(matrix, rowsWithSpans);
    return {
      index: i,
      rows: matrix.length,
      cols: Math.max(0, ...matrix.map((r) => r.length)),
      preview: matrix.slice(0, 4),
      subjects_table: subjects,
    };
  });

  // ── merged cells / images / sections ──
  if (/<w:gridSpan\b|<w:vMerge\b/.test(docXml)) warnings.push('Template contains merged cells — mapped table fills use the first cell of merged spans.');
  const hasImages = Object.keys(zip.files).some((n) => /^word\/media\//.test(n));
  if (!hasImages) warnings.push('No images found in template (e.g. school logo). They are preserved automatically if present.');

  // ── detected label fields (paragraphs "Label:" + 2-col label/value cells) ──
  const detected = [];
  for (const p of paragraphs) {
    const m = p.match(/^([A-Za-z][A-Za-z'’ .\/()-]{2,40})\s*[:：]\s*([_….\s]*)$/);
    if (!m) continue;
    const { field, confidence } = suggestField(m[1]);
    detected.push({
      doc_field: m[1].trim(),
      kind: 'label',
      context: 'paragraph',
      suggested_field: field,
      confidence,
      sample: p.slice(0, 80),
    });
  }
  for (const t of tables) {
    const labelRows = t.subjects_table ? t.preview : matrices[t.index];
    for (let ri = 0; ri < labelRows.length; ri++) {
      const row = labelRows[ri];
      for (let ci = 0; ci < row.length - 1; ci++) {
        const cell = row[ci].replace(/[:：]\s*$/, '');
        if (cell.length < 3 || cell.length > 40) continue;
        const next = row[ci + 1];
        const { field, confidence } = suggestField(cell);
        if (field && (next === '' || /^[_….\s]*$/.test(next))) {
          detected.push({
            doc_field: cell,
            kind: 'label',
            context: `table:${t.index}:row:${ri}:cell:${ci}`,
            suggested_field: field,
            confidence: confidence + 0.1,
            sample: `${cell} | ${next}`,
          });
        }
      }
    }
  }

  // ── suggested mappings for placeholders ──
  const placeholderMappings = [...placeholders.keys()].map((name) => {
    const k = name.toLowerCase().replace(/[\s-]+/g, '_');
    const direct = FIELD_KEYS.has(k) ? k : null;
    const sug = direct ? { field: direct, confidence: 0.98 } : suggestField(name);
    return {
      doc_field: name,
      kind: 'placeholder',
      context: loops.has(name) ? 'loop' : null,
      suggested_field: sug.field,
      confidence: sug.confidence,
    };
  });

  const fillable = placeholders.size > 0 || tables.some((t) => t.subjects_table) || detected.some((d) => d.suggested_field);
  if (!fillable) {
    warnings.push('No placeholders, marks table or recognisable labels detected. Add {{placeholders}} to the Word document (e.g. {{student_name}}, {{#subjects}}…{{/subjects}}) or map fields manually.');
  }
  if (!loops.size && !tables.some((t) => t.subjects_table)) {
    warnings.push('No subjects loop ({{#subjects}}…{{/subjects}}) or marks table found — subject rows cannot be repeated automatically.');
  }

  return {
    ok: true,
    file_name: fileName,
    placeholders: [...placeholders.keys()],
    loops: [...loops],
    tables,
    detected_fields: detected,
    suggested_mappings: [...placeholderMappings, ...detected.map((d) => ({
      doc_field: d.doc_field,
      kind: d.kind,
      context: d.context,
      suggested_field: d.suggested_field,
      confidence: d.confidence,
    }))],
    subjects_table: tables.find((t) => t.subjects_table)?.subjects_table
      ? { table_index: tables.find((t) => t.subjects_table).index, ...tables.find((t) => t.subjects_table).subjects_table }
      : null,
    paragraph_count: paragraphs.length,
    warnings,
  };
}

module.exports = { analyzeDocx, suggestField, suggestSubjectField, detectSubjectsTable };
