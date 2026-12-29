/**
 * Pure Web-API Document Parser (Cloudflare Workers compatible, zero node:* imports)
 * Supports PDF (AcroForm fields + FlateDecode + ObjStm + ToUnicode CMap + text streams),
 * DOCX (ZIP + word/document.xml), plain text/CSV, and image magic-byte validation.
 */

export const MAX_EXTRACTION_BYTES = 10 * 1024 * 1024; // 10 MiB

export type SupportedExtractionMime =
  | 'application/pdf'
  | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'text/plain';

export type DocumentDetectionResult =
  | { ok: true; mimeType: SupportedExtractionMime; kind: 'pdf' | 'docx' | 'image' | 'text' }
  | { ok: false; error: string };

export interface ParsedPdfResult {
  text: string;
  pageCount: number;
  formFields: Record<string, string>;
  hasExtractableText: boolean;
}

// ============================================================================
// BYTE & STREAM HELPERS
// ============================================================================

function bytesToLatin1(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    parts.push(String.fromCharCode(...slice));
  }
  return parts.join('');
}

function latin1ToBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

async function decompressStream(bytes: Uint8Array, format: 'deflate' | 'deflate-raw'): Promise<Uint8Array> {
  const ds = new DecompressionStream(format);
  const stream = new Blob([toArrayBuffer(bytes)]).stream().pipeThrough(ds);
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

async function inflateZlibOrRaw(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    return await decompressStream(bytes, 'deflate');
  } catch {
    try {
      return await decompressStream(bytes, 'deflate-raw');
    } catch {
      return null;
    }
  }
}

// ============================================================================
// MAGIC-BYTE VALIDATION
// ============================================================================

function hasZipSignature(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

export function detectAndValidateDocumentBytes(
  bytes: Uint8Array,
  declaredMime: string,
  fileName: string
): DocumentDetectionResult {
  if (bytes.byteLength === 0) {
    return { ok: false, error: 'Uploaded file is empty.' };
  }
  if (bytes.byteLength > MAX_EXTRACTION_BYTES) {
    return { ok: false, error: 'File exceeds the 10 MiB maximum size limit.' };
  }

  const ext = fileName.trim().toLowerCase().split('.').pop() || '';
  const mime = declaredMime.split(';')[0]?.trim().toLowerCase() || '';

  // 1. PDF (%PDF-)
  const headerSlice = bytesToLatin1(bytes.subarray(0, Math.min(1024, bytes.length)));
  if (headerSlice.includes('%PDF-')) {
    return { ok: true, mimeType: 'application/pdf', kind: 'pdf' };
  }

  // 2. PNG (89 50 4E 47 0D 0A 1A 0A)
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { ok: true, mimeType: 'image/png', kind: 'image' };
  }

  // 3. JPEG (FF D8 FF)
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ok: true, mimeType: 'image/jpeg', kind: 'image' };
  }

  // 4. WebP (RIFF....WEBP)
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ok: true, mimeType: 'image/webp', kind: 'image' };
  }

  // 5. DOCX (ZIP container with word/document.xml entry)
  if (hasZipSignature(bytes)) {
    const entries = scanZipEntries(bytes);
    if (entries.some((e) => e.name === 'word/document.xml')) {
      return {
        ok: true,
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        kind: 'docx',
      };
    }
    return { ok: false, error: 'Unsupported ZIP archive. Only DOCX Word documents are accepted.' };
  }

  // 6. Plain text / CSV (must be explicitly text or .txt/.csv and contain no NUL bytes)
  const isTextDeclared =
    mime === 'text/plain' || mime === 'text/csv' || ext === 'txt' || ext === 'csv';
  if (isTextDeclared) {
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0) {
        return { ok: false, error: 'File does not appear to be valid plain text.' };
      }
    }
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return { ok: true, mimeType: 'text/plain', kind: 'text' };
    } catch {
      return { ok: false, error: 'Text file must be valid UTF-8.' };
    }
  }

  return {
    ok: false,
    error: 'Unsupported or invalid file format. Upload a PDF, DOCX, TXT, JPG, PNG, or WebP enrollment file.',
  };
}

// ============================================================================
// MINIMAL ZIP & DOCX EXTRACTOR
// ============================================================================

interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  dataOffset: number;
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function scanZipEntries(bytes: Uint8Array): ZipEntry[] {
  const entries: ZipEntry[] = [];
  // Prefer Central Directory via End of Central Directory (EOCD: 0x06054b50) for accurate sizes
  let eocdOffset = -1;
  const minSearch = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minSearch; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset >= 0) {
    const cdSize = readUint32LE(bytes, eocdOffset + 12);
    const cdOffset = readUint32LE(bytes, eocdOffset + 16);
    let pos = cdOffset;
    const end = Math.min(bytes.length, cdOffset + cdSize);
    while (pos + 46 <= end) {
      if (bytes[pos] !== 0x50 || bytes[pos + 1] !== 0x4b || bytes[pos + 2] !== 0x01 || bytes[pos + 3] !== 0x02) {
        break;
      }
      const compressionMethod = readUint16LE(bytes, pos + 10);
      const compressedSize = readUint32LE(bytes, pos + 20);
      const uncompressedSize = readUint32LE(bytes, pos + 24);
      const nameLen = readUint16LE(bytes, pos + 28);
      const extraLen = readUint16LE(bytes, pos + 30);
      const commentLen = readUint16LE(bytes, pos + 32);
      const localHeaderOffset = readUint32LE(bytes, pos + 42);
      const name = new TextDecoder().decode(bytes.subarray(pos + 46, pos + 46 + nameLen));

      if (localHeaderOffset + 30 <= bytes.length) {
        const lhNameLen = readUint16LE(bytes, localHeaderOffset + 26);
        const lhExtraLen = readUint16LE(bytes, localHeaderOffset + 28);
        const dataOffset = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
        entries.push({ name, compressionMethod, compressedSize, uncompressedSize, dataOffset });
      }
      pos += 46 + nameLen + extraLen + commentLen;
    }
    if (entries.length > 0) return entries;
  }

  // Fallback: scan local file headers sequentially (handles ZIPs with non-zero compressedSize)
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    if (bytes[offset] !== 0x50 || bytes[offset + 1] !== 0x4b || bytes[offset + 2] !== 0x03 || bytes[offset + 3] !== 0x04) {
      break;
    }
    const compressionMethod = readUint16LE(bytes, offset + 8);
    const compressedSize = readUint32LE(bytes, offset + 18);
    const uncompressedSize = readUint32LE(bytes, offset + 22);
    const nameLen = readUint16LE(bytes, offset + 26);
    const extraLen = readUint16LE(bytes, offset + 28);
    const nameStart = offset + 30;
    const dataOffset = nameStart + nameLen + extraLen;
    const name = new TextDecoder().decode(bytes.subarray(nameStart, nameStart + nameLen));
    entries.push({ name, compressionMethod, compressedSize, uncompressedSize, dataOffset });
    if (compressedSize === 0 && compressionMethod !== 0) break;
    offset = dataOffset + compressedSize;
  }
  return entries;
}

