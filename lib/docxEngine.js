/**
 * DOCX report-card engine.
 *
 * Three fill strategies, in priority order:
 *  1. Placeholders — {{field}} scalars, {{#subjects}}…{{/subjects}} row loops,
 *     {{#each subjects}}…{{/each}} sugar (normalized before rendering),
 *     {{#section}}…{{/section}} optional sections (rendered only when truthy).
 *  2. Table fill — a mapped "subjects table" gets its template row cloned per
 *     subject and each mapped column filled (no placeholders needed).
 *  3. Label fill — a "Label:" paragraph/cell gets its value appended.
 *
 * The school's own DOCX stays authoritative: we only rewrite text nodes,
 * never styles, images, headers/footers or page setup.
 */
const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');

const CONTENT_PART_RE = /^word\/(document|header\d+|footer\d+)\.xml$/;

const XML_ESC = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c])
  );

/** Ordered (start,end,innerStart,innerEnd) of every <w:t> node in `xml`. */
function textNodes(xml) {
  const re = /<w:t\b[^>]*>[\s\S]*?<\/w:t>/g;
  const out = [];
  let m;
  while ((m = re.exec(xml))) {
    const innerStart = xml.indexOf('>', m.index) + 1;
    out.push({ start: m.index, end: re.lastIndex, innerStart, innerEnd: re.lastIndex - 6 });
  }
  return out;
}

/** Concatenated display text of a paragraph (or any xml fragment). */
function fragmentText(xml) {
  return textNodes(xml).map((n) => xml.slice(n.innerStart, n.innerEnd)).join('');
}

/** Split an XML document into top-level <w:p> paragraph ranges. */
function paragraphRanges(xml) {
  const re = /<w:p\b[^>]*?(?:\/>|>[\s\S]*?<\/w:p>)/g;
  const out = [];
  let m;
  while ((m = re.exec(xml))) out.push({ start: m.index, end: re.lastIndex, xml: m[0] });
  return out;
}

/**
 * Rewrite {{#each X}} / {{/each X}} / {{/each}} tokens into docxtemplater's
 * {{#X}} / {{/X}} form. Tokens may be split across several <w:t> runs, so we
 * work on each paragraph's joined text and push edits back into the runs.
 */
function normalizeEachTags(xml) {
  const paras = paragraphRanges(xml);
  // First pass: find each-tokens in document order, resolve bare {{/each}}
  // names against a stack (docxtemplater closes need the section name).
  const edits = []; // {paraIdx, t0, t1, replacement}
  const stack = [];
  const tokenRe = /\{\{\s*(#each\s+([A-Za-z0-9_.]+)|\/each(?:\s+([A-Za-z0-9_.]+))?)\s*\}\}/g;
  for (let pi = 0; pi < paras.length; pi++) {
    const p = paras[pi];
    const nodes = textNodes(p.xml);
    if (!nodes.length) continue;
    const joined = nodes.map((n) => p.xml.slice(n.innerStart, n.innerEnd)).join('');
    let m;
    while ((m = tokenRe.exec(joined))) {
      let replacement;
      if (m[2]) {
        stack.push(m[2]);
        replacement = `{{#${m[2]}}}`;
      } else {
        const name = m[3] || stack.pop() || 'subjects';
        replacement = `{{/${name}}}`;
      }
      edits.push({ pi, nodes, p, t0: m.index, t1: m.index + m[0].length, replacement });
    }
  }
  // Second pass: apply edits per paragraph (last-to-first keeps offsets valid)
  const byPara = new Map();
  for (const e of edits) {
    if (!byPara.has(e.pi)) byPara.set(e.pi, []);
    byPara.get(e.pi).push(e);
  }
  const rebuilt = new Map();
  for (const [pi, list] of byPara) {
    const p = paras[pi];
    const nodes = textNodes(p.xml);
    const pieces = nodes.map((n) => p.xml.slice(n.innerStart, n.innerEnd));
    const paraEdits = list.sort((a, b) => b.t0 - a.t0);
    for (const e of paraEdits) {
      // walk node offsets in joined space
      let acc = 0;
      const spans = pieces.map((t) => {
        const s = { start: acc, end: acc + t.length };
        acc += t.length;
        return s;
      });
      let first = true;
      for (let i = 0; i < spans.length; i++) {
        const s = spans[i];
        const lo = Math.max(e.t0, s.start);
        const hi = Math.min(e.t1, s.end);
        if (lo >= hi) continue;
        if (first) {
          pieces[i] = pieces[i].slice(0, lo - s.start) + e.replacement + pieces[i].slice(hi - s.start);
          first = false;
        } else {
          pieces[i] = pieces[i].slice(0, lo - s.start) + pieces[i].slice(hi - s.start);
        }
      }
    }
    // rebuild paragraph xml with edited inner texts
    let out = p.xml;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      out = out.slice(0, n.innerStart) + XML_ESC(pieces[i]) + out.slice(n.innerEnd);
    }
    rebuilt.set(pi, out);
  }
  if (!rebuilt.size) return xml;
  let result = '';
  let cursor = 0;
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i];
    result += xml.slice(cursor, p.start) + (rebuilt.get(i) ?? p.xml);
    cursor = p.end;
  }
  return result + xml.slice(cursor);
}

/** Load a DOCX buffer → { zip, partNames[] } with {{#each}} normalized. */
function loadDocx(buffer) {
  const zip = new PizZip(buffer);
  for (const name of Object.keys(zip.files)) {
    if (!CONTENT_PART_RE.test(name)) continue;
    const xml = zip.file(name).asText();
    const fixed = normalizeEachTags(xml);
    if (fixed !== xml) zip.file(name, fixed);
  }
  return zip;
}

function getPath(obj, path) {
  return String(path).split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

const HEADER_FOOTER_RE = /^word\/(header|footer)\d+\.xml$/;

/**
 * docxtemplater renders only word/document.xml. Scalar {{field}} tags in
 * header/footer parts are filled here; run-split tags are collapsed first.
 * Loop/section tags in headers/footers are not supported.
 */
function fillHeaderFooterScalars(zip, data) {
  for (const name of Object.keys(zip.files)) {
    if (!HEADER_FOOTER_RE.test(name)) continue;
    let xml = zip.file(name).asText();
    xml = xml.replace(/\{\{(?:[^{}]|<[^>]+>){0,80}?\}\}/g, (m) => {
      const plain = m.replace(/<[^>]+>/g, '');
      const mm = plain.match(/^\{\{\s*([\w.]+)\s*\}\}$/);
      return mm ? `{{${mm[1]}}}` : m;
    });
    const filled = xml.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, key) => {
      const v = getPath(data, key);
      return v === null || v === undefined ? '' : XML_ESC(v);
    });
    if (filled !== zip.file(name).asText()) zip.file(name, filled);
  }
}

/** MS Word rejects empty <w:t/> elements; docxtemplater emits them for empty values. */
function stripEmptyTextNodes(zip) {
  for (const name of Object.keys(zip.files)) {
    if (!CONTENT_PART_RE.test(name)) continue;
    const xml = zip.file(name).asText();
    const cleaned = xml.replace(/<w:t\/>/g, '').replace(/<w:t\b[^>]*><\/w:t>/g, '');
    if (cleaned !== xml) zip.file(name, cleaned);
  }
}

