import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { parseFiscalReferenceCsvTable, readFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import {
  TIPI_CSV_HEADER,
  buildTipiCsv,
  gzipDeterministic,
  parseTipiPages,
  rejectNcmOutsideTable,
} from '../scripts/tabelas-fiscais/converter-tipi.js';
import { percentToPpm } from '../shared/src/fiscal-math.js';

import type { TipiItem, TipiPage } from '../scripts/tabelas-fiscais/converter-tipi.js';

/*
 * F4-B5: TIPI (alíquotas de IPI por NCM). O original é o PDF da Receita Federal (K1, sha256 262234fb…); a
 * extração usa a POSIÇÃO de cada texto na página (coluna NCM, descrição e alíquota), nunca a ordem de leitura.
 * Aqui: (1) as regras do conversor com páginas SINTETICAS montadas à mão; (2) o CSV versionado: contagem, hash,
 * forma, importação e a amostra conferida linha a linha contra o PDF. O PDF em si não entra no repositório.
 */
const dataDir = fileURLToPath(new URL('../data/tabelas-fiscais/', import.meta.url));
const sampleFile = fileURLToPath(new URL('./fixtures/tipi-conferencia-amostra.json', import.meta.url));

// Contagem e hash do CSV versionado (o coordenador copia o mesmo par para o manifesto.json).
const TIPI_CSV_SHA256 = '7c09a5e105d8e3862e991f426c399572a0773e05d0b86ae4fb5c500be6380d23';
const TIPI_CSV_ROWS = 10516;

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

const NCM_X = 74.4;
const DESC_X = 142.5;
const ALIQ_X = 519;

const item = (x: number, y: number, text: string): TipiItem => ({ x, y, width: text.length * 5, text });

function header(y: number): TipiItem[] {
  return [item(89, y, 'NCM'), item(285, y, 'DESCRIÇÃO'), item(501, y + 5, 'ALÍQUOTA'), item(517, y - 5, '(%)')];
}

/** Uma linha de tabela SINTETICA: código na coluna NCM, descrição e, se houver, alíquota na última coluna. */
function row(y: number, code: string | null, description: string, aliquota?: string, descX = DESC_X): TipiItem[] {
  const items: TipiItem[] = [];
  if (code !== null) items.push(item(NCM_X, y, code));
  if (description) items.push(item(descX, y, description));
  if (aliquota !== undefined) items.push(item(ALIQ_X, y, aliquota));
  return items;
}

const page = (number: number, ...groups: TipiItem[][]): TipiPage => ({ page: number, items: groups.flat() });

describe('F4-B5 conversor da TIPI: regras de leitura por posição', () => {
  it('alíquota NT vira nt = true e fica sem aliquota_ppm; o percentual vira ppm pelo percentToPpm sem perda', () => {
    const result = parseTipiPages([
      page(1,
        header(756),
        row(740, '0101.21.00', '-- Reprodutores SINTETICO', 'NT'),
        row(730, '0101.29.00', '-- Outros SINTETICO', '0'),
        row(720, '0101.30.00', '- Asininos SINTETICO', '3,25'),
        row(710, '0101.90.00', '- Outros SINTETICO', '7,5'),
        row(700, '0102.90.00', '- Outros SINTETICO', '15')),
    ]);
    expect(result.issues).toEqual([]);
    const byCode = Object.fromEntries(result.entries.map((entry) => [entry.code, entry]));
    expect(byCode['01012100']).toMatchObject({ nt: true, aliquotaPpm: null, aliquotaText: 'NT' });
    expect(byCode['01012900']).toMatchObject({ nt: false, aliquotaPpm: 0, aliquotaText: '0' });
    expect(byCode['01013000']).toMatchObject({ nt: false, aliquotaPpm: percentToPpm('3,25'), aliquotaText: '3,25' });
    expect(byCode['01013000']!.aliquotaPpm).toBe(32500);
    expect(byCode['01019000']!.aliquotaPpm).toBe(75000);
    expect(byCode['01029000']!.aliquotaPpm).toBe(150000);
  });

  it('a alíquota da última linha de uma descrição de várias linhas pertence ao NCM da linha de cima', () => {
    const result = parseTipiPages([
      page(1,
        header(756),
        row(740, '0305.31.00', '-- Tilápias SINTETICO (peixes, bagres,'),
        row(730, null, 'carpas, enguias e outros) SINTETICO'),
        row(720, null, 'e peixes cabeça-de-serpente', '0'),
        row(700, '0305.32.10', 'Bacalhau SINTETICO', '3,25')),
    ]);
    expect(result.issues).toEqual([]);
    expect(result.entries.map((entry) => [entry.code, entry.aliquotaText])).toEqual([['03053100', '0'], ['03053210', '3,25']]);
    expect(result.entries[0]!.description).toContain('carpas, enguias e outros');
  });

  it('linha "Ex nn" não rouba a alíquota do NCM e só aumenta a contagem de exceções', () => {
    const result = parseTipiPages([
      page(1,
        header(756),
        row(740, '0210.99.10', 'Miudezas SINTETICO', '5'),
        row(730, null, 'Ex 01 - Farinhas SINTETICO', 'NT'),
        row(720, null, 'Ex 02 - Pós SINTETICO', '0'),
        row(710, '0210.99.20', 'Outros SINTETICO', '10')),
    ]);
    expect(result.issues).toEqual([]);
    expect(result.entries.map((entry) => [entry.code, entry.aliquotaText, entry.exceptions])).toEqual([
      ['02109910', '5', 2],
      ['02109920', '10', 0],
    ]);
  });

  it('posição e subposição (menos de 8 dígitos) não viram linha, mas entram na descrição do NCM de baixo', () => {
    const result = parseTipiPages([
      page(1,
        header(756),
        row(740, '03.05', 'Peixes secos SINTETICO', undefined, 131),
        row(730, '0305.4', '- Peixes defumados SINTETICO', undefined, 131),
        row(720, '0305.49', '-- Outros SINTETICO', undefined, 142),
        row(710, '0305.49.10', 'Bacalhau SINTETICO', '3,25')),
    ]);
    expect(result.issues).toEqual([]);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.description).toBe('Peixes secos SINTETICO › Peixes defumados SINTETICO › Outros SINTETICO › Bacalhau SINTETICO');
  });

  it('NCM de 8 dígitos sem alíquota vira issue ALIQUOTA_AUSENTE e não entra (nada de alíquota inventada)', () => {
    const result = parseTipiPages([
      page(1,
        header(756),
        row(740, '0104.10.19', 'Prenhes SINTETICO'),
        row(730, '0104.10.90', 'Outros SINTETICO', 'NT')),
    ]);
    expect(result.entries.map((entry) => entry.code)).toEqual(['01041090']);
    expect(result.issues).toEqual([expect.objectContaining({ kind: 'ALIQUOTA_AUSENTE', code: '01041019', page: 1 })]);
  });

  it('duas alíquotas na mesma linha viram ALIQUOTA_DUPLICADA e o NCM não entra', () => {
    const result = parseTipiPages([
      page(1,
        header(756),
        row(740, '0104.10.19', 'Prenhes SINTETICO', '5'),
        row(730, null, 'continua SINTETICO', '10')),
    ]);
    expect(result.entries).toEqual([]);
    expect(result.issues).toEqual([expect.objectContaining({ kind: 'ALIQUOTA_DUPLICADA', code: '01041019' })]);
  });

  it('texto na coluna da alíquota que não é alíquota vira ALIQUOTA_INVALIDA e o NCM não entra', () => {
    const result = parseTipiPages([
      page(1,
        header(756),
        row(740, '0104.10.19', 'Prenhes SINTETICO', 'abc'),
        row(730, '0104.10.90', 'Outros SINTETICO', '1,23456')),
    ]);
    expect(result.entries).toEqual([]);
    expect(result.issues.map((issue) => [issue.kind, issue.code])).toEqual([
      ['ALIQUOTA_INVALIDA', '01041019'],
      ['ALIQUOTA_INVALIDA', '01041090'],
    ]);
  });

  it('alíquota no topo da página seguinte (linha que atravessou a página) é do último NCM da página anterior', () => {
    const result = parseTipiPages([
      page(1, header(756), row(740, '0305.20.10', 'Ovas SINTETICO (continua'), row(40, '0305.20.90', 'Outros SINTETICO (continua')),
      page(2, header(756), row(740, null, 'na página seguinte)', '3,25'), row(730, '0305.30.00', 'Filés SINTETICO', 'NT')),
    ]);
    // o primeiro NCM da página 1 não teve alíquota própria: fica como ALIQUOTA_AUSENTE; o último recebe a da página 2
    expect(result.entries.map((entry) => [entry.code, entry.aliquotaText, entry.page])).toEqual([
      ['03052090', '3,25', 1],
      ['03053000', 'NT', 2],
    ]);
    expect(result.issues).toEqual([expect.objectContaining({ kind: 'ALIQUOTA_AUSENTE', code: '03052010' })]);
  });

  it('página sem cabeçalho de tabela (notas, seções) não vira descrição nem alíquota de ninguém', () => {
    const result = parseTipiPages([
      page(1, header(756), row(740, '0101.21.00', 'Reprodutores SINTETICO', 'NT')),
      page(2, [item(293, 761, 'Seção II'), item(232, 732, 'PRODUTOS DO REINO VEGETAL SINTETICO'), item(ALIQ_X, 700, '99')]),
    ]);
    expect(result.issues).toEqual([]);
    expect(result.entries[0]!.description).toBe('Reprodutores SINTETICO');
    expect(result.entries[0]!.aliquotaText).toBe('NT');
  });

  it('página sem cabeçalho no meio da tabela (começa direto numa linha de NCM) continua a tabela da página anterior', () => {
    const result = parseTipiPages([
      page(1, header(756), row(740, '2404.11.00', '-- Com nicotina SINTETICO', '10')),
      page(2, row(762, '2404.12.00', '-- Outros, que contenham nicotina SINTETICO', '10'), row(751, '2404.19.00', '-- Outros SINTETICO', '30'), [item(262, 674, '__________________')], row(660, '9999.99.99', 'depois da régua SINTETICO', '55')),
    ]);
    expect(result.issues).toEqual([]);
    expect(result.entries.map((entry) => [entry.code, entry.aliquotaText])).toEqual([['24041100', '10'], ['24041200', '10'], ['24041900', '30']]);
  });

  it('linhas acima do cabeçalho da página (notas do capítulo) ficam de fora da tabela', () => {
    const result = parseTipiPages([
      page(1,
        [item(57, 709, 'Nota.'), item(74, 693, '1.- Texto de nota SINTETICO'), item(ALIQ_X, 690, '77')],
        header(456),
        row(440, '0601.10.00', '- Bulbos SINTETICO', 'NT')),
    ]);
    expect(result.issues).toEqual([]);
    expect(result.entries.map((entry) => [entry.code, entry.aliquotaText])).toEqual([['06011000', 'NT']]);
  });

  it('página com fim de capítulo, título centralizado, notas e um segundo cabeçalho lê as linhas dos dois lados', () => {
    const result = parseTipiPages([
      page(1,
        header(756),
        row(740, '0602.90.90', 'Outras SINTETICO', 'NT'),
        [item(289, 700, 'Capítulo 7 SINTETICO'), item(57, 680, 'Notas.'), item(74, 670, '1.- texto de nota SINTETICO'), item(ALIQ_X, 665, '88')],
        header(600),
        row(580, '0701.10.00', '- Batata-semente SINTETICO', '0')),
    ]);
    expect(result.issues).toEqual([]);
    expect(result.entries.map((entry) => [entry.code, entry.aliquotaText])).toEqual([['06029090', 'NT'], ['07011000', '0']]);
    expect(result.entries[0]!.description).toBe('Outras SINTETICO');
  });

  it('linha de continuação que começa com "Capítulo" ou "Nota" continua sendo da descrição (só título centralizado fecha a tabela)', () => {
    const result = parseTipiPages([
      page(1,
        header(756),
        row(740, '8525.82.00', '-- Outras, resistentes à radiação SINTETICO, mencionadas na Nota de subposições 2 do presente'),
        row(730, null, 'Capítulo SINTETICO', '15'),
        row(720, null, 'Nota de rodapé SINTETICO', undefined, 142),
        row(700, '8525.83.00', '-- Outras SINTETICO', '15'),
        [item(293, 690, 'Capítulo 86')],
        row(680, null, 'texto depois do título centralizado SINTETICO', '77')),
    ]);
    expect(result.entries.map((entry) => [entry.code, entry.aliquotaText])).toEqual([['85258200', '15'], ['85258300', '15']]);
    expect(result.entries[0]!.description).toContain('Capítulo SINTETICO Nota de rodapé SINTETICO');
    expect(result.issues).toEqual([]);
  });

  it('título de subcapítulo ("II.- ...", em várias linhas) fecha a linha de cima e não entra na descrição de ninguém', () => {
    const result = parseTipiPages([
      page(1,
        header(756),
        row(740, '2805.40.00', '- Mercúrio SINTETICO', '3,25'),
        row(720, null, 'II.- ÁCIDOS INORGÂNICOS SINTETICO', undefined, 131),
        row(710, null, 'E COMPOSTOS OXIGENADOS SINTETICO', undefined, 131),
        row(690, '28.06', 'Cloreto SINTETICO', undefined, 131),
        row(680, '2806.10.00', '- Ácido SINTETICO', 'NT')),
    ]);
    expect(result.issues).toEqual([]);
    expect(result.stats.subtitles).toBe(1);
    expect(result.entries.map((entry) => [entry.code, entry.description])).toEqual([
      ['28054000', 'Mercúrio SINTETICO'],
      ['28061000', 'Cloreto SINTETICO › Ácido SINTETICO'],
    ]);
  });

  it('o mesmo NCM duas vezes vira CODIGO_DUPLICADO: nenhuma das duas entra', () => {
    const result = parseTipiPages([
      page(1, header(756), row(740, '0101.21.00', 'Um SINTETICO', 'NT'), row(730, '0101.21.00', 'Dois SINTETICO', '5')),
    ]);
    expect(result.entries).toEqual([]);
    expect(result.issues).toEqual([expect.objectContaining({ kind: 'CODIGO_DUPLICADO', code: '01012100' })]);
  });

  it('texto longe das colunas conhecidas (nem NCM, nem descrição, nem alíquota) é registrado, não engolido', () => {
    const result = parseTipiPages([
      page(1, header(756), row(740, '0101.21.00', 'Um SINTETICO', 'NT'), [item(30, 740, 'lixo SINTETICO')]),
    ]);
    expect(result.entries).toHaveLength(1);
    expect(result.issues).toEqual([expect.objectContaining({ kind: 'TEXTO_FORA_DA_COLUNA', page: 1 })]);
  });

  it('NCM fora da tabela NCM vigente é recusado e listado (erro de conversão), sem corrigir nem aproximar', () => {
    const { entries } = parseTipiPages([
      page(1, header(756), row(740, '0101.21.00', 'Um SINTETICO', 'NT'), row(730, '9999.99.99', 'Inexistente SINTETICO', '5')),
    ]);
    const split = rejectNcmOutsideTable(entries, new Set(['01012100']));
    expect(split.kept.map((entry) => entry.code)).toEqual(['01012100']);
    expect(split.issues).toEqual([expect.objectContaining({ kind: 'FORA_DA_NCM', code: '99999999' })]);
  });
});

