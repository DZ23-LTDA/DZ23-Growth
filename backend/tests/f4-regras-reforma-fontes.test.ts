import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { percentToPpm } from '../shared/src/fiscal-math.js';
import {
  assertOfficialReformSource,
  IBS_CBS_TAX_KINDS,
  isOfficialSourceUrl,
  OFFICIAL_SOURCE_HOSTS,
  ReformTaxError,
  ruleEffect,
} from '../api/src/fiscal/tax-engine/ibs-cbs.js';
import { canonicalMatchKey, readNationalTaxRulesFile, scopeKey } from '../api/src/fiscal/tax-rules/index.js';
import { loadRules, NATIONAL_RULES_PATH, readRuleFile, REFORM_RULES_PATH, ruleById } from './helpers/reforma-fixtures.js';

/*
 * F4-C4 (REQ-F4-092; ADR-0004 §2.7): toda regra de CBS, IBS e IS do catálogo nacional cita ato, artigo, URL de domínio
 * oficial (lista da K1) e o SHA-256 do arquivo oficial guardado. As fontes vêm de cópias mínimas versionadas em
 * tests/fixtures/ (URL e SHA-256 das fontes primárias da K1 e da K3; trechos da LC 214/2025), então o teste é o mesmo
 * em qualquer máquina e no CI. A conferência contra os ORIGINAIS completos (5 MB só da LC 214) é opcional: aponte
 * DZ23_ORIGINAIS_DIR para a pasta tabelas-fiscais/originais e rode este arquivo.
 */

const REFORM_KINDS = new Set<string>([...IBS_CBS_TAX_KINDS, 'is']);
const RULES = loadRules();
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

type FontePrimaria = { url?: string; arquivos: Array<{ url?: string; sha256: string }> };
const FONTES_PRIMARIAS = JSON.parse(readFileSync(join(FIXTURES, 'f4-reforma-fontes-primarias.json'), 'utf8')) as { k1: FontePrimaria[]; k3: FontePrimaria[] };
const LC214 = JSON.parse(readFileSync(join(FIXTURES, 'lc214-2025-trechos.json'), 'utf8')) as {
  arquivoSha256: string; caputs: Record<'343' | '344' | '346', string>; art349: string; art348IIIc: string;
};
/** Pasta dos originais completos (opcional, só para a conferência local de hash e de texto). */
const ORIGINALS = process.env['DZ23_ORIGINAIS_DIR'] && existsSync(process.env['DZ23_ORIGINAIS_DIR']) ? process.env['DZ23_ORIGINAIS_DIR'] : null;

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dz23-c4-SINTETICO-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Texto corrido de um HTML do Planalto (windows-1252), sem marcação (só na conferência local com os originais). */
function planaltoText(path: string): string {
  const html = new TextDecoder('windows-1252').decode(readFileSync(path));
  return html.replace(/<style[\s\S]*?<\/style>/giu, ' ').replace(/<[^>]+>/gu, ' ').replace(/&nbsp;/gu, ' ').replace(/\s+/gu, ' ');
}

/** Caput do artigo no texto corrido (até o parágrafo ou o artigo seguinte). */
function caputOf(text: string, article: string): string {
  const start = text.indexOf(`Art. ${article}.`);
  expect(start, `art. ${article} no texto da LC 214`).toBeGreaterThan(-1);
  const end = text.indexOf('Art. ', start + 10);
  return text.slice(start, text.indexOf('Parágrafo', start) > -1 ? Math.min(end, text.indexOf('Parágrafo', start)) : end).trim();
}

/** Percentuais escritos no caput do artigo (ex.: "Art. 346. ... alíquota de 0,9% (nove décimos por cento)"). */
function percentsIn(caput: string): string[] {
  return [...caput.matchAll(/(\d+,\d+)%/gu)].map((match) => match[1]!);
}

