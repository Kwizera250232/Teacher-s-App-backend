/**
 * DOCX → PDF conversion via LibreOffice headless (soffice).
 * Detects the binary once; unavailable → callers keep the .docx and warn.
 * Set SOFFICE_PATH in .env to point at a custom install.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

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

/** Convert one docx to pdf in outDir. Resolves to pdf path or null. */
function convertToPdf(docxPath, outDir, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const bin = findSoffice();
    if (!bin) return resolve(null);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    const child = spawn(bin, [
      '--headless', '--norestore', '--nolockcheck', '--nologo',
      '--convert-to', 'pdf', '--outdir', outDir, docxPath,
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
