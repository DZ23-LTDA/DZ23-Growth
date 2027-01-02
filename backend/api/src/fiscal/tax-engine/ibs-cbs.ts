/**
 * F4-C4 (ADR-0004 §2.7 e §2.8; REQ-F4-027): IBS e CBS da transição, pela fonte oficial.
 *
 * O que decide cada número (nada de "se ano ≥ X" aqui: quem diz o que vale numa data é a VIGÊNCIA da regra):
 * - Alíquota: SEMPRE da regra resolvida na data do fato (`cbs`, `ibs_uf`, `ibs_mun`), carregada do catálogo nacional
 *   (`data/regras-fiscais/reforma.json`: LC 214/2025 arts. 343, 344, 346 e 348; NT 2025.002 v1.61) ou da empresa.
 *   Regra `pendente_fonte` (ex.: CBS de 2027, art. 349, I — resolução do Senado ainda não publicada) → o cálculo recusa
 *   com `TAX_RULE_PENDING_OFFICIAL_SOURCE` e o que falta. Regra oficial sem alíquota (`ratePpm` nulo) = o tributo não se
 *   aplica àquele caso (ex.: Simples Nacional no ano-teste, art. 348, III, c).
 * - Efeito da linha: da própria regra, pela etiqueta `efeito:*` em `scenarios` (a regra é imutável e versionada, então o
 *   efeito também é): `efeito:destaque-sem-recolhimento` → `informative = true` (ano-teste: destaque obrigatório,
 *   recolhimento dispensado, art. 348, § 1º); `efeito:provisoria-mp` → regra baseada em medida provisória não convertida.
 * - Redução: a cClassTrib oficial (IT 2025.002 v1.71, B4) traz `p_red_ibs`/`p_red_cbs`. Na NT 2025.002 (UB27/UB28) a
 *   redução é da ALÍQUOTA: pAliqEfet = alíquota × (1 − pRedAliq/100), com 4 casas (= ppm inteiro, NBR 5891), e o imposto
 *   = base × pAliqEfet (UB35/UB56). Matematicamente é a mesma redução "da base" do plano, mas o arredondamento segue o
 *   leiaute oficial.
 * - Base (LC 214/2025, art. 12): valor do item + frete + seguro + outras − desconto incondicional − ICMS, DIFAL, FCP, ISS,
 *   PIS e COFINS (§ 2º, II, III e V; o IPI não está no valor do item) + Imposto Seletivo (o IS não está no § 2º e integra a
 *   base: CF art. 153, § 6º, IV). Os montantes vêm já calculados de quem chama (C3 e `selective-tax.ts`).
 * - Só os CST com cálculo completo aqui: tributação integral (000), alíquota reduzida (200) e os sem destaque (400, 410).
 *   Diferimento, monofasia, suspensão, alíquota fixa, regimes específicos com base própria, crédito presumido e afins
 *   recusam com o motivo (o contador informa) — nunca um número aproximado.
 *
 * Puro: sem banco e sem relógio; `factDate` e `knownAt` vêm do insumo e o resolvedor entra por parâmetro.
 */

import { assertSafeCents } from '../../../../shared/src/money.js';
import { PPM, percentToPpm, taxOf } from '../../../../shared/src/fiscal-math.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { isCalendarDate } from '../tax-rules/tax-rule.model.js';
import { taxKindLabel } from '../tax-rules/tax-rule.resolver.js';
import { ENDED_TAX_TAG, INFORMATIVE_TAX_TAG, TAX_DOCUMENT_TYPES, TAX_REGIMES } from '../tax-rules/tax-rule.types.js';

import type { CalculationLog } from './rule-lookup.js';
import type { FiscalAttributes } from '../../fiscal-reference/fiscal-reference.repository.js';
import type { ResolveFailureCode, ResolveOutcome, TaxDocumentType, TaxKind, TaxRegime, TaxRule, TaxRuleMatch, TaxRuleQuery } from '../tax-rules/tax-rule.types.js';

/* ------------------------------------------------------------------------------------------------
 * Constantes
 * ---------------------------------------------------------------------------------------------- */

export const IBS_CBS_TAX_KINDS = ['cbs', 'ibs_uf', 'ibs_mun'] as const;
export type IbsCbsTaxKind = (typeof IBS_CBS_TAX_KINDS)[number];

/** Tributos que saem da base do IBS/CBS (LC 214/2025, art. 12, § 2º, V) e do IS (NT 2025.002, UB05-10/UB06-10). */
export const IBS_CBS_BASE_EXCLUDED_TAX_KINDS = ['icms', 'icms_difal', 'fcp', 'iss', 'pis', 'cofins'] as const;
export type BaseExcludedTaxKind = (typeof IBS_CBS_BASE_EXCLUDED_TAX_KINDS)[number];

/**
 * Domínios oficiais das fontes primárias da K1/K3 (Planalto, Portal NF-e, CONFAZ, gov.br — RFB e NFS-e —, CGIBS,
 * Senado/legislação, normas da RFB, IBGE e Siscomex). Notícia (`www12.senado.leg.br`), fornecedor e blog não são fonte.
 */
export const OFFICIAL_SOURCE_HOSTS = [
  'www.planalto.gov.br',
  'www.nfe.fazenda.gov.br',
  'www.confaz.fazenda.gov.br',
  'www.gov.br',
  'www.cgibs.gov.br',
  'legis.senado.leg.br',
  'normas.receita.fazenda.gov.br',
  'normasinternet2.receita.fazenda.gov.br',
  'servicodados.ibge.gov.br',
  'portalunico.siscomex.gov.br',
] as const;