const XML_ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(str: string): string {
  // Single-pass decoder so &amp;lt; becomes &lt; cleanly without double-unescaping
  return str.replace(/&(?:(amp|lt|gt|quot|apos)|#x([0-9a-fA-F]{1,6})|#(\d{1,7}));/g, (match, named, hex, dec) => {
    if (named) return XML_ENTITY_MAP[named] ?? match;
    if (hex) {
      const cp = parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (dec) {
      const cp = parseInt(dec, 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return match;
  });
}

function extractTextFromWordXml(xml: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      out.push(xml.slice(i));
      break;
    }
    if (lt > i) {
      out.push(xml.slice(i, lt));
    }
    const gt = xml.indexOf('>', lt + 1);
    if (gt === -1) {
      break;
    }
    const tagInner = xml.slice(lt + 1, gt).trim();
    const tagName = tagInner.split(/[\s/>]/, 1)[0] || '';
    const isClosing = tagInner.startsWith('/');
    const closedName = isClosing ? `/${tagInner.slice(1).split(/[\s/>]/, 1)[0] || ''}` : tagName;
    if (tagName === 'w:tab') out.push('\t');
    else if (tagName === 'w:br') out.push('\n');
    else if (closedName === '/w:tc') out.push(' | ');
    else if (closedName === '/w:p' || closedName === '/w:tr') out.push('\n');
    i = gt + 1;
  }
  return out.join('');
}

export async function extractDocxText(bytes: Uint8Array): Promise<string> {
  const entries = scanZipEntries(bytes);
  const xmlFiles = entries
    .filter((e) => e.name === 'word/document.xml' || /^word\/(header|footer)\d*\.xml$/.test(e.name))
    .sort((a, b) => (a.name === 'word/document.xml' ? -1 : b.name === 'word/document.xml' ? 1 : a.name.localeCompare(b.name)));

  const parts: string[] = [];
  for (const entry of xmlFiles) {
    if (entry.dataOffset + entry.compressedSize > bytes.length) continue;
    const slice = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
    let rawXmlBytes: Uint8Array;
    if (entry.compressionMethod === 0) {
      rawXmlBytes = slice;
    } else if (entry.compressionMethod === 8) {
      rawXmlBytes = await decompressStream(slice, 'deflate-raw');
    } else {
      continue;
    }

    const xml = new TextDecoder('utf-8', { fatal: false }).decode(rawXmlBytes);
    const plainText = extractTextFromWordXml(xml);
    const decoded = decodeXmlEntities(plainText)
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').replace(/^\|\s*|\s*\|$/g, '').trim())
      .filter(Boolean)
      .join('\n');
    if (decoded) parts.push(decoded);
  }

  return parts.join('\n');
}

// ============================================================================
// PDF PARSER (OBJSTM, FLATEDECODE + PNG PREDICTOR, ACROFORM, TOUNICODE, TEXT)
// ============================================================================

interface PdfObject {
  id: number;
  gen: number;
  dictRaw: string;
  bodyRaw: string;
  streamBytes: Uint8Array | null;
}

function decodePngPredictor(data: Uint8Array, columns: number, colors = 1, bitsPerComponent = 8): Uint8Array {
  const bytesPerPixel = Math.max(1, Math.ceil((colors * bitsPerComponent) / 8));
  const rowBytes = Math.max(1, Math.ceil((columns * colors * bitsPerComponent) / 8));
  const stride = rowBytes + 1;
  if (stride <= 1 || data.length < stride) return data;

  const rowCount = Math.floor(data.length / stride);
  const out = new Uint8Array(rowCount * rowBytes);

  for (let r = 0; r < rowCount; r++) {
    const filter = data[r * stride];
    const srcStart = r * stride + 1;
    const dstStart = r * rowBytes;

    for (let i = 0; i < rowBytes; i++) {
      const x = data[srcStart + i];
      const a = i >= bytesPerPixel ? out[dstStart + i - bytesPerPixel] : 0;
      const b = r > 0 ? out[dstStart - rowBytes + i] : 0;
      const c = r > 0 && i >= bytesPerPixel ? out[dstStart - rowBytes + i - bytesPerPixel] : 0;

      let val = x;
      if (filter === 1) {
        val = (x + a) & 0xff;
      } else if (filter === 2) {
        val = (x + b) & 0xff;
      } else if (filter === 3) {
        val = (x + Math.floor((a + b) / 2)) & 0xff;
      } else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (x + pr) & 0xff;
      }
      out[dstStart + i] = val;
    }
  }
  return out;
}

function findMatchingDictEnd(str: string, start: number): number {
  let depth = 0;
  let inLit = 0;
  let i = start;
  while (i < str.length) {
    const ch = str[i];
    if (inLit > 0) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '(') inLit++;
      else if (ch === ')') inLit--;
      i++;
      continue;
    }
    if (ch === '(') {
      inLit = 1;
      i++;
      continue;
    }
    if (ch === '<' && str[i + 1] === '<') {
      depth++;
      i += 2;
      continue;
    }
    if (ch === '>' && str[i + 1] === '>') {
      depth--;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    i++;
  }
  return -1;
}

function parseIndirectObjects(raw: string, rawBytes: Uint8Array): Map<number, PdfObject> {
  const objects = new Map<number, PdfObject>();
  const objHeaderRe = /(\d+)\s+(\d+)\s+obj\b/g;
  let match: RegExpExecArray | null;

  while ((match = objHeaderRe.exec(raw)) !== null) {
    const id = parseInt(match[1], 10);
    const gen = parseInt(match[2], 10);
    let cursor = match.index + match[0].length;
    while (cursor < raw.length && /\s/.test(raw[cursor])) cursor++;

    let dictRaw = '';
    if (raw[cursor] === '<' && raw[cursor + 1] === '<') {
      const dictEnd = findMatchingDictEnd(raw, cursor);
      if (dictEnd > cursor) {
        dictRaw = raw.slice(cursor, dictEnd);
        cursor = dictEnd;
      }
    }

    const endObjIdx = raw.indexOf('endobj', cursor);
    if (endObjIdx < 0) continue;

    let streamBytes: Uint8Array | null = null;
    let bodyRaw = raw.slice(match.index + match[0].length, endObjIdx).trim();

    const betweenDictAndEnd = raw.slice(cursor, endObjIdx);
    const streamMatch = /^\s*stream(?:\r\n|\n|\r)/.exec(betweenDictAndEnd);
    if (streamMatch) {
      const streamStart = cursor + streamMatch[0].length;
      const endStreamIdx = raw.indexOf('endstream', streamStart);
      if (endStreamIdx >= streamStart && endStreamIdx <= endObjIdx) {
        let streamEnd = endStreamIdx;
        if (streamEnd > streamStart && raw[streamEnd - 1] === '\n') streamEnd--;
        if (streamEnd > streamStart && raw[streamEnd - 1] === '\r') streamEnd--;
        streamBytes = rawBytes.subarray(streamStart, streamEnd);
        bodyRaw = dictRaw;
      }
    }

    objects.set(id, { id, gen, dictRaw, bodyRaw, streamBytes });
    objHeaderRe.lastIndex = endObjIdx + 6;
  }

  return objects;
}