describe('F4-C4: fontes das regras da Reforma', () => {
  it('reforma.json só traz CBS, IBS e IS, todas nacionais e com o formato do catálogo', () => {
    expect(readRuleFile(REFORM_RULES_PATH).formato).toBe('dz23-regras-fiscais/1');
    expect(RULES.length).toBeGreaterThan(0);
    for (const rule of RULES) {
      expect(REFORM_KINDS.has(rule.taxKind), rule.id).toBe(true);
      expect(rule.scope).toEqual({ kind: 'nacional' });
      expect(rule.source.validatedBy, rule.id).toBeNull(); // PEND-31: o contador ainda não validou
      expect(() => ruleEffect(rule), rule.id).not.toThrow();
    }
  });

  it('toda regra de cbs/ibs/is tem ato, artigo, url oficial e hash igual ao arquivo da K1', async () => {
    const raw = readRuleFile(REFORM_RULES_PATH).regras;
    for (const rule of RULES) {
      expect(rule.source.act.trim(), rule.id).not.toBe('');
      expect(rule.source.article, rule.id).not.toBeNull();
      expect(isOfficialSourceUrl(rule.source.url), `${rule.id}: ${rule.source.url}`).toBe(true);
      expect(rule.source.documentSha256, rule.id).toMatch(/^[0-9a-f]{64}$/u);
      expect(raw.find((entry) => entry.id === rule.id)!.documentFile, rule.id).toMatch(/^regras-fiscais\//u);
      expect(() => assertOfficialReformSource(rule)).not.toThrow();
      if (rule.source.status === 'pendente_fonte') expect(rule.ratePpm, rule.id).toBeNull();
    }
    // O hash de cada regra é o de um arquivo que a K1 baixou de domínio oficial (fonte primária), com a mesma URL.
    const official = new Map<string, string>();
    for (const fonte of FONTES_PRIMARIAS.k1) for (const file of fonte.arquivos) if (file.url) official.set(file.sha256, file.url);
    for (const rule of RULES) expect(official.get(rule.source.documentSha256), rule.id).toBe(rule.source.url);
    // Sem o arquivo guardado, o loader recusa a regra: o SHA-256 é recalculado, nunca confiado.
    await expect(readNationalTaxRulesFile(REFORM_RULES_PATH, { originalsDirectory: join(dir, 'vazia') }))
      .rejects.toMatchObject({ code: 'TAX_RULE_SOURCE_HASH_MISMATCH' });
  });

  it.skipIf(!ORIGINALS)('com os originais completos, o loader confere o SHA-256 de cada arquivo guardado', async () => {
    // Mesmo caminho da carga real: o loader recalcula o SHA-256 de cada arquivo guardado e recusa diferença.
    const file = await readNationalTaxRulesFile(REFORM_RULES_PATH, { originalsDirectory: ORIGINALS! });
    expect(file.rules).toHaveLength(RULES.length);
    for (const entry of file.rules) {
      const bytes = readFileSync(join(ORIGINALS!, ...entry.documentFile!.split('/')));
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(entry.content.source.documentSha256);
    }
  });

  it('regra com url fora da lista oficial é recusada', () => {
    const base = ruleById(RULES, 'nacional.cbs.ano-teste-2026');
    for (const url of ['https://www.noticia-SINTETICA.com.br/cbs-2027', 'https://planalto.gov.br.exemplo-SINTETICO.com/lcp214.htm',
      'https://www12.senado.leg.br/noticias/SINTETICO', 'https://doc.focusnfe.com.br/SINTETICO']) {
      expect(isOfficialSourceUrl(url), url).toBe(false);
      expect(() => assertOfficialReformSource({ ...base, source: { ...base.source, url } })).toThrow(ReformTaxError);
      expect(() => assertOfficialReformSource({ ...base, source: { ...base.source, url } })).toThrow(/REFORM_RULE_SOURCE_NOT_OFFICIAL/u);
    }
    expect(() => assertOfficialReformSource({ ...base, source: { ...base.source, url: '' } })).toThrow(/REFORM_RULE_SOURCE_NOT_OFFICIAL/u);
    expect(() => assertOfficialReformSource({ ...base, source: { ...base.source, url: 'https://[SINTETICO' } })).toThrow(/URL inválida/u);
    expect(isOfficialSourceUrl('http://www.planalto.gov.br/ccivil_03/leis/lcp/lcp214.htm')).toBe(false); // só https
    // Regra configurada pela empresa (contador) pode vir sem URL; com URL, tem de ser oficial.
    const empresa = { ...base, source: { ...base.source, status: 'configurada_empresa' as const, url: '' } };
    expect(() => assertOfficialReformSource(empresa)).not.toThrow();
    expect(() => assertOfficialReformSource({ ...empresa, source: { ...empresa.source, url: 'https://blog-SINTETICO.com.br' } })).toThrow(ReformTaxError);
    expect(OFFICIAL_SOURCE_HOSTS).toContain('www.planalto.gov.br');
    expect(OFFICIAL_SOURCE_HOSTS).not.toContain('www12.senado.leg.br'); // notícia do Senado é pista (K1), não fonte
  });

  it('a lista de domínios oficiais é a das fontes primárias da K1/K3', () => {
    expect(FONTES_PRIMARIAS.k1.length).toBeGreaterThan(0);
    expect(FONTES_PRIMARIAS.k3.length).toBeGreaterThan(0);
    for (const fonte of [...FONTES_PRIMARIAS.k1, ...FONTES_PRIMARIAS.k3]) {
      for (const url of [fonte.url, ...fonte.arquivos.map((file) => file.url)].filter((value): value is string => Boolean(value))) {
        if (new URL(url).host.endsWith('focusnfe.com.br')) continue; // documentação de fornecedor, não ato
        expect(OFFICIAL_SOURCE_HOSTS, url).toContain(new URL(url).host);
      }
    }
  });

  it('as alíquotas das regras batem com o texto da LC 214/2025 (arts. 343, 344 e 346)', () => {
    // O trecho versionado foi extraído do arquivo cujo SHA-256 as regras registram.
    expect(LC214.arquivoSha256).toBe(ruleById(RULES, 'nacional.cbs.ano-teste-2026').source.documentSha256);
    expect(ruleById(RULES, 'nacional.cbs.ano-teste-2026').source.article).toMatch(/^art\. 346\b/u);
    expect(percentsIn(LC214.caputs['346'])).toEqual(['0,9']);
    expect(percentsIn(LC214.caputs['343'])).toEqual(['0,1']);
    expect(percentsIn(LC214.caputs['344'])).toEqual(['0,05', '0,05']);
    expect(ruleById(RULES, 'nacional.cbs.ano-teste-2026').ratePpm).toBe(percentToPpm('0,9'));
    expect(ruleById(RULES, 'nacional.ibs-uf.ano-teste-2026').ratePpm).toBe(percentToPpm('0,1'));
    expect(ruleById(RULES, 'nacional.ibs-uf.transicao-2027-2028').ratePpm).toBe(percentToPpm('0,05'));
    expect(ruleById(RULES, 'nacional.ibs-mun.transicao-2027-2028').ratePpm).toBe(percentToPpm('0,05'));
    // Art. 349, I: a CBS de 2027 depende de resolução do Senado (por isso a regra é pendente_fonte).
    expect(LC214.art349).toContain('resolução do Senado Federal fixará: I - para os anos de 2027 a 2033, a alíquota de referência da CBS');
    // Art. 348, III, c: as alíquotas de 2026 não se aplicam ao Simples Nacional.
    expect(LC214.art348IIIc).toMatch(/c\) não serão aplicadas em relação às operações dos contribuintes optantes pelo Simples Nacional/u);
  });

  it.skipIf(!ORIGINALS)('os trechos versionados da LC 214 são os do texto completo baixado', () => {
    const text = planaltoText(join(ORIGINALS!, 'regras-fiscais', 'planalto-lc-214-2025', 'lcp214.htm'));
    for (const article of ['343', '344', '346'] as const) expect(caputOf(text, article), article).toBe(LC214.caputs[article]);
    expect(text).toContain(LC214.art349);
    expect(text).toContain(LC214.art348IIIc);
  });

  it('CBS 2027 pela Resolução do Senado 61/2026 (PEND-36), CBS de 2028 e IS por MP pendentes (PEND-47), nunca número de notícia', () => {
    const cbs2027 = ruleById(RULES, 'nacional.cbs.referencia-2027');
    expect(cbs2027.source.status).toBe('oficial');
    expect(cbs2027.source.act).toContain('61, de 2026');
    expect(cbs2027.source.documentSha256).toBe('5e097cd805addcc17842e45c402cfd98af0d8a16c61f6d767b988204a891d4e6');
    // Art. 1º da resolução: 10,5 %. LC 214, art. 347: menos 0,1 ponto em 2027.
    expect(cbs2027.ratePpm).toBe(percentToPpm('10,5') - percentToPpm('0,1'));
    expect([cbs2027.validFrom, cbs2027.validTo]).toEqual(['2027-03-01', '2028-01-01']);
    const cbs2028 = ruleById(RULES, 'nacional.cbs.referencia-desde-2028');
    expect([cbs2028.source.status, cbs2028.ratePpm]).toEqual(['pendente_fonte', null]);
    // Antes do início da cobrança a mesma alíquota vai só no destaque, pelo comunicado conjunto.
    const cbsTest = ruleById(RULES, 'nacional.cbs.teste-2027');
    expect([cbsTest.ratePpm, cbsTest.validFrom, cbsTest.validTo]).toEqual([cbs2027.ratePpm, '2027-01-01', cbs2027.validFrom]);
    expect(ruleEffect(cbsTest).informative).toBe(true);
    // Nenhuma outra regra traz 10,5%, 10,4% ou 11,3%.
    const forbidden = [percentToPpm('10,5'), percentToPpm('10,4'), percentToPpm('11,3')];
    for (const rule of RULES.filter((candidate) => candidate !== cbs2027 && candidate !== cbsTest)) expect(forbidden, rule.id).not.toContain(rule.ratePpm);
    for (const rule of RULES.filter((candidate) => candidate.taxKind === 'is' && candidate.source.url.includes('mpv1399'))) {
      expect(rule.source.act, rule.id).toContain('1.399');
      expect(rule.validFrom >= '2027-01-01', rule.id).toBe(true);
      // Regra com número tirado da MP: oficial, marcada provisória e dentro da vigência da MP (efeitos desde 02/02/2027, art. 19).
      if (rule.source.status === 'oficial') {
        expect(rule.source.act, rule.id).toMatch(/PROVISÓRIA/u);
        expect(ruleEffect(rule).provisional, rule.id).toBe(true);
        expect(rule.validFrom >= '2027-02-02', rule.id).toBe(true);
      }
    }
  });

  it('reforma.json junto com nacionais.json: sem id repetido e sem sobreposição (pronto para a junção)', async () => {
    const national = readRuleFile(NATIONAL_RULES_PATH);
    const reform = readRuleFile(REFORM_RULES_PATH);
    const ids = [...national.regras, ...reform.regras].map((rule) => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
    const merged = join(dir, 'nacionais-mais-reforma.json');
    await writeFile(merged, JSON.stringify({ formato: national.formato, regras: [...national.regras, ...reform.regras] }));
    const all = [...loadRules(NATIONAL_RULES_PATH), ...RULES];
    for (let a = 0; a < all.length; a += 1) {
      for (let b = a + 1; b < all.length; b += 1) {
        const x = all[a]!;
        const y = all[b]!;
        const overlap = x.taxKind === y.taxKind && scopeKey(x.scope) === scopeKey(y.scope) && canonicalMatchKey(x.match) === canonicalMatchKey(y.match)
          && (x.validTo === null || y.validFrom < x.validTo) && (y.validTo === null || x.validFrom < y.validTo);
        expect(overlap, `${x.id} × ${y.id}`).toBe(false);
      }
    }
  });

  it.skipIf(!ORIGINALS)('com os originais completos, nacionais.json + reforma.json carregam juntos', async () => {
    const national = readRuleFile(NATIONAL_RULES_PATH);
    const reform = readRuleFile(REFORM_RULES_PATH);
    const merged = join(dir, 'nacionais-mais-reforma-originais.json');
    await writeFile(merged, JSON.stringify({ formato: national.formato, regras: [...national.regras, ...reform.regras] }));
    const file = await readNationalTaxRulesFile(merged, { originalsDirectory: ORIGINALS! });
    expect(file.rules).toHaveLength(national.regras.length + reform.regras.length);
  });
});