/** Etiquetas de efeito gravadas na regra (`scenarios`). */
export const RULE_EFFECT_TAGS = {
  informative: INFORMATIVE_TAX_TAG,
  provisional: 'efeito:provisoria-mp',
  /** R27: o tributo acabou (LC 214, art. 542). Sem linha, sem CST e sem valor. */
  ended: ENDED_TAX_TAG,
  /** R27: Simples Nacional sem opção por fora: CBS e IBS recolhidos no DAS; a nota leva CST e cClassTrib, sem valores. */
  singleGuide: 'efeito:apurado-na-guia-unica',
  /** R27: MEI: a nota não leva o grupo de CBS e IBS. */
  groupOmitted: 'efeito:grupo-nao-informado',
} as const;
/** Etiquetas que passam o cálculo para a versão v2 do motor (plano, 4.6). */
const REFORM_ENGINE_TAGS: ReadonlySet<string> = new Set([RULE_EFFECT_TAGS.ended, RULE_EFFECT_TAGS.singleGuide, RULE_EFFECT_TAGS.groupOmitted]);
export const usesReformEngine = (rule: Pick<TaxRule, 'scenarios'>): boolean => rule.scenarios.some((tag) => REFORM_ENGINE_TAGS.has(tag));
const EFFECT_PREFIX = 'efeito:';
const KNOWN_EFFECTS: ReadonlySet<string> = new Set(Object.values(RULE_EFFECT_TAGS));

export const REFORM_PURPOSES = ['normal', 'devolucao', 'complementar', 'ajuste', 'remessa'] as const;
export type ReformPurpose = (typeof REFORM_PURPOSES)[number];

/** Tratamento por CST do IBS/CBS (tabela oficial de CST, IT 2025.002 v1.71). Fora desta lista: recusa com o motivo. */
const CST_TREATMENT: Readonly<Record<string, 'integral' | 'reduzida' | 'sem_destaque'>> = {
  '000': 'integral',
  '200': 'reduzida',
  '400': 'sem_destaque',
  '410': 'sem_destaque',
};

/** Indicadores da cClassTrib que exigem grupos que este cálculo não monta (NT 2025.002): recusa com o motivo. */
const UNSUPPORTED_CCLASSTRIB_FLAGS: Readonly<Record<string, string>> = {
  ind_g_trib_regular: 'tributação regular (gTribRegular)',
  ind_g_cred_pres_oper: 'crédito presumido da operação (gCredPresOper)',
  ind_g_estorno_cred: 'estorno de crédito (gEstornoCred)',
  ind_g_mono_padrao: 'monofasia padrão (gMonoPadrao)',
  ind_g_mono_reten: 'monofasia com retenção (gMonoReten)',
  ind_g_mono_ret: 'monofasia retida anteriormente (gMonoRet)',
  ind_gp_bio_diferenca: 'diferença de biocombustível (gpBioDiferenca)',
};

/** Indicador da cClassTrib que diz se o código vale no modelo (IT 2025.002). */
const DOCUMENT_INDICATOR: Readonly<Record<TaxDocumentType, string>> = { nfe: 'ind_nfe', nfce: 'ind_nfce', nfse: 'ind_nfse' };
const DOCUMENT_LABEL: Readonly<Record<TaxDocumentType, string>> = { nfe: 'NF-e', nfce: 'NFC-e', nfse: 'NFS-e' };

/* ------------------------------------------------------------------------------------------------
 * Tipos
 * ---------------------------------------------------------------------------------------------- */

/** Linha de uma tabela oficial (B1–B6: `FiscalReferenceEntry`) já buscada pela data do fato. */
export interface ReferenceEntry {
  code: string;
  description?: string;
  validFrom: string;
  validTo: string | null;
  attributes: FiscalAttributes;
  /** Na cClassTrib: o CST do IBS/CBS (pai). */
  parentCode?: string | null;
}

export interface ReformContext {
  documentType: TaxDocumentType;
  purpose: ReformPurpose;
  /** Data do fato gerador (AAAA-MM-DD no fuso do estabelecimento, `fiscalFactDate`). */
  factDate: string;
  /** Devolução/complementar: data do fato da nota original (as regras são as dela). */
  originalFactDate?: string | null;
  knownAt: Date;
  regime: TaxRegime;
  ufOrigin: string;
  /** UF do destinatário ou `EX`. */
  ufDestination: string;
  /** Local da operação para o IBS (LC 214/2025, art. 11), definido por quem monta o insumo; `null` = exterior. */
  operationPlace: { uf: string; cityIbge: string | null } | null;
  operationId?: string;
}

export interface IbsCbsItemInput {
  itemId: string;
  ncm: string | null;
  nbs: string | null;
  cfop?: string | null;
  /** Valor do item (quantidade × unitário), em centavos. */
  valueCents: number;
  /** Frete, seguro e outras despesas do item (próprios + rateio do cabeçalho). */
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  /** Desconto incondicional do item (próprio + rateio). */
  discountCents: number;
  /** Montantes do regime atual calculados para o item (C3) que saem da base (art. 12, § 2º, V). */
  excludedTaxesCents: Partial<Record<BaseExcludedTaxKind, number>>;
  /** Imposto Seletivo do item (integra a base). 0 quando não há. */
  selectiveTaxCents: number;
  /** CST e cClassTrib oficiais buscados na data do fato; `null` = não informado. */
  classification: { cst: ReferenceEntry; cclasstrib: ReferenceEntry } | null;
}