async function decodeObjectStream(obj: PdfObject): Promise<Uint8Array | null> {
  if (!obj.streamBytes) return null;
  let bytes = obj.streamBytes;

  if (/\/Filter\s*(?:\[[^\]]*\/FlateDecode[^\]]*\]|\/FlateDecode)/.test(obj.dictRaw)) {
    const inflated = await inflateZlibOrRaw(bytes);
    if (!inflated) return null;
    bytes = inflated;

    const predMatch = /\/Predictor\s+(\d+)/.exec(obj.dictRaw);
    const colMatch = /\/Columns\s+(\d+)/.exec(obj.dictRaw);
    const colorsMatch = /\/Colors\s+(\d+)/.exec(obj.dictRaw);
    const bpcMatch = /\/BitsPerComponent\s+(\d+)/.exec(obj.dictRaw);
    if (predMatch && parseInt(predMatch[1], 10) >= 10) {
      bytes = decodePngPredictor(
        bytes,
        colMatch ? parseInt(colMatch[1], 10) : 1,
        colorsMatch ? parseInt(colorsMatch[1], 10) : 1,
        bpcMatch ? parseInt(bpcMatch[1], 10) : 8
      );
    }
  }
  return bytes;
}

function decodePdfLiteralString(rawInsideParens: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < rawInsideParens.length; i++) {
    const ch = rawInsideParens[i];
    if (ch !== '\\') {
      bytes.push(rawInsideParens.charCodeAt(i) & 0xff);
      continue;
    }
    const next = rawInsideParens[i + 1];
    if (next === undefined) break;
    i++;
    if (next === 'n') bytes.push(10);
    else if (next === 'r') bytes.push(13);
    else if (next === 't') bytes.push(9);
    else if (next === 'b') bytes.push(8);
    else if (next === 'f') bytes.push(12);
    else if (next === '(' || next === ')' || next === '\\') bytes.push(next.charCodeAt(0));
    else if (next === '\r' || next === '\n') {
      if (next === '\r' && rawInsideParens[i + 1] === '\n') i++;
    } else if (/[0-7]/.test(next)) {
      let oct = next;
      if (/[0-7]/.test(rawInsideParens[i + 1] || '')) oct += rawInsideParens[++i];
      if (/[0-7]/.test(rawInsideParens[i + 1] || '')) oct += rawInsideParens[++i];
      bytes.push(parseInt(oct, 8) & 0xff);
    } else {
      bytes.push(next.charCodeAt(0) & 0xff);
    }
  }
  const arr = new Uint8Array(bytes);
  if (arr.length >= 2 && arr[0] === 0xfe && arr[1] === 0xff) {
    return decodeUtf16Be(arr.subarray(2));
  }
  return bytesToLatin1(arr);
}

function decodeUtf16Be(bytes: Uint8Array): string {
  const codes: number[] = [];
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    codes.push((bytes[i] << 8) | bytes[i + 1]);
  }
  return String.fromCharCode(...codes);
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '');
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < padded.length; i += 2) {
    bytes[i / 2] = parseInt(padded.slice(i, i + 2), 16);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeUtf16Be(bytes.subarray(2));
  }
  return bytesToLatin1(bytes);
}

function extractDictStringValue(dict: string, key: string): string | null {
  const keyRe = new RegExp(`\\/${key}(?![a-zA-Z0-9_])\\s*`);
  const m = keyRe.exec(dict);
  if (!m) return null;
  let pos = m.index + m[0].length;
  if (dict[pos] === '(') {
    let depth = 1;
    let i = pos + 1;
    while (i < dict.length && depth > 0) {
      if (dict[i] === '\\') {
        i += 2;
        continue;
      }
      if (dict[i] === '(') depth++;
      else if (dict[i] === ')') depth--;
      i++;
    }
    return decodePdfLiteralString(dict.slice(pos + 1, i - 1));
  }
  if (dict[pos] === '<' && dict[pos + 1] !== '<') {
    const end = dict.indexOf('>', pos + 1);
    if (end > pos) return decodePdfHexString(dict.slice(pos + 1, end));
  }
  if (dict[pos] === '/') {
    const nameMatch = /^\/([^\s/<>\[\]()]+)/.exec(dict.slice(pos));
    if (nameMatch) return nameMatch[1];
  }
  return null;
}

