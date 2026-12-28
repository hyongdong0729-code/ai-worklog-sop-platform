/**
 * 무의존성 순수 JS OOXML(.docx) 생성기 & 다중 포맷(.md, .docx, Print/PDF) 내보내기
 * - Microsoft Word 및 한컴오피스 한글에서 즉시 열리는 표준 .docx 패키지 생성
 */

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// CRC-32 table for ZIP generation
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Store-mode ZIP builder (no external libraries required)
 * @param {Array<{name: string, content: string}>} files
 * @returns {Uint8Array}
 */
function buildZip(files) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const dataBytes = encoder.encode(file.content);
    const crc = crc32(dataBytes);
    const size = dataBytes.length;

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // local file header sig
    lv.setUint16(4, 20, true);         // version needed
    lv.setUint16(6, 0x0800, true);     // UTF-8 flag
    lv.setUint16(8, 0, true);          // compression: store
    lv.setUint16(10, 0, true);         // mod time
    lv.setUint16(12, 0x5421, true);    // mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, dataBytes);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // central dir sig
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + dataBytes.length;
  }

  const centralSize = centralParts.reduce((acc, p) => acc + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLength = offset + centralSize + eocd.length;
  const result = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    result.set(part, cursor);
    cursor += part.length;
  }
  return result;
}