/** Linha de tributo da Reforma (mesma forma de `ItemTaxLine` da C3, com o detalhe da redução e da fonte). */
export interface ReformTaxLine {
  taxKind: TaxKind;
  /** CST do IBS/CBS (no IS, `null`). */
  cst: string | null;
  cclasstrib: string | null;
  baseCents: number;
  /** Alíquota aplicada (efetiva, depois da redução da cClassTrib). */
  ratePpm: number;
  /** Alíquota da regra antes da redução. */
  nominalRatePpm: number;
  /** Redução da alíquota pela cClassTrib (pRedAliq em ppm). */
  rateReductionPpm: number;
  amountCents: number;
  ruleId: string;
  ruleVersion: number;
  /** Só destaque (ano-teste): não é cobrança nesta nota. */
  informative: boolean;
  withheld: false;
  /** Regra baseada em medida provisória não convertida. */
  provisional: boolean;
  source: { act: string; article: string | null };
}

export interface IbsCbsItemResult {
  itemId: string;
  cstIbsCbs: string | null;
  cclasstrib: string | null;
  baseCents: number;
  lines: ReformTaxLine[];
  notes: string[];
}

export interface AmountTotals {
  baseCents: number;
  amountCents: number;
}

export interface IbsCbsResult {
  items: IbsCbsItemResult[];
  totals: { cbs: AmountTotals; ibs_uf: AmountTotals; ibs_mun: AmountTotals; ibsCents: number; informativeCents: number; chargedCents: number };
  rules: Array<{ id: string; version: number }>;
  /** Alguma regra usada tem efeito novo da Reforma (`usesReformEngine`). */
  reformEffect: boolean;
  /** Data usada para as regras (a do fato ou, na devolução/complementar, a da nota original). */
  rulesFactDate: string;
}

export type ReformGapCode = ResolveFailureCode
  | 'REFORM_CLASSIFICATION_REQUIRED'
  | 'REFORM_CLASSIFICATION_INVALID'
  | 'REFORM_CCLASSTRIB_NOT_ALLOWED'
  | 'REFORM_CST_NOT_SUPPORTED'
  | 'REFORM_RULE_SOURCE_NOT_OFFICIAL'
  | 'REFORM_PURPOSE_NOT_SUPPORTED'
  | 'REFORM_ORIGINAL_FACT_DATE_REQUIRED';

export interface ReformGap {
  itemId: string | null;
  taxKind: TaxKind | null;
  code: ReformGapCode;
  /** O que falta, em português, com a próxima ação. */
  missing: string;
  ruleIds?: string[];
}

export type ReformFailure = { ok: false; code: ReformGapCode; statusCode: 422; message: string; gaps: ReformGap[] };
export type IbsCbsOutcome = { ok: true; result: IbsCbsResult } | ReformFailure;

/** Resolvedor já ligado ao escopo da empresa (síncrono: o motor é puro; quem chama busca as candidatas antes). */
export type ReformRuleResolve = (query: TaxRuleQuery) => ResolveOutcome;

export type ReformTaxErrorCode = 'REFORM_INPUT_INVALID' | 'REFORM_RULE_EFFECT_INVALID' | 'REFORM_RULE_SOURCE_NOT_OFFICIAL';

const ERROR_MESSAGES: Readonly<Record<ReformTaxErrorCode, string>> = {
  REFORM_INPUT_INVALID: 'Dados inválidos para o cálculo do IBS, da CBS ou do IS: confira datas, valores em centavos e itens.',
  REFORM_RULE_EFFECT_INVALID: 'A regra traz um efeito desconhecido: corrija a regra (efeitos aceitos: destaque sem recolhimento, provisória por MP, tributo extinto, apurado na guia única e grupo não informado).',
  REFORM_RULE_SOURCE_NOT_OFFICIAL: 'A regra do IBS, da CBS ou do IS cita uma fonte fora dos domínios oficiais: cadastre o ato oficial.',
};

export class ReformTaxError extends Error {
  readonly statusCode: 400 | 422;

  constructor(readonly code: ReformTaxErrorCode, readonly detail?: string) {
    super(detail ? `${code}: ${ERROR_MESSAGES[code]} ${detail}` : `${code}: ${ERROR_MESSAGES[code]}`);
    this.name = 'ReformTaxError';
    this.statusCode = code === 'REFORM_INPUT_INVALID' ? 400 : 422;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Fonte e efeito da regra
 * ---------------------------------------------------------------------------------------------- */

/** URL https de um domínio da lista oficial (comparação exata do host). */
export function isOfficialSourceUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.startsWith('https://')) return false;
  try {
    return (OFFICIAL_SOURCE_HOSTS as readonly string[]).includes(new URL(url).host);
  } catch {
    return false;
  }
}

/**
 * Regra do catálogo nacional de CBS/IBS/IS: exige URL oficial (lista da K1) — inclusive a `pendente_fonte`, que cita a
 * lei que exige o ato que falta. Regra da empresa (`configurada_empresa`) pode vir sem URL, mas URL informada tem de ser
 * oficial. Lança `REFORM_RULE_SOURCE_NOT_OFFICIAL`.
 */
export function assertOfficialReformSource(rule: Pick<TaxRule, 'id' | 'version' | 'source'>): void {
  const url = rule.source.url;
  if (url === '' && rule.source.status === 'configurada_empresa') return;
  if (!isOfficialSourceUrl(url)) {
    let host = '(sem URL)';
    try {
      if (url) host = new URL(url).host;
    } catch {
      host = '(URL inválida)';
    }
    throw new ReformTaxError('REFORM_RULE_SOURCE_NOT_OFFICIAL', `Regra ${rule.id}@v${rule.version}: ${host}.`);
  }
}

export interface ReformRuleEffect {
  informative: boolean;
  provisional: boolean;
}