function extractRefIds(raw: string): number[] {
  const ids: number[] = [];
  const re = /(\d+)\s+\d+\s+R\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    ids.push(parseInt(m[1], 10));
  }
  return ids;
}

function extractRefArrayForKey(dict: string, key: string): number[] {
  const re = new RegExp(`\\/${key}(?![a-zA-Z0-9_])\\s*\\[([\\s\\S]*?)\\]`);
  const m = re.exec(dict);
  if (m) return extractRefIds(m[1]);
  const singleRe = new RegExp(`\\/${key}(?![a-zA-Z0-9_])\\s*(\\d+)\\s+\\d+\\s+R\\b`);
  const sm = singleRe.exec(dict);
  return sm ? [parseInt(sm[1], 10)] : [];
}

interface ToUnicodeMap {
  single: Map<number, string>;
  codeByteLen: number;
}

function parseToUnicodeCMap(cmapText: string): ToUnicodeMap {
  const single = new Map<number, string>();
  let codeByteLen = 1;

  const bfcharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m: RegExpExecArray | null;
  while ((m = bfcharRe.exec(cmapText)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairRe.exec(m[1])) !== null) {
      codeByteLen = Math.max(codeByteLen, Math.ceil(pm[1].length / 2));
      const code = parseInt(pm[1], 16);
      const hexOut = pm[2];
      const u16 = new Uint8Array(hexOut.length / 2);
      for (let i = 0; i < hexOut.length; i += 2) {
        u16[i / 2] = parseInt(hexOut.slice(i, i + 2), 16);
      }
      single.set(code, decodeUtf16Be(u16));
    }
  }

  const bfrangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfrangeRe.exec(cmapText)) !== null) {
    const lineRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([^\]]+)\])/g;
    let lm: RegExpExecArray | null;
    while ((lm = lineRe.exec(m[1])) !== null) {
      codeByteLen = Math.max(codeByteLen, Math.ceil(lm[1].length / 2));
      const start = parseInt(lm[1], 16);
      const end = parseInt(lm[2], 16);
      if (end - start > 4096) continue;
      if (lm[3]) {
        const base = parseInt(lm[3], 16);
        for (let c = start; c <= end; c++) {
          single.set(c, String.fromCodePoint(base + (c - start)));
        }
      } else if (lm[4]) {
        const targets = lm[4].match(/<([0-9a-fA-F]+)>/g) ?? [];
        for (let idx = 0; idx < targets.length && start + idx <= end; idx++) {
          const hexOut = targets[idx].slice(1, -1);
          const u16 = new Uint8Array(hexOut.length / 2);
          for (let i = 0; i < hexOut.length; i += 2) {
            u16[i / 2] = parseInt(hexOut.slice(i, i + 2), 16);
          }
          single.set(start + idx, decodeUtf16Be(u16));
        }
      }
    }
  }

  return { single, codeByteLen };
}

function decodeTextWithCMap(rawStr: string, cmap: ToUnicodeMap | undefined, isHex: boolean): string {
  if (!cmap || cmap.single.size === 0) {
    return isHex ? decodePdfHexString(rawStr) : decodePdfLiteralString(rawStr);
  }
  const bytes = isHex
    ? (() => {
        const clean = rawStr.replace(/[^0-9a-fA-F]/g, '');
        const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
        const arr = new Uint8Array(padded.length / 2);
        for (let i = 0; i < padded.length; i += 2) arr[i / 2] = parseInt(padded.slice(i, i + 2), 16);
        return arr;
      })()
    : latin1ToBytes(decodePdfLiteralString(rawStr));

  const step = cmap.codeByteLen === 2 ? 2 : 1;
  let out = '';
  for (let i = 0; i < bytes.length; i += step) {
    const code = step === 2 && i + 1 < bytes.length ? (bytes[i] << 8) | bytes[i + 1] : bytes[i];
    const mapped = cmap.single.get(code);
    out += mapped !== undefined ? mapped : String.fromCharCode(code);
  }
  return out;
}

