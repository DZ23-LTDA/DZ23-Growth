/**
 * F4-C1 (ADR-0004 §2.1–§2.3): regras puras das regras tributárias — validação do conteúdo, visibilidade
 * bi-temporal, aplicabilidade ao item, escopo e vetor de especificidade. Sem banco e sem relógio.
 */

import { assertMvaPpm, assertRatePpm, FiscalMathError } from '../../../../shared/src/fiscal-math.js';
import { UFS } from '../../../../shared/src/state-registration.js';
import {
  CATALOG_SCOPE_KINDS,
  ENDED_TAX_TAG,
  RECIPIENT_ICMS_TAXPAYER,
  TAX_DOCUMENT_TYPES,
  TAX_KINDS,
  TAX_REGIMES,
  TAX_RULE_MATCH_KEYS,
  TAX_RULE_SOURCE_STATUSES,
  TaxRuleError,
} from './tax-rule.types.js';

import type { TaxKind, TaxRule, TaxRuleMatch, TaxRuleScope, TaxRuleSource } from './tax-rule.types.js';

/* ------------------------------------------------------------------------------------------------
 * Datas e instantes (sem relógio e sem `new Date(`)
 * ---------------------------------------------------------------------------------------------- */

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** Data de calendário `AAAA-MM-DD` que existe (ano bissexto conferido). */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const last = month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1]!;
  return day <= last;
}

const INSTANT_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/u;

/**
 * Chave comparável de um instante em UTC com 6 casas de fração (`AAAA-MM-DDTHH:MM:SS.ffffffZ`). O banco guarda
 * microssegundo; o `Date` do JS, milissegundo: com a mesma forma, a ordem do texto é a ordem do tempo.
 */
export function instantKey(value: Date | string): string {
  const text = value instanceof Date ? (Number.isNaN(value.getTime()) ? '' : value.toISOString()) : value;
  const match = typeof text === 'string' ? INSTANT_PATTERN.exec(text) : null;
  if (!match) throw new TaxRuleError('TAX_KNOWN_AT_INVALID');
  return `${match[1]}.${(match[2] ?? '').padEnd(6, '0')}Z`;
}

/** A regra vale na data do fato (vigência) E era a versão conhecida no instante `knownAt` (conhecimento). */
export function isVisibleAt(rule: Pick<TaxRule, 'validFrom' | 'validTo' | 'recordedAt' | 'supersededAt'>, factDate: string, knownAt: Date | string): boolean {
  // FIX-O2: a vigência compara texto AAAA-MM-DD; data torta nunca vira "vale"/"não vale" calado.
  if (!isCalendarDate(factDate)) throw new TaxRuleError('TAX_FACT_DATE_INVALID');
  const known = instantKey(knownAt);
  const validNow = rule.validFrom <= factDate && (rule.validTo === null || factDate < rule.validTo);
  const knownNow = instantKey(rule.recordedAt) <= known && (rule.supersededAt === null || known < instantKey(rule.supersededAt));
  return validNow && knownNow;
}

/* ------------------------------------------------------------------------------------------------
 * Critérios (match)
 * ---------------------------------------------------------------------------------------------- */

const UF_SET: ReadonlySet<string> = new Set<string>(UFS);
const isUf = (value: unknown): value is string => typeof value === 'string' && UF_SET.has(value);
const isUfOrExterior = (value: unknown): value is string => value === 'EX' || isUf(value);

const MATCH_RULES: Readonly<Record<keyof TaxRuleMatch, (value: unknown) => boolean>> = {
  ncmPrefix: (value) => typeof value === 'string' && /^[0-9]{2,8}$/u.test(value),
  cest: (value) => typeof value === 'string' && /^[0-9]{7}$/u.test(value),
  nbs: (value) => typeof value === 'string' && /^[0-9]{9}$/u.test(value),
  lc116: (value) => typeof value === 'string' && /^[0-9]{4}$/u.test(value),
  cclasstrib: (value) => typeof value === 'string' && /^[0-9]{6}$/u.test(value),
  cfop: (value) => typeof value === 'string' && /^[123567][0-9]{3}$/u.test(value),
  operationId: (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value),
  regime: (value) => typeof value === 'string' && (TAX_REGIMES as readonly string[]).includes(value),
  ufOrigin: isUfOrExterior,
  ufDestination: isUfOrExterior,
  recipientIcmsTaxpayer: (value) => typeof value === 'string' && (RECIPIENT_ICMS_TAXPAYER as readonly string[]).includes(value),
  finalConsumer: (value) => typeof value === 'boolean',
  documentType: (value) => typeof value === 'string' && (TAX_DOCUMENT_TYPES as readonly string[]).includes(value),
};