/** Efeito da linha pela etiqueta da regra; etiqueta `efeito:*` desconhecida → `REFORM_RULE_EFFECT_INVALID`. */
export function ruleEffect(rule: Pick<TaxRule, 'id' | 'version' | 'scenarios'>): ReformRuleEffect {
  for (const tag of rule.scenarios) {
    if (tag.startsWith(EFFECT_PREFIX) && !KNOWN_EFFECTS.has(tag)) {
      throw new ReformTaxError('REFORM_RULE_EFFECT_INVALID', `Regra ${rule.id}@v${rule.version}: ${tag.slice(0, 64)}.`);
    }
  }
  return { informative: rule.scenarios.includes(RULE_EFFECT_TAGS.informative), provisional: rule.scenarios.includes(RULE_EFFECT_TAGS.provisional) };
}

/**
 * R27: a regra da guia única é do Simples que paga CBS e IBS dentro do DAS. Quem optou por pagar por fora (`simples_hibrido`) tem o
 * mesmo regime tributário e casaria com ela: para essa empresa a regra não serve. Em produto e serviço, `reform-extension.ts` usa então a regra geral;
 * em transporte e em contas de água, luz, gás e telecomunicação o cálculo recusa.
 */
export function outcomeForRegime(outcome: ResolveOutcome, ibsCbsRegime: string): ResolveOutcome {
  if (!outcome.ok || ibsCbsRegime !== 'simples_hibrido' || !outcome.rule.scenarios.includes(RULE_EFFECT_TAGS.singleGuide)) return outcome;
  return { ok: false, code: 'TAX_RULE_NOT_FOUND', taxKind: outcome.rule.taxKind, ruleIds: [`${outcome.rule.id}@v${outcome.rule.version}`],
    missing: 'a empresa é do Simples e optou por pagar CBS e IBS por fora da guia única, e o DZ23 ainda não faz essa conta nesta nota. Nada foi calculado. Fale com o contador.' };
}

/**
 * R27: CBS e IBS cobrados de quem a lei diz que é imune. Exportação (LC 214, arts. 8º e 79) e fornecedor imune (art. 9º) saem com a
 * classificação própria, sem valor. O sistema não troca a classificação sozinho: recusa e diz qual usar.
 */
export function refuseImmuneCharge(query: { itemId: string; chargedCents: number; regime: TaxRegime; ufDestination: string; service: boolean }, log: CalculationLog): void {
  if (query.chargedCents === 0) return;
  const refuse = (text: string) => log.gap('TAX_CALCULATION_UNSUPPORTED', query.itemId, 'cbs', `${itemLabel(query.itemId)}: ${text}`);
  if (query.ufDestination === 'EX') {
    refuse('venda para o exterior é imune de CBS e IBS (LC 214, arts. 8º e 79), mas a classificação escolhida cobra. Nada foi calculado. Na regra de operação, use a classificação de exportação (410004).'
      + (query.service ? ' Serviço consumido no Brasil por cliente do exterior não é exportação (art. 80), e o DZ23 ainda não faz essa conta: fale com o contador.' : ''));
  }
  if (query.regime === 'imune_isenta') {
    refuse('a empresa está cadastrada como imune ou isenta, mas a classificação escolhida cobra CBS e IBS. Nada foi calculado. Entidade imune usa a classificação dela: 410005 (poder público), '
      + '410006 (religiosa) ou 410007 (partido, sindicato, educação e assistência social), conforme o art. 9º da LC 214. Se esta venda é tributada, fale com o contador.');
  }
}

/* ------------------------------------------------------------------------------------------------
 * Apoio comum (também usado pelo IS)
 * ---------------------------------------------------------------------------------------------- */

const invalid = (detail: string) => new ReformTaxError('REFORM_INPUT_INVALID', detail);
const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const UF = /^[A-Z]{2}$/u;

export const ruleRef = (rule: Pick<TaxRule, 'id' | 'version'>) => `${rule.id}@v${rule.version}`;
export const itemLabel = (itemId: string | null) => (itemId === null ? 'Nota' : `Item ${itemId}`);

export function cents(value: unknown, field: string): number {
  try {
    const parsed = assertSafeCents(value as number, field);
    if (parsed < 0) throw invalid(`${field} negativo.`);
    return parsed;
  } catch (error) {
    if (error instanceof ReformTaxError) throw error;
    throw invalid(`${field} precisa ser centavos inteiros.`);
  }
}

/** Confere o contexto comum e devolve a data em que as regras são consultadas. */
export function rulesDateOf(context: Pick<ReformContext, 'documentType' | 'purpose' | 'factDate' | 'originalFactDate' | 'knownAt' | 'regime' | 'ufOrigin' | 'ufDestination'>): string | ReformFailure {
  if (!context || typeof context !== 'object') throw invalid('Contexto ausente.');
  if (!(TAX_DOCUMENT_TYPES as readonly string[]).includes(context.documentType)) throw invalid('Modelo de documento desconhecido.');
  if (!(REFORM_PURPOSES as readonly string[]).includes(context.purpose)) throw invalid('Finalidade desconhecida.');
  if (!isCalendarDate(context.factDate)) throw invalid('Data do fato gerador inválida (AAAA-MM-DD).');
  if (!(context.knownAt instanceof Date) || Number.isNaN(context.knownAt.getTime())) throw invalid('Instante de conhecimento inválido.');
  if (!(TAX_REGIMES as readonly string[]).includes(context.regime)) throw invalid('Regime tributário desconhecido.');
  if (!UF.test(context.ufOrigin) || context.ufOrigin === 'EX') throw invalid('UF de origem inválida.');
  if (!UF.test(context.ufDestination)) throw invalid('UF de destino inválida (UF ou EX).');
  const original = context.originalFactDate ?? null;
  if (original !== null && !isCalendarDate(original)) throw invalid('Data do fato da nota original inválida (AAAA-MM-DD).');
  if (context.purpose === 'ajuste') {
    return failure([{ itemId: null, taxKind: null, code: 'REFORM_PURPOSE_NOT_SUPPORTED',
      missing: 'Nota de ajuste: o cálculo automático do IBS, da CBS e do IS não cobre esta finalidade. O contador informa os valores.' }]);
  }
  if (context.purpose === 'devolucao' || context.purpose === 'complementar') {
    if (original === null) {
      return failure([{ itemId: null, taxKind: null, code: 'REFORM_ORIGINAL_FACT_DATE_REQUIRED',
        missing: 'Devolução ou nota complementar: informe a data do fato gerador da nota original — o IBS, a CBS e o IS seguem as regras dela.' }]);
    }
    return original;
  }
  return context.factDate;
}

