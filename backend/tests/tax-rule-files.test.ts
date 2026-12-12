import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_TAX_RULE_FILES, readTaxRuleFiles } from '../api/src/fiscal/tax-rules/index.js';
import { ORIGINALS_DIR, stubCatalog } from './helpers/regras-originais.js';

/*
 * F4-C5: a carga do catálogo lê os DOIS arquivos — `nacionais.json` (C1/C3) e `reforma.json` (C4) — juntos, sem fundir
 * os arquivos no disco (decisão da C5): o importador grava tudo numa transação e o resumo (inclusive `orphans`) olha o
 * catálogo inteiro. Id repetido entre arquivos ou sobreposição entre arquivos recusa a carga inteira. SINTETICO.
 */
const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOCUMENT = Buffer.from('Ato SINTETICO para a carga de dois arquivos', 'utf8');
const SHA = createHash('sha256').update(DOCUMENT).digest('hex');
let dir = '';
let originals = '';

const rule = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, documentFile: 'regras-fiscais/ato-SINTETICO.htm', taxKind: 'pis', scope: { kind: 'nacional' }, match: { regime: 'lucro_real' }, ratePpm: 16500,
  baseReductionPpm: 0, mvaPpm: null, cst: null, csosn: null, cstIbsCbs: null, validFrom: '2026-01-01', validTo: null,
  source: { act: 'Ato SINTETICO nº 2', url: 'https://www.planalto.gov.br/SINTETICO', article: 'art. 1º', publishedOn: null, capturedOn: '2026-12-10',
    documentSha256: SHA, status: 'oficial', validatedBy: null },
  scenarios: ['efeito:destaque-sem-recolhimento'],
  ...overrides,
});

async function file(name: string, regras: unknown[]): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, JSON.stringify({ formato: 'dz23-regras-fiscais/1', regras }), 'utf8');
  return path;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dz23-c5-SINTETICO-'));
  originals = join(dir, 'originais');
  await mkdir(join(originals, 'regras-fiscais'), { recursive: true });
  await writeFile(join(originals, 'regras-fiscais', 'ato-SINTETICO.htm'), DOCUMENT);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('F4-C5: carga dos dois arquivos de regras', () => {
  it('lê os arquivos juntos, na ordem, com o SHA-256 de cada um (etiqueta efeito:* preservada)', async () => {
    const a = await file('a.json', [rule('sintetico.a.pis')]);
    const b = await file('b.json', [rule('sintetico.b.cofins', { taxKind: 'cofins', ratePpm: 76000 })]);
    const loaded = await readTaxRuleFiles([a, b], { originalsDirectory: originals });
    expect(loaded.rules.map((entry) => entry.id)).toEqual(['sintetico.a.pis', 'sintetico.b.cofins']);
    expect(loaded.files.map((entry) => entry.rules)).toEqual([1, 1]);
    expect(loaded.files.every((entry) => /^[0-9a-f]{64}$/u.test(entry.sha256))).toBe(true);
    expect(loaded.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(loaded.rules[0]!.content.scenarios).toEqual(['efeito:destaque-sem-recolhimento']);
  });

  it('recusa id repetido entre arquivos e regras de arquivos diferentes que se sobrepõem', async () => {
    const a = await file('dup-a.json', [rule('sintetico.mesmo-id')]);
    const b = await file('dup-b.json', [rule('sintetico.mesmo-id', { taxKind: 'cofins' })]);
    await expect(readTaxRuleFiles([a, b], { originalsDirectory: originals })).rejects.toMatchObject({ code: 'TAX_RULE_CATALOG_INVALID' });
    const c = await file('over-c.json', [rule('sintetico.c.pis')]);
    const d = await file('over-d.json', [rule('sintetico.d.pis', { validFrom: '2026-06-01' })]);
    await expect(readTaxRuleFiles([c, d], { originalsDirectory: originals })).rejects.toThrow(/se sobrepõem/u);
    await expect(readTaxRuleFiles([], { originalsDirectory: originals })).rejects.toMatchObject({ code: 'TAX_RULE_CATALOG_INVALID' });
  });

  it('os arquivos padrão do importador são nacionais.json e reforma.json; juntos e válidos (originais sintéticos)', async () => {
    expect(DEFAULT_TAX_RULE_FILES).toEqual(['data/regras-fiscais/nacionais.json', 'data/regras-fiscais/reforma.json']);
    const stub = await stubCatalog(DEFAULT_TAX_RULE_FILES.map((path) => join(BACKEND, path)));
    try {
      const loaded = await readTaxRuleFiles(stub.paths, { originalsDirectory: stub.originalsDirectory });
      expect(loaded.files).toHaveLength(2);
      expect(loaded.rules.some((entry) => entry.id === 'nacional.cbs.ano-teste-2026')).toBe(true);
      expect(loaded.rules.some((entry) => entry.id === 'nacional.pis.cumulativo.lucro-presumido')).toBe(true);
      // Sem o arquivo guardado, a carga inteira é recusada.
      await expect(readTaxRuleFiles(stub.paths, { originalsDirectory: stub.emptyDirectory })).rejects.toMatchObject({ code: 'TAX_RULE_SOURCE_HASH_MISMATCH' });
    } finally {
      await stub.cleanup();
    }
  });

  it.skipIf(!ORIGINALS_DIR)('com os originais completos (DZ23_ORIGINAIS_DIR), os hashes dos dois arquivos padrão batem', async () => {
    const loaded = await readTaxRuleFiles(DEFAULT_TAX_RULE_FILES.map((path) => join(BACKEND, path)), { originalsDirectory: ORIGINALS_DIR! });
    expect(loaded.files).toHaveLength(2);
    expect(loaded.rules.some((entry) => entry.id === 'nacional.cbs.ano-teste-2026')).toBe(true);
  });
});
