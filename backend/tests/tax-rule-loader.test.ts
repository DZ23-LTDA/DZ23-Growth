import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { applyNationalTaxRules, readNationalTaxRulesFile, readTaxRuleFiles } from '../api/src/fiscal/tax-rules/index.js';
import { ORIGINALS_DIR, stubCatalog } from './helpers/regras-originais.js';

import type { CatalogClient } from '../api/src/fiscal/tax-rules/index.js';

/*
 * F4-C1 (ADR-0004 §2.2 e §2.7): carga do catálogo nacional de regras. Regra `oficial` só entra com o arquivo oficial
 * guardado (documentFile) e o SHA-256 dele IGUAL ao da regra. Arquivos e regras SINTETICO numa pasta temporária.
 */

const DOCUMENT = Buffer.from('<html>Ato SINTETICO de teste: não é lei.</html>', 'utf8');
const DOCUMENT_SHA = createHash('sha256').update(DOCUMENT).digest('hex');
const BACKEND = fileURLToPath(new URL('..', import.meta.url));

let dir: string;
let originals: string;

const rule = (overrides: Record<string, unknown> = {}) => ({
  id: 'sintetico.pis.lucro-real',
  documentFile: 'regras-fiscais/ato-SINTETICO.htm',
  taxKind: 'pis',
  scope: { kind: 'nacional' },
  match: { regime: 'lucro_real' },
  ratePpm: 16500,
  baseReductionPpm: 0,
  mvaPpm: null,
  cst: null,
  csosn: null,
  cstIbsCbs: null,
  validFrom: '2026-01-01',
  validTo: '2027-01-01',
  source: {
    act: 'Ato SINTETICO nº 1',
    url: 'https://www.planalto.gov.br/SINTETICO',
    article: 'art. 1º',
    publishedOn: '2002-12-30',
    capturedOn: '2026-12-10',
    documentSha256: DOCUMENT_SHA,
    status: 'oficial',
    validatedBy: null,
  },
  scenarios: [],
  ...overrides,
});