/** Linhas da tabela oficial: código, vigência e atributos. */
function assertReference(entry: unknown, field: string): ReferenceEntry {
  const value = entry as ReferenceEntry | null;
  if (!value || typeof value !== 'object' || typeof value.code !== 'string' || !isCalendarDate(value.validFrom)
    || (value.validTo !== null && !isCalendarDate(value.validTo)) || !value.attributes || typeof value.attributes !== 'object') {
    throw invalid(`${field}: linha da tabela oficial incompleta (código, vigência e atributos).`);
  }
  return value;
}

export function baseOf(item: { valueCents: number; freightCents: number; insuranceCents: number; otherCents: number; discountCents: number;
  excludedTaxesCents: Partial<Record<BaseExcludedTaxKind, number>> }, label: string, extra = 0): number {
  const positive = BigInt(cents(item.valueCents, `${label}.valueCents`)) + BigInt(cents(item.freightCents, `${label}.freightCents`))
    + BigInt(cents(item.insuranceCents, `${label}.insuranceCents`)) + BigInt(cents(item.otherCents, `${label}.otherCents`)) + BigInt(extra);
  let negative = BigInt(cents(item.discountCents, `${label}.discountCents`));
  const excluded = item.excludedTaxesCents;
  if (!excluded || typeof excluded !== 'object' || Array.isArray(excluded)) throw invalid(`${label}.excludedTaxesCents precisa ser objeto.`);
  for (const key of Object.keys(excluded)) {
    if (!(IBS_CBS_BASE_EXCLUDED_TAX_KINDS as readonly string[]).includes(key)) throw invalid(`${label}.excludedTaxesCents: ${key.slice(0, 20)} não sai da base.`);
    negative += BigInt(cents(excluded[key as BaseExcludedTaxKind], `${label}.excludedTaxesCents.${key}`));
  }
  const base = positive - negative;
  if (base < 0n) throw invalid(`${label}: descontos e tributos excluídos maiores que o valor do item (base negativa).`);
  return cents(Number(base), `${label}.base`);
}

export function failure(gaps: ReformGap[]): ReformFailure {
  const pending = gaps.find((gap) => gap.code === 'TAX_RULE_PENDING_OFFICIAL_SOURCE');
  const first = pending ?? gaps[0]!;
  return {
    ok: false,
    code: first.code,
    statusCode: 422,
    message: `Não foi possível calcular a Reforma Tributária: ${gaps.length} pendência(s). ${gaps.slice(0, 3).map((gap) => gap.missing).join(' ')}`.trim(),
    gaps,
  };
}

export function gapOf(outcome: Extract<ResolveOutcome, { ok: false }>, itemId: string): ReformGap {
  const gap: ReformGap = { itemId, taxKind: outcome.taxKind, code: outcome.code, missing: `${itemLabel(itemId)}: ${outcome.missing}` };
  return outcome.ruleIds && outcome.ruleIds.length > 0 ? { ...gap, ruleIds: outcome.ruleIds } : gap;
}

/** Fonte oficial e efeito conferidos; problema vira lacuna (nunca cálculo com fonte duvidosa). */
export function checkedRule(rule: TaxRule, itemId: string, gaps: ReformGap[]): { rule: TaxRule; effect: ReformRuleEffect } | null {
  try {
    assertOfficialReformSource(rule);
  } catch (error) {
    if (!(error instanceof ReformTaxError)) throw error;
    gaps.push({ itemId, taxKind: rule.taxKind, code: 'REFORM_RULE_SOURCE_NOT_OFFICIAL', ruleIds: [ruleRef(rule)],
      missing: `${itemLabel(itemId)}: ${error.message}` });
    return null;
  }
  return { rule, effect: ruleEffect(rule) };
}

export const citation = (rule: TaxRule) => `${rule.source.act}${rule.source.article ? `, ${rule.source.article}` : ''}`;

/* ------------------------------------------------------------------------------------------------
 * Classificação (CST + cClassTrib)
 * ---------------------------------------------------------------------------------------------- */

const attribute = (attributes: FiscalAttributes, key: string) => attributes[key];
const flagOn = (attributes: FiscalAttributes, key: string) => attribute(attributes, key) === 1 || attribute(attributes, key) === true;

function validOn(entry: ReferenceEntry, date: string): boolean {
  return entry.validFrom <= date && (entry.validTo === null || date < entry.validTo);
}

function reductionPpm(attributes: FiscalAttributes, key: 'p_red_ibs' | 'p_red_cbs'): number | null {
  const raw = attribute(attributes, key);
  if (raw === undefined || raw === null) return 0;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  try {
    const ppm = percentToPpm(String(raw).trim());
    return ppm <= PPM ? ppm : null;
  } catch {
    return null;
  }
}

