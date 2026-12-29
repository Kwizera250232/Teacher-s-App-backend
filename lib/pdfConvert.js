/**
 * DOCX → PDF conversion via LibreOffice headless (soffice).
 * Detects the binary once; unavailable → callers keep the .docx and warn.
 * Set SOFFICE_PATH in .env to point at a custom install.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PizZip = require('pizzip');
const { syncTableGrids } = require('./docxEngine');

const CANDIDATES = [
  process.env.SOFFICE_PATH,
  'soffice',
  'libreoffice',
  'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
  'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
  '/usr/bin/soffice',
  '/usr/local/bin/soffice',
  '/opt/libreoffice/program/soffice',
  '/Applications/LibreOffice.app/Contents/MacOS/soffice',
].filter(Boolean);

let resolved;

function findSoffice() {
  if (resolved !== undefined) return resolved;
  resolved = null;
  for (const c of CANDIDATES) {
    try {
      if (c.includes(path.sep) || c.includes('/') || c.includes('\\')) {
        if (fs.existsSync(c)) { resolved = c; break; }
      } else {
        resolved = c; // bare name — resolved at spawn; failure handled there
        break;
      }
    } catch (_) { /* keep looking */ }
  }
  return resolved;
}

function isAvailable() {
  return findSoffice() !== null;
}

/** Temporary copy whose tables keep their Word column widths in LibreOffice. */
function printableCopy(docxPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcpdf-'));
  const copy = path.join(dir, path.basename(docxPath));
  try {
    const zip = new PizZip(fs.readFileSync(docxPath));
    zip.file('word/document.xml', syncTableGrids(zip.file('word/document.xml').asText()));
    fs.writeFileSync(copy, zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' }));
  } catch (e) {
    console.error('[pdf] converting the document as is:', e.message);
    fs.copyFileSync(docxPath, copy);
  }
  return { dir, copy };
}

/** Convert one docx to pdf in outDir. Resolves to pdf path or null. */
function convertToPdf(docxPath, outDir, timeoutMs = 60000) {
  return new Promise((done) => {
    const bin = findSoffice();
    if (!bin) return done(null);
    const { dir, copy } = printableCopy(docxPath);
    const resolve = (v) => { fs.rm(dir, { recursive: true, force: true }, () => {}); done(v); };
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    const child = spawn(bin, [
      '--headless', '--norestore', '--nolockcheck', '--nologo',
      '--convert-to', 'pdf', '--outdir', outDir, copy,
    ], { windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      resolve(null);
    }, timeoutMs);
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        console.error('[soffice] convert failed:', stderr.slice(-300));
        return resolve(null);
      }
      const pdfPath = path.join(outDir, `${path.basename(docxPath, path.extname(docxPath))}.pdf`);
      resolve(fs.existsSync(pdfPath) ? pdfPath : null);
    });
  });
}

module.exports = { isAvailable, convertToPdf, findSoffice };