/**
 * Critérios válidos, só com as chaves conhecidas e na ordem fixa (`undefined` some). Lança `TAX_RULE_INVALID` (regra)
 * ou `TAX_RULE_QUERY_INVALID` (consulta) com o critério errado.
 */
export function normalizeMatch(raw: unknown, code: 'TAX_RULE_INVALID' | 'TAX_RULE_QUERY_INVALID' = 'TAX_RULE_INVALID'): TaxRuleMatch {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new TaxRuleError(code, 'Os critérios (match) precisam ser um objeto.');
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(TAX_RULE_MATCH_KEYS as readonly string[]).includes(key)) throw new TaxRuleError(code, `Critério desconhecido: ${key.slice(0, 40)}.`);
  }
  const out: Record<string, unknown> = {};
  for (const key of TAX_RULE_MATCH_KEYS) {
    const value = record[key];
    if (value === undefined) continue;
    if (!MATCH_RULES[key](value)) throw new TaxRuleError(code, `Critério ${key} em formato inválido.`);
    out[key] = value;
  }
  return out as TaxRuleMatch;
}

/** Texto canônico dos critérios (chaves em ordem alfabética): duas regras com o mesmo texto disputam o mesmo item. */
export function canonicalMatchKey(match: TaxRuleMatch): string {
  const entries = Object.entries(match).filter(([, value]) => value !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(Object.fromEntries(entries));
}

/** Todos os critérios da regra batem com o item (critério ausente na regra = qualquer valor; ausente no item = não bate). */
export function matchApplies(rule: TaxRuleMatch, item: TaxRuleMatch): boolean {
  for (const key of TAX_RULE_MATCH_KEYS) {
    const expected = rule[key];
    if (expected === undefined) continue;
    const actual = item[key];
    if (actual === undefined) return false;
    if (key === 'ncmPrefix') {
      if (typeof actual !== 'string' || !actual.startsWith(expected as string)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

/**
 * Vetor de especificidade (ADR-0004 §2.3, ordem fixa): cClassTrib exato; regra de operação; CFOP; comprimento do
 * prefixo de NCM (0 a 8); CEST; NBS; item da LC 116; UF de destino; UF de origem; contribuinte do ICMS; consumidor
 * final; regime; modelo.
 */
export function specificityVector(match: TaxRuleMatch): number[] {
  const has = (key: keyof TaxRuleMatch) => (match[key] === undefined ? 0 : 1);
  return [has('cclasstrib'), has('operationId'), has('cfop'), match.ncmPrefix?.length ?? 0, has('cest'), has('nbs'), has('lc116'),
    has('ufDestination'), has('ufOrigin'), has('recipientIcmsTaxpayer'), has('finalConsumer'), has('regime'), has('documentType')];
}

/** Estabelecimento (5) > empresa (4) > município (3) > UF (2) > nacional (1). */
export const SCOPE_RANK: Readonly<Record<TaxRuleScope['kind'], number>> = { estabelecimento: 5, empresa: 4, municipio: 3, uf: 2, nacional: 1 };

/** Compara (escopo, vetor): positivo se `a` é mais específica. */
export function compareSpecificity(a: Pick<TaxRule, 'scope' | 'match'>, b: Pick<TaxRule, 'scope' | 'match'>): number {
  const rank = SCOPE_RANK[a.scope.kind] - SCOPE_RANK[b.scope.kind];
  if (rank !== 0) return rank;
  const va = specificityVector(a.match);
  const vb = specificityVector(b.match);
  for (let index = 0; index < va.length; index += 1) {
    const diff = va[index]! - vb[index]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Chave do escopo (mesma forma da coluna gerada `scope_key` do banco). */
export function scopeKey(scope: TaxRuleScope): string {
  switch (scope.kind) {
    case 'nacional': return 'nacional:BR';
    case 'uf': return `uf:${scope.uf}`;
    case 'municipio': return `municipio:${scope.ibge}`;
    case 'empresa': return 'empresa:';
    case 'estabelecimento': return `estabelecimento:${scope.establishmentId}`;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Conteúdo da regra
 * ---------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SHA256 = /^[0-9a-f]{64}$/u;
const SCENARIO = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;
const invalid = (detail: string) => new TaxRuleError('TAX_RULE_INVALID', detail);
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= max;

export const isTaxKind = (value: unknown): value is TaxKind => typeof value === 'string' && (TAX_KINDS as readonly string[]).includes(value);

export function normalizeScope(raw: unknown): TaxRuleScope {
  const scope = raw as Partial<Record<string, unknown>> | null;
  if (!scope || typeof scope !== 'object') throw invalid('Escopo ausente.');
  switch (scope.kind) {
    case 'nacional': return { kind: 'nacional' };
    case 'uf':
      if (!isUf(scope.uf)) throw invalid('Escopo UF sem sigla válida.');
      return { kind: 'uf', uf: scope.uf };
    case 'municipio':
      if (typeof scope.ibge !== 'string' || !/^[0-9]{7}$/u.test(scope.ibge)) throw invalid('Escopo município sem código IBGE de 7 dígitos.');
      return { kind: 'municipio', ibge: scope.ibge };
    case 'empresa':
      if (!text(scope.companyId, 200)) throw invalid('Escopo empresa sem empresa.');
      return { kind: 'empresa', companyId: scope.companyId };
    case 'estabelecimento':
      if (typeof scope.establishmentId !== 'string' || !UUID.test(scope.establishmentId)) throw invalid('Escopo estabelecimento sem id válido.');
      return { kind: 'estabelecimento', establishmentId: scope.establishmentId.toLowerCase() };
    default:
      throw invalid('Escopo desconhecido.');
  }
}

function ppm(value: unknown, field: string, mva = false): number {
  try {
    return mva ? assertMvaPpm(value as number, field) : assertRatePpm(value as number, field);
  } catch (error) {
    if (error instanceof FiscalMathError) throw invalid(`${field} fora da escala (ppm inteiro).`);
    throw error;
  }
}

function normalizeSource(raw: unknown, catalog: boolean): TaxRuleSource {
  const source = raw as Partial<Record<string, unknown>> | null;
  if (!source || typeof source !== 'object') throw invalid('Fonte ausente.');
  const status = source.status;
  if (typeof status !== 'string' || !(TAX_RULE_SOURCE_STATUSES as readonly string[]).includes(status)) throw invalid('Estado da fonte desconhecido.');
  if (catalog && status === 'configurada_empresa') throw invalid('Catálogo nacional não aceita regra configurada pela empresa.');
  if (!text(source.act, 300)) throw invalid('Fonte sem ato (act).');
  const url = source.url ?? '';
  const sha = source.documentSha256 ?? '';
  if (typeof url !== 'string' || url.length > 1000 || (url !== '' && !/^https:\/\/[^\s]+$/u.test(url))) throw invalid('URL da fonte inválida (https).');
  if (typeof sha !== 'string' || (sha !== '' && !SHA256.test(sha))) throw invalid('SHA-256 da fonte inválido (64 hexadecimais minúsculos).');
  if (status === 'oficial' && (url === '' || sha === '')) throw invalid('Regra oficial exige ato, URL e SHA-256 do documento oficial.');
  const article = source.article ?? null;
  if (article !== null && !text(article, 300)) throw invalid('Artigo da fonte inválido.');
  const publishedOn = source.publishedOn ?? null;
  if (publishedOn !== null && !isCalendarDate(publishedOn)) throw invalid('publishedOn deve ser AAAA-MM-DD.');
  if (!isCalendarDate(source.capturedOn)) throw invalid('capturedOn deve ser AAAA-MM-DD.');
  const validatedBy = source.validatedBy ?? null;
  if (validatedBy !== null && !text(validatedBy, 200)) throw invalid('validatedBy inválido.');
  return { act: (source.act as string).trim(), url, article: article === null ? null : (article as string).trim(), publishedOn,
    capturedOn: source.capturedOn, documentSha256: sha, status: status as TaxRuleSource['status'], validatedBy };
}

export type TaxRuleContent = Omit<TaxRule, 'id' | 'version' | 'recordedAt' | 'supersededAt'>;

/**
 * Confere e normaliza o conteúdo de uma regra (o mesmo que os `CHECK` do banco conferem). `catalog` = catálogo
 * nacional (escopos nacional/UF/município, sem regra da empresa).
 */
export function normalizeRuleContent(raw: unknown, options: { catalog: boolean }): TaxRuleContent {
  const rule = raw as Partial<Record<string, unknown>> | null;
  if (!rule || typeof rule !== 'object') throw invalid('Regra ausente.');
  if (!isTaxKind(rule.taxKind)) throw invalid('Imposto (taxKind) desconhecido.');
  const scope = normalizeScope(rule.scope);
  const catalogScope = (CATALOG_SCOPE_KINDS as readonly string[]).includes(scope.kind);
  if (options.catalog !== catalogScope) {
    throw invalid(options.catalog ? 'Catálogo nacional só aceita escopo nacional, UF ou município.' : 'Regra da empresa só aceita escopo empresa ou estabelecimento.');
  }
  const match = normalizeMatch(rule.match);
  const ratePpm = rule.ratePpm === null || rule.ratePpm === undefined ? null : ppm(rule.ratePpm, 'ratePpm');
  const baseReductionPpm = rule.baseReductionPpm === undefined ? 0 : ppm(rule.baseReductionPpm, 'baseReductionPpm');
  const mvaPpm = rule.mvaPpm === null || rule.mvaPpm === undefined ? null : ppm(rule.mvaPpm, 'mvaPpm', true);
  const code = (field: string, pattern: RegExp) => {
    const value = rule[field] ?? null;
    if (value !== null && (typeof value !== 'string' || !pattern.test(value))) throw invalid(`${field} em formato inválido.`);
    return value as string | null;
  };
  const cst = code('cst', /^[0-9]{2}$/u);
  const csosn = code('csosn', /^[0-9]{3}$/u);
  const cstIbsCbs = code('cstIbsCbs', /^[0-9]{3}$/u);
  if (!isCalendarDate(rule.validFrom)) throw invalid('validFrom deve ser AAAA-MM-DD.');
  const validTo = rule.validTo ?? null;
  if (validTo !== null && (!isCalendarDate(validTo) || validTo <= rule.validFrom)) throw invalid('validTo deve ser AAAA-MM-DD depois de validFrom (exclusivo).');
  const source = normalizeSource(rule.source, options.catalog);
  if (source.status === 'pendente_fonte' && (ratePpm !== null || mvaPpm !== null)) {
    throw invalid('Regra pendente de fonte não traz alíquota nem MVA: sem ato publicado não há número.');
  }
  const scenarios = rule.scenarios ?? [];
  if (!Array.isArray(scenarios) || scenarios.length > 50 || scenarios.some((item) => typeof item !== 'string' || !SCENARIO.test(item))) {
    throw invalid('scenarios deve ser lista de ids de cenário (até 50).');
  }
  const notes = rule.notes ?? null;
  if (notes !== null && !text(notes, 1000)) throw invalid('notes inválido (até 1000 caracteres).');
  return { taxKind: rule.taxKind, scope, match, ratePpm, baseReductionPpm, mvaPpm, cst, csosn, cstIbsCbs, validFrom: rule.validFrom,
    validTo, source, scenarios: [...(scenarios as string[])], notes };
}

/** Regra do catálogo que diz que o tributo acabou. */
export const isEndedTaxRule = (rule: Pick<TaxRule, 'scope' | 'ratePpm' | 'scenarios'>): boolean =>
  rule.ratePpm === null && rule.scenarios.includes(ENDED_TAX_TAG) && (CATALOG_SCOPE_KINDS as readonly string[]).includes(rule.scope.kind);

/** A regra que extingue o tributo dentro da vigência do conteúdo, entre as regras correntes do catálogo (`null`: não há). */
export function endedTaxWithin(content: Pick<TaxRuleContent, 'taxKind' | 'validFrom' | 'validTo'>, catalog: readonly TaxRule[]): TaxRule | null {
  return catalog.find((rule) => rule.taxKind === content.taxKind && isEndedTaxRule(rule)
    && (content.validTo === null || rule.validFrom < content.validTo) && (rule.validTo === null || content.validFrom < rule.validTo)) ?? null;
}

/** Data de calendário como a pessoa lê (DD/MM/AAAA). */
export const brDate = (iso: string): string => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** Mesmo conteúdo (para o loader saber se precisa de versão nova). */
export function sameRuleContent(a: TaxRuleContent, b: TaxRuleContent): boolean {
  const pick = (rule: TaxRuleContent) => JSON.stringify([rule.taxKind, scopeKey(rule.scope), canonicalMatchKey(rule.match), rule.ratePpm,
    rule.baseReductionPpm, rule.mvaPpm, rule.cst, rule.csosn, rule.cstIbsCbs, rule.validFrom, rule.validTo, rule.source.status, rule.source.act,
    rule.source.url, rule.source.article, rule.source.publishedOn, rule.source.capturedOn, rule.source.documentSha256, rule.source.validatedBy,
    [...rule.scenarios], rule.notes ?? null]);
  return pick(a) === pick(b);
}