let inlinePicId = 0;
/** <wp:inline> requires <wp:docPr> — minimal/hand-built templates may omit it; Word then refuses the file. */
function fixInlineDrawings(zip) {
  for (const name of Object.keys(zip.files)) {
    if (!CONTENT_PART_RE.test(name)) continue;
    const xml = zip.file(name).asText();
    if (!xml.includes('<wp:inline')) continue;
    const fixed = xml.replace(/<wp:inline\b[\s\S]*?<\/wp:inline>/g, (m) => {
      if (m.includes('<wp:docPr')) return m;
      inlinePicId += 1;
      const tag = `<wp:docPr id="${inlinePicId}" name="Picture ${inlinePicId}"/>`;
      return m.replace(/(<wp:extent[^>]*\/>|<wp:extent[^>]*>[\s\S]*?<\/wp:extent>)/, `$1${tag}`);
    });
    if (fixed !== xml) zip.file(name, fixed);
  }
}

/**
 * Fill a docx via docxtemplater ({{ }} delimiters).
 * data: flat scalars + arrays for loops. Missing keys → ''.
 */
function renderDocx(buffer, data) {
  const zip = loadDocx(buffer);
  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    delimiters: { start: '{{', end: '}}' },
    nullGetter: () => '',
  });
  doc.render(data);
  const outZip = doc.getZip();
  fillHeaderFooterScalars(outZip, data);
  stripEmptyTextNodes(outZip);
  fixInlineDrawings(outZip);
  return outZip.generate({ type: 'nodebuffer' });
}

/**
 * Merge two docx files into one card: the back file's body content is appended
 * to the front file after a page break. Text/tables carry over; images, styles
 * and headers/footers of the back file are NOT merged.
 */
function mergeDocxPages(frontBuf, backBuf) {
  const f = new PizZip(frontBuf);
  const b = new PizZip(backBuf);
  const fXml = f.file('word/document.xml').asText();
  const bXml = b.file('word/document.xml').asText();
  const bm = bXml.match(/<w:body>([\s\S]*?)<\/w:body>/);
  if (!bm) return frontBuf;
  const bContent = bm[1].replace(/<w:sectPr[\s\S]*?<\/w:sectPr>\s*$/g, '');
  if (!bContent.trim()) return frontBuf;
  const pageBreak = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
  const merged = /<w:sectPr[\s\S]*?<\/w:sectPr>\s*<\/w:body>/.test(fXml)
    ? fXml.replace(/(<w:sectPr[\s\S]*?<\/w:sectPr>\s*)(<\/w:body>)/, `${pageBreak}${bContent}$1$2`)
    : fXml.replace('</w:body>', `${pageBreak}${bContent}</w:body>`);
  f.file('word/document.xml', merged);
  return f.generate({ type: 'nodebuffer' });
}

/** Top-level <w:tbl> ranges in document.xml (nesting-aware). */
function tableRanges(xml) {
  const open = /<w:tbl\b[^>]*>/g;
  const close = /<\/w:tbl>/g;
  const ranges = [];
  let m;
  while ((m = open.exec(xml))) {
    let depth = 1;
    close.lastIndex = open.lastIndex;
    const openRe = /<w:tbl\b[^>]*>|<\/w:tbl>/g;
    openRe.lastIndex = open.lastIndex;
    let mm;
    while ((mm = openRe.exec(xml))) {
      if (mm[0].startsWith('</')) depth -= 1;
      else depth += 1;
      if (depth === 0) {
        ranges.push({ start: m.index, end: openRe.lastIndex, xml: xml.slice(m.index, openRe.lastIndex) });
        open.lastIndex = openRe.lastIndex;
        close.lastIndex = openRe.lastIndex;
        break;
      }
    }
  }
  return ranges;
}

/**
 * Card-page segmentation: a docx body splits into pages at <w:br w:type="page"/>
 * break paragraphs. Returns [{start,end}] per page — break paragraphs sit
 * between segments; the last segment ends at </w:body> (carrying the
 * document-level <w:sectPr>). Single-page docs return one segment.
 */
function cardPageSegments(documentXml) {
  const m = /<w:body\b[^>]*>/.exec(documentXml);
  if (!m) return null;
  const bStart = m.index + m[0].length;
  const bEnd = documentXml.indexOf('</w:body>');
  if (bEnd < 0) return null;
  const brs = paragraphRanges(documentXml).filter((p) => /<w:br\b[^>]*w:type="page"/.test(p.xml));
  const segs = [];
  let cur = bStart;
  for (const b of brs) {
    segs.push({ start: cur, end: b.start });
    cur = b.end;
  }
  segs.push({ start: cur, end: bEnd });
  return segs;
}

const BAND_WORDS = [
  [/lower\s*primary/i, 'lower-primary'],
  [/upper\s*primary/i, 'upper-primary'],
  [/nursery|pre[\s-]?primary|maternelle/i, 'nursery'],
  [/o(?:rdinary)?[\s-]?level/i, 'o-level'],
  [/a(?:dvanced)?[\s-]?level/i, 'a-level'],
  [/secondary|senior/i, 'secondary'],
];

/** A page's declared learner band: named level + every P-level it lists. */
function bandDescriptor(text) {
  const t = String(text || '');
  const pLevels = new Set();
  let m;
  const re = /\bp\s*([1-9])\b/gi;
  while ((m = re.exec(t))) pLevels.add(Number(m[1]));
  const rangeRe = /\bp\s*([1-9])\s*[-–—]\s*p?\s*([1-9])\b/gi;
  while ((m = rangeRe.exec(t))) for (let n = +m[1]; n <= +m[2]; n++) pLevels.add(n);
  for (const [wre, band] of BAND_WORDS) if (wre.test(t)) return { band, pLevels: [...pLevels] };
  return { band: null, pLevels: [...pLevels] };
}

/**
 * A docx can pack several band variants of the same card (LOWER/UPPER PRIMARY
 * pages, different class levels). Returns the analysis.card_pages entry whose
 * band matches the class, else null (caller falls back to the first page).
 * band: {pnum, levelKey} — pnum from the class name (P6 → upper-primary).
 */
function pickCardPage(cardPages, band) {
  if (!cardPages || cardPages.length < 2) return null;
  const pnum = band && band.pnum ? Number(band.pnum) : null;
  const levelKey = (band && band.levelKey) || null;
  let best = null; let bestScore = 0;
  for (const p of cardPages) {
    let score = 0;
    if (pnum) {
      if (p.pLevels && p.pLevels.includes(pnum)) score += 4;
      else if (p.band === 'lower-primary' && pnum <= 3) score += 4;
      else if (p.band === 'upper-primary' && pnum >= 4) score += 4;
      else if (p.band === 'nursery' && pnum <= 1) score += 2;
    }
    if (levelKey === 'nursery' && p.band === 'nursery') score += 3;
    if (levelKey === 'secondary' && ['secondary', 'o-level', 'a-level'].includes(p.band)) score += 3;
    if (score > bestScore) { best = p; bestScore = score; }
  }
  return bestScore >= 3 ? best : null;
}

/**
 * Keep only card page `keepIndex` — other page segments are excised from the
 * body. The document-level <w:sectPr> at the last page's tail is preserved no
 * matter which page is kept. Returns the same xml for single-page docs.
 */
