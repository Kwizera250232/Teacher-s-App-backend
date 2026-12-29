/**
 * Builds a realistic Rwandan primary-school report card DOCX template
 * (NESA-style, INDATWA SCHOOL RUBENGERA) for production upload testing.
 * Exercises: merged cells, tables, {{placeholders}}, {{#subjects}} loop row,
 * footer part, embedded image, page break, signature block.
 * Usage: node scripts/make-real-card.js out.docx
 */
const PizZip = require('pizzip');
const fs = require('fs');

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

const p = (text, opts = '') => `<w:p><w:pPr>${opts}</w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const pB = (text, opts = '') => `<w:p><w:pPr>${opts}</w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const cell = (inner, props = '') => `<w:tc><w:tcPr>${props}<w:tcW w:w="0" w:type="auto"/></w:tcPr>${inner}</w:tc>`;
const row = (...cells) => `<w:tr>${cells.join('')}</w:tr>`;

// 1x1 px PNG (school logo stand-in)
const LOGO_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const headerTable = `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>
${row(
  cell(pB('REPUBLIC OF RWANDA'), ''),
  cell(`<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="457200" cy="457200"/><wp:docPr id="1" name="logo"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="1" name="logo"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:ext cx="457200" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`, ''),
  cell(pB('MINISTRY OF EDUCATION'), '')
)}
${row(
  cell(`${pB('{{school_name}}')} ${p('District: {{school_district}}')}`, '<w:gridSpan w:val="3"/>')
)}
</w:tbl>`;

const subjectsTable = `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>
${row(
  cell(pB('SUBJECT')), cell(pB('CAT /50')), cell(pB('EXAM /50')), cell(pB('TOTAL /100')), cell(pB('%')), cell(pB('GRADE')), cell(pB('REMARKS'))
)}
${row(
  cell(p('{{#subjects}}{{subject_name}}')), cell(p('{{marks_obtained}}')), cell(p('{{exam_marks}}')), cell(p('{{total_marks}}')), cell(p('{{percentage}}')), cell(p('{{grade}}')), cell(p('{{teacher_comment}}{{/subjects}}'))
)}
</w:tbl>`;

const body = `
${headerTable}
${pB('STUDENT\'S MID-TERM REPORT CARD — {{period_name}}', '<w:jc w:val="center"/>')}
${p('Student Names: {{student_name}}')}
${p('Class: {{class_name}}    Academic Year: {{academic_year}}    Term: {{term_name}}')}
${p('Date of Birth: {{student_date_of_birth}}')}
${subjectsTable}
${pB('Summary')}
${p('Total Marks: {{total_marks}} / {{maximum_marks}}        Overall Average: {{overall_average}}%        Grade: {{overall_grade}}')}
${p('Position in Class: {{class_position}} out of {{class_size}}')}
${p('Attendance: {{attendance_present}} days present out of {{attendance_total}} school days ({{attendance_percent}}%)')}
${p('Conduct: {{conduct}}')}
${pB('Class Teacher\'s Comment:')}
${p('{{class_teacher_comment}}')}
${pB('Head Teacher\'s Comment:')}
${p('{{head_teacher_comment}}')}
${p('Promotion: {{promotion_status}}')}
${p('')}
${p('Class Teacher signature: ____________        Head Teacher signature: ____________        Date: {{date_today}}')}
<w:p><w:r><w:br w:type="page"/></w:r></w:p>
${pB('PARENT/GUARDIAN ACKNOWLEDGEMENT', '<w:jc w:val="center"/>')}
${p('I confirm that I have received and reviewed my child\'s report card for {{term_name}} {{academic_year}}.')}
${p('Parent/Guardian name: ____________________________    Signature: ____________    Date: __________')}
<w:sectPr><w:footerReference w:type="default" r:id="rId3"/></w:sectPr>`;

const footer = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="${W}">${pB('{{school_name}} — Official school document — {{academic_year}}', '<w:jc w:val="center"/>')}</w:ftr>`;

const zip = new PizZip();
zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.footer+xml"/></Types>`);
zip.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`);
zip.file('word/_rels/document.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="${R}/image" Target="media/logo.png"/><Relationship Id="rId3" Type="${R}/footer" Target="footer1.xml"/></Relationships>`);
zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${body}</w:body></w:document>`);
zip.file('word/footer1.xml', footer);
zip.file('word/media/logo.png', LOGO_PNG);

const out = process.argv[2] || 'indatwa-report-card.docx';
fs.writeFileSync(out, zip.generate({ type: 'nodebuffer' }));
console.log('wrote', out);
