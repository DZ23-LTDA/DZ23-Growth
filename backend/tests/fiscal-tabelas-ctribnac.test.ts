import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { readFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import { suggestCtribnac } from '../shared/src/ctribnac.js';
import { FISCAL_PARENT_TYPES, formatFiscalCode, normalizeFiscalCode } from '../shared/src/fiscal-codes.js';
import { buildManifestEntry } from '../scripts/tabelas-fiscais/converter-ibge.js';
import { CTRIBNAC_SOURCES, convertCtribnac } from '../scripts/tabelas-fiscais/converter-ctribnac.js';
import { LC116_SOURCES } from '../scripts/tabelas-fiscais/converter-lc116.js';

import type { FiscalReferenceTableFile } from '../api/src/fiscal-reference/index.js';

/*
 * F4 (tradutor, ONB-T10): código de tributação nacional do ISSQN (cTribNac) — Lista de Serviços Nacional, aba
 * LISTA.SERV.NAC. do Anexo B da NFS-e Nacional (v1.01, 22/01/2026, baixado pela K1). Forma oficial (XSD DPS v1.02,
 * TSCodTribNac): 6 dígitos = item (2) + subitem (2) da LC 116 + desdobro nacional (2).
 * Duas partes: o conversor com planilha SINTETICO e a tabela versionada lida pelo importador da F4-B1.
 */
const dataDir = fileURLToPath(new URL('../data/tabelas-fiscais/', import.meta.url));
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

const HEADER = { numero: 1, celulas: { A: 'CÓDIGO DE TRIBUTAÇÃO NACIONAL', B: 'ITEM', C: 'SUBITEM', D: 'DESDOBRO NACIONAL', E: 'DESCRIÇÃO' } };
const row = (numero: number, cells: Record<string, string>) => ({ numero, celulas: cells });
const LC116 = new Set(['0101', '0107']);

describe('conversor do cTribNac (planilha SINTETICO)', () => {
  it('pula as linhas de grupo (item e subitem sem código) e monta 6 dígitos de item, subitem e desdobro', () => {
    const rows = convertCtribnac([
      HEADER,
      row(2, { B: '1', C: '0', D: '0', E: 'Informática SINTETICO.' }),
      row(3, { B: '1', C: '1', D: '0', E: 'Análise SINTETICO.' }),
      row(4, { A: '10101', B: '1', C: '1', D: '1', E: ' Análise  e desenvolvimento SINTETICO. ' }),
      row(5, { A: '10702', B: '1', C: '7', D: '2', E: 'Suporte remoto SINTETICO.' }),
      row(6, { A: '10701', B: '1', C: '7', D: '1', E: 'Suporte presencial SINTETICO.' }),
    ], LC116);
    expect(rows.map((item) => [item.code, item.description, item.parentCode])).toEqual([
      ['010101', 'Análise e desenvolvimento SINTETICO.', '0101'],
      ['010701', 'Suporte presencial SINTETICO.', '0107'],
      ['010702', 'Suporte remoto SINTETICO.', '0107'],
    ]);
    expect(rows.every((item) => item.validFrom === CTRIBNAC_SOURCES.ctribnac.validFrom && item.validTo === '')).toBe(true);
  });

  it('sem pai quando o subitem não está na tabela da LC 116 (ex.: 99.01, "sem incidência de ISSQN e ICMS")', () => {
    const rows = convertCtribnac([HEADER, row(2, { A: '990101', B: '99', C: '1', D: '1', E: 'Sem incidência SINTETICO.' })], LC116);
    expect(rows).toEqual([expect.objectContaining({ code: '990101', parentCode: '' })]);
  });

  it('recusa código da coluna A que não bate com item/subitem/desdobro, repetido, sem desdobro e sem cabeçalho', () => {
    expect(() => convertCtribnac([HEADER, row(2, { A: '10102', B: '1', C: '1', D: '1', E: 'x' })], LC116)).toThrow(/não bate/u);
    expect(() => convertCtribnac([HEADER, row(2, { A: '10101', B: '1', C: '1', D: '1', E: 'a' }), row(3, { A: '10101', B: '1', C: '1', D: '1', E: 'b' })], LC116))
      .toThrow(/repetido/u);
    expect(() => convertCtribnac([HEADER, row(2, { A: '10100', B: '1', C: '1', D: '0', E: 'x' })], LC116)).toThrow(/desdobro/u);
    expect(() => convertCtribnac([HEADER, row(2, { B: '1', C: '1', D: '1', E: 'x' })], LC116)).toThrow(/sem o código/u);
    expect(() => convertCtribnac([HEADER, row(2, { A: '10101', B: '1', C: '1', D: '1', E: '  ' })], LC116)).toThrow(/descrição/u);
    expect(() => convertCtribnac([row(1, { A: 'outra coisa' })], LC116)).toThrow(/cabeçalho/u);
  });
});

describe('forma do código e pai', () => {
  it('6 dígitos; aceita a máscara NN.NN.NN; o pai é o item da LC 116', () => {
    expect(normalizeFiscalCode('ctribnac', '01.07.01')).toBe('010701');
    expect(normalizeFiscalCode('ctribnac', '010701')).toBe('010701');
    expect(normalizeFiscalCode('ctribnac', '10701')).toBeNull();
    expect(normalizeFiscalCode('ctribnac', '01.0701')).toBeNull();
    expect(formatFiscalCode('ctribnac', '010701')).toBe('01.07.01');
    expect(FISCAL_PARENT_TYPES.ctribnac).toBe('lc116');
  });
});

describe('sugestão do cTribNac a partir do item da LC 116 (nunca adivinha)', () => {
  const options = [{ code: '010101' }, { code: '010701' }, { code: '010702' }, { code: '990101' }];
  it('um só código vigente para o item → sugere esse', () => {
    expect(suggestCtribnac('01.01', options)).toEqual({ kind: 'unico', code: '010101' });
    expect(suggestCtribnac('0101', options)).toEqual({ kind: 'unico', code: '010101' });
  });
  it('mais de um → exige escolha, com as opções; nenhum → nenhum; LC 116 inválido → nenhum', () => {
    expect(suggestCtribnac('01.07', options)).toEqual({ kind: 'escolher', codes: ['010701', '010702'] });
    expect(suggestCtribnac('17.19', options)).toEqual({ kind: 'nenhum' });
    expect(suggestCtribnac('1.07', options)).toEqual({ kind: 'nenhum' });
    expect(suggestCtribnac('', options)).toEqual({ kind: 'nenhum' });
  });
});

async function loadVersioned(): Promise<{ ctribnac: FiscalReferenceTableFile; lc116: FiscalReferenceTableFile }> {
  const dir = mkdtempSync(join(tmpdir(), 'dz23-ctribnac-'));
  temps.push(dir);
  const sources = { lc116: LC116_SOURCES.lc116, ctribnac: CTRIBNAC_SOURCES.ctribnac };
  const tabelas = (Object.keys(sources) as Array<keyof typeof sources>).map((tipo) => {
    const bytes = readFileSync(join(dataDir, `${tipo}.csv.gz`));
    writeFileSync(join(dir, `${tipo}.csv.gz`), bytes);
    return buildManifestEntry(tipo, bytes, sources[tipo]);
  });
  writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({ formato: 'dz23-tabelas-fiscais/2', data_referencia: '2026-12-10', tabelas }));
  const data = await readFiscalReferenceDirectory(dir);
  return { ctribnac: data.tables.find((table) => table.type === 'ctribnac')!, lc116: data.tables.find((table) => table.type === 'lc116')! };
}

