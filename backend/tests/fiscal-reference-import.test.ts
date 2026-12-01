import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import { FiscalReferenceImportError, parseFiscalReferenceCsv, readFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';

/*
 * F2-A5: leitura dos arquivos das tabelas fiscais (manifesto + CSV) pelo script de importação.
 * Os arquivos vêm de fora (órgãos oficiais, convertidos): tudo é validado antes de ir ao banco —
 * sha256 do manifesto, nome de arquivo sem caminho, cabeçalho, formato de cada código, datas,
 * chave repetida, contagem de linhas. Falha recusa o diretório inteiro (nada parcial).
 */
const fixtures = fileURLToPath(new URL('./fixtures/tabelas-fiscais/', import.meta.url));
const versioned = fileURLToPath(new URL('../data/tabelas-fiscais/', import.meta.url));

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function copyFixtures(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dz23-a5-'));
  temps.push(dir);
  cpSync(fixtures, dir, { recursive: true });
  return dir;
}

type Manifest = { tabelas: Array<{ tipo: string; arquivo: string; sha256: string; bytes: number; linhas: number }> } & Record<string, unknown>;

function rewrite(dir: string, type: string, transform: (csv: string) => string, options: { fixManifest?: boolean } = {}): void {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifesto.json'), 'utf8')) as Manifest;
  const entry = manifest.tabelas.find((table) => table.tipo === type)!;
  const content = Buffer.from(transform(readFileSync(join(dir, entry.arquivo), 'utf8')), 'utf8');
  writeFileSync(join(dir, entry.arquivo), content);
  if (options.fixManifest !== false) {
    entry.sha256 = createHash('sha256').update(content).digest('hex');
    entry.bytes = content.length;
    entry.linhas = content.toString('utf8').trimEnd().split('\n').length - 1;
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify(manifest));
  }
}

async function errorOf(promise: Promise<unknown>): Promise<FiscalReferenceImportError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof FiscalReferenceImportError) return error;
    throw error;
  }
  throw new Error('esperava erro de importação');
}

