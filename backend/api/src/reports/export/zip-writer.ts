/**
 * F6-A5: escritor de ZIP mínimo (base do XLSX), sem dependência nova.
 *
 * - Cada entrada comprimida com `deflateRaw` do `zlib` nativo (método 8), CRC-32 próprio.
 * - Data/hora fixas em 1980-01-01 00:00:00 (DOS): mesma entrada → mesmos bytes → mesmo SHA-256.
 * - Nomes em UTF-8 (bit 11), relativos, sem `..`, sem `\`, sem repetição.
 * - Sem ZIP64: até 65.535 entradas e 4 GiB; acima → `REPORT_EXPORT_TOO_LARGE` (a exportação
 *   grande vai para o worker em partes, nunca um arquivo desse tamanho).
 */
import { deflateRawSync } from 'node:zlib';

import { ReportExportError } from './cells.js';
import { crc32 } from './crc32.js';

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL = 0x06054b50;
const VERSION = 20;
const FLAG_UTF8 = 0x0800;
const METHOD_DEFLATE = 8;
const DOS_TIME = 0x0000; // 00:00:00
const DOS_DATE = 0x0021; // 1980-01-01: ((1980-1980) << 9) | (1 << 5) | 1
const MAX_U32 = 0xffffffff;
const MAX_U16 = 0xffff;

function validateName(name: string, seen: Set<string>): Uint8Array {
  const parts = name.split('/');
  const invalid =
    name.length === 0 ||
    name.startsWith('/') ||
    name.includes('\\') ||
    name.includes('\u0000') ||
    parts.some((part) => part === '..' || part === '.' || part === '') ||
    seen.has(name);
  if (invalid) {
    throw new ReportExportError(
      'REPORT_EXPORT_ZIP_ENTRY',
      `O nome de arquivo "${name.slice(0, 80)}" não pode entrar no pacote (vazio, absoluto, com "..", "\\" ou repetido).`,
    );
  }
  seen.add(name);
  const bytes = new TextEncoder().encode(name);
  if (bytes.length > MAX_U16) {
    throw new ReportExportError('REPORT_EXPORT_ZIP_ENTRY', 'O nome de arquivo do pacote é longo demais.');
  }
  return bytes;
}

function tooLarge(): ReportExportError {
  return new ReportExportError(
    'REPORT_EXPORT_TOO_LARGE',
    'O arquivo ficou grande demais para um único pacote. Exporte um período menor ou menos colunas.',
    413,
  );
}

export function writeZip(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  if (entries.length > MAX_U16) throw tooLarge();
  const seen = new Set<string>();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = validateName(entry.name, seen);
    const compressed = new Uint8Array(deflateRawSync(entry.data, { level: 6 }));
    const crc = crc32(entry.data);
    if (entry.data.length > MAX_U32 || compressed.length > MAX_U32 || offset > MAX_U32) throw tooLarge();

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, LOCAL_HEADER, true);
    lv.setUint16(4, VERSION, true);
    lv.setUint16(6, FLAG_UTF8, true);
    lv.setUint16(8, METHOD_DEFLATE, true);
    lv.setUint16(10, DOS_TIME, true);
    lv.setUint16(12, DOS_DATE, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, entry.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    const header = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(header.buffer);
    cv.setUint32(0, CENTRAL_HEADER, true);
    cv.setUint16(4, VERSION, true); // feito por: MS-DOS, versão 2.0
    cv.setUint16(6, VERSION, true);
    cv.setUint16(8, FLAG_UTF8, true);
    cv.setUint16(10, METHOD_DEFLATE, true);
    cv.setUint16(12, DOS_TIME, true);
    cv.setUint16(14, DOS_DATE, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, entry.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // extra
    cv.setUint16(32, 0, true); // comentário
    cv.setUint16(34, 0, true); // disco
    cv.setUint16(36, 0, true); // atributos internos
    cv.setUint32(38, 0, true); // atributos externos
    cv.setUint32(42, offset, true);
    header.set(nameBytes, 46);

    chunks.push(local, compressed);
    central.push(header);
    offset += local.length + compressed.length;
  }

  const centralOffset = offset;
  const centralSize = central.reduce((sum, header) => sum + header.length, 0);
  if (centralOffset > MAX_U32 || centralSize > MAX_U32) throw tooLarge();

  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, END_OF_CENTRAL, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralOffset, true);
  ev.setUint16(20, 0, true);

  const total = centralOffset + centralSize + end.length;
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of [...chunks, ...central, end]) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}
