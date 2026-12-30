/**
 * Report-card engine smoke tests (no DB needed).
 * Run: node scripts/test-report-cards.js
 */
const assert = require('assert');
const PizZip = require('pizzip');
const { renderDocx, fillSubjectTable, fillLabels, normalizeEachTags, tableRanges, tableToMatrix, mergeDocxPages } = require('../lib/docxEngine');
const { analyzeDocx } = require('../lib/docxTemplateAnalysis');
const { generateReportDocx, buildRenderData } = require('../lib/reportGenerator');
const G = require('../lib/gradingEngine');

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const p = (t) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`;
const cell = (t) => `<w:tc><w:tcPr/><w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p></w:tc>`;
const row = (...cells) => `<w:tr>${cells.map(cell).join('')}</w:tr>`;

function makeDocx(bodyXml) {
  const zip = new PizZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}"><w:body>${bodyXml}</w:body></w:document>`);
  return zip.generate({ type: 'nodebuffer' });
}

function docText(buf) {
  const zip = new PizZip(buf);
  return zip.file('word/document.xml').asText();
}

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); process.exitCode = 1; }
}

console.log('— placeholders —');
ok('scalar placeholders filled', () => {
  const buf = makeDocx(p('Report for {{student_name}} in {{class_name}} — {{academic_year}}'));
  const out = renderDocx(buf, { student_name: 'Aline U.', class_name: 'S3A', academic_year: '2025-2026' });
  const xml = docText(out);
  assert(xml.includes('Aline U.') && xml.includes('S3A') && xml.includes('2025-2026'));
});

ok('unknown placeholder renders empty', () => {
  const buf = makeDocx(p('X {{nonexistent_field}} Y'));
  const out = renderDocx(buf, {});
  const xml = docText(out);
  assert(xml.includes('X  Y') || xml.includes('X') && !xml.includes('nonexistent_field'));
});

ok('header/footer placeholders filled', () => {
  const zip = new PizZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.footer+xml"/><Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.header+xml"/></Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}"><w:body>${p('body {{student_name}}')}</w:body></w:document>`);
  // footer has a run-split placeholder + a normal one
  zip.file('word/footer1.xml', `<?xml version="1.0"?><w:ftr xmlns:w="${W}"><w:p><w:r><w:t>{{school_</w:t></w:r><w:r><w:t>name}} — {{academic_year}}</w:t></w:r></w:p></w:ftr>`);
  zip.file('word/header1.xml', `<?xml version="1.0"?><w:hdr xmlns:w="${W}">${p('{{class_name}}')}</w:hdr>`);
  const out = renderDocx(zip.generate({ type: 'nodebuffer' }), { student_name: 'Aline', school_name: 'INDATWA SCHOOL', academic_year: '2026-2027', class_name: 'P6A' });
  const z2 = new PizZip(out);
  const f = z2.file('word/footer1.xml').asText();
  const h = z2.file('word/header1.xml').asText();
  assert(f.includes('INDATWA SCHOOL') && f.includes('2026-2027') && !f.includes('{{'), 'footer filled');
  assert(h.includes('P6A') && !h.includes('{{'), 'header filled');
});

ok('subject loop repeats table row', () => {
  // docxtemplater row loop: {#items} … {/items} inside the row's cells
  const loopRow = `<w:tr><w:tc><w:tcPr/><w:p><w:r><w:t xml:space="preserve">{{#subjects}}{{subject_name}}</w:t></w:r></w:p></w:tc>${cell('{{marks_obtained}}')}<w:tc><w:tcPr/><w:p><w:r><w:t xml:space="preserve">{{grade}}{{/subjects}}</w:t></w:r></w:p></w:tc></w:tr>`;
  const tbl = `<w:tbl><w:tblPr/>${row('Subject', 'Marks', 'Grade')}${loopRow}</w:tbl>`;
  const buf = makeDocx(tbl);
  const out = renderDocx(buf, {
    subjects: [
      { subject_name: 'Maths', marks_obtained: 82, grade: 'A' },
      { subject_name: 'English', marks_obtained: 74, grade: 'B' },
    ],
  });
  const xml = docText(out);
  assert(xml.includes('Maths') && xml.includes('82') && xml.includes('English') && xml.includes('74'));
  assert.strictEqual((xml.match(/<w:tr>/g) || []).length, 3); // header + 2 data rows
});