describe('readFiscalReferenceDirectory', () => {
  it('lê a amostra: 4 tabelas, 50 linhas cada, código canônico e datas ISO', async () => {
    const result = await readFiscalReferenceDirectory(fixtures);
    expect(result.tables.map((table) => [table.type, table.rows.length])).toEqual([
      ['ncm', 50], ['cest', 50], ['nbs', 50], ['cclasstrib', 50],
    ]);
    const rice = result.tables[0]!.rows.find((row) => row.code === '10063021');
    expect(rice).toMatchObject({ type: 'ncm', validFrom: '2022-04-01', validTo: null, sourceVersion: expect.stringContaining('AMOSTRA') });
    expect(result.tables[0]!.source).toMatch(/Siscomex/u);
  });

  it('lê os arquivos versionados completos (gzip) e confere com o manifesto', async () => {
    const result = await readFiscalReferenceDirectory(versioned);
    const counts = Object.fromEntries(result.tables.map((table) => [table.type, table.rows.length]));
    expect(counts.ncm).toBeGreaterThan(10_000);
    expect(counts.cest).toBeGreaterThan(900);
    expect(counts.nbs).toBeGreaterThan(900);
    expect(counts.cclasstrib).toBeGreaterThan(100);
  });

  it('recusa arquivo alterado depois do manifesto (sha256 diferente)', async () => {
    const dir = copyFixtures();
    rewrite(dir, 'ncm', (csv) => csv.replace('Arroz quebrado', 'Arroz QUEBRADO'), { fixManifest: false });
    expect((await errorOf(readFiscalReferenceDirectory(dir))).code).toBe('FISCAL_IMPORT_CHECKSUM_MISMATCH');
  });

  it('recusa nome de arquivo com caminho (sai da pasta) e tipo desconhecido no manifesto', async () => {
    const dir = copyFixtures();
    const manifest = JSON.parse(readFileSync(join(dir, 'manifesto.json'), 'utf8')) as Manifest;
    manifest.tabelas[0]!.arquivo = '../ncm.csv';
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify(manifest));
    expect((await errorOf(readFiscalReferenceDirectory(dir))).code).toBe('FISCAL_IMPORT_MANIFEST_INVALID');
    manifest.tabelas[0]!.arquivo = 'ncm.csv';
    manifest.tabelas[0]!.tipo = 'cfop';
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify(manifest));
    expect((await errorOf(readFiscalReferenceDirectory(dir))).code).toBe('FISCAL_IMPORT_MANIFEST_INVALID');
  });

  it('recusa diretório sem manifesto ou com formato desconhecido', async () => {
    const dir = copyFixtures();
    const manifest = JSON.parse(readFileSync(join(dir, 'manifesto.json'), 'utf8')) as Manifest;
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({ ...manifest, formato: 'outro/9' }));
    expect((await errorOf(readFiscalReferenceDirectory(dir))).code).toBe('FISCAL_IMPORT_MANIFEST_INVALID');
    rmSync(join(dir, 'manifesto.json'));
    expect((await errorOf(readFiscalReferenceDirectory(dir))).code).toBe('FISCAL_IMPORT_MANIFEST_INVALID');
  });

  it('recusa código fora do formato do tipo, chave repetida, data inválida e contagem diferente', async () => {
    const badCode = copyFixtures();
    rewrite(badCode, 'ncm', (csv) => csv.replace('10063021;', '1006302;'));
    expect(await errorOf(readFiscalReferenceDirectory(badCode))).toMatchObject({ code: 'FISCAL_IMPORT_ROW_INVALID', message: expect.stringMatching(/ncm\.csv.*linha/u) });

    const duplicated = copyFixtures();
    rewrite(duplicated, 'nbs', (csv) => {
      const lines = csv.trimEnd().split('\n');
      return [...lines, lines[1]].join('\n') + '\n';
    });
    expect((await errorOf(readFiscalReferenceDirectory(duplicated))).code).toBe('FISCAL_IMPORT_ROW_INVALID');

    const badDate = copyFixtures();
    rewrite(badDate, 'cclasstrib', (csv) => csv.replace('000002;Exploração de via;2026-01-01;', '000002;Exploração de via;2026-02-30;'));
    expect((await errorOf(readFiscalReferenceDirectory(badDate))).code).toBe('FISCAL_IMPORT_ROW_INVALID');

    const endsBefore = copyFixtures();
    rewrite(endsBefore, 'cclasstrib', (csv) => csv.replace('000002;Exploração de via;2026-01-01;', '000002;Exploração de via;2026-01-01;2025-12-31'));
    expect((await errorOf(readFiscalReferenceDirectory(endsBefore))).code).toBe('FISCAL_IMPORT_ROW_INVALID');

    const wrongCount = copyFixtures();
    const manifest = JSON.parse(readFileSync(join(wrongCount, 'manifesto.json'), 'utf8')) as Manifest;
    manifest.tabelas[1]!.linhas = 49;
    writeFileSync(join(wrongCount, 'manifesto.json'), JSON.stringify(manifest));
    expect((await errorOf(readFiscalReferenceDirectory(wrongCount))).code).toBe('FISCAL_IMPORT_ROW_COUNT_MISMATCH');
  });

  it('aceita gzip e recusa gzip corrompido', async () => {
    const dir = copyFixtures();
    const manifest = JSON.parse(readFileSync(join(dir, 'manifesto.json'), 'utf8')) as Manifest;
    const entry = manifest.tabelas.find((table) => table.tipo === 'cest')!;
    const gz = gzipSync(readFileSync(join(dir, entry.arquivo)));
    writeFileSync(join(dir, 'cest.csv.gz'), gz);
    entry.arquivo = 'cest.csv.gz';
    entry.sha256 = createHash('sha256').update(gz).digest('hex');
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify(manifest));
    expect((await readFiscalReferenceDirectory(dir)).tables.find((table) => table.type === 'cest')?.rows).toHaveLength(50);

    const broken = gz.subarray(0, gz.length - 8);
    writeFileSync(join(dir, 'cest.csv.gz'), broken);
    entry.sha256 = createHash('sha256').update(broken).digest('hex');
    writeFileSync(join(dir, 'manifesto.json'), JSON.stringify(manifest));
    expect((await errorOf(readFiscalReferenceDirectory(dir))).code).toBe('FISCAL_IMPORT_FILE_INVALID');
  });
});

describe('parseFiscalReferenceCsv', () => {
  it('entende aspas RFC 4180 (separador e aspas dentro do campo) e recusa cabeçalho diferente', () => {
    const rows = parseFiscalReferenceCsv('code;description;valid_from;valid_to\n000001;"Diz ""oi""; e tchau";2026-01-01;\n', 'x.csv');
    expect(rows).toEqual([['000001', 'Diz "oi"; e tchau', '2026-01-01', '']]);
    expect(() => parseFiscalReferenceCsv('codigo;descricao\n1;2\n', 'x.csv')).toThrow(FiscalReferenceImportError);
    expect(() => parseFiscalReferenceCsv('code;description;valid_from;valid_to\n"aberta;x;2026-01-01;\n', 'x.csv')).toThrow(FiscalReferenceImportError);
  });

  it('recusa caractere de controle na descrição', () => {
    expect(() => parseFiscalReferenceCsv('code;description;valid_from;valid_to\n000001;a\u0000b;2026-01-01;\n', 'x.csv')).toThrow(FiscalReferenceImportError);
  });
});