function extractTextOperators(
  contentStream: string,
  fontCmaps: Map<string, ToUnicodeMap>
): string {
  const lines: string[] = [];
  let currentLine = '';
  let currentFont = '';
  let currentY = 0;
  let i = 0;

  const flushLine = () => {
    const trimmed = currentLine.replace(/[ \t]+/g, ' ').trim();
    if (trimmed) lines.push(trimmed);
    currentLine = '';
  };

  type Token =
    | { type: 'lit'; value: string }
    | { type: 'hex'; value: string }
    | { type: 'name'; value: string }
    | { type: 'num'; value: number }
    | { type: 'arr'; items: Token[] }
    | { type: 'op'; value: string };

  const tokens: Token[] = [];

  const readToken = (): Token | null => {
    while (i < contentStream.length) {
      const ch = contentStream[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === '%') {
        while (i < contentStream.length && contentStream[i] !== '\n' && contentStream[i] !== '\r') i++;
        continue;
      }
      break;
    }
    if (i >= contentStream.length) return null;
    const ch = contentStream[i];

    if (ch === '(') {
      let depth = 1;
      const start = i + 1;
      i++;
      while (i < contentStream.length && depth > 0) {
        if (contentStream[i] === '\\') {
          i += 2;
          continue;
        }
        if (contentStream[i] === '(') depth++;
        else if (contentStream[i] === ')') depth--;
        i++;
      }
      return { type: 'lit', value: contentStream.slice(start, i - 1) };
    }

    if (ch === '<' && contentStream[i + 1] !== '<') {
      const start = i + 1;
      const end = contentStream.indexOf('>', start);
      if (end < 0) {
        i = contentStream.length;
        return null;
      }
      i = end + 1;
      return { type: 'hex', value: contentStream.slice(start, end) };
    }

    if (ch === '<' && contentStream[i + 1] === '<') {
      const end = findMatchingDictEnd(contentStream, i);
      i = end > i ? end : i + 2;
      return { type: 'op', value: 'DICT' };
    }

    if (ch === '[') {
      i++;
      const items: Token[] = [];
      while (i < contentStream.length) {
        while (i < contentStream.length && /\s/.test(contentStream[i])) i++;
        if (contentStream[i] === ']') {
          i++;
          break;
        }
        const inner = readToken();
        if (!inner) break;
        items.push(inner);
      }
      return { type: 'arr', items };
    }

    if (ch === '/') {
      i++;
      const start = i;
      while (i < contentStream.length && !/[\s/<>\[\]()%]/.test(contentStream[i])) i++;
      return { type: 'name', value: contentStream.slice(start, i) };
    }

    if (ch === "'" || ch === '"') {
      i++;
      return { type: 'op', value: ch };
    }

    const start = i;
    while (i < contentStream.length && !/[\s/<>\[\]()%'\"]/.test(contentStream[i])) i++;
    const word = contentStream.slice(start, i);
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
      return { type: 'num', value: parseFloat(word) };
    }
    return { type: 'op', value: word };
  };

  let tok: Token | null;
  while ((tok = readToken()) !== null) {
    if (tok.type !== 'op') {
      tokens.push(tok);
      if (tokens.length > 32) tokens.shift();
      continue;
    }

    const op = tok.value;
    const cmap = fontCmaps.get(currentFont);

    if (op === 'BT') {
      flushLine();
      currentY = 0;
    } else if (op === 'ET') {
      flushLine();
    } else if (op === 'Tf') {
      const nameTok = tokens.length >= 2 ? tokens[tokens.length - 2] : null;
      if (nameTok?.type === 'name') currentFont = nameTok.value;
    } else if (op === 'Td' || op === 'TD') {
      const ty = tokens[tokens.length - 1];
      const tx = tokens[tokens.length - 2];
      if (ty?.type === 'num' && Math.abs(ty.value) > 2) {
        flushLine();
      } else if (tx?.type === 'num' && tx.value > 8 && currentLine && !currentLine.endsWith(' ')) {
        currentLine += ' ';
      }
    } else if (op === 'Tm') {
      const ty = tokens[tokens.length - 1];
      if (ty?.type === 'num' && currentY !== 0 && Math.abs(ty.value - currentY) > 2) {
        flushLine();
      }
      if (ty?.type === 'num') currentY = ty.value;
    } else if (op === 'T*') {
      flushLine();
    } else if (op === 'Tj' || op === "'" || op === '"') {
      if (op === "'" || op === '"') flushLine();
      const arg = tokens[tokens.length - 1];
      if (arg?.type === 'lit') currentLine += decodeTextWithCMap(arg.value, cmap, false);
      else if (arg?.type === 'hex') currentLine += decodeTextWithCMap(arg.value, cmap, true);
    } else if (op === 'TJ') {
      const arr = tokens[tokens.length - 1];
      if (arr?.type === 'arr') {
        for (const item of arr.items) {
          if (item.type === 'lit') currentLine += decodeTextWithCMap(item.value, cmap, false);
          else if (item.type === 'hex') currentLine += decodeTextWithCMap(item.value, cmap, true);
          else if (item.type === 'num' && item.value < -180 && currentLine && !currentLine.endsWith(' ')) {
            currentLine += ' ';
          }
        }
      }
    }
    tokens.length = 0;
  }

  flushLine();
  return lines.join('\n');
}

export async function extractPdfContent(bytes: Uint8Array): Promise<ParsedPdfResult> {
  const raw = bytesToLatin1(bytes);
  const objects = parseIndirectObjects(raw, bytes);

  // Expand PDF 1.5+ /Type /ObjStm compressed object streams
  for (const obj of [...objects.values()]) {
    if (/\/Type\s*\/ObjStm\b/.test(obj.dictRaw)) {
      const decoded = await decodeObjectStream(obj);
      if (!decoded) continue;
      const firstMatch = /\/First\s+(\d+)/.exec(obj.dictRaw);
      const nMatch = /\/N\s+(\d+)/.exec(obj.dictRaw);
      if (!firstMatch || !nMatch) continue;
      const first = parseInt(firstMatch[1], 10);
      const count = parseInt(nMatch[1], 10);
      const decodedStr = bytesToLatin1(decoded);
      const headerNums = decodedStr
        .slice(0, first)
        .trim()
        .split(/\s+/)
        .map((n) => parseInt(n, 10));
      for (let idx = 0; idx < count && idx * 2 + 1 < headerNums.length; idx++) {
        const subId = headerNums[idx * 2];
        const subOffset = first + headerNums[idx * 2 + 1];
        const nextOffset =
          idx + 1 < count && (idx + 1) * 2 + 1 < headerNums.length
            ? first + headerNums[(idx + 1) * 2 + 1]
            : decodedStr.length;
        const bodyRaw = decodedStr.slice(subOffset, nextOffset).trim();
        const dictRaw = bodyRaw.startsWith('<<')
          ? bodyRaw.slice(0, Math.max(0, findMatchingDictEnd(bodyRaw, 0)))
          : '';
        if (!objects.has(subId)) {
          objects.set(subId, { id: subId, gen: 0, dictRaw, bodyRaw, streamBytes: null });
        }
      }
    }
  }

  // 1. Collect /ToUnicode CMaps linked from Font objects
  const globalFontCmaps = new Map<string, ToUnicodeMap>();
  const cmapByObjId = new Map<number, ToUnicodeMap>();

  for (const obj of objects.values()) {
    const tuMatch = /\/ToUnicode\s+(\d+)\s+\d+\s+R\b/.exec(obj.dictRaw);
    if (tuMatch) {
      const cmapId = parseInt(tuMatch[1], 10);
      const cmapObj = objects.get(cmapId);
      if (cmapObj && !cmapByObjId.has(cmapId)) {
        const cmapBytes = await decodeObjectStream(cmapObj);
        if (cmapBytes) {
          cmapByObjId.set(cmapId, parseToUnicodeCMap(bytesToLatin1(cmapBytes)));
        }
      }
    }
  }

  // Map font resource aliases (/F1, /TT0, etc.) to ToUnicode CMaps
  for (const obj of objects.values()) {
    const fontBlockMatch = /\/Font\s*<<([\s\S]*?)>>/.exec(obj.dictRaw);
    if (!fontBlockMatch) continue;
    const fontRefRe = /\/([A-Za-z0-9_.-]+)\s+(\d+)\s+\d+\s+R\b/g;
    let fm: RegExpExecArray | null;
    while ((fm = fontRefRe.exec(fontBlockMatch[1])) !== null) {
      const fontObj = objects.get(parseInt(fm[2], 10));
      if (!fontObj) continue;
      const tuMatch = /\/ToUnicode\s+(\d+)\s+\d+\s+R\b/.exec(fontObj.dictRaw);
      if (tuMatch) {
        const cmap = cmapByObjId.get(parseInt(tuMatch[1], 10));
        if (cmap) globalFontCmaps.set(fm[1], cmap);
      }
    }
  }

  // 2. Extract AcroForm fields (supporting /Parent hierarchy and /Kids)
  const formFields: Record<string, string> = {};
  const fieldNameCache = new Map<number, string>();

  const resolveFieldName = (objId: number, depth = 0): string => {
    if (depth > 8) return '';
    if (fieldNameCache.has(objId)) return fieldNameCache.get(objId)!;
    const obj = objects.get(objId);
    if (!obj) return '';
    const own = extractDictStringValue(obj.dictRaw || obj.bodyRaw, 'T') || '';
    const parentMatch = /\/Parent\s+(\d+)\s+\d+\s+R\b/.exec(obj.dictRaw || obj.bodyRaw);
    const parentName = parentMatch ? resolveFieldName(parseInt(parentMatch[1], 10), depth + 1) : '';
    const full = parentName && own ? `${parentName}.${own}` : own || parentName;
    fieldNameCache.set(objId, full);
    return full;
  };

  for (const obj of objects.values()) {
    const dict = obj.dictRaw || obj.bodyRaw;
    if (!dict.includes('/T')) continue;
    const name = resolveFieldName(obj.id);
    if (!name) continue;
    const val = extractDictStringValue(dict, 'V') ?? extractDictStringValue(dict, 'AS');
    if (val !== null && val !== '' && val.toLowerCase() !== 'off') {
      formFields[name] = val;
    }
  }

  // 3. Collect pages in order via /Pages tree, falling back to /Type /Page objects
  const pageObjects: PdfObject[] = [];
  const visitedPages = new Set<number>();

  const collectPagesFromNode = (nodeId: number, depth = 0) => {
    if (depth > 12 || visitedPages.has(nodeId)) return;
    visitedPages.add(nodeId);
    const obj = objects.get(nodeId);
    if (!obj) return;
    const dict = obj.dictRaw || obj.bodyRaw;
    if (/\/Type\s*\/Pages\b/.test(dict)) {
      const kids = extractRefArrayForKey(dict, 'Kids');
      for (const kid of kids) collectPagesFromNode(kid, depth + 1);
    } else if (/\/Type\s*\/Page\b/.test(dict)) {
      pageObjects.push(obj);
    }
  };

  const catalogObj = [...objects.values()].find((o) => /\/Type\s*\/Catalog\b/.test(o.dictRaw || o.bodyRaw));
  if (catalogObj) {
    const pagesMatch = /\/Pages\s+(\d+)\s+\d+\s+R\b/.exec(catalogObj.dictRaw || catalogObj.bodyRaw);
    if (pagesMatch) {
      collectPagesFromNode(parseInt(pagesMatch[1], 10));
    }
  }

  if (pageObjects.length === 0) {
    for (const obj of objects.values()) {
      const dict = obj.dictRaw || obj.bodyRaw;
      if (/\/Type\s*\/Page\b/.test(dict) && !/\/Type\s*\/Pages\b/.test(dict)) {
        pageObjects.push(obj);
      }
    }
  }

  const pageTexts: string[] = [];
  for (const page of pageObjects) {
    const contentIds = extractRefArrayForKey(page.dictRaw || page.bodyRaw, 'Contents');
    const chunks: string[] = [];
    for (const cid of contentIds) {
      const cObj = objects.get(cid);
      if (!cObj) continue;
      const cBytes = await decodeObjectStream(cObj);
      if (!cBytes) continue;
      const extracted = extractTextOperators(bytesToLatin1(cBytes), globalFontCmaps);
      if (extracted) chunks.push(extracted);
    }
    if (chunks.length > 0) pageTexts.push(chunks.join('\n'));
  }

  // Fallback: if page tree didn't resolve streams, scan any stream objects containing BT..ET
  if (pageTexts.length === 0) {
    for (const obj of objects.values()) {
      if (!obj.streamBytes) continue;
      if (/\/Type\s*\/(?:ObjStm|XRef)\b/.test(obj.dictRaw)) continue;
      const decoded = await decodeObjectStream(obj);
      if (!decoded) continue;
      const contentStr = bytesToLatin1(decoded);
      if (contentStr.includes('BT') && contentStr.includes('ET')) {
        const extracted = extractTextOperators(contentStr, globalFontCmaps);
        if (extracted) pageTexts.push(extracted);
      }
    }
  }

  const text = pageTexts.join('\n\n').trim();
  const pageCount = Math.max(pageObjects.length, pageTexts.length > 0 ? pageTexts.length : 1);
  const hasExtractableText = text.length > 0 || Object.keys(formFields).length > 0;

  return {
    text,
    pageCount,
    formFields,
    hasExtractableText,
  };
}
