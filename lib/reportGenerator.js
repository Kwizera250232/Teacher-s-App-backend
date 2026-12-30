/**
 * Per-student report generation: template buffer + confirmed mappings + data → DOCX.
 * Pipeline: placeholder render → subjects-table fill → label fill.
 */
const fs = require('fs');
const path = require('path');
const PizZip = require('pizzip');
const { renderDocx, fillSubjectTable, fillLabels, fillLabelCell, stripEmptyTextNodes, embedImagePlaceholders, tableRanges, tableToMatrix, fillInlineText, pickCardPage, exciseCardPages } = require('./docxEngine');
const { getGrade } = require('./gradingEngine');
const { getUploadsRoot } = require('./uploads');

/**
 * Private storage for generated reports + uploaded templates.
 * Deliberately OUTSIDE the public /uploads static mount — files are only
 * served through authenticated download endpoints.
 */
function reportsBaseDir() {
  if (process.env.REPORTS_DIR) return process.env.REPORTS_DIR;
  return path.join(getUploadsRoot(), '..', 'generated-reports');
}

function reportCardsDir(schoolId, jobId) {
  const dir = path.join(reportsBaseDir(), 'cards', String(schoolId), String(jobId));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function reportTemplatesDir(schoolId, templateId) {
  const dir = path.join(reportsBaseDir(), 'templates', String(schoolId), String(templateId));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const fmt = (v, decimals = 1) => {
  if (v === null || v === undefined || Number.isNaN(v)) return '';
  if (typeof v === 'number') {
    return Number.isInteger(v) ? String(v) : v.toFixed(decimals);
  }
  return String(v);
};

/** docxtemplater data: canonical data + placeholder aliases from mappings. */
function buildRenderData(data, mappings) {
  const out = { ...data };
  for (const m of mappings) {
    if (!m.uclass_field) continue;
    const key = m.doc_field;
    if (m.context === 'loop') {
      if (m.uclass_field === 'subjects' || m.uclass_field === 'terms') {
        out[key] = data[m.uclass_field] || [];
      }
      continue;
    }
    if (m.context && m.context.startsWith('loop_field:')) {
      const loop = m.context.slice('loop_field:'.length);
      const arr = out[loop];
      if (Array.isArray(arr)) {
        out[loop] = arr.map((item) => ({ ...item, [key]: item[m.uclass_field] }));
      }
      continue;
    }
    if (m.kind === 'placeholder' || m.context === 'scalar' || !m.context) {
      if (out[key] === undefined && data[m.uclass_field] !== undefined) {
        out[key] = data[m.uclass_field];
      }
    }
  }
  return out;
}

/** Subject rows formatted for table-cell fill. */
function formattedSubjectRows(data, cfg) {
  const decimals = cfg?.decimals ?? 1;
  return (data.subjects || []).map((s) => ({
    ...s,
    subject_order: fmt(s.subject_order, 0),
    subject_name: s.subject_name || '',
    marks_obtained: fmt(s.marks_obtained, decimals),
    exam_marks: fmt(s.exam_marks, decimals),
    total_marks: fmt(s.total_marks ?? s.percentage, decimals),
    maximum_marks: fmt(s.maximum_marks, 0),
    percentage: fmt(s.percentage, decimals),
    grade: s.grade || '',
    teacher_comment: s.teacher_comment || '',
    term1_average: fmt(s.term_scores?.[0], decimals),
    term2_average: fmt(s.term_scores?.[1], decimals),
    term3_average: fmt(s.term_scores?.[2], decimals),
    _pct: s.percentage, // raw 0-100 — for honouring /N denominators printed in the doc
  }));
}

const BLANK_TEXT_RE = /^[\s_.…]*$/;
const labelKey = (s) => String(s || '').replace(/\s+/g, ' ').replace(/[:：]\s*$/, '').trim().toLowerCase();

/** Blanks printed inside running text: 'LABEL: ____' and the '[  ] Term 1' tick boxes. */
const INLINE_FIELDS = [
  [/school\s*name\s*$/i, (d) => d.school_name],
  [/district\s*$/i, (d) => d.school_district],
  [/sector\s*$/i, (d) => d.school_sector],
  [/academic\s*year\s*$/i, (d) => d.academic_year],
  [/(student|learner|pupil)('?s)?\s*(full\s*)?names?\s*$/i, (d) => d.student_name],
  [/number\s*of\s*(students|learners|pupils)[^:]*$/i, (d) => d.class_size],
  [/position[^:]*$/i, (d) => d.class_position],
  [/(aggregate|average)[^:]*$/i, (d) => (d.overall_average === null || d.overall_average === undefined ? null : `${d.overall_average}%`)],
  [/class\s*teacher\s*$/i, (d) => d.class_teacher],
  [/class(\s*\/\s*level)?\s*$/i, (d) => d.class_name],
];
const INLINE_BLANK_RE = /([^_:]+):(\s*)(_{3,}(?:\s*\/\s*_{3,})?)(\s*out\s*of\s*(_{3,}))?/gi;

function inlineEdits(text, data, mappedFields) {
  const edits = [];
  for (const m of text.matchAll(INLINE_BLANK_RE)) {
    const mapped = mappedFields.get(labelKey(m[1]));
    const v = mapped ? data[mapped] : INLINE_FIELDS.find(([re]) => re.test(m[1]))?.[1](data);
    if (v === null || v === undefined || v === '') continue;
    const start = m.index + m[1].length + 1 + m[2].length;
    edits.push({ start, end: start + m[3].length, text: String(v) });
    if (m[5] && data.class_size) {
      const end = m.index + m[0].length;
      edits.push({ start: end - m[5].length, end, text: String(data.class_size) });
    }
  }
  if (typeof data.current_term === 'number') {
    for (const m of text.matchAll(/\[\s*\](?=\s*(?:term|trimestre)\s*(iii|ii|i|[123])\b)/gi)) {
      if (labelTerm(`Term ${m[1]}`) === data.current_term) edits.push({ start: m.index, end: m.index + m[0].length, text: '[X]' });
    }
  }
  return edits;
}

/** Which term a printed label belongs to: 1-3, 'annual' or null. */
function labelTerm(label) {
  const m = String(label || '').match(/\b(?:term|trimestre)\s*(iii|ii|i|[123])\b/i);
  if (m) return { i: 1, ii: 2, iii: 3 }[m[1].toLowerCase()] || Number(m[1]);
  return /annual|overall|year/i.test(label || '') ? 'annual' : null;
}

/** Label cells → [{ctx, value}]: every place the card prints the label, and only
 *  the term's own cell when the card has one per term. */
function labelCellFills(docXml, mappings, data, subjectsTableIndex) {
  const matrices = tableRanges(docXml).map((t) => tableToMatrix(t.xml));
  const current = data.current_term;
  const perTermComments = mappings.some((m) => /_comment$/.test(m.uclass_field || '') && typeof labelTerm(m.doc_field) === 'number');
  const fills = [];
  // 'Overall position | ____ / ____'
  if (data.class_position && data.class_size) {
    matrices.forEach((rows, ti) => rows.forEach((row, ri) => row.forEach((c, ci) => {
      if (/position|rank|rang/i.test(c) && /^_+\s*(?:\/|out\s+of)\s*_+$/i.test(row[ci + 1] || '')) {
        // consecutive '___ out of ___' cells are one slot per term — fill THIS term's
        const slots = []; let j = ci + 1;
        while (/^_+\s*(?:\/|out\s+of)\s*_+$/i.test(row[j] || '')) { slots.push(j); j += 1; }
        const cur = data.current_term === 'annual' ? slots.length : (data.current_term || 1);
        const pick = slots[Math.min(cur - 1, slots.length - 1)];
        const sep = /out\s+of/i.test(row[pick]) ? 'out of' : '/';
        fills.push({ ctx: `table:${ti}:row:${ri}:cell:${pick - 1}`, value: `${data.class_position} ${sep} ${data.class_size}` });
      }
    })));
  }
  for (const m of mappings) {
    if (!m.uclass_field) continue;
    const [ti, ri, ci] = m.context.match(/\d+/g).map(Number);
    if (m.uclass_field === 'overall_average' && ri > 0) {
      const cols = (matrices[ti]?.[0] || [])
        .map((h, i) => [i, /overall/i.test(h) ? null : labelTerm(h)]).filter(([i, t]) => i > ci && t);
      if (cols.length) {
        for (const [i, t] of cols) {
          const v = t === 'annual' ? (current === 'annual' ? data.overall_average : null) : data.term_averages?.[t];
          if (v !== null && v !== undefined) fills.push({ ctx: `table:${ti}:row:${ri}:cell:${i - 1}`, value: String(v) });
        }
        continue;
      }
    }
    const lt = labelTerm(m.doc_field);
    if (/_comment$/.test(m.uclass_field) && perTermComments && current && lt && lt !== current) continue;
    const v = data[m.uclass_field];
    if (v === null || v === undefined || v === '') continue;
    let ctxCell = ci;
    if (/_comment$/.test(m.uclass_field)) {
      // a label followed by several blank cells = one comment slot per term
      const rowCells = matrices[ti]?.[ri] || [];
      const slots = []; let j = ci + 1;
      while (j < rowCells.length && BLANK_TEXT_RE.test(rowCells[j])) { slots.push(j); j += 1; }
      if (slots.length >= 3) {
        const cur = data.current_term === 'annual' ? slots.length : (data.current_term || 1);
        ctxCell = slots[Math.min(cur - 1, slots.length - 1)] - 1;
      }
    }
    fills.push({ ctx: `table:${ti}:row:${ri}:cell:${ctxCell}`, value: String(v) });
    matrices.forEach((rows, t2) => {
      if (t2 === subjectsTableIndex) return;
      rows.forEach((row, r2) => row.forEach((c, c2) => {
        if (t2 === ti && r2 === ri && c2 === ci) return;
        if (labelKey(c) !== labelKey(m.doc_field) || row[c2 + 1] === undefined || !BLANK_TEXT_RE.test(row[c2 + 1])) return;
        fills.push({ ctx: `table:${t2}:row:${r2}:cell:${c2}`, value: String(v) });
      }));
    });
  }
  return fills;
}

/**
 * Generate one student's report DOCX.
 * @param {Buffer} templateBuffer raw .docx of the active version
 * @param {Array}  mappings confirmed mappings (from report_template_mappings + analysis context)
 * @param {object} analysis template analysis JSON (tables, subjects_table)
 * @param {object} data canonical student data (lib/reportData.buildReportData)
 * @returns {{buffer: Buffer, warnings: string[]}}
 */
function generateReportDocx(templateBuffer, mappings, analysis, data, gradingConfig) {
  const warnings = [];
  const renderData = buildRenderData(data, mappings);

  // image fields (e.g. student photo) are embedded first so the text render
  // leaves their <w:drawing> untouched
  const imageFills = mappings
    .filter((m) => m.uclass_field === 'student_photo' && m.doc_field)
    .map((m) => ({ docField: m.doc_field, imagePath: data._student_photo_path }));
  let template = templateBuffer;
  try {
    template = embedImagePlaceholders(templateBuffer, imageFills);
  } catch (e) {
    warnings.push(`Photo embed failed: ${e.message}`);
  }

  let out;
  try {
    out = renderDocx(template, renderData);
  } catch (e) {
    throw new Error(`Template render failed: ${e.message}`);
  }

  // post-render: subjects-table + label fills on the produced document.xml
  // band-pack cards (LOWER/UPPER PRIMARY pages): fill the class's own page —
  // the other band's page is excised at the end so the card shows only what applies
  const pageSel = pickCardPage(analysis?.card_pages, data && data._band);
  const subjTable = pageSel ? pageSel.subjects_table : analysis?.subjects_table;
  const colMappings = mappings.filter((m) => m.context && /^table:\d+$/.test(m.context) && m.column_index !== null && m.column_index !== undefined);
  const labelMappings = mappings.filter((m) => m.context === 'paragraph');
  const cellLabelMappings = mappings.filter((m) => /^table:\d+:row:\d+:cell:\d+$/.test(m.context || ''));

  if ((subjTable || colMappings.length) && data.subjects?.length) {
    const zip = new PizZip(out);
    const docXml = zip.file('word/document.xml').asText();
    const spec = {
      tableIndex: subjTable?.table_index ?? 0,
      templateRow: subjTable?.templateRow ?? 1,
      columns: {},
      // 'TERM ____ / 20___ - 20___' header blanks → the reported term + year
      gradeFor: (pct) => getGrade(pct, gradingConfig),
      headerData: {
        term: data.current_term === 'annual' ? null : String(data.term_name || '').replace(/^term\s*/i, '').trim() || null,
        year: data.academic_year || null,
      },
      // bottom rows inside the marks table (Rank / Remarks) read the class-level fields
      summaryData: data,
    };
    // auto columns from analysis
    if (subjTable?.columns) Object.assign(spec.columns, subjTable.columns);
    // admin-mapped columns override
    for (const m of colMappings) {
      if (m.uclass_field && m.column_index !== undefined && m.column_index !== null) {
        spec.columns[m.column_index] = m.uclass_field;
      }
    }
    try {
      const filled = fillSubjectTable(docXml, spec, formattedSubjectRows(data, gradingConfig));
      zip.file('word/document.xml', filled);
      out = zip.generate({ type: 'nodebuffer' });
      if (spec.unmatched?.length) {
        warnings.push(`No matching row in the template for: ${spec.unmatched.join(', ')} — their rows were not added (document kept as uploaded).`);
      }
    } catch (e) {
      warnings.push(`Subjects table fill failed: ${e.message}`);
    }
  }

  {
    const zip = new PizZip(out);
    let docXml = zip.file('word/document.xml').asText();
    const fills = labelMappings
      .filter((m) => m.uclass_field && data[m.uclass_field] !== undefined && data[m.uclass_field] !== null)
      .map((m) => ({ match: m.doc_field, label: m.doc_field, value: String(data[m.uclass_field]) }));
    try {
      if (fills.length) docXml = fillLabels(docXml, fills);
      const mappedLabels = new Map(labelMappings.filter((m) => m.uclass_field).map((m) => [labelKey(m.doc_field), m.uclass_field]));
      docXml = fillInlineText(docXml, (text) => inlineEdits(text, data, mappedLabels));
      for (const f of labelCellFills(docXml, cellLabelMappings, data, subjTable?.table_index)) {
        docXml = fillLabelCell(docXml, f.ctx, f.value);
      }
      zip.file('word/document.xml', docXml);
      out = zip.generate({ type: 'nodebuffer' });
    } catch (e) {
      warnings.push(`Label fill failed: ${e.message}`);
    }
  }

  // band-pack cards: drop every page that isn't the class's band — the output
  // is exactly the card for this level, never a blank second variant
  if (pageSel) {
    const zip = new PizZip(out);
    const docXml = zip.file('word/document.xml').asText();
    const excised = exciseCardPages(docXml, pageSel.page);
    if (excised !== docXml) {
      zip.file('word/document.xml', excised);
      out = zip.generate({ type: 'nodebuffer' });
    }
  }

  // post-fill passes can leave empty <w:t> nodes — strip so Word accepts the file
  {
    const zip = new PizZip(out);
    stripEmptyTextNodes(zip);
    out = zip.generate({ type: 'nodebuffer' });
  }

  return { buffer: out, warnings };
}

function safeFileName(s) {
  return String(s || 'report').replace(/[^\w .-]+/g, '-').slice(0, 120);
}

module.exports = {
  reportCardsDir,
  reportTemplatesDir,
  buildRenderData,
  formattedSubjectRows,
  generateReportDocx,
  safeFileName,
};
