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
  paragraphRanges, fragmentText, tableRanges, tableToMatrix, textNodes,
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

/** Detect a marks/subjects table: ≥2 columns whose headers match subject-field hints. */
function detectSubjectsTable(matrix) {
  if (!matrix.length) return null;
  for (let ri = 0; ri < Math.min(3, matrix.length); ri++) {
    const header = matrix[ri];
    if (header.length < 2) continue;
    const cols = {};
    let hits = 0;
    let subjectCol = -1;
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
  const tables = tableRanges(docXml).map((t, i) => {
    const matrix = tableToMatrix(t.xml).map((row) => row.map(normalize));
    const subjects = detectSubjectsTable(matrix);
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
    for (let ri = 0; ri < t.preview.length; ri++) {
      const row = t.preview[ri];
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