ok('{{#each subjects}} normalized across split runs', () => {
  // simulate Word splitting the tags across runs; open in cell 1, close in cell 2
  const tbl = `<w:tbl><w:tblPr/>${row('S', 'M')}<w:tr><w:tc><w:tcPr/><w:p><w:r><w:t>{{#ea</w:t></w:r><w:r><w:t>ch subjects}}{{subject_name}}</w:t></w:r></w:p></w:tc><w:tc><w:tcPr/><w:p><w:r><w:t xml:space="preserve">{{marks_obtained}}{{/ea</w:t></w:r><w:r><w:t>ch}}</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`;
  const buf = makeDocx(tbl);
  const out = renderDocx(buf, { subjects: [{ subject_name: 'Kinyarwanda', marks_obtained: 90 }] });
  const xml = docText(out);
  assert(xml.includes('Kinyarwanda') && xml.includes('90'));
});

ok('line breaks preserved', () => {
  const buf = makeDocx(p('{{class_teacher_comment}}'));
  const out = renderDocx(buf, { class_teacher_comment: 'Line one\nLine two' });
  assert(docText(out).includes('<w:br/>'));
});

console.log('— table fill —');
ok('mapped subjects table cloned per subject', () => {
  const tbl = `<w:tbl><w:tblPr/>${row('Subjects', 'CAT', 'EXAM', 'TOTAL', '%')}${row('', '', '', '', '')}</w:tbl>`;
  const buf = makeDocx(tbl);
  const spec = { tableIndex: 0, templateRow: 1, columns: { 0: 'subject_name', 1: 'marks_obtained', 2: 'exam_marks', 3: 'total_marks', 4: 'percentage' } };
  const zip = new PizZip(buf);
  const xml = zip.file('word/document.xml').asText();
  const filled = fillSubjectTable(xml, spec, [
    { subject_name: 'Maths', marks_obtained: '80', exam_marks: '70', total_marks: '75', percentage: '75' },
    { subject_name: 'SRS', marks_obtained: '60', exam_marks: '66', total_marks: '63', percentage: '63' },
    { subject_name: 'English', marks_obtained: '88', exam_marks: '90', total_marks: '89', percentage: '89' },
  ]);
  const matrix = tableToMatrix(tableRanges(filled)[0].xml);
  assert.strictEqual(matrix.length, 4);
  assert.strictEqual(matrix[1][0], 'Maths');
  assert.strictEqual(matrix[3][2], '90');
});

console.log('— label fill —');
ok('label line filled', () => {
  const buf = makeDocx(p('Student Name: …………………………') + p('Class: ______'));
  let xml = docText(buf);
  xml = fillLabels(xml, [
    { match: 'Student Name', label: 'Student Name', value: 'Aline U.' },
    { match: 'Class', label: 'Class', value: 'P6A' },
  ]);
  assert(xml.includes('Aline U.') && xml.includes('P6A'));
});

ok('named subject rows: fills only blank cells, never touches their text', () => {
  const mk = (name, cat, tot) => `<w:tr>${cell(name)}${cell(cat)}${cell(tot)}</w:tr>`;
  const tbl = `<w:tbl><w:tblPr/>${row('SUBJECT', 'CAT /50', 'TOTAL /100')}
    ${mk('Mathematics', '', '')}${mk('English', 'their note', '')}${mk('Geography', '', '')}</w:tbl>`;
  const spec = { tableIndex: 0, templateRow: 1, columns: { 0: 'subject_name', 1: 'marks_obtained', 2: 'total_marks' }, unmatched: [] };
  const rows = [
    { subject_name: 'Mathematics', marks_obtained: '41', total_marks: '82', percentage: '82', _pct: 82 },
    { subject_name: 'English', marks_obtained: '35', total_marks: '70', percentage: '70', _pct: 70 },
    { subject_name: 'SET', marks_obtained: '48', total_marks: '96', percentage: '96', _pct: 96 },
  ];
  const xml = fillSubjectTable(tbl, spec, rows);
  // their subject names kept verbatim, no rows added/removed
  assert.strictEqual((xml.match(/<w:tr>/g) || []).length, 4, 'row count unchanged');
  assert(xml.includes('Mathematics') && xml.includes('English') && xml.includes('Geography'));
  // denominator honouring: CAT /50 → 82% → 41; TOTAL /100 → 82
  assert(xml.includes('>41<'), 'cat scaled to /50 denominator');
  assert(xml.includes('>82<'), 'total scaled to /100 denominator');
  // their written cell content preserved
  assert(xml.includes('their note'), 'existing cell text never overwritten');
  // English total blank filled (70), Geography (no data) left untouched, SET unmatched
  assert(xml.includes('>70<'));
  assert.deepStrictEqual(spec.unmatched, ['SET']);
});

