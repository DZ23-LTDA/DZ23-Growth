import { inflateRawSync } from 'node:zlib';

export type FileContentValidationResult =
  | { valid: true; derivedMimeType: string }
  | { valid: false; code: 'FILE_CONTENT_INVALID'; reason: string };

const maxImagePixels = 40_000_000;
const maxZipEntries = 2_048;
const maxZipExpandedBytes = 100 * 1024 * 1024;
const maxZipExpansionRatio = 100;
const maxXmlInspectionBytes = 8 * 1024 * 1024;

export function validateFileContent(
  buffer: Buffer | Uint8Array,
  declaredMimeType: string,
): FileContentValidationResult {
  const bytes = Buffer.from(buffer);
  const mimeType = declaredMimeType.trim().toLowerCase();

  try {
    switch (mimeType) {
      case 'image/png': return validatePng(bytes);
      case 'image/jpeg': return validateJpeg(bytes);
      case 'image/webp': return validateWebp(bytes);
      case 'application/pdf': return validatePdf(bytes);
      case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
        return validateOoxml(bytes, 'docx');
      case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
        return validateOoxml(bytes, 'xlsx');
      case 'text/csv': return validateCsv(bytes);
      default: return invalid('The declared MIME type has no server-side content validator.');
    }
  } catch {
    return invalid('The uploaded file is malformed or exceeds safe parsing limits.');
  }
}

function validatePng(bytes: Buffer): FileContentValidationResult {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return invalid('PNG signature is invalid.');
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return invalid('PNG header is invalid.');
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!safeDimensions(width, height)) return invalid('PNG dimensions exceed safe limits.');
  let offset = 8;
  let sawIdat = false;
  let sawIend = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return invalid('PNG chunk is truncated.');
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') sawIdat = true;
    if (type === 'IEND') { if (length !== 0 || end !== bytes.length) return invalid('PNG end marker is invalid.'); sawIend = true; break; }
    offset = end;
  }
  if (!sawIdat || !sawIend) return invalid('PNG image data or end marker is missing.');
  return valid('image/png');
}

function validateJpeg(bytes: Buffer): FileContentValidationResult {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return invalid('JPEG markers are invalid.');
  let offset = 2;
  let dimensionsFound = false;
  while (offset + 4 <= bytes.length - 2) {
    if (bytes[offset] !== 0xff) return invalid('JPEG segment structure is invalid.');
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xd9) break;
    if (marker === 0xda) { dimensionsFound = dimensionsFound || scanJpegDimensions(bytes, 2); break; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) return invalid('JPEG segment is truncated.');
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length - 2) return invalid('JPEG segment length is invalid.');
    if (isJpegStartOfFrame(marker)) {
      if (length < 7 || !safeDimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3))) return invalid('JPEG dimensions exceed safe limits.');
      dimensionsFound = true;
    }
    offset += length;
  }
  return dimensionsFound ? valid('image/jpeg') : invalid('JPEG dimensions were not found.');
}

function scanJpegDimensions(bytes: Buffer, start: number): boolean {
  for (let offset = start; offset + 9 < bytes.length; offset += 1) {
    if (bytes[offset] === 0xff && isJpegStartOfFrame(bytes[offset + 1] ?? 0)) {
      return safeDimensions(bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5));
    }
  }
  return false;
}

function isJpegStartOfFrame(marker: number): boolean {
  return (marker >= 0xc0 && marker <= 0xcf) && ![0xc4, 0xc8, 0xcc].includes(marker);
}

function validateWebp(bytes: Buffer): FileContentValidationResult {
  if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') return invalid('WebP signature is invalid.');
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) return invalid('WebP container length is invalid.');
  const kind = bytes.toString('ascii', 12, 16);
  let width: number;
  let height: number;
  if (kind === 'VP8X') {
    width = 1 + bytes.readUIntLE(24, 3); height = 1 + bytes.readUIntLE(27, 3);
  } else if (kind === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    width = bytes.readUInt16LE(26) & 0x3fff; height = bytes.readUInt16LE(28) & 0x3fff;
  } else if (kind === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
    const packed = bytes.readUInt32LE(21); width = (packed & 0x3fff) + 1; height = ((packed >>> 14) & 0x3fff) + 1;
  } else return invalid('WebP image header is unsupported or malformed.');
  return safeDimensions(width, height) ? valid('image/webp') : invalid('WebP dimensions exceed safe limits.');
}

function validatePdf(bytes: Buffer): FileContentValidationResult {
  if (bytes.length < 16 || !bytes.subarray(0, 8).toString('ascii').match(/^%PDF-1\.[0-7]/u)) return invalid('PDF signature is invalid.');
  const tail = bytes.subarray(Math.max(0, bytes.length - 1_024)).toString('latin1');
  if (!/%%EOF[\s\0]*$/u.test(tail)) return invalid('PDF end marker is missing.');
  const text = bytes.toString('latin1');
  if (/\/(JavaScript|JS|Launch|EmbeddedFile)\b/u.test(text)) return invalid('PDF active or embedded content is not allowed.');
  return valid('application/pdf');
}