export type IbsCbsClassification =
  | { kind: 'taxed'; cst: string; cclasstrib: string; reductionIbsPpm: number; reductionCbsPpm: number }
  | { kind: 'sem_destaque'; cst: string; cclasstrib: string; description: string };

/** Indicador da cClassTrib que diz se o código vale no modelo (`ind_nfe`, `ind_cte`, `ind_cte_os`…) e o nome do modelo. */
export interface CclasstribDocumentIndicator {
  key: string;
  label: string;
}

function classify(item: IbsCbsItemInput, context: ReformContext, date: string, gaps: ReformGap[]): IbsCbsClassification | null {
  return classifyIbsCbsItem(item, { key: DOCUMENT_INDICATOR[context.documentType], label: DOCUMENT_LABEL[context.documentType] }, date, gaps);
}

/**
 * CST e cClassTrib oficiais do item conferidos para o modelo pelo indicador da tabela oficial (IT 2025.002). Exportada
 * para os modelos fora do motor da NF-e/NFS-e (CT-e da M2: `ind_cte`/`ind_cte_os`, NT CT-e 2025.001 regra 004-a), sem
 * duplicar a regra. Problema vira lacuna em `gaps` e devolve `null`.
 */
export function classifyIbsCbsItem(item: Pick<IbsCbsItemInput, 'itemId' | 'classification'>, indicatorOf: CclasstribDocumentIndicator, date: string,
  gaps: ReformGap[]): IbsCbsClassification | null {
  const label = itemLabel(item.itemId);
  if (item.classification === null || item.classification === undefined) {
    gaps.push({ itemId: item.itemId, taxKind: null, code: 'REFORM_CLASSIFICATION_REQUIRED',
      missing: `${label}: informe o CST e a cClassTrib do IBS/CBS (tabela oficial) no cadastro do produto ou na regra de operação.` });
    return null;
  }
  const cst = assertReference(item.classification.cst, `${label}.cst`);
  const cclass = assertReference(item.classification.cclasstrib, `${label}.cclasstrib`);
  const bad = (code: ReformGapCode, missing: string) => {
    gaps.push({ itemId: item.itemId, taxKind: null, code, missing: `${label}: ${missing}` });
    return null;
  };
  if (!/^[0-9]{3}$/u.test(cst.code) || !/^[0-9]{6}$/u.test(cclass.code)) return bad('REFORM_CLASSIFICATION_INVALID', 'CST (3 dígitos) ou cClassTrib (6 dígitos) em formato inválido.');
  const parent = cclass.parentCode ?? cclass.code.slice(0, 3);
  if (parent !== cst.code || cclass.code.slice(0, 3) !== cst.code) {
    return bad('REFORM_CLASSIFICATION_INVALID', `a cClassTrib ${cclass.code} pertence ao CST ${parent}, não ao CST ${cst.code}.`);
  }
  if (!validOn(cclass, date) || !validOn(cst, date)) {
    return bad('REFORM_CLASSIFICATION_INVALID', `a cClassTrib ${cclass.code} ou o CST ${cst.code} não vale na data ${date} (confira a vigência na tabela oficial).`);
  }
  const indicator = indicatorOf.key;
  if (!flagOn(cclass.attributes, indicator)) {
    gaps.push({ itemId: item.itemId, taxKind: null, code: 'REFORM_CCLASSTRIB_NOT_ALLOWED',
      missing: `${label}: a cClassTrib ${cclass.code} não é aceita na ${indicatorOf.label} (indicador ${indicator} da tabela oficial). Use a cClassTrib do modelo.` });
    return null;
  }
  const blocked = Object.keys(UNSUPPORTED_CCLASSTRIB_FLAGS).filter((key) => flagOn(cclass.attributes, key));
  const treatment = CST_TREATMENT[cst.code];
  const cstBlocked = ['grupo_diferimento', 'grupo_mono', 'grupo_transf_credito', 'grupo_cred_pres_zfm', 'grupo_ajuste_compet', 'redutor_bc', 'suspensao']
    .filter((key) => flagOn(cst.attributes, key));
  if (treatment === undefined || blocked.length > 0 || cstBlocked.length > 0) {
    const reasons = [...blocked.map((key) => UNSUPPORTED_CCLASSTRIB_FLAGS[key]!), ...cstBlocked];
    gaps.push({ itemId: item.itemId, taxKind: null, code: 'REFORM_CST_NOT_SUPPORTED',
      missing: `${label}: o CST ${cst.code}${cst.description ? ` (${cst.description})` : ''} com a cClassTrib ${cclass.code}`
        + `${reasons.length > 0 ? ` exige ${reasons.join(', ')}` : ''} e ainda não é calculado automaticamente pelo DZ23. O contador informa o cálculo.` });
    return null;
  }
  const grupoIbsCbs = flagOn(cst.attributes, 'grupo_ibscbs');
  const grupoReducao = flagOn(cst.attributes, 'grupo_reducao');
  if (treatment === 'sem_destaque') {
    if (grupoIbsCbs) return bad('REFORM_CLASSIFICATION_INVALID', `o CST ${cst.code} da tabela oficial exige o grupo do IBS/CBS; confira a tabela carregada.`);
    return { kind: 'sem_destaque', cst: cst.code, cclasstrib: cclass.code, description: cst.description ?? '' };
  }
  if (!grupoIbsCbs || grupoReducao !== (treatment === 'reduzida')) {
    return bad('REFORM_CLASSIFICATION_INVALID', `os indicadores do CST ${cst.code} na tabela oficial não batem com o tratamento esperado; confira a tabela carregada.`);
  }
  const reductionIbsPpm = reductionPpm(cclass.attributes, 'p_red_ibs');
  const reductionCbsPpm = reductionPpm(cclass.attributes, 'p_red_cbs');
  if (reductionIbsPpm === null || reductionCbsPpm === null) return bad('REFORM_CLASSIFICATION_INVALID', `percentual de redução da cClassTrib ${cclass.code} inválido.`);
  if (treatment === 'integral' && (reductionIbsPpm !== 0 || reductionCbsPpm !== 0)) {
    return bad('REFORM_CLASSIFICATION_INVALID', `a cClassTrib ${cclass.code} traz redução, mas o CST ${cst.code} não admite redução de alíquota.`);
  }
  return { kind: 'taxed', cst: cst.code, cclasstrib: cclass.code, reductionIbsPpm, reductionCbsPpm };
}