describe('F4-B5 CSV e gzip determinísticos', () => {
  const sample = () =>
    parseTipiPages([
      page(1, header(756), row(740, '0101.21.00', 'Reprodutores SINTETICO', 'NT'), row(730, '0101.30.00', 'Asininos; "SINTETICO"', '3,25'), row(720, null, 'Ex 01 - Um SINTETICO', '0')),
    ]).entries;

  it('cabeçalho code;description;valid_from;valid_to;attributes e atributos canônicos (NT sem aliquota_ppm)', () => {
    const text = buildTipiCsv(sample(), '2026-09-22');
    expect(TIPI_CSV_HEADER).toEqual(['code', 'description', 'valid_from', 'valid_to', 'attributes']);
    const table = parseFiscalReferenceCsvTable(text, 'tipi.csv', { allowOptionalColumns: true });
    expect(table.columns).toEqual([...TIPI_CSV_HEADER]);
    expect(table.rows).toEqual([
      ['01012100', 'Reprodutores SINTETICO', '2026-09-22', '', '{"excecoes":0,"nt":true}'],
      ['01013000', 'Asininos; "SINTETICO"', '2026-09-22', '', '{"aliquota_ppm":32500,"excecoes":1,"nt":false}'],
    ]);
  });

  it('o CSV sai ordenado por código e sempre igual; o gzip não tem data e é igual byte a byte', () => {
    const entries = sample();
    const text = buildTipiCsv([...entries].reverse(), '2026-09-22');
    expect(text).toBe(buildTipiCsv(entries, '2026-09-22'));
    const first = gzipDeterministic(text);
    const second = gzipDeterministic(text);
    expect(first.equals(second)).toBe(true);
    expect(first.readUInt32LE(4)).toBe(0); // MTIME zerado
    expect(gunzipSync(first).toString('utf8')).toBe(text);
  });

  it('o importador oficial aceita o CSV gerado (manifesto /2 com a tabela tipi)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dz23-f4b5-'));
    temps.push(dir);
    const content = gzipDeterministic(buildTipiCsv(sample(), '2026-09-22'));
    writeFileSync(join(dir, 'tipi.csv.gz'), content);
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({
      formato: 'dz23-tabelas-fiscais/2',
      tabelas: [{
        tipo: 'tipi', arquivo: 'tipi.csv.gz', sha256: createHash('sha256').update(content).digest('hex'), linhas: 2,
        source: 'Receita Federal SINTETICO', source_version: 'SINTETICO',
      }],
    }));
    const data = await readFiscalReferenceDirectory(dir);
    expect(data.tables).toHaveLength(1);
    expect(data.tables[0]!.rows.map((entry) => [entry.code, entry.attributes])).toEqual([
      ['01012100', { excecoes: 0, nt: true }],
      ['01013000', { aliquota_ppm: 32500, excecoes: 1, nt: false }],
    ]);
  });
});