async function writeRules(name: string, regras: unknown[], formato = 'dz23-regras-fiscais/1'): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, JSON.stringify({ formato, regras }), 'utf8');
  return path;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dz23-c1-SINTETICO-'));
  originals = join(dir, 'originais');
  await mkdir(join(originals, 'regras-fiscais'), { recursive: true });
  await writeFile(join(originals, 'regras-fiscais', 'ato-SINTETICO.htm'), DOCUMENT);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('F4-C1: loader das regras nacionais', () => {
  it('aceita regra oficial com o SHA-256 do arquivo guardado', async () => {
    const file = await readNationalTaxRulesFile(await writeRules('ok.json', [rule()]), { originalsDirectory: originals });
    expect(file.rules).toHaveLength(1);
    expect(file.rules[0]).toMatchObject({ id: 'sintetico.pis.lucro-real', documentFile: 'regras-fiscais/ato-SINTETICO.htm',
      content: { taxKind: 'pis', ratePpm: 16500, source: { status: 'oficial', documentSha256: DOCUMENT_SHA } } });
  });

  it('loader recusa regra oficial com hash diferente do arquivo', async () => {
    const wrong = rule({ source: { ...rule().source, documentSha256: 'f'.repeat(64) } });
    await expect(readNationalTaxRulesFile(await writeRules('hash.json', [wrong]), { originalsDirectory: originals }))
      .rejects.toMatchObject({ code: 'TAX_RULE_SOURCE_HASH_MISMATCH' });
  });

  it('o original pode vir compactado; o SHA-256 conferido é o do arquivo aberto', async () => {
    const pasta = join(dir, 'compactados');
    await mkdir(join(pasta, 'regras-fiscais'), { recursive: true });
    const guarda = (bytes: Buffer) => writeFile(join(pasta, 'regras-fiscais', 'ato-SINTETICO.htm.gz'), bytes);
    const path = await writeRules('compactado.json', [rule()]);
    await guarda(gzipSync(DOCUMENT));
    expect((await readNationalTaxRulesFile(path, { originalsDirectory: pasta })).rules).toHaveLength(1);
    for (const bytes of [gzipSync(Buffer.from('outro texto')), Buffer.from('isto não é gzip'), gzipSync(Buffer.alloc(33 * 1024 * 1024))]) {
      await guarda(bytes);
      await expect(readNationalTaxRulesFile(path, { originalsDirectory: pasta })).rejects.toMatchObject({ code: 'TAX_RULE_SOURCE_HASH_MISMATCH' });
    }
  });

  it('documento que não pode ser publicado passa só pela lista, com o mesmo SHA-256, e sai na resposta', async () => {
    const pasta = join(dir, 'fora');
    await mkdir(pasta, { recursive: true });
    const lista = (sha256: string) => writeFile(join(pasta, 'fora-do-repositorio.json'), JSON.stringify({ 'regras-fiscais/ato-SINTETICO.htm': { sha256, motivo: 'SINTETICO' } }));
    const path = await writeRules('fora.json', [rule()]);
    await lista(DOCUMENT_SHA);
    expect((await readTaxRuleFiles([path], { originalsDirectory: pasta })).withoutOriginal).toEqual(['regras-fiscais/ato-SINTETICO.htm']);
    expect((await readTaxRuleFiles([path], { originalsDirectory: originals })).withoutOriginal).toEqual([]);
    await lista('0'.repeat(64));
    await expect(readTaxRuleFiles([path], { originalsDirectory: pasta })).rejects.toMatchObject({ code: 'TAX_RULE_SOURCE_HASH_MISMATCH' });
  });

  it('recusa regra oficial sem arquivo guardado, arquivo ausente ou fora da pasta dos originais', async () => {
    await expect(readNationalTaxRulesFile(await writeRules('sem.json', [rule({ documentFile: null })]), { originalsDirectory: originals }))
      .rejects.toMatchObject({ code: 'TAX_RULE_CATALOG_INVALID' });
    await expect(readNationalTaxRulesFile(await writeRules('ausente.json', [rule({ documentFile: 'regras-fiscais/nao-existe.htm' })]), { originalsDirectory: originals }))
      .rejects.toMatchObject({ code: 'TAX_RULE_SOURCE_HASH_MISMATCH' });
    await expect(readNationalTaxRulesFile(await writeRules('fora.json', [rule({ documentFile: '../ok.json' })]), { originalsDirectory: originals }))
      .rejects.toMatchObject({ code: 'TAX_RULE_CATALOG_INVALID' });
  });

  it('recusa regra oficial sem URL ou sem ato, e regra da empresa no catálogo nacional', async () => {
    await expect(readNationalTaxRulesFile(await writeRules('url.json', [rule({ source: { ...rule().source, url: '' } })]), { originalsDirectory: originals }))
      .rejects.toMatchObject({ code: 'TAX_RULE_INVALID' });
    await expect(readNationalTaxRulesFile(await writeRules('ato.json', [rule({ source: { ...rule().source, act: ' ' } })]), { originalsDirectory: originals }))
      .rejects.toMatchObject({ code: 'TAX_RULE_INVALID' });
    const company = rule({ scope: { kind: 'empresa', companyId: 'x' } });
    await expect(readNationalTaxRulesFile(await writeRules('empresa.json', [company]), { originalsDirectory: originals }))
      .rejects.toMatchObject({ code: 'TAX_RULE_INVALID' });
    const configured = rule({ documentFile: null, source: { ...rule().source, status: 'configurada_empresa' } });
    await expect(readNationalTaxRulesFile(await writeRules('configurada.json', [configured]), { originalsDirectory: originals }))
      .rejects.toMatchObject({ code: 'TAX_RULE_INVALID' });
  });

  it('aceita pendente_fonte sem arquivo e sem alíquota; recusa pendente com alíquota', async () => {
    const pending = rule({ id: 'sintetico.pis.presumido', documentFile: null, ratePpm: null, match: { regime: 'lucro_presumido' },
      source: { act: 'Lei SINTETICO não capturada', url: '', article: null, publishedOn: null, capturedOn: '2026-12-10', documentSha256: '', status: 'pendente_fonte', validatedBy: null } });
    const file = await readNationalTaxRulesFile(await writeRules('pendente.json', [rule(), pending]), { originalsDirectory: originals });
    expect(file.rules.map((entry) => entry.content.source.status)).toEqual(['oficial', 'pendente_fonte']);
    await expect(readNationalTaxRulesFile(await writeRules('pendente-num.json', [{ ...pending, ratePpm: 6500 }]), { originalsDirectory: originals }))
      .rejects.toMatchObject({ code: 'TAX_RULE_INVALID' });
  });

  it('recusa formato errado, id repetido e regras que se sobrepõem no arquivo', async () => {
    await expect(readNationalTaxRulesFile(await writeRules('formato.json', [rule()], 'outro/1'), { originalsDirectory: originals }))
      .rejects.toMatchObject({ code: 'TAX_RULE_CATALOG_INVALID' });
    await expect(readNationalTaxRulesFile(await writeRules('repetido.json', [rule(), rule()]), { originalsDirectory: originals }))
      .rejects.toMatchObject({ code: 'TAX_RULE_CATALOG_INVALID' });
    const overlap = rule({ id: 'sintetico.outra', validFrom: '2026-06-01', validTo: null });
    await expect(readNationalTaxRulesFile(await writeRules('sobrepoe.json', [rule(), overlap]), { originalsDirectory: originals }))
      .rejects.toMatchObject({ code: 'TAX_RULE_CATALOG_INVALID' });
    // Vigência seguinte, sem sobrepor, é aceita.
    const next = rule({ id: 'sintetico.seguinte', validFrom: '2027-01-01', validTo: null });
    await expect(readNationalTaxRulesFile(await writeRules('seguinte.json', [rule(), next]), { originalsDirectory: originals })).resolves.toBeTruthy();
  });

  it('carga: regra nova vira versão 1; conteúdo igual não grava; conteúdo novo fecha a corrente ANTES de inserir', async () => {
    const statements: Array<{ text: string; values: unknown[] }> = [];
    let stored: Record<string, unknown> | null = null;
    const client: CatalogClient = {
      async query(text, values = []) {
        statements.push({ text, values });
        if (text.includes('FROM public.fiscal_tax_rules WHERE rule_id = $1')) return { rows: stored?.rule_id === values[0] ? [stored] : [] };
        if (text.startsWith('SELECT DISTINCT rule_id')) return { rows: [{ rule_id: 'sintetico.pis.lucro-real' }, { rule_id: 'regra.antiga' }] };
        return { rows: [] };
      },
    };
    const file = await readNationalTaxRulesFile(await writeRules('carga.json', [rule()]), { originalsDirectory: originals });
    const first = await applyNationalTaxRules(client, file, 'teste:SINTETICO');
    expect(first).toEqual({ inserted: ['sintetico.pis.lucro-real'], corrected: [], unchanged: [], retired: [], orphans: ['regra.antiga'] });

    const content = file.rules[0]!.content;
    stored = {
      rule_id: 'sintetico.pis.lucro-real', version: 1, tax_kind: 'pis', scope_kind: 'nacional', scope_uf: null, scope_city_ibge: null, company_id: null,
      establishment_id: null, match: content.match, rate_ppm: 16500, base_reduction_ppm: 0, mva_ppm: null, cst: null, csosn: null, cst_ibs_cbs: null,
      valid_from: '2026-01-01', valid_to: '2027-01-01', recorded_at: '2026-12-10T12:00:00.000000Z', superseded_at: null, source_status: 'oficial',
      source_act: 'Ato SINTETICO nº 1', source_url: 'https://www.planalto.gov.br/SINTETICO', source_article: 'art. 1º', source_published_on: '2002-12-30',
      source_captured_on: '2026-12-10', source_document_sha256: DOCUMENT_SHA, validated_by: null, scenarios: [], notes: null,
    };
    statements.length = 0;
    expect(await applyNationalTaxRules(client, file, 'teste:SINTETICO')).toMatchObject({ inserted: [], corrected: [], unchanged: ['sintetico.pis.lucro-real'] });
    expect(statements.some((statement) => statement.text.startsWith('INSERT'))).toBe(false);

    const changed = await readNationalTaxRulesFile(await writeRules('carga2.json', [rule({ ratePpm: 17000 })]), { originalsDirectory: originals });
    statements.length = 0;
    expect(await applyNationalTaxRules(client, changed, 'teste:SINTETICO')).toMatchObject({ corrected: ['sintetico.pis.lucro-real'] });
    const update = statements.findIndex((statement) => statement.text.startsWith('UPDATE public.fiscal_tax_rules SET superseded_at'));
    const insert = statements.findIndex((statement) => statement.text.startsWith('INSERT INTO public.fiscal_tax_rules'));
    expect(update).toBeGreaterThan(-1);
    expect(insert).toBeGreaterThan(update);
    expect(statements[insert]!.values[1]).toBe(2);
  });

  it('nacionais.json do repositório é válido (originais sintéticos) e sem o arquivo guardado a carga é recusada', async () => {
    const stub = await stubCatalog([join(BACKEND, 'data', 'regras-fiscais', 'nacionais.json')]);
    try {
      const file = await readNationalTaxRulesFile(stub.paths[0]!, { originalsDirectory: stub.originalsDirectory });
      expect(file.rules.length).toBeGreaterThan(0);
      for (const entry of file.rules) {
        if (entry.content.source.status === 'oficial') expect(entry.documentFile).toMatch(/^regras-fiscais\//u);
        // Nada de domínio fora da lista oficial da K1 nem de alíquota sem fonte.
        // F4-C3: + Senado (texto das Resoluções 22/1989 e 13/2012) e normas da RFB (INs 1.234/2012 e 2.110/2022), K3.
        // R27-B1: + fazendas de PR e SP (CBS e IBS na base do ICMS é regra de cada estado).
        if (entry.content.source.url) {
          expect(entry.content.source.url)
            .toMatch(/^https:\/\/(www\.(planalto\.gov\.br|nfe\.fazenda\.gov\.br|gov\.br|confaz\.fazenda\.gov\.br|cgibs\.gov\.br|fazenda\.pr\.gov\.br)|legislacao\.fazenda\.sp\.gov\.br|legis\.senado\.leg\.br|normasinternet2\.receita\.fazenda\.gov\.br)\//u);
        }
        if (entry.content.source.status === 'pendente_fonte') expect(entry.content.ratePpm).toBeNull();
      }
      // Regra oficial sem o arquivo guardado recusa a carga inteira.
      await expect(readNationalTaxRulesFile(stub.paths[0]!, { originalsDirectory: stub.emptyDirectory }))
        .rejects.toMatchObject({ code: 'TAX_RULE_SOURCE_HASH_MISMATCH' });
    } finally {
      await stub.cleanup();
    }
  });

  it.skipIf(!ORIGINALS_DIR)('com os originais completos (DZ23_ORIGINAIS_DIR), os hashes de nacionais.json batem', async () => {
    const file = await readNationalTaxRulesFile(join(BACKEND, 'data', 'regras-fiscais', 'nacionais.json'), { originalsDirectory: ORIGINALS_DIR! });
    expect(file.rules.length).toBeGreaterThan(0);
  });
});