ok('term columns fill per-subject term averages', () => {
  const tbl = `<w:tbl><w:tblPr/>${row('SUBJECT', 'Term I', 'Term II', 'Term III')}
    <w:tr>${cell('Mathematics')}${cell('')}${cell('')}${cell('')}</w:tr></w:tbl>`;
  const spec = { tableIndex: 0, templateRow: 1, columns: { 0: 'subject_name', 1: 'term1_average', 2: 'term2_average', 3: 'term3_average' }, unmatched: [] };
  const rows = [{ subject_name: 'Mathematics', term_scores: [80, 75, 88], term1_average: '80', term2_average: '75', term3_average: '88', _pct: 81 }];
  const xml = fillSubjectTable(tbl, spec, rows);
  assert(xml.includes('>80<') && xml.includes('>75<') && xml.includes('>88<'), 'each term in its own column');
});

console.log('— analysis —');
const analysisBuf = makeDocx(
  p('{{school_name}}') +
  p('Student Name: …………………………') +
  p('{{student_name}}') +
  `<w:tbl><w:tblPr/>${row('Subjects', 'CAT /100', 'EXAM /100', 'TOTAL', 'GRADE')}${row('{{subject_name}}', '{{marks_obtained}}', '{{exam_marks}}', '{{total_marks}}', '{{grade}}')}</w:tbl>` +
  p('{{class_teacher_comment}}')
);
ok('detects placeholders + subjects table + labels', () => {
  const a = analyzeDocx(analysisBuf, 'tpl.docx');
  assert(a.ok);
  assert(a.placeholders.includes('student_name') && a.placeholders.includes('school_name'));
  assert(a.subjects_table && a.subjects_table.table_index === 0);
  assert(a.detected_fields.some((d) => d.doc_field === 'Student Name'));
  assert(a.suggested_mappings.find((m) => m.doc_field === 'student_name')?.suggested_field === 'student_name');
});

ok('invalid file rejected', () => {
  const a = analyzeDocx(Buffer.from('not a zip'), 'x.docx');
  assert.strictEqual(a.ok, false);
});

ok('rendered output has no empty <w:t> nodes (Word repair fix)', () => {
  const buf = makeDocx(p('{{empty_a}}') + p('x{{empty_b}}y') + p('{{empty_c}}{{empty_d}}'));
  const out = renderDocx(buf, { empty_a: '', empty_b: '', empty_c: '', empty_d: '' });
  const xml = docText(out);
  assert(!/<w:t\/>/.test(xml), 'no self-closed <w:t/>');
  assert(!/<w:t\b[^>]*><\/w:t>/.test(xml), 'no empty <w:t ..></w:t>');
});

ok('inline drawings get wp:docPr inserted when missing', () => {
  const inline = `<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="10" cy="10"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="u"/></a:graphic></wp:inline></w:drawing></w:r>`;
  const buf = makeDocx(`<w:p>${inline}</w:p>${p('{{student_name}}')}`);
  const out = renderDocx(buf, { student_name: 'X' });
  assert(docText(out).includes('<wp:docPr'), 'docPr inserted');
});