type SampleRow = { page: number; code: string; aliquota: string; confirmedBy: string };

describe('F4-B5 CSV versionado da TIPI (tipi.csv.gz)', () => {
  let bytes: Buffer;
  let table: ReturnType<typeof parseFiscalReferenceCsvTable>;
  let byCode: Map<string, string[]>;
  beforeAll(() => {
    bytes = readFileSync(join(dataDir, 'tipi.csv.gz'));
    table = parseFiscalReferenceCsvTable(gunzipSync(bytes).toString('utf8'), 'tipi.csv.gz', { allowOptionalColumns: true });
    byCode = new Map(table.rows.map((fields) => [fields[0]!, fields]));
  });
  const attributesOf = (code: string) => JSON.parse(byCode.get(code)![4]!) as { aliquota_ppm?: number; nt: boolean; excecoes: number };

  it('contagem e hash iguais aos que o coordenador copia para o manifesto', () => {
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(TIPI_CSV_SHA256);
    expect(table.rows.length).toBe(TIPI_CSV_ROWS);
  });

  it('o importador oficial aceita o arquivo versionado com o bloco do manifesto', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dz23-f4b5-real-'));
    temps.push(dir);
    writeFileSync(join(dir, 'tipi.csv.gz'), bytes);
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({
      formato: 'dz23-tabelas-fiscais/2',
      tabelas: [{
        tipo: 'tipi', arquivo: 'tipi.csv.gz', sha256: TIPI_CSV_SHA256, linhas: TIPI_CSV_ROWS,
        source: 'Receita Federal — TIPI (PDF)', source_version: 'TIPI vigente',
      }],
    }));
    const data = await readFiscalReferenceDirectory(dir);
    expect(data.tables[0]!.rows).toHaveLength(TIPI_CSV_ROWS);
  });

  it('todo código tem 8 dígitos, vigência de início única e alíquota coerente com nt (NT sem ppm; número com ppm inteiro)', () => {
    const seen = new Set<string>();
    for (const [code, , validFrom, validTo, attributes] of table.rows) {
      expect(code).toMatch(/^\d{8}$/u);
      expect(validFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
      expect(validTo).toBe('');
      expect(seen.has(code!)).toBe(false);
      seen.add(code!);
      const parsed = JSON.parse(attributes!) as { aliquota_ppm?: number; nt: boolean; excecoes: number };
      expect(typeof parsed.nt).toBe('boolean');
      expect(Number.isInteger(parsed.excecoes) && parsed.excecoes >= 0).toBe(true);
      if (parsed.nt) expect(parsed.aliquota_ppm).toBeUndefined();
      else expect(Number.isInteger(parsed.aliquota_ppm) && parsed.aliquota_ppm! >= 0 && parsed.aliquota_ppm! <= 3_000_000).toBe(true);
    }
  });

  it('todo NCM da TIPI versionada existe na tabela NCM vigente (o que não existe ficou de fora e está na evidência)', () => {
    const ncm = parseFiscalReferenceCsvTable(gunzipSync(readFileSync(join(dataDir, 'ncm.csv.gz'))).toString('utf8'), 'ncm.csv.gz', { allowOptionalColumns: true });
    const ncmCodes = new Set(ncm.rows.map((fields) => fields[0]!));
    const missing = table.rows.map((fields) => fields[0]!).filter((code) => !ncmCodes.has(code));
    expect(missing).toEqual([]);
  });

  it('todo NCM vigente da tabela NCM tem linha na TIPI (se a NCM mudar, a TIPI precisa ser reconvertida)', () => {
    const ncm = parseFiscalReferenceCsvTable(gunzipSync(readFileSync(join(dataDir, 'ncm.csv.gz'))).toString('utf8'), 'ncm.csv.gz', { allowOptionalColumns: true });
    const withoutTipi = ncm.rows.map((fields) => fields[0]!).filter((code) => !byCode.has(code));
    expect(withoutTipi).toEqual([]);
  });

  it('casos de borda da leitura por posição: alíquota 0 não é NT, linhas Ex só contam, alíquota alta e continuação de página', () => {
    expect(attributesOf('03056300')).toEqual({ aliquota_ppm: 0, excecoes: 0, nt: false }); // 0, logo abaixo de linhas com 3,25
    expect(attributesOf('03057200')).toEqual({ aliquota_ppm: 32500, excecoes: 2, nt: false }); // 3,25; as duas linhas Ex (0) não entram
    expect(attributesOf('24022000')).toEqual({ aliquota_ppm: 3_000_000, excecoes: 1, nt: false }); // cigarros, 300 %; Ex 01 (30 %) não entra
    expect(attributesOf('24041200')).toEqual({ aliquota_ppm: 100000, excecoes: 0, nt: false }); // página sem cabeçalho
    expect(attributesOf('93062900')).toEqual({ aliquota_ppm: 550000, excecoes: 1, nt: false });
    expect(attributesOf('01012100')).toEqual({ excecoes: 0, nt: true });
  });

  it('amostra conferida linha a linha contra o PDF (página, NCM e alíquota como publicada) bate com o CSV', () => {
    const sample = JSON.parse(readFileSync(sampleFile, 'utf8')) as { rows: SampleRow[] };
    expect(sample.rows.length).toBeGreaterThanOrEqual(40);
    for (const expected of sample.rows) {
      expect(byCode.has(expected.code), `NCM ${expected.code} (pág. ${expected.page}) ausente do CSV`).toBe(true);
      const attributes = attributesOf(expected.code);
      if (expected.aliquota === 'NT') {
        expect(attributes.nt, `NCM ${expected.code}`).toBe(true);
        expect(attributes.aliquota_ppm).toBeUndefined();
      } else {
        expect(attributes.nt, `NCM ${expected.code}`).toBe(false);
        expect(attributes.aliquota_ppm, `NCM ${expected.code}`).toBe(percentToPpm(expected.aliquota));
      }
    }
  });
});
