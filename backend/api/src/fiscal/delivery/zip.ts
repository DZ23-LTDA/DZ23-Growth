/**
 * F4-G2: gravador mínimo de ZIP (sem dependência nova): método 8 (deflate) quando comprime, senão 0 (store); nomes em UTF-8
 * (bit 11); data fixa informada (o pacote é reproduzível); sem ZIP64 (o pacote tem no máximo 20 000 arquivos e 256 MiB).
 * Recusa nome perigoso (vazio, absoluto, `..`, barra invertida, letra de unidade, controle) e nome repetido.
 */
import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipEntry {
  name: string;
  data: Buffer;
}

const MAX_ENTRIES = 65_535;
const MAX_TOTAL = 0xffff_ffff - 1024 * 1024;

function assertName(name: string): void {
  const bad = name === '' || Buffer.byteLength(name, 'utf8') > 400 || name.startsWith('/') || name.includes('\\') || name.includes(':')
    // eslint-disable-next-line no-control-regex
    || /[\u0000-\u001f\u007f]/u.test(name) || name.split('/').some((segment) => segment === '' || segment === '.' || segment === '..');
  if (bad) throw new Error('ZIP_ENTRY_NAME_INVALID');
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getUTCFullYear());
  return {
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  };
}

export function buildZip(entries: readonly ZipEntry[], modified: Date): Buffer {
  if (entries.length > MAX_ENTRIES) throw new Error('ZIP_TOO_MANY_ENTRIES');
  const seen = new Set<string>();
  const stamp = dosDateTime(modified);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    assertName(entry.name);
    if (seen.has(entry.name)) throw new Error('ZIP_ENTRY_NAME_DUPLICATE');
    seen.add(entry.name);
    const name = Buffer.from(entry.name, 'utf8');
    const deflated = entry.data.length > 0 ? deflateRawSync(entry.data, { level: 6 }) : null;
    const useDeflate = deflated !== null && deflated.length < entry.data.length;
    const payload = useDeflate ? deflated : entry.data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(stamp.time, 12);
    central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, payload);
    centrals.push(central, name);
    offset += local.length + name.length + payload.length;
    if (offset > MAX_TOTAL) throw new Error('ZIP_TOO_LARGE');
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}
