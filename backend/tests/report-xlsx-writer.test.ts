import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { ReportExportError } from '../api/src/reports/export/cells.js';
import { crc32 } from '../api/src/reports/export/crc32.js';
import { writeXlsx } from '../api/src/reports/export/xlsx-writer.js';

import type { ExportColumn } from '../api/src/reports/export/cells.js';

/*
 * F6-A5: XLSX mínimo (OOXML) escrito pelo próprio DZ23 — números de verdade com formato, texto em
 * `inlineStr`, NENHUMA fórmula (`<f>`), XML escapado, nome de aba saneado e saída determinística.
 * O pacote é reaberto por um leitor de ZIP independente (diretório central + inflateRaw + CRC).
 * Dados SINTETICO.
 */

function readZip(zip: Uint8Array): Map<string, string> {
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
  let p = view.getUint32(eocd + 16, true);
  const files = new Map<string, string>();
  for (let n = 0; n < count; n += 1) {
    expect(view.getUint32(p, true)).toBe(0x02014b50);
    const method = view.getUint16(p + 10, true);
    const crc = view.getUint32(p + 16, true);
    const compSize = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nameLen));
    const start = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    const raw = zip.subarray(start, start + compSize);
    const data = method === 8 ? new Uint8Array(inflateRawSync(raw)) : new Uint8Array(raw);
    expect(data.length).toBe(size);
    expect(crc32(data)).toBe(crc);
    files.set(name, new TextDecoder('utf-8', { fatal: true }).decode(data));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

/** Formato de número da célula `s` (código do numFmt), lido do styles.xml. */
function formatOfStyle(styles: string, s: number): string {
  const numFmts = new Map<number, string>();
  for (const match of styles.matchAll(/<numFmt numFmtId="(\d+)" formatCode="([^"]*)"\/>/gu)) {
    numFmts.set(Number(match[1]), match[2]!.replace(/&quot;/gu, '"').replace(/&amp;/gu, '&'));
  }
  const cellXfs = /<cellXfs count="\d+">([\s\S]*?)<\/cellXfs>/u.exec(styles)?.[1] ?? '';
  const xfs = [...cellXfs.matchAll(/<xf [^>]*numFmtId="(\d+)"/gu)].map((match) => Number(match[1]));
  const id = xfs[s];
  if (id === undefined) throw new Error(`estilo ${s} não existe`);
  return numFmts.get(id) ?? `builtin:${id}`;
}

function styleOfCell(sheet: string, ref: string): number {
  const match = new RegExp(`<c r="${ref}"(?: s="(\\d+)")?[ >]`, 'u').exec(sheet);
  if (!match) throw new Error(`célula ${ref} não encontrada`);
  return Number(match[1] ?? 0);
}

const columns: ExportColumn[] = [
  { key: 'cliente', label: 'Cliente', kind: 'texto' },
  { key: 'valor', label: 'Valor (R$)', kind: 'centavos' },
  { key: 'qtd', label: 'Quantidade', kind: 'milesimos' },
  { key: 'margem', label: 'Margem', kind: 'pontos_base' },
  { key: 'dia', label: 'Dia', kind: 'data' },
  { key: 'vendas', label: 'Vendas', kind: 'inteiro' },
];

const meta = { title: 'Relatório SINTETICO', generatedAt: '2026-12-21T12:00:00Z' };

function build(rows: Array<Record<string, unknown>>, name = 'Vendas'): Map<string, string> {
  return readZip(writeXlsx([{ name, columns, rows }], meta));
}

