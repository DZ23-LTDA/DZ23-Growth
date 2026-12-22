import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { ReportExportError } from '../api/src/reports/export/cells.js';
import { crc32 } from '../api/src/reports/export/crc32.js';
import { writeZip } from '../api/src/reports/export/zip-writer.js';

/*
 * F6-A5: ZIP próprio (base do XLSX), sem dependência nova. O leitor abaixo é independente do
 * escritor: acha o fim do diretório central, percorre as entradas, confere cabeçalho local, CRC e
 * tamanhos, e descomprime com `inflateRaw`. Conteúdo SINTETICO.
 */

type ReadEntry = { name: string; data: Uint8Array; crc: number; method: number; flags: number; dosTime: number; dosDate: number };

function readZip(zip: Uint8Array): ReadEntry[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('fim do diretório central não encontrado');
  const count = view.getUint16(eocd + 10, true);
  expect(view.getUint16(eocd + 8, true)).toBe(count);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  expect(cdOffset + cdSize).toBe(eocd);
  const entries: ReadEntry[] = [];
  let p = cdOffset;
  for (let n = 0; n < count; n += 1) {
    expect(view.getUint32(p, true)).toBe(0x02014b50);
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const dosTime = view.getUint16(p + 12, true);
    const dosDate = view.getUint16(p + 14, true);
    const crc = view.getUint32(p + 16, true);
    const compSize = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nameLen));
    // cabeçalho local
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    expect(view.getUint32(localOffset + 14, true)).toBe(crc);
    expect(view.getUint32(localOffset + 18, true)).toBe(compSize);
    expect(view.getUint32(localOffset + 22, true)).toBe(size);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    expect(new TextDecoder().decode(zip.subarray(localOffset + 30, localOffset + 30 + localNameLen))).toBe(name);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    const raw = zip.subarray(start, start + compSize);
    const data = method === 8 ? new Uint8Array(inflateRawSync(raw)) : new Uint8Array(raw);
    expect(data.length).toBe(size);
    entries.push({ name, data, crc, method, flags, dosTime, dosDate });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('crc32', () => {
  it('valor de verificação padrão de "123456789" é 0xCBF43926', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('vazio é 0 e o resultado é sempre sem sinal', () => {
    expect(crc32(new Uint8Array())).toBe(0);
    const value = crc32(new TextEncoder().encode('SINTETICO'));
    expect(value).toBeGreaterThanOrEqual(0);
    expect(value).toBeLessThanOrEqual(0xffffffff);
  });
});

describe('writeZip', () => {
  const entries = [
    { name: 'a.txt', data: new TextEncoder().encode('Conteúdo SINTETICO '.repeat(50)) },
    { name: 'pasta/b.xml', data: new TextEncoder().encode('<x>ção</x>') },
  ];

  it('reaberto por um leitor independente devolve os mesmos bytes, com CRC conferido', () => {
    const read = readZip(writeZip(entries));
    expect(read.map((entry) => entry.name)).toEqual(['a.txt', 'pasta/b.xml']);
    for (const [index, entry] of read.entries()) {
      expect(Buffer.from(entry.data).equals(Buffer.from(entries[index]!.data))).toBe(true);
      expect(entry.crc).toBe(crc32(entries[index]!.data));
      expect(entry.method).toBe(8);
      expect(entry.flags & 0x0800).toBe(0x0800);
      // 1980-01-01 00:00:00 (determinístico)
      expect(entry.dosTime).toBe(0);
      expect(entry.dosDate).toBe(0x21);
    }
  });

  it('duas gerações iguais têm o mesmo SHA-256', () => {
    expect(sha256(writeZip(entries))).toBe(sha256(writeZip(entries)));
  });

  it('entrada vazia também volta igual', () => {
    const read = readZip(writeZip([{ name: 'vazio.txt', data: new Uint8Array() }]));
    expect(read[0]!.data.length).toBe(0);
    expect(read[0]!.crc).toBe(0);
  });

  it('nome repetido, absoluto ou com .. é recusado', () => {
    const data = new Uint8Array([1]);
    for (const names of [['a', 'a'], ['/a'], ['../a'], ['a/../../b'], ['a\\b'], ['']]) {
      let code: string | undefined;
      try {
        writeZip(names.map((name) => ({ name, data })));
      } catch (error) {
        code = error instanceof ReportExportError ? error.code : String(error);
      }
      expect(code, names.join(',')).toBe('REPORT_EXPORT_ZIP_ENTRY');
    }
  });
});