/* ------------------------------------------------------------------------------------------------
 * Cálculo
 * ---------------------------------------------------------------------------------------------- */

/** pAliqEfet = alíquota × (1 − redução), em ppm inteiro (= 4 casas do percentual), NBR 5891 (NT 2025.002, UB28-10). */
export function effectiveRatePpm(ratePpm: number, reductionPpm: number): number {
  return Number(divideRoundHalfEven(BigInt(ratePpm) * BigInt(PPM - reductionPpm), BigInt(PPM)));
}

function queryMatch(context: ReformContext, item: { ncm: string | null; nbs: string | null; cfop?: string | null }, cclasstrib: string | null): TaxRuleMatch {
  const match: TaxRuleMatch = { regime: context.regime, documentType: context.documentType, ufOrigin: context.ufOrigin, ufDestination: context.ufDestination };
  if (item.ncm) match.ncmPrefix = item.ncm;
  if (item.nbs) match.nbs = item.nbs;
  if (item.cfop) match.cfop = item.cfop;
  if (cclasstrib) match.cclasstrib = cclasstrib;
  if (context.operationId) match.operationId = context.operationId;
  return match;
}

function jurisdictionOf(kind: IbsCbsTaxKind, context: ReformContext): TaxRuleQuery['jurisdiction'] {
  const place = context.operationPlace;
  if (place === null || kind === 'cbs') return undefined;
  return kind === 'ibs_mun' && place.cityIbge ? { uf: place.uf, cityIbge: place.cityIbge } : { uf: place.uf };
}

/**
 * As consultas que o cálculo faz para um item (uma por tributo), na ordem CBS, IBS estadual, IBS municipal. Exportada
 * para quem tem resolvedor assíncrono buscar as regras antes e entregar um resolvedor síncrono (adaptador da C3).
 */
export function ibsCbsRuleQueries(context: ReformContext, item: Pick<IbsCbsItemInput, 'ncm' | 'nbs' | 'cfop' | 'classification'>,
  rulesDate: string): Array<{ kind: IbsCbsTaxKind; query: TaxRuleQuery }> {
  const match = queryMatch(context, item, item.classification?.cclasstrib?.code ?? null);
  return IBS_CBS_TAX_KINDS.map((kind) => {
    const query: TaxRuleQuery = { taxKind: kind, factDate: rulesDate, knownAt: context.knownAt, match: { ...match } };
    const jurisdiction = jurisdictionOf(kind, context);
    if (jurisdiction) query.jurisdiction = jurisdiction;
    return { kind, query };
  });
}

function assertItem(item: IbsCbsItemInput, seen: Set<string>): void {
  if (!item || typeof item !== 'object') throw invalid('Item ausente.');
  if (typeof item.itemId !== 'string' || !ITEM_ID.test(item.itemId)) throw invalid('itemId inválido.');
  if (seen.has(item.itemId)) throw invalid(`itemId repetido (${item.itemId}).`);
  seen.add(item.itemId);
  if (item.ncm !== null && (typeof item.ncm !== 'string' || !/^[0-9]{8}$/u.test(item.ncm))) throw invalid(`${itemLabel(item.itemId)}: NCM com 8 dígitos.`);
  if (item.nbs !== null && (typeof item.nbs !== 'string' || !/^[0-9]{9}$/u.test(item.nbs))) throw invalid(`${itemLabel(item.itemId)}: NBS com 9 dígitos.`);
}

function assertPlace(context: ReformContext): void {
  const place = context.operationPlace;
  if (place === undefined) throw invalid('Informe o local da operação (LC 214, art. 11) ou null para o exterior.');
  if (place !== null && (!place || !UF.test(place.uf) || place.uf === 'EX' || (place.cityIbge !== null && !/^[0-9]{7}$/u.test(place.cityIbge)))) {
    throw invalid('Local da operação inválido (UF e município IBGE de 7 dígitos).');
  }
}

/**
 * IBS e CBS dos itens. Devolve o resultado ou TODAS as lacunas (nunca um valor parcial). Lança `ReformTaxError`
 * (`REFORM_INPUT_INVALID`) para insumo malformado e (`REFORM_RULE_EFFECT_INVALID`) para regra com efeito desconhecido.
 */