describe('writeXlsx', () => {
  const row = { cliente: '<b>&', valor: -123456, qtd: 1500, margem: 2000, dia: '2026-12-21', vendas: 7 };

  it('o pacote tem as partes mínimas do OOXML', () => {
    const files = build([row]);
    for (const part of [
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/worksheets/sheet1.xml',
    ]) {
      expect(files.has(part), part).toBe(true);
    }
    for (const [name, xml] of files) {
      expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'), name).toBe(true);
    }
    expect(files.get('[Content_Types].xml')).toContain('PartName="/xl/worksheets/sheet1.xml"');
    expect(files.get('xl/_rels/workbook.xml.rels')).toContain('Target="worksheets/sheet1.xml"');
  });

  it('centavos viram número com #,##0.00; pontos-base fração com 0.00%; milésimos com #,##0.000', () => {
    const files = build([row]);
    const sheet = files.get('xl/worksheets/sheet1.xml')!;
    const styles = files.get('xl/styles.xml')!;
    expect(sheet).toContain('<c r="B2" s="1"><v>-1234.56</v></c>');
    expect(formatOfStyle(styles, 1)).toBe('#,##0.00');
    expect(sheet).toMatch(/<c r="D2" s="\d+"><v>0\.2<\/v><\/c>/u);
    expect(formatOfStyle(styles, styleOfCell(sheet, 'D2'))).toBe('0.00%');
    expect(sheet).toMatch(/<c r="C2" s="\d+"><v>1\.5<\/v><\/c>/u);
    expect(formatOfStyle(styles, styleOfCell(sheet, 'C2'))).toBe('#,##0.000');
    // data de negócio = número de série do Excel (2026-12-21 → 46377) com formato de data
    expect(sheet).toMatch(/<c r="E2" s="\d+"><v>46377<\/v><\/c>/u);
    expect(formatOfStyle(styles, styleOfCell(sheet, 'E2'))).toBe('dd/mm/yyyy');
    expect(sheet).toContain('<c r="F2"><v>7</v></c>');
  });

  it('texto é escapado e fica em inlineStr; o cabeçalho traz os rótulos', () => {
    const sheet = build([row]).get('xl/worksheets/sheet1.xml')!;
    expect(sheet).toContain('<c r="A2" t="inlineStr"><is><t xml:space="preserve">&lt;b&gt;&amp;</t></is></c>');
    expect(sheet).toMatch(/<c r="A1" s="\d+" t="inlineStr"><is><t xml:space="preserve">Cliente<\/t><\/is><\/c>/u);
    expect(sheet).toMatch(/<c r="B1" s="\d+" t="inlineStr"><is><t xml:space="preserve">Valor \(R\$\)<\/t><\/is><\/c>/u);
  });

  it('texto com fórmula vira inlineStr e nenhum <f> aparece no arquivo', () => {
    const files = build([{ ...row, cliente: '=HYPERLINK("x")' }, { ...row, cliente: '+SOMA(1;2)' }]);
    const sheet = files.get('xl/worksheets/sheet1.xml')!;
    expect(sheet).toContain('<c r="A2" t="inlineStr"><is><t xml:space="preserve">=HYPERLINK(&quot;x&quot;)</t></is></c>');
    for (const [name, xml] of files) {
      expect(xml, name).not.toMatch(/<f[\s>/]/u);
    }
  });

  it('null vira célula ausente e caractere de controle inválido no XML é removido', () => {
    const sheet = build([{ cliente: `a\u0001b\u0000c`, valor: null }]).get('xl/worksheets/sheet1.xml')!;
    expect(sheet).toContain('<t xml:space="preserve">abc</t>');
    expect(sheet).not.toContain('r="B2"');
    expect(sheet).toContain('<row r="2">');
  });

  it('nome de aba com / ou mais de 31 caracteres é saneado; abas repetidas ganham sufixo', () => {
    const files = readZip(
      writeXlsx(
        [
          { name: 'Vendas/Compras: [2026]?*', columns, rows: [] },
          { name: 'Um nome de aba muito comprido SINTETICO demais', columns, rows: [] },
          { name: 'Vendas Compras 2026', columns, rows: [] },
          { name: "'''", columns, rows: [] },
        ],
        meta,
      ),
    );
    const workbook = files.get('xl/workbook.xml')!;
    const names = [...workbook.matchAll(/<sheet name="([^"]*)"/gu)].map((match) => match[1]!);
    expect(names).toHaveLength(4);
    expect(names[0]).toBe('Vendas Compras 2026');
    expect(names[1]).toBe('Um nome de aba muito comprido S');
    expect(names[1]!.length).toBe(31);
    expect(names[2]).toBe('Vendas Compras 2026 (2)');
    expect(names[3]).toBe('Planilha');
    for (const name of names) expect(name).not.toMatch(/[\\/?*[\]:]/u);
    expect(files.has('xl/worksheets/sheet4.xml')).toBe(true);
  });

  it('título e data de geração vão nas propriedades do documento', () => {
    const core = build([row]).get('docProps/core.xml')!;
    expect(core).toContain('<dc:title>Relatório SINTETICO</dc:title>');
    expect(core).toContain('<dcterms:created xsi:type="dcterms:W3CDTF">2026-12-21T12:00:00Z</dcterms:created>');
  });

  it('mesma entrada → mesmo SHA-256', () => {
    const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    const a = writeXlsx([{ name: 'Vendas', columns, rows: [row] }], meta);
    const b = writeXlsx([{ name: 'Vendas', columns, rows: [row] }], meta);
    expect(hash(a)).toBe(hash(b));
  });

  it('tipo errado e valor inseguro são recusados', () => {
    const codeOf = (rows: Array<Record<string, unknown>>) => {
      try {
        writeXlsx([{ name: 'X', columns, rows }], meta);
      } catch (error) {
        return error instanceof ReportExportError ? error.code : String(error);
      }
      return undefined;
    };
    expect(codeOf([{ valor: '123' }])).toBe('REPORT_EXPORT_CELL_TYPE');
    expect(codeOf([{ valor: 2 ** 53 }])).toBe('REPORT_VALUE_UNSAFE');
    expect(codeOf([{ dia: '2026-13-01' }])).toBe('REPORT_EXPORT_CELL_TYPE');
  });

  it('5.000 linhas × 6 colunas em menos de 2 s, e o arquivo reabre', () => {
    const rows = Array.from({ length: 5000 }, (_, index) => ({
      cliente: `Cliente SINTETICO ${index}`,
      valor: index * 1234 - 500000,
      qtd: index * 3,
      margem: (index % 20000) - 10000,
      dia: '2026-12-21',
      vendas: index,
    }));
    const started = performance.now();
    const bytes = writeXlsx([{ name: 'Volume', columns, rows }], meta);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(2000);
    const sheet = readZip(bytes).get('xl/worksheets/sheet1.xml')!;
    expect(sheet).toContain('<row r="5001">');
    // linha 5001 = índice 4999: 4999 × 1234 − 500000 = 5668766 centavos
    expect(sheet).toContain('<c r="B5001" s="1"><v>56687.66</v></c>');
  });
});