function exciseCardPages(documentXml, keepIndex) {
  const segs = cardPageSegments(documentXml);
  if (!segs || segs.length < 2 || keepIndex >= segs.length) return documentXml;
  const seg = segs[keepIndex];
  let inner = documentXml.slice(seg.start, seg.end);
  if (keepIndex !== segs.length - 1) {
    const last = documentXml.slice(segs[segs.length - 1].start, segs[segs.length - 1].end);
    const sect = last.match(/(<w:sectPr\b[\s\S]*?<\/w:sectPr>)\s*$/);
    if (sect) inner += sect[1];
  }
  return documentXml.slice(0, segs[0].start) + inner + documentXml.slice(segs[segs.length - 1].end);
}

/** Top-level <w:tr> row ranges inside a table block (skips nested tables). */
function rowRanges(tableXml) {
  const out = [];
  const re = /<w:tr\b[^>]*?\/>|<w:tr\b[^>]*>|<\/w:tr>|<w:tbl\b[^>]*>|<\/w:tbl>/g;
  let tblDepth = 0;
  let trDepth = 0;
  let rowStart = -1;
  let m;
  // skip this table's own <w:tbl ...> opener so it isn't counted as nesting
  re.lastIndex = tableXml.indexOf('>') + 1;
  while ((m = re.exec(tableXml))) {
    const tok = m[0];
    if (tok.startsWith('<w:tbl')) { tblDepth += 1; continue; }
    if (tok === '</w:tbl>') { tblDepth -= 1; continue; }
    if (tok.startsWith('</w:tr')) {
      trDepth -= 1;
      if (trDepth === 0 && tblDepth === 0 && rowStart >= 0) {
        out.push({ start: rowStart, end: re.lastIndex, xml: tableXml.slice(rowStart, re.lastIndex) });
        rowStart = -1;
      }
      continue;
    }
    // <w:tr> or <w:tr/>
    if (tblDepth === 0 && trDepth === 0) {
      if (tok.endsWith('/>')) out.push({ start: m.index, end: re.lastIndex, xml: tok });
      else { rowStart = m.index; trDepth = 1; }
    } else if (trDepth > 0) {
      trDepth += 1;
    }
  }
  return out;
}

/** Top-level <w:tc> cell ranges inside a row block (skips nested tables). */
function cellRanges(rowXml) {
  const out = [];
  const re = /<w:tc\b[^>]*?\/>|<w:tc\b[^>]*>|<\/w:tc>|<w:tbl\b[^>]*>|<\/w:tbl>/g;
  let tblDepth = 0;
  let tcDepth = 0;
  let cellStart = -1;
  let m;
  while ((m = re.exec(rowXml))) {
    const tok = m[0];
    if (tok.startsWith('<w:tbl')) { tblDepth += 1; continue; }
    if (tok === '</w:tbl>') { tblDepth -= 1; continue; }
    if (tok.startsWith('</w:tc')) {
      tcDepth -= 1;
      if (tcDepth === 0 && tblDepth === 0 && cellStart >= 0) {
        out.push({ start: cellStart, end: re.lastIndex, xml: rowXml.slice(cellStart, re.lastIndex) });
        cellStart = -1;
      }
      continue;
    }
    if (tblDepth === 0 && tcDepth === 0) {
      if (tok.endsWith('/>')) out.push({ start: m.index, end: re.lastIndex, xml: tok });
      else { cellStart = m.index; tcDepth = 1; }
    } else if (tcDepth > 0) {
      tcDepth += 1;
    }
  }
  for (const c of out) {
    const g = c.xml.match(/<w:gridSpan\s+w:val="(\d+)"/);
    c.span = g ? Number(g[1]) : 1;
    c.vMerge = /<w:vMerge\b/.test(c.xml);
  }
  return out;
}

/** Replace all text in a cell with `text`, preserving the first run's style.
 *  An empty cell has no run to copy: `style` (cellStyle of a printed neighbour) is used. */
function setCellText(cellXml, text, style) {
  const nodes = textNodes(cellXml);
  const esc = XML_ESC(text);
  if (nodes.length) {
    let out = cellXml;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      out = out.slice(0, n.innerStart) + (i === 0 ? esc : '') + out.slice(n.innerEnd);
    }
    return out;
  }
  const run = `<w:r>${style?.rPr || ''}<w:t xml:space="preserve">${esc}</w:t></w:r>`;
  if (style?.vAlign && !/<w:vAlign\b/.test(cellXml)) cellXml = cellXml.replace('</w:tcPr>', `${style.vAlign}</w:tcPr>`);
  // a cell drawn empty holds a self-closed paragraph — fill that one, never add a second line
  const emptyP = cellXml.match(/<w:p(\s[^>]*)?\/>/);
  if (emptyP) return cellXml.replace(emptyP[0], () => `<w:p${emptyP[1] || ''}>${style?.pPr || ''}${run}</w:p>`);
  const pEnd = cellXml.indexOf('</w:p>');
  if (pEnd >= 0) {
    let head = cellXml.slice(0, pEnd);
    if (style?.jc && !/<w:jc\b/.test(head)) {
      if (/<w:pPr>/.test(head)) head = head.replace(/<\/w:pPr>/, `${style.jc}</w:pPr>`);
      else if (!/<w:pPr/.test(head)) head = head.replace(/<w:p(\s[^>]*)?>/, (m) => `${m}<w:pPr>${style.jc}</w:pPr>`);
    }
    return head + run + cellXml.slice(pEnd);
  }
  const tcEnd = cellXml.lastIndexOf('</w:tc>');
  if (tcEnd >= 0)
    return cellXml.slice(0, tcEnd) + `<w:p>${run}</w:p>` + cellXml.slice(tcEnd);
  return cellXml;
}

/** Replace the text of a whole paragraph (first run keeps its style). */
function setParagraphText(pXml, text) {
  const nodes = textNodes(pXml);
  const esc = XML_ESC(text);
  if (!nodes.length) {
    const run = `<w:r><w:t xml:space="preserve">${esc}</w:t></w:r>`;
    const pEnd = pXml.indexOf('</w:p>');
    if (pEnd >= 0) return pXml.slice(0, pEnd) + run + pXml.slice(pEnd);
    return pXml;
  }
  let out = pXml;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    out = out.slice(0, n.innerStart) + (i === 0 ? esc : '') + out.slice(n.innerEnd);
  }
  return out;
}

