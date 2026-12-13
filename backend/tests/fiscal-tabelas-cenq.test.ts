import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { FISCAL_CODE_PATTERNS, normalizeFiscalCode } from '../shared/src/fiscal-codes.js';
import { cenqCstConflict, cenqRangeForIpiCst } from '../shared/src/ipi-cenq.js';
import { sha256Hex } from '../scripts/tabelas-fiscais/converter-ibge.js';
import { CENQ_EXPECTED_COUNTS, CENQ_SOURCES, cenqLinesFromPdf, convertCenq } from '../scripts/tabelas-fiscais/converter-cenq.js';

/*
 * F4 (tradutor, ONB-T13): tabela `cenq` (Código de Enquadramento Legal do IPI, MOC 7.0 Visão Geral, Tabela 8-6) e a regra
 * O06-10 (rejeição 388) que cruza o cEnq com o CST do IPI. A conversão do PDF oficial é conferida contra o arquivo
 * versionado em data/tabelas-fiscais (mesmos bytes) e contra amostras do original.
 */
const ORIGINAL = `D:/IA-Workspace/DZ23/referencia/tabelas-fiscais/originais/cenq/${CENQ_SOURCES.cenq.origem.arquivo_original}`;
const data = new URL('../data/tabelas-fiscais/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifesto.json', data), 'utf8')) as { tabelas: Array<Record<string, unknown>> };

/** CSV `;` com aspas RFC 4180 (o 999 tem `;` na descrição; o attributes vem entre aspas). */
function csvFields(line: string): string[] {
  return [...line.matchAll(/(?:^|;)("(?:[^"]|"")*"|[^;]*)/gu)].map((match) => {
    const value = match[1]!;
    return value.startsWith('"') ? value.slice(1, -1).replace(/""/gu, '"') : value;
  });
}

function versionedRows(): string[][] {
  return gunzipSync(readFileSync(new URL('cenq.csv.gz', data))).toString('utf8').split('\n').filter((line) => line !== '').map(csvFields);
}

describe('tabela cenq versionada', () => {
  it('132 códigos, grupo no attributes, vigência do MOC 7.0 e o manifesto com o sha256 do arquivo', () => {
    const [header, ...rows] = versionedRows();
    expect(header).toEqual(['code', 'description', 'valid_from', 'valid_to', 'attributes']);
    expect(rows).toHaveLength(132);
    for (const row of rows) {
      expect(row[0]).toMatch(new RegExp(FISCAL_CODE_PATTERNS.cenq, 'u'));
      expect(row[2]).toBe('2020-11-01');
      expect(row[3]).toBe('');
    }
    const groups = rows.map((row) => JSON.parse(row[4]!).grupo as string);
    for (const [group, count] of Object.entries(CENQ_EXPECTED_COUNTS)) expect(groups.filter((item) => item === group), group).toHaveLength(count);
    const entry = manifest.tabelas.find((table) => table.tipo === 'cenq')!;
    expect(entry).toMatchObject({ arquivo: 'cenq.csv.gz', linhas: 132, codigos_distintos: 132, sha256: sha256Hex(readFileSync(new URL('cenq.csv.gz', data))) });
    expect(entry.origem).toMatchObject({ sha256: 'f664dcf94b77cabb32311620d85a7eb02cdf86adb2d4632ce178af2572dd2ad1' });
  });

  it('amostras do original: 001, 101, 301, 601 e 999', () => {
    const rows = new Map(versionedRows().slice(1).map((row) => [row[0]!, row[1]!]));
    expect(rows.get('001')).toMatch(/^Livros, jornais, periódicos e o papel destinado à sua impressão - Art\. 18 Inciso I do Decreto 7\.212\/2010$/u);
    expect(rows.get('101')).toMatch(/^Óleo de menta em bruto, produzido por lavradores - Art\. 43 Inciso I do Decreto 7\.212\/2010$/u);
    expect(rows.get('301')).toMatch(/^Produtos industrializados por instituições de educação ou de assistência social/u);
    expect(rows.get('607')).toBe('Padis - Art. 150 do Decreto 7.212/2010');
    expect(rows.get('999')).toBe('Tributação normal IPI; Outros;');
  });

  it.skipIf(!existsLocal(ORIGINAL))('a conversão do PDF oficial dá exatamente o arquivo versionado', async () => {
    const rows = convertCenq(await cenqLinesFromPdf(new Uint8Array(readFileSync(ORIGINAL))));
    expect(rows.map((row) => [row.code, row.description, row.validFrom, row.validTo, row.attributes]))
      .toEqual(versionedRows().slice(1).map((row) => [row[0], row[1], row[2], row[3], row[4]]));
  });

  it('a conversão para quando um grupo não bate com a faixa do código ou a contagem muda', () => {
    const base = ['Tabela 8-6 - Código de Enquadramento Legal do IPI'];
    expect(() => convertCenq([...base, '301 Imunidade texto'])).toThrow(/fora da faixa/u);
    expect(() => convertCenq([...base, '001 Imunidade texto'])).toThrow(/o original tem/u);
    expect(() => convertCenq(['nada'])).toThrow(/Tabela 8-6/u);
  });
});

function existsLocal(path: string): boolean {
  try {
    readFileSync(path, { flag: 'r' }).subarray(0, 1);
    return true;
  } catch {
    return false;
  }
}

describe('cEnq × CST do IPI (MOC 7.0 Anexo I, O06-10, rejeição 388)', () => {
  it('forma do código: 3 dígitos', () => {
    expect(normalizeFiscalCode('cenq', '999')).toBe('999');
    expect(normalizeFiscalCode('cenq', '99')).toBeNull();
  });

  it('CST 02/52 → 301-399; 04/54 → 001-099; 05/55 → 101-199; os demais sem faixa', () => {
    expect(cenqRangeForIpiCst('52')).toEqual({ from: '301', to: '399', group: 'Isenção' });
    expect(cenqRangeForIpiCst('04')).toEqual({ from: '001', to: '099', group: 'Imunidade' });
    expect(cenqRangeForIpiCst('55')).toEqual({ from: '101', to: '199', group: 'Suspensão' });
    expect(cenqRangeForIpiCst('50')).toBeNull();
    expect(cenqCstConflict('52', '301')).toBeNull();
    expect(cenqCstConflict('50', '999')).toBeNull();
    expect(cenqCstConflict('52', '999')).toMatch(/CST 52 do IPI pede cEnq de 301 a 399/u);
    expect(cenqCstConflict('54', '101')).toMatch(/001 a 099/u);
    expect(cenqCstConflict(null, '101')).toBeNull();
  });
});