function buildRunXml(text, opts = {}) {
  const rPr = [];
  rPr.push('<w:rFonts w:ascii="Malgun Gothic" w:hAnsi="Malgun Gothic" w:eastAsia="Malgun Gothic"/>');
  if (opts.bold) rPr.push('<w:b/>');
  if (opts.color) rPr.push(`<w:color w:val="${opts.color}"/>`);
  if (opts.size) rPr.push(`<w:sz w:val="${opts.size}"/><w:szCs w:val="${opts.size}"/>`);
  if (opts.highlight) rPr.push(`<w:highlight w:val="${opts.highlight}"/>`);
  return `<w:r><w:rPr>${rPr.join('')}</w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
}

function parseInlineRuns(line, baseOpts = {}) {
  // Highlight [가정(검토중)] / [검토중] / [BLOCKER] and bold **...**
  const tokens = line.split(/(\*\*[^*]+\*\*|\[가정\(검토중\)\]|\[검토중\]|\[BLOCKER[^\]]*\])/g).filter(Boolean);
  return tokens
    .map((tok) => {
      if (tok.startsWith('**') && tok.endsWith('**')) {
        return buildRunXml(tok.slice(2, -2), { ...baseOpts, bold: true });
      }
      if (tok.includes('가정') || tok.includes('검토중')) {
        return buildRunXml(tok, { ...baseOpts, bold: true, highlight: 'yellow', color: '92400E' });
      }
      if (tok.includes('BLOCKER')) {
        return buildRunXml(tok, { ...baseOpts, bold: true, color: 'DC2626' });
      }
      return buildRunXml(tok, baseOpts);
    })
    .join('');
}

function markdownToWordParagraphs(markdown) {
  const lines = (markdown || '').replace(/\r\n/g, '\n').split('\n');
  const paragraphs = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      paragraphs.push('<w:p><w:pPr><w:spacing w:after="60"/></w:pPr></w:p>');
      continue;
    }
    if (line === '---') {
      paragraphs.push('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="CBD5E1"/></w:pBdr><w:spacing w:after="120"/></w:pPr></w:p>');
      continue;
    }
    if (line.startsWith('# ')) {
      paragraphs.push(
        `<w:p><w:pPr><w:spacing w:before="120" w:after="160"/></w:pPr>${buildRunXml(line.slice(2), { bold: true, size: 32, color: '0F172A' })}</w:p>`
      );
      continue;
    }
    if (line.startsWith('## ')) {
      paragraphs.push(
        `<w:p><w:pPr><w:spacing w:before="220" w:after="100"/><w:pBdr><w:bottom w:val="single" w:sz="4" w:space="4" w:color="E2E8F0"/></w:pBdr></w:pPr>${buildRunXml(line.slice(3), { bold: true, size: 26, color: '1E3A8A' })}</w:p>`
      );
      continue;
    }
    if (line.startsWith('### ')) {
      paragraphs.push(
        `<w:p><w:pPr><w:spacing w:before="160" w:after="80"/></w:pPr>${buildRunXml(line.slice(4), { bold: true, size: 22, color: '1E293B' })}</w:p>`
      );
      continue;
    }
    if (line.startsWith('> ')) {
      paragraphs.push(
        `<w:p><w:pPr><w:ind w:left="360"/><w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/><w:spacing w:before="80" w:after="80"/></w:pPr>${parseInlineRuns(line.slice(2), { size: 20, color: '334155' })}</w:p>`
      );
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const indent = line.startsWith('  ') ? 540 : 280;
      const content = line.replace(/^\s*[-*]\s+/, '• ');
      paragraphs.push(
        `<w:p><w:pPr><w:ind w:left="${indent}"/><w:spacing w:after="60"/></w:pPr>${parseInlineRuns(content, { size: 20, color: '1E293B' })}</w:p>`
      );
      continue;
    }

    paragraphs.push(
      `<w:p><w:pPr><w:spacing w:after="80"/></w:pPr>${parseInlineRuns(line, { size: 20, color: '1E293B' })}</w:p>`
    );
  }

  return paragraphs.join('');
}

export function createDocxBlob(markdownText) {
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const bodyXml = markdownToWordParagraphs(markdownText);
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyXml}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const zipBytes = buildZip([
    { name: '[Content_Types].xml', content: contentTypesXml },
    { name: '_rels/.rels', content: relsXml },
    { name: 'word/document.xml', content: documentXml }
  ]);

  return new Blob([zipBytes], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  });
}

export function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 150);
}

export function downloadMarkdown(markdownText, filename) {
  const blob = new Blob([markdownText], { type: 'text/markdown;charset=utf-8' });
  triggerDownload(blob, filename.endsWith('.md') ? filename : `${filename}.md`);
}

export function downloadDocx(markdownText, filename) {
  const blob = createDocxBlob(markdownText);
  triggerDownload(blob, filename.endsWith('.docx') ? filename : `${filename}.docx`);
}

export function printMarkdownAsPdf(title, htmlContent) {
  const win = window.open('', '_blank', 'width=900,height=760');
  if (!win) return false;
  win.document.write(`<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <title>${escapeXml(title)}</title>
  <style>
    body { font-family: "Malgun Gothic", "Apple SD Gothic Neo", sans-serif; color: #0f172a; line-height: 1.65; margin: 36px 44px; font-size: 13.5px; }
    h1 { font-size: 22px; border-bottom: 2px solid #1e3a8a; padding-bottom: 8px; margin-bottom: 18px; }
    h2 { font-size: 16px; color: #1e3a8a; margin-top: 22px; border-bottom: 1px solid #cbd5e1; padding-bottom: 4px; }
    h3 { font-size: 14px; color: #334155; margin-top: 14px; }
    ul { padding-left: 20px; }
    li { margin-bottom: 6px; }
    blockquote { background: #f8fafc; border-left: 4px solid #2563eb; margin: 12px 0; padding: 10px 14px; }
    .mark-review { background: #fef08a; color: #854d0e; padding: 1px 4px; border-radius: 3px; font-weight: 700; }
    .mark-blocker { background: #fee2e2; color: #b91c1c; padding: 1px 4px; border-radius: 3px; font-weight: 700; }
    .cite { color: #2563eb; font-size: 12px; font-weight: 600; }
    @media print { body { margin: 16mm; } }
  </style>
</head>
<body>${htmlContent}</body>
</html>`);
  win.document.close();
  win.focus();
  setTimeout(() => win.print(), 250);
  return true;
}