const decodeXml = (s) => String(s || '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
/** Run + alignment style of a cell's printed text. */
function cellStyle(cellXml) {
  const run = (cellXml.match(/<w:r\b[^>]*>[\s\S]*?<\/w:r>/g) || []).find((r) => /<w:t\b/.test(r));
  return run ? { rPr: run.match(/<w:rPr>[\s\S]*?<\/w:rPr>/)?.[0] || '', jc: cellXml.match(/<w:jc\b[^>]*\/>/)?.[0] || '',
    pPr: cellXml.match(/<w:pPr>[\s\S]*?<\/w:pPr>/)?.[0] || '',
    vAlign: cellXml.match(/<w:vAlign\b[^>]*\/>/)?.[0] || '',
  } : null;
}

/** Word lays tables out from the cell widths, LibreOffice from <w:tblGrid>. When a card's
 *  grid disagrees with its cells, copy the cell widths into the grid so the PDF looks like Word. */
function syncTableGrids(documentXml) {
  let out = documentXml;
  for (const t of tableRanges(documentXml).reverse()) {
    const grid = t.xml.match(/<w:tblGrid>[\s\S]*?<\/w:tblGrid>/)?.[0];
    if (!grid) continue;
    const n = (grid.match(/<w:gridCol\b/g) || []).length;
    const widths = rowRanges(t.xml).map((r) => cellRanges(r.xml))
      .filter((cells) => cells.length === n && cells.every((c) => c.span === 1))
      .map((cells) => cells.map((c) => {
        const w = c.xml.match(/<w:tcW\b[^>]*>/)?.[0] || '';
        return /w:type="dxa"/.test(w) ? Number(w.match(/w:w="(\d+)"/)?.[1]) || 0 : 0;
      })).find((ws) => ws.every(Boolean));
    if (!widths) continue;
    const at = t.start + t.xml.indexOf(grid);
    out = out.slice(0, at) + `<w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>` + out.slice(at + grid.length);
  }
  return out;
}

/** Rewrite [{start, end, text}] ranges of a fragment's joined text, keeping every run in place. */
function replaceTextRanges(xml, edits) {
  const nodes = textNodes(xml);
  let acc = 0;
  const spans = nodes.map((n) => { const s = acc; acc += n.innerEnd - n.innerStart; return { ...n, s, e: acc }; });
  let out = xml;
  for (let i = spans.length - 1; i >= 0; i--) {
    const n = spans[i];
    let t = xml.slice(n.innerStart, n.innerEnd);
    for (const ed of [...edits].sort((a, b) => b.start - a.start)) {
      const lo = Math.max(ed.start, n.s), hi = Math.min(ed.end, n.e);
      if (lo >= hi) continue;
      t = t.slice(0, lo - n.s) + (ed.start >= n.s ? XML_ESC(ed.text) : '') + t.slice(hi - n.s);
    }
    out = out.slice(0, n.innerStart) + t + out.slice(n.innerEnd);
  }
  return out;
}

/** Complete blanks printed inside running text ('DISTRICT: ____', '[  ] Term 1').
 *  resolve(text) → [{start, end, text}] for one paragraph. */
function fillInlineText(documentXml, resolve) {
  let out = '';
  let cursor = 0;
  for (const p of paragraphRanges(documentXml)) {
    const edits = resolve(fragmentText(p.xml));
    out += documentXml.slice(cursor, p.start) + (edits.length ? replaceTextRanges(p.xml, edits) : p.xml);
    cursor = p.end;
  }
  return out + documentXml.slice(cursor);
}

/** Rows of a marks table that are not subjects (totals, averages, conduct…). */
const NOT_A_SUBJECT = /^((grand|sub)?[\s-]*total|other|average|aggregate|conduct|discipline|position|rank|percentage|note|grade|decision|remark|comment|sign|absen|attendance)/i;

/** The grade scale the card itself prints ('80-100 | 79-75 …' over 'A | B …'),
 *  or null when it prints none / an unclear one. */
function printedGradeScale(documentXml) {
  for (const t of tableRanges(documentXml)) {
    const rows = tableToMatrix(t.xml);
    for (let ri = 0; ri + 1 < rows.length; ri++) {
      const bands = rows[ri].slice(1).map((c) => c.match(/^(\d{1,3})\s*%?\s*[-–—]\s*(\d{1,3})\s*%?$/));
      const letters = rows[ri + 1].slice(1).map((c) => c.trim());
      if (bands.length < 3 || letters.length !== bands.length || bands.some((b) => !b)) continue;
      if (letters.some((l) => !/^[A-Z][+-]?\d?$/.test(l))) continue;
      const grades = bands.map((b, i) => ({ grade: letters[i], min: Math.min(Number(b[1]), Number(b[2])), label: letters[i] }));
      if (Math.max(...bands.map((b) => Math.max(Number(b[1]), Number(b[2])))) === 100) return grades;
    }
  }
  return null;
}

const normSubjKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
/** Canonical subject key — same vocabulary as lib/reportData.canonSubj. */
const canonSubjKey = (n) => {
  const k = normSubjKey(n);
  if (k === 'ssr' || k === 'sst' || k === 'srs' || k.startsWith('socialandreligious') || k.startsWith('socialstudies')) return 'srs';
  if (k === 'set' || k.startsWith('scienceandelementary') || k.startsWith('scienceelementary')) return 'set';
  if (k.startsWith('physicaleducation') || k === 'pheducation' || k === 'pes') return 'physicaleducation';
  return k.replace(/s$/, '');
};
/** Word-initial acronym of a subject name — 'Science & Elementary Technology' → 'set'. */
const acronymOf = (n) =>
  String(n || '').toLowerCase().split(/[^a-z]+/).filter((w) => w && w !== 'and' && w !== 'of' && w !== 'the').map((w) => w[0]).join('');
/** Find the data row for a subject name printed on a card — exact, canonical, prefix, then acronym. */
function makeSubjectLookup(rows) {
  const dataByName = new Map();
  const dataByCanon = new Map();
  const dataByAcro = new Map();
  for (const r of rows) {
    dataByName.set(normSubjKey(r.subject_name), r);
    const ck = canonSubjKey(r.subject_name);
    if (!dataByCanon.has(ck)) dataByCanon.set(ck, r);
    const ac = acronymOf(r.subject_name);
    if (ac && !dataByAcro.has(ac)) dataByAcro.set(ac, r);
  }
  return (raw) => {
    const txt = decodeXml(raw);
    const k = normSubjKey(txt);
    if (!k) return null;
    if (dataByName.has(k)) return dataByName.get(k);
    const ck = canonSubjKey(txt);
    if (dataByCanon.has(ck)) return dataByCanon.get(ck);
    for (const [dk, r] of dataByCanon) {
      if (dk.length >= 3 && ck.length >= 3 && (dk.startsWith(ck) || ck.startsWith(dk))) return r;
    }
    const ac = acronymOf(txt);
    if (ac.length >= 2 && (dataByAcro.has(ac) || dataByCanon.has(ac))) return dataByAcro.get(ac) || dataByCanon.get(ac);
    // data acronym ⊆ doc acronym — 'SRS' ⊂ 'SSRE' (Social Studies & Religious Education)
    if (ac.length >= 3) {
      for (const [dk, r] of dataByCanon) {
        if (dk.length <= ac.length && [...dk].every((ch) => ac.includes(ch))) return r;
      }
    }
    return null;
  };
}
const BLANK_CELL_RE = /^[\s_.…\-–—:]*$/;
/** A cell we may write into: empty, a placeholder remnant, or a drawn blank (…/___). */
function isFillableCell(xml) {
  const txt = fragmentText(xml).trim();
  return txt === '' || BLANK_CELL_RE.test(txt) || /\{\{/.test(txt);
}

/** '/50' or 'out of 50' printed in a column header → honour the doc's own denominator. */
function columnDenominator(headerText) {
  const m = String(headerText || '').match(/\/\s*(\d{1,4})/) || String(headerText || '').match(/out\s*of\s*(\d{1,4})/i);
  return m ? Number(m[1]) : null;
}
const SCALABLE_FIELDS = new Set(['marks_obtained', 'exam_marks', 'total_marks']);

/**
 * Fill a mapped marks table WITHOUT altering the school's document:
 *  - If body rows already carry subject names (their card), each row is matched
 *    to the student's data and only EMPTY/placeholder cells get marks. Their
 *    text, order, row count and layout are never touched. Subjects with no
 *    matching row are reported via spec.unmatched (nothing is added).
 *  - If the template row contains placeholders ({{subject_name}} etc.), it is
 *    cloned once per subject — the design intent of a placeholder row.
 *  - A '/N' or 'out of N' printed in a column header overrides the configured
 *    denominator for that column's marks (the doc's own max wins).
 *
 * spec: { tableIndex, templateRow, columns: {[colIdx]: field}, unmatched?: [] }
 * rows: [{ subject_name, percentage, _pct (raw), ... }] — values pre-formatted.
 */
function fillSubjectTable(documentXml, spec, rows) {
  const tables = tableRanges(documentXml);
  const t = tables[spec.tableIndex];
  if (!t) throw new Error(`Table ${spec.tableIndex} not found in template.`);
  const rows_ = rowRanges(t.xml);
  const templateIdx = spec.templateRow ?? 1;
  const templateRow = rows_[templateIdx] || rows_[rows_.length - 1];
  if (!templateRow) throw new Error('Subjects table has no template row.');

  const subjCol = Object.keys(spec.columns || {}).find((k) => spec.columns[k] === 'subject_name');
  const subjColIdx = subjCol !== undefined ? Number(subjCol) : 0;
  const headerRow = rows_[Math.max(0, templateIdx - 1)];
  const headerCells = headerRow ? cellRanges(headerRow.xml) : [];
  const denoms = {};
  for (const ci of Object.keys(spec.columns || {})) {
    const d = columnDenominator(fragmentText(headerCells[Number(ci)]?.xml || ''));
    if (d) denoms[Number(ci)] = d;
  }
  /** Resolve a column field against one subject's data row.
   *  termN_* / period_* / annual_* come from data.termN / data.period / data.annual;
   *  maximum_marks / max_cat / max_exam → the marks' own recorded denominators. */
  const TERM_FIELD_RE = /^(term[1-4]|annual|period)_(cat|exam|total|pct|grade|max|comment)$/;
  const fieldValue = (data, field) => {
    const tm = field.match(TERM_FIELD_RE);
    if (tm) {
      const d = data[tm[1]];
      if (!d) return '';
      const v = d[tm[2]];
      return v === null || v === undefined || v === '' ? '' : String(v);
    }
    if (field === 'maximum_marks') {
      const v = 'out_of' in data ? data.out_of : data.maximum_marks;
      return v === null || v === undefined || v === '' ? '' : String(v);
    }
    if (field === 'max_cat' || field === 'max_exam') {
      const v = data[field === 'max_cat' ? 'cat_out' : 'exam_out'];
      return v === null || v === undefined || v === '' ? '' : String(v);
    }
    return data[field];
  };
  /** Natural {raw, den} for scaling a marks field into a printed '/N' denominator. */
  const rawAndDen = (field, data) => {
    const tm = field.match(TERM_FIELD_RE);
    if (tm) {
      const d = data[tm[1]];
      if (!d) return null;
      if (tm[2] === 'cat') return { raw: d.cat, den: d.cat_out, pct: d.pct };
      if (tm[2] === 'exam') return { raw: d.exam, den: d.exam_out, pct: d.pct };
      if (tm[2] === 'total' || tm[2] === 'max') return { raw: d.total, den: d.max, pct: d.pct };
      return null;
    }
    if (field === 'marks_obtained' || field === 'exam_marks' || field === 'total_marks' || field === 'percentage') {
      return { raw: null, den: null, pct: data._pct };
    }
    return null;
  };
  const DOTTED_MAX_RE = /^\s*[_.…\-–—:·]*\s*\/\s*(\d+(?:\.\d+)?)\s*$/;
  const r1 = (n) => Math.round(n * 10) / 10;
  /** Cell like '___ / 40': fill the numerator, scaled into THEIR printed denominator. */
  const dottedFill = (field, data, cellXml) => {
    const dm = fragmentText(cellXml).trim().match(DOTTED_MAX_RE);
    if (!dm) return null;
    const D = parseFloat(dm[1]);
    if (!(D > 0)) return null;
    const rd = rawAndDen(field, data);
    if (!rd) return null;
    let v = null;
    if (rd.raw !== null && rd.raw !== undefined && rd.raw !== '') {
      v = rd.den && Math.abs(rd.den - D) > 0.001 ? r1((Number(rd.raw) * D) / Number(rd.den)) : Number(rd.raw);
    } else if (rd.pct !== null && rd.pct !== undefined && rd.pct !== '') {
      v = r1((Number(rd.pct) * D) / 100);
    }
    if (v === null || Number.isNaN(v)) return null;
    return `${v} / ${D}`;
  };
  const valueFor = (field, data, ci) => {
    const v = fieldValue(data, field);
    if (v === null || v === undefined || v === '') return '';
    const den = denoms[ci];
    if (den && SCALABLE_FIELDS.has(field) && data._pct !== null && data._pct !== undefined && data._pct !== '') {
      return String(Math.round(((Number(data._pct) * den) / 100) * 10) / 10);
    }
    return String(v);
  };

  const lookup = makeSubjectLookup(rows);
  const literalSubjectAt = (rw) => {
    const cells = cellRanges(rw.xml);
    const txt = fragmentText(cells[subjColIdx]?.xml || '').trim();
    return txt && !/\{\{/.test(txt) ? txt : null;
  };

  const bodyHasNamedSubjects = rows_.slice(templateIdx).some((rw) => {
    const txt = literalSubjectAt(rw);
    return txt && lookup(txt);
  });

  const maxCol = Object.keys(spec.columns || {}).find((k) => spec.columns[k] === 'maximum_marks');

  /** Header cells like 'TERM ____ / 20___ - 20___' — complete their blanks with
   *  the reported term + academic year (only blanks; printed text untouched). */
  const patchHeaderRow = (rowXml) => {
    const hd = spec.headerData;
    if (!hd || (!hd.term && !hd.year)) return rowXml;
    const cells = cellRanges(rowXml);
    let out = rowXml;
    for (let ci = cells.length - 1; ci >= 0; ci--) {
      const cell = cells[ci];
      let txt = fragmentText(cell.xml);
      if (!/_{2,}/.test(txt)) continue;
      let nt = txt;
      if (hd.term) nt = nt.replace(/\b(TERM|TRIMESTRE)\s*_{2,}/i, (m, w) => `${w.toUpperCase()} ${hd.term}`);
      if (hd.year) {
        const ys = String(hd.year).split(/[-–—/]/).map((s) => s.trim()).filter(Boolean);
        let yi = 0;
        nt = nt.replace(/20_{2,}/g, () => ys[Math.min(yi++, Math.max(ys.length - 1, 0))] || '20');
      }
      if (nt !== txt) out = out.slice(0, cell.start) + setCellText(cell.xml, nt) + out.slice(cell.end);
    }
    return out;
  };

  if (bodyHasNamedSubjects) {
    // — match mode: complete their document in place —
    const matched = new Set();
    // running column sums for the card's own TOTAL / PERCENTAGE rows
    const colSum = {};
    const incomplete = new Set();
    const MARK_COL_RE = /_(cat|exam|total|max)$|^max_|^maximum_marks$/;
    const addToSums = (ci, field, text) => {
      if (!MARK_COL_RE.test(field)) return;
      const n = parseFloat(text);
      if (Number.isFinite(n)) colSum[ci] = (colSum[ci] || 0) + n;
      else incomplete.add(Number(ci));
    };
    const colOf = (f) => Object.keys(spec.columns || {}).find((k) => spec.columns[k] === f);
    const hasPctRow = rows_.some((rw) => /^percentage/i.test(literalSubjectAt(rw) || ''));
    /** group → percentage of the summed TOT over the summed maximum (complete columns only) */
    const groupPct = (g) => {
      const tc = colOf(`${g}_total`);
      const mc = (g === 'annual' && colOf('annual_max')) || maxCol;
      if (tc === undefined || mc === undefined || incomplete.has(Number(tc)) || !colSum[tc] || !colSum[mc]) return null;
      return r1((colSum[tc] / colSum[mc]) * 100);
    };
    const fillSummaryRow = (rw, isPct) => {
      const cells = cellRanges(rw.xml);
      const style = cells.slice(1).map((c) => cellStyle(c.xml)).find(Boolean) || cellStyle(cells[0]?.xml || '');
      let out = rw.xml;
      const cmap = cellCols(cells);
      for (let ci = cells.length - 1; ci > 0; ci--) {
        const field = spec.columns?.[cmap[ci]];
        const tm = field?.match(TERM_FIELD_RE);
        const txt = fragmentText(cells[ci].xml).trim();
        const pctBlank = /^[_.…\s]+%$/.test(txt);
        if (!field || !(isFillableCell(cells[ci].xml) || pctBlank)) continue;
        let v = null;
        if (tm && (tm[2] === 'pct' || tm[2] === 'grade')) {
          const pct = isPct || !hasPctRow ? groupPct(tm[1]) : null;
          if (pct !== null) v = tm[2] === 'pct' ? `${pct}${pctBlank ? '%' : ''}` : spec.gradeFor?.(pct);
        } else if (pctBlank && tm) {
          // '________ %' merged over a whole TERM group → that group's overall %
          const pct = groupPct(tm[1]);
          if (pct !== null) v = `${pct}%`;
        } else if (!isPct && MARK_COL_RE.test(field) && colSum[cmap[ci]] !== undefined && !incomplete.has(cmap[ci])) {
          v = String(r1(colSum[cmap[ci]]));
        }
        if (v === null || v === undefined || v === '') continue;
        out = out.slice(0, cells[ci].start) + setCellText(cells[ci].xml, v, style) + out.slice(cells[ci].end);
      }
      return out;
    };
    /** cell index → column index, accounting for cells merged over several columns. */
    const cellCols = (cells) => { const m = []; let col = 0; for (const c of cells) { m.push(col); col += c.span || 1; } return m; };
    const groupOfField = (f) => (String(f || '').match(/^(term[1-4]|period|annual)_/) || [])[1] || null;
    const curGroup = spec.summaryData?.current_term === 'annual' ? 'annual'
      : `term${spec.summaryData?.current_term || 1}`;
    /** 'Rank ____ out of ____' / 'Position ____ / ____' — position among classmates. */
    const fillRankRow = (rw) => {
      const pos = spec.summaryData?.class_position;
      const size = spec.summaryData?.class_size;
      if ((pos === null || pos === undefined || pos === '') && (size === null || size === undefined || size === '')) return rw.xml;
      const cells = cellRanges(rw.xml);
      const style = cells.slice(1).map((c) => cellStyle(c.xml)).find(Boolean) || null;
      const cmap = cellCols(cells);
      let target = -1; let fallback = -1;
      for (let ci = 1; ci < cells.length; ci++) {
        if (!/_{2,}/.test(fragmentText(cells[ci].xml))) continue;
        const g = groupOfField(spec.columns?.[cmap[ci]]);
        if (g === curGroup) { target = ci; break; }       // this term's own slot
        if (!g && fallback < 0) fallback = ci;
      }
      const ci = target >= 0 ? target : fallback;
      if (ci < 0) return rw.xml;
      const txt = fragmentText(cells[ci].xml);
      let bi = 0;
      const nt = txt.replace(/_{2,}/g, (m) => {
        bi += 1;
        const want = /^\s*(out\s*of|\/)/i.test(txt) ? 'size'
          : /out\s*of|\//.test(txt) ? (bi === 1 ? 'pos' : 'size') : 'pos';
        const v = want === 'size' ? size : pos;
        return v === null || v === undefined || v === '' ? m : String(v);
      });
      return nt === txt ? rw.xml
        : rw.xml.slice(0, cells[ci].start) + setCellText(cells[ci].xml, nt, style) + rw.xml.slice(cells[ci].end);
    };
    /** 'Remarks ____' → the class teacher's comment in the first blank cell. */
    const fillTextRow = (rw, text) => {
      if (!text) return rw.xml;
      const cells = cellRanges(rw.xml);
      const style = cells.slice(1).map((c) => cellStyle(c.xml)).find(Boolean) || null;
      const cmap = cellCols(cells);
      let target = -1; let fallback = -1;
      for (let ci = 1; ci < cells.length; ci++) {
        if (!isFillableCell(cells[ci].xml)) continue;
        const g = groupOfField(spec.columns?.[cmap[ci]]);
        if (g === curGroup) { target = ci; break; }
        if (!g && fallback < 0) fallback = ci;
      }
      const ci = target >= 0 ? target : fallback;
      if (ci < 0) return rw.xml;
      return rw.xml.slice(0, cells[ci].start) + setCellText(cells[ci].xml, text, style) + rw.xml.slice(cells[ci].end);
    };
    let built = '';
    let cur = 0;
    for (let ri = 0; ri < rows_.length; ri++) {
      const rw = rows_[ri];
      built += t.xml.slice(cur, rw.start);
      if (ri < templateIdx) { built += patchHeaderRow(rw.xml); cur = rw.end; continue; }
      const txt = literalSubjectAt(rw);
      const data = txt ? lookup(txt) : null;
      if (txt && /^(grand\s*)?total\b|^percentage/i.test(txt)) {
        built += fillSummaryRow(rw, /^percentage/i.test(txt)); cur = rw.end; continue;
      }
      if (!data && txt) {
        // the card's own bottom rows: '100% | ___%', 'Rank ___ out of ___', 'Remarks ___'
        const rowCells2 = cellRanges(rw.xml);
        const cmap2 = cellCols(rowCells2);
        const pctRow = rowCells2.some((c, ci) => /^[_.…\s]+%$/.test(fragmentText(c.xml).trim())
          && String(spec.columns?.[cmap2[ci]] || '').endsWith('_pct'));
        if (/^percentage|^moyenne|^\s*[\d.]*\s*%/i.test(txt) || pctRow) {
          built += fillSummaryRow(rw, true); cur = rw.end; continue;
        }
        if (/rank|rang|position|place|classem/i.test(txt)) {
          built += fillRankRow(rw); cur = rw.end; continue;
        }
        if (/remar|comment|observation|appreciation|avis|decision|conduite/i.test(txt)) {
          built += fillTextRow(rw, spec.summaryData?.class_teacher_comment); cur = rw.end; continue;
        }
      }
      const cells = cellRanges(rw.xml);
      if (!data || NOT_A_SUBJECT.test(txt)) {
        // a printed subject row with its own MAX but no marks: its printed numbers
        // still count toward the card's totals, and its blank/placeholder mark
        // cells make those columns incomplete — a partial total is never shown
        const cmapU = cellCols(cells);
        if (txt && !NOT_A_SUBJECT.test(txt) && maxCol !== undefined
          && parseFloat(fragmentText(cells[cmapU.indexOf(Number(maxCol))]?.xml || ''))) {
          const covered = new Set();
          for (let ci = 0; ci < cells.length; ci++) for (let col = cmapU[ci]; col < cmapU[ci] + (cells[ci].span || 1); col++) covered.add(col);
          for (let ci = 0; ci < cells.length; ci++) {
            const t2 = fragmentText(cells[ci].xml);
            const numeric = Number.isFinite(parseFloat(t2));
            for (let col = cmapU[ci]; col < cmapU[ci] + (cells[ci].span || 1); col++) {
              const f = spec.columns?.[col];
              if (!MARK_COL_RE.test(f)) continue;
              if (numeric) addToSums(col, f, t2); else incomplete.add(col);
            }
          }
          for (const [col, f] of Object.entries(spec.columns || {})) {
            if (MARK_COL_RE.test(f) && !covered.has(Number(col))) incomplete.add(Number(col));
          }
        }
        built += rw.xml; cur = rw.end; continue;
      }
      matched.add(data);
      const style = cells.filter((_, ci) => ci !== subjColIdx).map((c) => cellStyle(c.xml)).find(Boolean) || cellStyle(cells[subjColIdx]?.xml || '');
      // denominators THIS ROW prints (MAX·CAT 80 / MAX·ET 80 / MAX·TOT 160 / ANNUAL·MAX…)
      const cmap = cellCols(cells);
      const cellAtCol = (col) => cells[cmap.indexOf(Number(col))];
      const printed = {};
      for (let ci = 0; ci < cells.length; ci++) {
        const f = spec.columns?.[cmap[ci]];
        const n = parseFloat(fragmentText(cells[ci].xml).trim());
        if (!Number.isFinite(n)) continue;
        if (f === 'max_cat') printed.cat = n;
        else if (f === 'max_exam') printed.exam = n;
        else if (f === 'maximum_marks') printed.total = n;
        else if (f === 'annual_max') printed.annual = n;
      }
      // a printed maximum in this row (their Max column) is the row's own denominator
      const rowDen = maxCol !== undefined
        ? parseFloat(fragmentText(cellAtCol(maxCol)?.xml || ''))
        : NaN;
      // printed denominator for a grouped marks field (period_cat → MAX·CAT, termN_total → MAX·TOT…)
      const fieldDen = (field) => {
        const m = field.match(TERM_FIELD_RE);
        if (!m) return NaN;
        if (m[2] === 'cat') return printed.cat ?? NaN;
        if (m[2] === 'exam') return printed.exam ?? NaN;
        if (m[2] === 'total' || m[2] === 'max') {
          return (m[1] === 'annual' ? (printed.annual ?? printed.total) : printed.total) ?? NaN;
        }
        return NaN;
      };
      let rowXml = rw.xml;
      for (let ci = cells.length - 1; ci >= 0; ci--) {
        const field = spec.columns?.[cmap[ci]];
        if (!field || field === 'subject_name') continue;   // never overwrite their text
        const cell = cells[ci];
        if (!isFillableCell(cell.xml)) {
          // '… / 40' — they printed the denominator; the obtained mark fills its place
          const dv = dottedFill(field, data, cell.xml);
          if (dv !== null) {
            const newCell = setCellText(cell.xml, dv);
            rowXml = rowXml.slice(0, cell.start) + newCell + rowXml.slice(cell.end);
          }
          addToSums(cmap[ci], field, dv ?? fragmentText(cell.xml));
          continue;                                          // respect what they wrote
        }
        let v;
        const tm2 = field.match(TERM_FIELD_RE);
        const PD = tm2 ? fieldDen(field) : NaN;
        if (tm2 && (tm2[2] === 'cat' || tm2[2] === 'exam' || tm2[2] === 'total') && Number.isFinite(PD) && PD > 0) {
          // their doc prints the denominator in its own column — the mark is scaled
          // into it and written alone
          const d = data[tm2[1]];
          const pick = tm2[2] === 'cat' ? { raw: d?.cat, den: d?.cat_out }
            : tm2[2] === 'exam' ? { raw: d?.exam, den: d?.exam_out }
            : { raw: d?.total, den: d?.max };
          const num = (d && pick.raw !== null && pick.raw !== undefined && pick.raw !== '')
            ? (pick.den && Math.abs(pick.den - PD) > 0.001 ? r1((pick.raw * PD) / pick.den) : pick.raw)
            : null;
          const part = (k, den) => r1((d[k] * den) / d[`${k}_out`]);
          // TOT is what the card shows: its CAT + its ET, each out of its own maximum
          const tot = tm2[2] !== 'total' || num === null ? num
            : d.cat_out && d.exam_out && printed.cat && printed.exam ? r1(part('cat', printed.cat) + part('exam', printed.exam))
              : tm2[1] === 'annual' && d.pct !== null && d.pct !== undefined ? r1((d.pct * PD) / 100) : num;
          v = tot === null ? '' : String(tot);
        } else if (tm2 && (tm2[2] === 'cat' || tm2[2] === 'exam') && rowDen > 0 && data[tm2[1]]?.max) {
          // only one MAX is printed for the row — CAT and exam share it with the total
          const raw = data[tm2[1]][tm2[2]];
          v = raw === null || raw === undefined ? '' : String(r1((raw * rowDen) / data[tm2[1]].max));
        } else if (SCALABLE_FIELDS.has(field) && !Number.isNaN(rowDen) && rowDen > 0 && data._pct !== null && data._pct !== undefined && data._pct !== '') {
          v = String(Math.round(((Number(data._pct) * rowDen) / 100) * 10) / 10);
        } else {
          v = valueFor(field, data, cmap[ci]);
        }
        addToSums(cmap[ci], field, v);
        if (v === '') continue;                              // nothing to put — leave their blank
        const newCell = setCellText(cell.xml, v, style);
        rowXml = rowXml.slice(0, cell.start) + newCell + rowXml.slice(cell.end);
      }
      built += rowXml;
      cur = rw.end;
    }
    built += t.xml.slice(cur);
    spec.unmatched = rows.filter((r) => !matched.has(r)).map((r) => r.subject_name);
    return documentXml.slice(0, t.start) + built + documentXml.slice(t.end);
  }

  // — clone mode: the template row is a placeholder row —
  const genRows = rows.map((data) => {
    let rowXml = templateRow.xml;
    const cells = cellRanges(rowXml);
    for (let ci = cells.length - 1; ci >= 0; ci--) {
      const field = spec.columns?.[ci];
      if (!field) continue;
      const cell = cells[ci];
      const val = field === 'subject_name' ? data[field] : valueFor(field, data, Number(ci));
      const newCell = setCellText(cell.xml, val === null || val === undefined ? '' : String(val));
      rowXml = rowXml.slice(0, cell.start) + newCell + rowXml.slice(cell.end);
    }
    return rowXml;
  });
  const head = t.xml.slice(0, templateRow.start);
  const tail = t.xml.slice(rows_[rows_.length - 1].end);
  const tableXml = head + genRows.join('') + tail;
  return documentXml.slice(0, t.start) + tableXml + documentXml.slice(t.end);
}

/** Ordered text of each top-level row's cells for a table (for analysis). */
function tableToMatrix(tableXml) {
  return rowRanges(tableXml).map((r) => cellRanges(r.xml).map((c) => fragmentText(c.xml).trim()));
}

/**
 * Label fill: paragraph "Student Name: ………" (label + dots/blank) → value.
 * mappings: [{match: 'student name', value}]
 */
function fillLabels(documentXml, mappings) {
  const paras = paragraphRanges(documentXml);
  let out = '';
  let cursor = 0;
  const filled = new Set();
  for (const p of paras) {
    out += documentXml.slice(cursor, p.start);
    const text = fragmentText(p.xml).trim();
    let replaced = false;
    for (const m of mappings) {
      const re = new RegExp(`^${m.match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:\\-.\\s]*[_…\\.\\s]*$`, 'i');
      if (re.test(text) && !filled.has(m.match)) {
        out += setParagraphText(p.xml, `${m.label || m.match}: ${m.value}`);
        filled.add(m.match);
        replaced = true;
        break;
      }
    }
    if (!replaced) out += p.xml;
    cursor = p.end;
  }
  return out + documentXml.slice(cursor);
}

/** Fill the cell right after a label cell: context 'table:T:row:R:cell:C'. */
function fillLabelCell(documentXml, ctx, value) {
  const m = /^table:(\d+):row:(\d+):cell:(\d+)$/.exec(ctx || '');
  if (!m) return documentXml;
  const [, ti, ri, ci] = m.map(Number);
  const tables = tableRanges(documentXml);
  const t = tables[ti];
  if (!t) return documentXml;
  const rows = rowRanges(t.xml);
  const row = rows[ri];
  if (!row) return documentXml;
  const cells = cellRanges(row.xml);
  const target = cells[ci + 1];
  if (!target) return documentXml;
  const newCell = setCellText(target.xml, value);
  const newRow = row.xml.slice(0, target.start) + newCell + row.xml.slice(target.end);
  const newTable = t.xml.slice(0, row.start) + newRow + t.xml.slice(row.end);
  return documentXml.slice(0, t.start) + newTable + documentXml.slice(t.end);
}

const fs = require('fs');

const IMG_CT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp',
};

/**
 * Replace {{docField}} placeholders with inline images BEFORE the text render.
 * fills: [{ docField, imagePath }]. Adds the media part, its relationship and
 * the content-type entry; the placeholder text is removed and a <w:drawing>
 * run takes its place in the same paragraph. Returns the patched buffer.
 */
function embedImagePlaceholders(buffer, fills) {
  const usable = (fills || []).filter((f) => f.docField && f.imagePath && fs.existsSync(f.imagePath));
  if (!usable.length) return buffer;
  const zip = new PizZip(buffer);
  let xml = zip.file('word/document.xml').asText();

  // rels + content types
  const relsName = 'word/_rels/document.xml.rels';
  let rels = zip.file(relsName)?.asText()
    || '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
  let ct = zip.file('[Content_Types].xml')?.asText() || '';
  let relId = 1;
  for (const m of rels.matchAll(/Id="rId(\d+)"/g)) relId = Math.max(relId, Number(m[1]) + 1);
  let picId = 9000 + usable.length;
  let added = 0;

  for (const f of usable) {
    const tokenRe = new RegExp(`\\{\\{\\s*${f.docField.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\}\\}`);
    if (!tokenRe.test(fragmentText(xml))) continue;
    const ext = (require('path').extname(f.imagePath).slice(1) || 'png').toLowerCase();
    const ct2 = IMG_CT[ext] || 'image/png';
    const mediaName = `media/uclass-img-${++added}.${ext}`;
    zip.file(`word/${mediaName}`, fs.readFileSync(f.imagePath));
    const rid = `rId${relId++}`;
    rels = rels.replace('</Relationships>',
      `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${mediaName}"/></Relationships>`);
    if (!new RegExp(`Extension="${ext}"`).test(ct)) {
      ct = ct.replace('</Types>', `<Default Extension="${ext}" ContentType="${ct2}"/></Types>`);
    }
    const id = picId++;
    // ~3 x 4 cm portrait box (EMU)
    const cx = 1079500, cy = 1439333;
    const drawing =
      `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">` +
      `<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>` +
      `<wp:docPr id="${id}" name="Picture ${id}"/><wp:cNvGraphicFramePr/>` +
      `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
      `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
      `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
      `<pic:nvPicPr><pic:cNvPr id="${id}" name="${XML_ESC(f.docField)}"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>` +
      `</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
    xml = replaceTokenWithRun(xml, tokenRe, drawing);
  }

  zip.file('word/document.xml', xml);
  zip.file(relsName, rels);
  zip.file('[Content_Types].xml', ct);
  return zip.generate({ type: 'nodebuffer' });
}

/** Remove `tokenRe`-matched text from a paragraph's <w:t> nodes and append `runXml` inside it. */
function replaceTokenWithRun(xml, tokenRe, runXml) {
  const paras = paragraphRanges(xml);
  let out = '';
  let cursor = 0;
  let done = false;
  for (const p of paras) {
    out += xml.slice(cursor, p.start);
    if (done) { out += p.xml; cursor = p.end; continue; }
    const joined = fragmentText(p.xml);
    const m = tokenRe.exec(joined);
    if (!m) { out += p.xml; cursor = p.end; continue; }
    const idx = m.index, tokLen = m[0].length;
    // erase the token characters across the <w:t> nodes, keep the rest
    const nodes = textNodes(p.xml);
    const pieces = nodes.map((n) => p.xml.slice(n.innerStart, n.innerEnd));
    const spans = []; let acc = 0;
    for (const t of pieces) { spans.push({ s: acc, e: acc + t.length }); acc += t.length; }
    for (let i = 0; i < spans.length; i++) {
      const lo = Math.max(idx, spans[i].s), hi = Math.min(idx + tokLen, spans[i].e);
      if (lo >= hi) continue;
      pieces[i] = pieces[i].slice(0, lo - spans[i].s) + pieces[i].slice(hi - spans[i].s);
    }
    let pxml = p.xml;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      pxml = pxml.slice(0, n.innerStart) + XML_ESC(pieces[i]) + pxml.slice(n.innerEnd);
    }
    pxml = pxml.replace('</w:p>', `${runXml}</w:p>`);
    out += pxml;
    cursor = p.end;
    done = true;
  }
  return out + xml.slice(cursor);
}

module.exports = {
  renderDocx,
  mergeDocxPages,
  embedImagePlaceholders,
  fillSubjectTable,
  fillLabels,
  fillLabelCell,
  makeSubjectLookup,
  fillInlineText,
  syncTableGrids,
  printedGradeScale,
  NOT_A_SUBJECT,
  decodeXml,
  loadDocx,
  tableRanges,
  cardPageSegments,
  bandDescriptor,
  pickCardPage,
  exciseCardPages,
  rowRanges,
  cellRanges,
  paragraphRanges,
  fragmentText,
  tableToMatrix,
  textNodes,
  setCellText,
  setParagraphText,
  normalizeEachTags,
  stripEmptyTextNodes,
  fixInlineDrawings,
  XML_ESC,
};
