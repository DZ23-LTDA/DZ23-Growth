import { inflateRawSync } from 'node:zlib';

import { extractText } from 'unpdf';

/** O texto de todas as partes do XLSX (cabeçalho local do ZIP: 30 bytes, nome, extra e o conteúdo comprimido). */
function xlsxText(body: Uint8Array): string {
  const zip = Buffer.from(body);
  const parts: string[] = [];
  for (let at = 0; zip.readUInt32LE(at) === 0x04034b50;) {
    const size = zip.readUInt32LE(at + 18);
    const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
    const raw = zip.subarray(start, start + size);
    parts.push((zip.readUInt16LE(at + 8) === 8 ? inflateRawSync(raw) : raw).toString('utf8'));
    at = start + size;
  }
  return parts.join('\n');
}

/** O texto do arquivo exportado, por formato. */
export const textOfExport: Record<string, (body: Uint8Array) => Promise<string>> = {
  csv: async (body) => Buffer.from(body).toString('utf8'),
  xlsx: async (body) => xlsxText(body),
  pdf: async (body) => (await extractText(new Uint8Array(body), { mergePages: true })).text.replace(/\s+/gu, ' '),
};