export function calculateIbsCbs(context: ReformContext, items: readonly IbsCbsItemInput[], resolve: ReformRuleResolve): IbsCbsOutcome {
  const date = rulesDateOf(context);
  assertPlace(context);
  if (!Array.isArray(items) || items.length === 0) throw invalid('Informe ao menos um item.');
  if (typeof resolve !== 'function') throw invalid('Resolvedor de regras ausente.');
  const seen = new Set<string>();
  for (const item of items) assertItem(item, seen);
  if (typeof date !== 'string') return date;

  const gaps: ReformGap[] = [];
  const used = new Map<string, { id: string; version: number }>();
  const results: IbsCbsItemResult[] = [];
  let reformEffect = false;

  for (const item of items) {
    const label = itemLabel(item.itemId);
    const baseCents = baseOf(item, label, cents(item.selectiveTaxCents, `${label}.selectiveTaxCents`));
    const notes: string[] = [];
    const itemGaps: ReformGap[] = [];

    // 1) As regras da data (vigência + conhecimento). Regra oficial sem alíquota = não se aplica (nota com a fonte).
    const resolved: Array<{ kind: IbsCbsTaxKind; rule: TaxRule; effect: ReformRuleEffect }> = [];
    const failed: ReformGap[] = [];
    for (const { kind, query } of ibsCbsRuleQueries(context, item, date)) {
      const outcome = resolve(query);
      if (!outcome.ok) {
        failed.push(gapOf(outcome, item.itemId));
        continue;
      }
      const checked = checkedRule(outcome.rule, item.itemId, failed);
      if (!checked) continue;
      resolved.push({ kind, ...checked });
      reformEffect ||= usesReformEngine(checked.rule);
    }
    const withRate = resolved.filter((entry) => entry.rule.ratePpm !== null);
    for (const entry of resolved.filter((candidate) => candidate.rule.ratePpm === null)) {
      used.set(ruleRef(entry.rule), { id: entry.rule.id, version: entry.rule.version });
      notes.push(`${taxKindLabel(entry.kind)} não se aplica (${citation(entry.rule)}).`);
    }
    if (failed.length === 0 && withRate.length === 0) {
      results.push({ itemId: item.itemId, cstIbsCbs: null, cclasstrib: null, baseCents, lines: [], notes });
      continue;
    }

    // 2) CST e cClassTrib oficiais.
    const classification = classify(item, context, date, itemGaps);
    if (classification?.kind === 'sem_destaque') {
      notes.push(`CST ${classification.cst}${classification.description ? ` (${classification.description})` : ''}: sem destaque de IBS e CBS.`);
      results.push({ itemId: item.itemId, cstIbsCbs: classification.cst, cclasstrib: classification.cclasstrib, baseCents, lines: [], notes });
      continue;
    }
    itemGaps.push(...failed);
    if (classification === null || itemGaps.length > 0) {
      gaps.push(...itemGaps);
      continue;
    }

    // 3) Linhas: base × alíquota efetiva, item a item.
    const lines: ReformTaxLine[] = [];
    for (const entry of withRate) {
      const nominal = entry.rule.ratePpm!;
      const reduction = entry.kind === 'cbs' ? classification.reductionCbsPpm : classification.reductionIbsPpm;
      const rate = effectiveRatePpm(nominal, reduction);
      used.set(ruleRef(entry.rule), { id: entry.rule.id, version: entry.rule.version });
      lines.push({
        taxKind: entry.kind, cst: classification.cst, cclasstrib: classification.cclasstrib, baseCents, ratePpm: rate, nominalRatePpm: nominal,
        rateReductionPpm: reduction, amountCents: taxOf(baseCents, rate), ruleId: entry.rule.id, ruleVersion: entry.rule.version,
        informative: entry.effect.informative, withheld: false, provisional: entry.effect.provisional,
        source: { act: entry.rule.source.act, article: entry.rule.source.article },
      });
      if (entry.effect.provisional) notes.push(`${taxKindLabel(entry.kind)}: regra provisória (${citation(entry.rule)}).`);
    }
    if (lines.some((line) => line.informative)) {
      notes.push('Destaque informativo: o recolhimento é dispensado para quem cumpre as obrigações acessórias (regra do período).');
    }
    results.push({ itemId: item.itemId, cstIbsCbs: classification.cst, cclasstrib: classification.cclasstrib, baseCents, lines, notes });
  }

  if (gaps.length > 0) return failure(gaps);
  return { ok: true, result: { items: results, totals: totalsOf(results), rules: sortedRefs(used), reformEffect, rulesFactDate: date } };
}

export function sortedRefs(used: Map<string, { id: string; version: number }>): Array<{ id: string; version: number }> {
  return [...used.values()].sort((a, b) => (a.id === b.id ? a.version - b.version : a.id < b.id ? -1 : 1));
}

function totalsOf(items: readonly IbsCbsItemResult[]): IbsCbsResult['totals'] {
  const sum = { cbs: { baseCents: 0n, amountCents: 0n }, ibs_uf: { baseCents: 0n, amountCents: 0n }, ibs_mun: { baseCents: 0n, amountCents: 0n } };
  let informative = 0n;
  let charged = 0n;
  for (const item of items) {
    for (const line of item.lines) {
      const bucket = sum[line.taxKind as IbsCbsTaxKind];
      bucket.baseCents += BigInt(line.baseCents);
      bucket.amountCents += BigInt(line.amountCents);
      if (line.informative) informative += BigInt(line.amountCents);
      else charged += BigInt(line.amountCents);
    }
  }
  const toNumber = (value: bigint, field: string) => cents(Number(value), field);
  const pack = (kind: IbsCbsTaxKind) => ({ baseCents: toNumber(sum[kind].baseCents, `${kind}.base`), amountCents: toNumber(sum[kind].amountCents, kind) });
  const cbs = pack('cbs');
  const ibsUf = pack('ibs_uf');
  const ibsMun = pack('ibs_mun');
  return { cbs, ibs_uf: ibsUf, ibs_mun: ibsMun, ibsCents: toNumber(BigInt(ibsUf.amountCents) + BigInt(ibsMun.amountCents), 'ibs'),
    informativeCents: toNumber(informative, 'informative'), chargedCents: toNumber(charged, 'charged') };
}