describe('tabela versionada (Anexo B v1.01, fonte oficial)', () => {
  it('338 códigos de 6 dígitos, todos lidos pelo importador junto com a LC 116 (pai conferido na mesma carga)', async () => {
    const { ctribnac } = await loadVersioned();
    expect(ctribnac.rows).toHaveLength(338);
    expect(ctribnac.rows.every((item) => /^\d{6}$/u.test(item.code) && item.validTo === null)).toBe(true);
    expect(ctribnac.rows.find((item) => item.code === '010101')).toMatchObject({ parentCode: '0101', description: 'Análise e desenvolvimento de sistemas.' });
    expect(ctribnac.rows.find((item) => item.code === '990101')).toMatchObject({ parentCode: null });
  });

  it('todo item da LC 116 tem ao menos um cTribNac; 62 subitens têm mais de um (escolha obrigatória)', async () => {
    const { ctribnac, lc116 } = await loadVersioned();
    const bySub = new Map<string, number>();
    for (const item of ctribnac.rows) bySub.set(item.code.slice(0, 4), (bySub.get(item.code.slice(0, 4)) ?? 0) + 1);
    expect(lc116.rows.filter((item) => !bySub.has(item.code))).toEqual([]);
    expect([...bySub.values()].filter((count) => count > 1)).toHaveLength(62);
  });

  it('fonte oficial do Portal Nacional da NFS-e com sha256 do arquivo baixado', () => {
    const meta = CTRIBNAC_SOURCES.ctribnac;
    expect(meta.origem.url).toMatch(/^https:\/\/www\.gov\.br\/nfse\//u);
    expect(meta.origem.sha256).toBe('e74b0be8ad204e458932efb1716225a3fb5703a84e5475ce5c4c6789d1c61b1a');
    expect(meta.source).toMatch(/Anexo B/u);
  });
});