type ZipEntry = { name: string; flags: number; method: number; compressedSize: number; uncompressedSize: number; localOffset: number };

function validateOoxml(bytes: Buffer, kind: 'docx' | 'xlsx'): FileContentValidationResult {
  const entries = readZipEntries(bytes);
  const names = new Set(entries.map((entry) => entry.name));
  const required = kind === 'docx' ? 'word/document.xml' : 'xl/workbook.xml';
  if (!names.has('[Content_Types].xml') || !names.has(required)) return invalid('OOXML package is missing required parts.');
  if (entries.some((entry) => /(^|\/)(vbaProject\.bin|embeddings\/|oleObject)/iu.test(entry.name))) return invalid('OOXML active or embedded content is not allowed.');
  for (const entry of entries.filter((candidate) => candidate.name === '[Content_Types].xml' || candidate.name.endsWith('.rels'))) {
    const xml = extractZipEntry(bytes, entry).toString('utf8');
    if (entry.name.endsWith('.rels') && /TargetMode\s*=\s*["']External["']/iu.test(xml)) return invalid('OOXML external relationships are not allowed.');
    if (/macroEnabled|vbaProject/iu.test(xml)) return invalid('Macro-enabled OOXML content is not allowed.');
  }
  return valid(kind === 'docx'
    ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
}

function readZipEntries(bytes: Buffer): ZipEntry[] {
  const searchStart = Math.max(0, bytes.length - 65_557);
  let eocd = -1;
  for (let offset = bytes.length - 22; offset >= searchStart; offset -= 1) if (bytes.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  if (eocd < 0 || bytes.readUInt16LE(eocd + 4) !== 0 || bytes.readUInt16LE(eocd + 6) !== 0) throw new Error('Unsupported ZIP layout.');
  const count = bytes.readUInt16LE(eocd + 10);
  const directoryOffset = bytes.readUInt32LE(eocd + 16);
  if (count < 1 || count > maxZipEntries) throw new Error('ZIP entry limit exceeded.');
  const entries: ZipEntry[] = [];
  let offset = directoryOffset;
  let expanded = 0;
  let compressed = 0;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > eocd || bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid ZIP directory.');
    const flags = bytes.readUInt16LE(offset + 8); const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20); const uncompressedSize = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28); const extraLength = bytes.readUInt16LE(offset + 30); const commentLength = bytes.readUInt16LE(offset + 32);
    const name = bytes.toString('utf8', offset + 46, offset + 46 + nameLength).replace(/\\/gu, '/');
    if (!name || name.startsWith('/') || name.split('/').includes('..') || name.includes('\0') || (flags & 1) !== 0 || ![0, 8].includes(method)) throw new Error('Unsafe ZIP entry.');
    expanded += uncompressedSize; compressed += compressedSize;
    entries.push({ name, flags, method, compressedSize, uncompressedSize, localOffset: bytes.readUInt32LE(offset + 42) });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (expanded > maxZipExpandedBytes || expanded > Math.max(compressed, 1) * maxZipExpansionRatio) throw new Error('ZIP expansion limit exceeded.');
  return entries;
}

function extractZipEntry(bytes: Buffer, entry: ZipEntry): Buffer {
  if (entry.uncompressedSize > maxXmlInspectionBytes || bytes.readUInt32LE(entry.localOffset) !== 0x04034b50) throw new Error('Unsafe ZIP entry.');
  const nameLength = bytes.readUInt16LE(entry.localOffset + 26); const extraLength = bytes.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLength + extraLength;
  const compressed = bytes.subarray(start, start + entry.compressedSize);
  const content = entry.method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed, { maxOutputLength: maxXmlInspectionBytes });
  if (content.length !== entry.uncompressedSize) throw new Error('ZIP size mismatch.');
  return content;
}

function validateCsv(bytes: Buffer): FileContentValidationResult {
  if (bytes.includes(0)) return invalid('CSV contains binary content.');
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return invalid('CSV must be valid UTF-8 text.'); }
  return valid('text/csv');
}

function safeDimensions(width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width <= 20_000 && height <= 20_000 && width * height <= maxImagePixels;
}

function valid(derivedMimeType: string): FileContentValidationResult { return { valid: true, derivedMimeType }; }
function invalid(reason: string): FileContentValidationResult { return { valid: false, code: 'FILE_CONTENT_INVALID', reason }; }

export function buildContentDisposition(filename: string, disposition: 'attachment' | 'inline'): string {
  const ascii = filename
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/gu, '')
    .replace(/["\\;]/gu, '_')
    .trim()
    .slice(0, 150) || 'download';
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