ok('mergeDocxPages appends back page after page break', () => {
  const front = makeDocx(p('FRONT {{student_name}}') + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>');
  const back = makeDocx(p('BACK parent signature') + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>');
  const merged = mergeDocxPages(front, back);
  const xml = docText(merged);
  assert(xml.includes('FRONT {{student_name}}'), 'front content kept');
  assert(xml.includes('BACK parent signature'), 'back content appended');
  assert(xml.includes('w:type="page"'), 'page break inserted');
  assert.strictEqual((xml.match(/<w:sectPr/g) || []).length, 1, 'only one sectPr (front)');
  assert(xml.indexOf('FRONT') < xml.indexOf('w:type="page"') && xml.indexOf('w:type="page"') < xml.indexOf('BACK'), 'order: front → break → back');
  // merged output still renders placeholders
  const out = renderDocx(merged, { student_name: 'Aline' });
  assert(docText(out).includes('Aline') && !docText(out).includes('{{student_name}}'));
  // no back content → front returned unchanged
  const same = mergeDocxPages(front, makeDocx(''));
  assert.strictEqual(docText(same).includes('BACK'), false);
});

ok('embedImagePlaceholders swaps {{photo}} for an inline drawing', () => {
  const { embedImagePlaceholders } = require('../lib/docxEngine');
  const PizZip = require('pizzip');
  // tiny 1x1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const tmp = require('path').join(require('os').tmpdir(), `test-photo-${Date.now()}.png`);
  require('fs').writeFileSync(tmp, png);
  const buf = makeDocx(p('{{photo}}') + p('{{student_name}}'));
  const out = embedImagePlaceholders(buf, [{ docField: 'photo', imagePath: tmp }]);
  const z = new PizZip(out);
  const xml = z.file('word/document.xml').asText();
  assert(!xml.includes('{{photo}}'), 'photo token removed');
  assert(xml.includes('<w:drawing>'), 'drawing inserted');
  assert(xml.includes('r:embed="rId'), 'image rel referenced');
  assert(z.file('word/media/uclass-img-1.png'), 'media part added');
  assert(z.file('word/_rels/document.xml.rels').asText().includes('relationships/image'), 'rels entry added');
  // still renders + Word-safe afterwards
  const rendered = renderDocx(out, { student_name: 'Aline' });
  const rx = docText(rendered);
  assert(rx.includes('Aline') && rx.includes('<wp:docPr'), 'render keeps drawing, docPr present');
  require('fs').unlinkSync(tmp);
});

console.log('— full pipeline —');
ok('generateReportDocx end-to-end', () => {
  const data = {
    student_name: 'Aline U.', class_name: 'P6A', academic_year: '2025-2026',
    school_name: 'Bright School',
    subjects: [{ subject_name: 'Maths', marks_obtained: 80, exam_marks: 70, percentage: 75, total_marks: 75, grade: 'B', teacher_comment: 'Good' }],
    class_teacher_comment: 'Hardworking.',
  };
  const mappings = [
    { doc_field: 'student_name', uclass_field: 'student_name', confirmed: true, kind: 'placeholder' },
  ];
  const analysis = analyzeDocx(analysisBuf, 'tpl.docx');
  const { buffer } = generateReportDocx(analysisBuf, mappings, analysis, data, G.mergeConfig(null));
  const xml = docText(buffer);
  assert(xml.includes('Bright School') && xml.includes('Aline U.') && xml.includes('Maths') && xml.includes('Hardworking.'));
});

ok('renderData aliasing ({{student}} → student_name)', () => {
  const buf = makeDocx(p('Name: {{student}}'));
  const data = { student_name: 'Mutoni J.', subjects: [] };
  const mappings = [{ doc_field: 'student', uclass_field: 'student_name', confirmed: true, kind: 'placeholder' }];
  const { buffer } = generateReportDocx(buf, mappings, { placeholders: ['student'] }, data, G.mergeConfig(null));
  assert(docText(buffer).includes('Mutoni J.'));
});

console.log('— grading engine —');
ok('grade boundaries', () => {
  const cfg = G.mergeConfig(null);
  assert.strictEqual(G.getGrade(80, cfg), 'A');
  assert.strictEqual(G.getGrade(65, cfg), 'B');
  assert.strictEqual(G.getGrade(50, cfg), 'C');
  assert.strictEqual(G.getGrade(39.9, cfg), 'E');
  const custom = G.mergeConfig({ grades: [{ grade: 'D1', min: 90 }, { grade: 'D2', min: 80 }] });
  assert.strictEqual(G.getGrade(85, custom), 'D2');
  assert.strictEqual(G.getGrade(95, custom), 'D1');
});

ok('weighted cat/exam + missing not zero', () => {
  const cfg = G.mergeConfig({ cat_weight: 1, exam_weight: 1 });
  assert.strictEqual(G.subjectTotal(80, 60, cfg).pct, 70);
  const r = G.subjectTotal(80, null, cfg); // exam missing → not treated as 0
  assert.strictEqual(r.pct, 80);
  assert.deepStrictEqual(r.missing, ['exam']);
  assert.strictEqual(G.subjectTotal(null, null, cfg).pct, null);
});

ok('annual weighted terms', () => {
  const cfg = G.mergeConfig({ term_weights: [1, 1, 2], decimals: 1 });
  const r = G.annualAverage([80, 60, 90], cfg);
  assert.strictEqual(r.pct, 80); // (80+60+180)/4
  const r2 = G.annualAverage([80, null, 90], cfg);
  assert.strictEqual(r2.pct, 86.7); // (80+180)/3
  assert.deepStrictEqual(r2.missing, [1]);
});

ok('mark validation', () => {
  assert.strictEqual(G.validateMark(110, 100), 'Mark 110 exceeds maximum 100');
  assert.strictEqual(G.validateMark(50, 100), null);
  assert.strictEqual(G.validateMark(null, 100), null);
});

ok('promotion', () => {
  const cfg = G.mergeConfig({ promotion_min_average: 50 });
  assert.strictEqual(G.promotionStatus(60, cfg), 'Promoted');
  assert.strictEqual(G.promotionStatus(30, cfg), 'Not promoted');
  assert.strictEqual(G.promotionStatus(60, G.mergeConfig(null)), null);
});

console.log('— term placement —');
// stub the DB so report-data helpers load without a connection
require.cache[require.resolve('../db')] = { id: 'db', filename: 'db', loaded: true, exports: { query: async () => ({ rows: [] }) } };
const { termNumber, numberedSheets } = require('../lib/reportData');
const { printedSubjects } = require('../lib/reportRender');

ok('term labels resolve to their number; other words never do', () => {
  assert.deepStrictEqual(['Term I', 'II', 'term 3', 'Second term', 'Term II 2026', '1st term'].map(termNumber), [1, 2, 3, 2, 2, 1]);
  assert.deepStrictEqual(['Year', '', null, 'Marks 2026'].map(termNumber), [null, null, null, null]);
});

ok('duplicate Term I sheets never become Term II', () => {
  const s = numberedSheets([{ id: 3, name: 'Term I', active: true }, { id: 4, name: 'Term I', active: false }]);
  assert.deepStrictEqual(s.map((x) => [x.id, x.term]), [[3, 1]]);
  const s2 = numberedSheets([{ id: 1, name: 'Term I' }, { id: 9, name: 'Term III', active: true }]);
  assert.deepStrictEqual(s2.map((x) => [x.id, x.term]), [[1, 1], [9, 3]]);
});

const span = (t, n) => `<w:tc><w:tcPr><w:gridSpan w:val="${n}"/></w:tcPr>${p(t)}</w:tc>`;
const SUBS = ['EU', 'ET', 'TOT', '%', 'GR'];
const blanks = (n) => Array(n).fill('___');
const termCard = makeDocx(
  `<w:tbl><w:tblPr/>${row('Academic Year', '____')}</w:tbl>` +
  `<w:tbl><w:tblPr/><w:tr>${cell('SUBJECT')}${cell('MAX')}${span('TERM 1', 5)}${span('TERM 2', 5)}${span('TERM 3', 5)}${span('ANNUAL', 4)}</w:tr>` +
  `${row('', '', ...SUBS, ...SUBS, ...SUBS, 'TOT', 'MAX', '%', 'GR')}` +
  `${row('English', '_____', ...blanks(19))}${row('Social Studies &amp; Religious Education', '_____', ...blanks(19))}${row('Other: ____', '_____', ...blanks(19))}${row('TOTAL', '_____', ...blanks(19))}</w:tbl>` +
  `<w:tbl><w:tblPr/>${row('Indicator', 'Term 1', 'Term 2', 'Term 3', 'Annual')}${row('Percentage', '____', '____', '____', '____')}</w:tbl>` +
  `<w:tbl><w:tblPr/>${row('Term 1 comment', '')}${row('Term 2 comment', '')}${row('Overall / annual comment', '')}</w:tbl>` +
  `<w:tbl><w:tblPr/>${row('Academic Year', '____')}</w:tbl>`);
const fillTermCard = (data) => {
  const a = analyzeDocx(termCard, 't.docx');
  const mappings = a.suggested_mappings.filter((m) => m.suggested_field).map((m) => ({ doc_field: m.doc_field, uclass_field: m.suggested_field, context: m.context }));
  const { buffer } = generateReportDocx(termCard, mappings, a, data, G.mergeConfig(null));
  return tableRanges(docText(buffer)).map((t) => tableToMatrix(t.xml));
};
const t1 = { cat: 30, cat_out: 40, exam: null, exam_out: null, total: 30, max: 40, pct: 75, grade: 'B' };
const t2 = { cat: 20, cat_out: 40, exam: null, exam_out: null, total: 20, max: 40, pct: 50, grade: 'C' };

ok('Term 2 report: each term in its own columns, MAX holds the maximum', () => {
  const T = fillTermCard({
    current_term: 2, term_averages: { 1: 75, 2: 50, 3: null }, overall_average: 50, class_teacher_comment: 'Good', academic_year: '2026-2027',
    subjects: [{ subject_name: 'English', out_of: 40, total_marks: 50, percentage: 50, term1: t1, term2: t2, term3: null, period: t2, annual: null }],
  });
  assert.deepStrictEqual(T[1][2].slice(0, 12), ['English', '40', '30', '___', '30', '75', 'B', '20', '___', '20', '50', 'C']);
  assert(T[1][2].slice(12).every((c) => c === '___'), 'term 3 and annual stay blank');
  assert.deepStrictEqual(T[1][5].slice(0, 12), ['TOTAL', '40', '30', '___', '30', '75', 'B', '20', '___', '20', '50', 'C']);
  assert.deepStrictEqual(T[2][1], ['Percentage', '75', '50', '____', '____']);
  assert.deepStrictEqual(T[3].map((r) => r[1]), ['', 'Good', '']);
  assert.strictEqual(T[4][0][1], '2026-2027', 'repeated label on the back page filled');
});

ok('no marks and no school year: the card keeps its own blanks', () => {
  const T = fillTermCard({
    current_term: 1, term_averages: {}, academic_year: '',
    subjects: [{ subject_name: 'English', out_of: null, maximum_marks: 100, percentage: null, term1: null, term2: null, term3: null, period: null, annual: null }],
  });
  assert.strictEqual(T[1][2][1], '_____', 'no invented maximum');
  assert.strictEqual(T[0][0][1], '____');
});

ok('card with printed MAX: its maxima, scale, totals and blanks drive the result', () => {
  const br = (...l) => `<w:p><w:r>${l.map((x) => `<w:t xml:space="preserve">${x}</w:t>`).join('<w:br/>')}</w:r></w:p>`;
  const card = makeDocx(
    br('PROVINCE / CITY: ______', 'DISTRICT: ______') + p('REGISTRATION ID (NESA/SDMS): ______') + p('TERM:  [  ] Term 1    [  ] Term 2') +
    p('POSITION IN CLASS:  ____  out of  ____') +
    `<w:tbl><w:tblPr/><w:tr>${cell('SUBJECT')}${span('MAXIMUM', 3)}${span('TERM ____ / 20___ - 20___', 5)}</w:tr>` +
    `${row('', 'CAT', 'ET', 'TOT', 'CAT', 'ET', 'TOT', '%', 'GR')}${row('Conduct', '', '', '40', '', '', '..... / 40', '', '')}` +
    `${row('English', '80', '80', '160', '', '', '', '', '')}${row('Creative Arts', '20', '20', '40', '', '', '', '', '')}` +
    `${row('TOTAL', '100', '100', '200', '', '', '', '', '')}${row('PERCENTAGE (%)', '', '', '', '', '', '', '____%', '')}</w:tbl>` +
    `<w:tbl><w:tblPr/>${row('Final Grade (%)', '100-80', '79-75', '74-60', '59-00')}${row('Letter Grade', 'A', 'B', 'E', 'F')}</w:tbl>`);
  const { withCardGrades } = require('../lib/reportRender');
  const cfg = withCardGrades(G.mergeConfig(null), card);
  assert.deepStrictEqual([90, 76, 63.8, 20].map((n) => G.getGrade(n, cfg)), ['A', 'B', 'E', 'F']);
  const det = (cat, exam, pct) => ({ cat, cat_out: 40, exam, exam_out: 100, total: cat + exam, max: 140, pct, grade: G.getGrade(pct, cfg) });
  const a = analyzeDocx(card, 'm.docx');
  const run = (subjects) => {
    const { buffer } = generateReportDocx(card, [], a, {
      current_term: 1, term_name: 'Term I', academic_year: '2026-2027', school_district: 'Muhanga', class_position: 3, class_size: 44, subjects,
    }, cfg);
    return { x: docText(buffer), T: tableToMatrix(tableRanges(docText(buffer))[0].xml) };
  };
  const en = { subject_name: 'English', out_of: 140, period: det(20, 70, 60) };
  const { x, T } = run([en, { subject_name: 'Creative Arts', out_of: 140, period: det(40, 80, 90) }]);
  assert.deepStrictEqual(T[3], ['English', '80', '80', '160', '40', '56', '96', '60', 'E']);
  assert.deepStrictEqual(T[5], ['TOTAL', '100', '100', '200', '60', '72', '132', '', '']);
  assert.deepStrictEqual(T[6].slice(7), ['66%', 'E']);
  assert.strictEqual(T[2][6], '..... / 40', 'conduct is not a subject');
  assert(x.includes('PROVINCE / CITY: ______<') && x.includes('DISTRICT: Muhanga<'));
  assert(x.includes('(NESA/SDMS): ______<'), 'official registration number never guessed');
  assert(x.includes('[X] Term 1    [  ] Term 2') && x.includes('POSITION IN CLASS:  3  out of  44'));
  const part = run([en]).T;
  assert.deepStrictEqual(part[5].slice(4), ['', '', '', '', ''], 'no total while a subject has no marks');
  assert.strictEqual(part[6][7], '____%');
});

ok('empty drawn cells are filled in place with the neighbour style; PDF grid follows cell widths', () => {
  const { setCellText, syncTableGrids } = require('../lib/docxEngine');
  const out = setCellText('<w:tc><w:tcPr></w:tcPr><w:p/></w:tc>', '5', { rPr: '<w:rPr><w:b/></w:rPr>', pPr: '<w:pPr><w:jc w:val="center"/></w:pPr>', vAlign: '<w:vAlign w:val="center"/>' });
  assert.strictEqual((out.match(/<w:p[ >]/g) || []).length, 1);
  assert(!/<w:p\/>/.test(out) && out.includes('<w:b/>') && out.includes('w:val="center"/></w:tcPr>'));
  const c = (w) => `<w:tc><w:tcPr><w:tcW w:type="dxa" w:w="${w}"/></w:tcPr>${p('x')}</w:tc>`;
  const t = syncTableGrids(`<w:tbl><w:tblGrid><w:gridCol w:w="50"/><w:gridCol w:w="50"/></w:tblGrid><w:tr>${c(80)}${c(20)}</w:tr></w:tbl>`);
  assert(t.includes('<w:gridCol w:w="80"/><w:gridCol w:w="20"/>'));
});

ok('card subjects come from the uploaded card', () => {
  assert.deepStrictEqual(printedSubjects(termCard, analyzeDocx(termCard, 't.docx')), ['English', 'Social Studies & Religious Education']);
});

ok('every school vocabulary lands test marks and exam marks in their own columns — never swapped', () => {
  const cardFor = (group, subs) => makeDocx(
    '<w:tbl><w:tblPr/><w:tr>' + cell('SUBJECT') + span(group, subs.length) + '</w:tr>' +
    row('', ...subs) + row('English', ...blanks(subs.length)) + '</w:tbl>');
  const colsOf = (group, subs) => analyzeDocx(cardFor(group, subs), 'v.docx').subjects_table.columns;
  let c = colsOf('TERM 1', ['EU', 'ET', 'TOT', '%', 'GR']);
  assert.strictEqual(c[1], 'term1_cat'); assert.strictEqual(c[2], 'term1_exam');
  c = colsOf('TERM 1', ['E.U.', 'E.T.', 'TOT', '%', 'GR']);          // punctuation variants
  assert.strictEqual(c[1], 'term1_cat'); assert.strictEqual(c[2], 'term1_exam');
  c = colsOf('TERM 1', ['END UNIT ASSESSMENT', 'END TERM ASSESSMENT', 'TOT']);
  assert.strictEqual(c[1], 'term1_cat'); assert.strictEqual(c[2], 'term1_exam');
  c = colsOf('TERM 1', ['TEST', 'EXAM', 'TOT']);
  assert.strictEqual(c[1], 'term1_cat'); assert.strictEqual(c[2], 'term1_exam');
  c = colsOf('TERM 1', ['CAT', 'TEST', 'TOT']);                     // duplicated 'cat' labels — the last is the exam
  assert.strictEqual(c[1], 'term1_cat'); assert.strictEqual(c[2], 'term1_exam');
  c = colsOf('TERM 1', ['EXAM', 'CAT', 'TOT']);                     // explicit labels kept even reversed
  assert.strictEqual(c[1], 'term1_exam'); assert.strictEqual(c[2], 'term1_cat');
  c = colsOf('TERM 1', ['X1', 'X2', 'TOT']);                        // unlabeled — first = unit marks, last = exam
  assert.strictEqual(c[1], 'term1_cat'); assert.strictEqual(c[2], 'term1_exam');
  c = colsOf('TERM 1', ['S1', 'S2', 'S3', 'TOT']);                  // middle column never guessed
  assert.strictEqual(c[1], 'term1_cat'); assert.strictEqual(c[2], undefined); assert.strictEqual(c[3], 'term1_exam');
  c = colsOf('TRIMESTRE 2', ['EU', 'ET', 'TOT']);                   // trimester vocabulary → its own term
  assert.strictEqual(c[1], 'term2_cat'); assert.strictEqual(c[2], 'term2_exam');
  c = colsOf('1ST TERM', ['EU', 'ET', 'TOT']);
  assert.strictEqual(c[1], 'term1_cat');
  c = colsOf('TERM ___', ['EU', 'ET', 'TOT']);                      // blank term = the reported period
  assert.strictEqual(c[1], 'period_cat'); assert.strictEqual(c[2], 'period_exam');
});

ok('flat headers: end-term labels can never fall into the CAT column', () => {
  const colsOf = (heads) => analyzeDocx(makeDocx('<w:tbl><w:tblPr/>' + row(...heads) + row('English', ...blanks(heads.length - 1)) + '</w:tbl>'), 'f.docx').subjects_table.columns;
  let c = colsOf(['SUBJECT', 'CAT', 'END TERM ASSESSMENT', 'TOTAL']);
  assert.strictEqual(c[1], 'marks_obtained'); assert.strictEqual(c[2], 'exam_marks'); assert.strictEqual(c[3], 'total_marks');
  c = colsOf(['SUBJECT', 'CAT', 'TEST', 'TOTAL']);                  // dup 'cat' labels — last becomes the exam column
  assert.strictEqual(c[1], 'marks_obtained'); assert.strictEqual(c[2], 'exam_marks');
  c = colsOf(['SUBJECT', 'MARKS', 'OUT OF', 'TOTAL']);
  assert.strictEqual(c[2], 'maximum_marks');                        // 'OUT OF' is a denominator, never the obtained mark
});

ok('bottom rows: percentage, rank out of class size, and remarks are completed', () => {
  const card = makeDocx(
    '<w:tbl><w:tblPr/><w:tr>' + cell('SUBJECT') + span('MAXIMUM', 3) + span('TERM 1', 5) + '</w:tr>' +
    row('', 'EU', 'ET', 'TOT', 'EU', 'ET', 'TOT', '%', 'GR') +
    row('English', '80', '80', '160', '', '', '', '', '') +
    row('TOTAL', '80', '80', '160', '', '', '', '', '') +
    row('100%', '', '', '', '____', '', '', '___%', '') +
    row('Rank', '____ out of ____', '', '', '', '', '', '', '') +
    row('Remarks', '', '', '', '', '', '', '', '') + '</w:tbl>');
  const { withCardGrades } = require('../lib/reportRender');
  const cfg = withCardGrades(G.mergeConfig(null), card);
  const det = (cat, exam, pct) => ({ cat, cat_out: 40, exam, exam_out: 100, total: cat + exam, max: 140, pct, grade: G.getGrade(pct, cfg) });
  const a = analyzeDocx(card, 'm2.docx');
  const { buffer } = generateReportDocx(card, [], a, {
    current_term: 1, class_position: 35, class_size: 44, class_teacher_comment: 'Work harder',
    subjects: [{ subject_name: 'English', out_of: 140, term1: det(20, 70, 60), period: det(20, 70, 60) }],
  }, cfg);
  const T = tableToMatrix(tableRanges(docText(buffer))[0].xml);
  assert.deepStrictEqual(T[2].slice(0, 9), ['English', '80', '80', '160', '40', '56', '96', '60', T[2][8]]);
  assert.strictEqual(T[4][7], '60%', 'percentage row gets the class totals %');
  assert.strictEqual(T[5][1], '35 out of 44', 'rank is the position out of the class size');
  assert.strictEqual(T[6][4], 'Work harder', 'remarks land in this term\u2019s slot');
});

ok('band-pack card: only the class band page is filled and kept', () => {
  const pageBreak = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
  const bandPage = (band, clsRange, max) =>
    p(`PRIMARY LEARNER PROGRESS REPORT (${band})`) +
    p(`CLASS: ${clsRange}`) +
    `<w:tbl><w:tblPr/><w:tr>${cell('SUBJECT')}${span('MAXIMUM', 3)}${span('TERM 1', 5)}</w:tr>` +
    row('', 'EU', 'ET', 'TOT', 'EU', 'ET', 'TOT', '%', 'GR') +
    row('English', String(max / 2), String(max / 2), String(max), '', '', '', '', '') +
    row('TOTAL', String(max / 2), String(max / 2), String(max), '', '', '', '', '') + '</w:tbl>';
  const bandCard = makeDocx(
    bandPage('LOWER PRIMARY: P1 – P3', 'P1 / P2 / P3', 100) + pageBreak +
    bandPage('UPPER PRIMARY: P4 – P6', 'P4 / P5 / P6', 200) +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>');
  const a = analyzeDocx(bandCard, 'b.docx');
  assert(a.card_pages && a.card_pages.length === 2, 'two band pages detected');
  assert.strictEqual(a.card_pages[0].band, 'lower-primary');
  assert.strictEqual(a.card_pages[1].band, 'upper-primary');
  const det = { cat: 30, cat_out: 40, exam: 50, exam_out: 60, total: 80, max: 100, pct: 80, grade: 'A' };
  const data = (pnum) => ({
    current_term: 1, term_name: 'Term I', _band: { levelKey: 'primary', pnum },
    subjects: [{ subject_name: 'English', out_of: 100, term1: det, period: det }],
  });
  const cfg = G.mergeConfig(null);
  const out6 = docText(generateReportDocx(bandCard, [], a, data(6), cfg).buffer);
  assert(out6.includes('UPPER PRIMARY') && !out6.includes('LOWER PRIMARY'), 'P6 keeps only the upper-primary page');
  const T6 = tableToMatrix(tableRanges(out6)[0].xml);
  assert.strictEqual(T6[2][4], '75', 'P6 marks scaled into the upper page’s own MAX (100 cat, not 50)');
  const out2 = docText(generateReportDocx(bandCard, [], a, data(2), cfg).buffer);
  assert(out2.includes('LOWER PRIMARY') && !out2.includes('UPPER PRIMARY'), 'P2 keeps only the lower-primary page');
  const T2 = tableToMatrix(tableRanges(out2)[0].xml);
  assert.strictEqual(T2[2][4], '37.5', 'P2 marks scaled into the lower page’s MAX (50 cat)');
  const out0 = docText(generateReportDocx(bandCard, [], a, data(null), cfg).buffer);
  assert(out0.includes('LOWER PRIMARY') && out0.includes('UPPER PRIMARY'), 'no band match keeps the whole document');
});

console.log(`\n${pass} checks passed${process.exitCode ? ' — FAILURES above' : ''}`);
