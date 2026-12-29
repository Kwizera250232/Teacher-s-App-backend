/**
 * Per-student report generation: template buffer + confirmed mappings + data → DOCX.
 * Pipeline: placeholder render → subjects-table fill → label fill.
 */
const fs = require('fs');
const path = require('path');
const PizZip = require('pizzip');
const { renderDocx, fillSubjectTable, fillLabels, fillLabelCell, stripEmptyTextNodes, embedImagePlaceholders } = require('./docxEngine');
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
  const subjTable = analysis?.subjects_table;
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
      headerData: {
        term: String(data.term_name || '').replace(/^term\s*/i, '').trim() || null,
        year: data.academic_year || null,
      },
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

  if (labelMappings.length || cellLabelMappings.length) {
    const zip = new PizZip(out);
    let docXml = zip.file('word/document.xml').asText();
    const fills = labelMappings
      .filter((m) => m.uclass_field && data[m.uclass_field] !== undefined && data[m.uclass_field] !== null)
      .map((m) => ({ match: m.doc_field, label: m.doc_field, value: String(data[m.uclass_field]) }));
    try {
      if (fills.length) docXml = fillLabels(docXml, fills);
      for (const m of cellLabelMappings) {
        if (!m.uclass_field) continue;
        const v = data[m.uclass_field];
        if (v === null || v === undefined) continue;
        docXml = fillLabelCell(docXml, m.context, String(v));
      }
      zip.file('word/document.xml', docXml);
      out = zip.generate({ type: 'nodebuffer' });
    } catch (e) {
      warnings.push(`Label fill failed: ${e.message}`);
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
