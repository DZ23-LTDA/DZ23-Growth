/**
 * F4-C1 (ADR-0004 §2.1, §2.3 e §2.7): resolvedor das regras tributárias pelo par `(factDate, knownAt)`.
 *
 * 1. `knownAt` no futuro do relógio injetado → `TAX_KNOWN_AT_IN_FUTURE` (não se consulta o que ainda não se sabe).
 * 2. Candidatas = regras do imposto com vigência na data do fato E conhecidas em `knownAt` (o repositório filtra; o
 *    resolvedor confere de novo), do escopo que vale para a empresa, o estabelecimento e a jurisdição.
 * 3. Só valem as regras cujos critérios TODOS batem com o item. Vence o escopo mais específico e, no mesmo escopo, o
 *    maior vetor de especificidade. Empate → `TAX_RULE_AMBIGUOUS` (o motor nunca escolhe calado).
 * 4. Regra da empresa não traz de volta tributo que o catálogo diz extinto → `TAX_RULE_NOT_APPLICABLE`.
 *    CBS e IBS na base do ICMS: só respondem as regras com esse critério, e o ato publicado do estado vence a escolha da empresa. A orientação
 *    da Receita do estado, sem lei nem decreto, só perde para a exceção registrada pela empresa.
 * 5. A vencedora `pendente_fonte` → `TAX_RULE_PENDING_OFFICIAL_SOURCE` com o que falta; nenhuma → `TAX_RULE_NOT_FOUND`
 *    com o imposto e os critérios.
 */

import { brDate, compareSpecificity, endedTaxWithin, isCalendarDate, isEndedTaxRule, isTaxKind, isVisibleAt, matchApplies, normalizeMatch } from './tax-rule.model.js';
import { CATALOG_SCOPE_KINDS, ICMS_BASE_DECISION_CRITERION, GUIDANCE_EXCEPTION_TAG, ICMS_BASE_TAGS, STATE_GUIDANCE_TAG, TaxRuleError, VOID_EXCEPTION_TAG } from './tax-rule.types.js';

import type { TaxRuleContent } from './tax-rule.model.js';
import type { TaxRuleRepository } from './tax-rule.repository.js';
import type {
  ResolveOutcome,
  TaxClock,
  TaxKind,
  TaxRegime,
  TaxRule,
  TaxRuleMatch,
  TaxRuleQuery,
  TaxRuleResolver,
  TaxRuleResolverScope,
} from './tax-rule.types.js';

const TAX_LABELS: Readonly<Record<TaxKind, string>> = {
  icms: 'ICMS', icms_st: 'ICMS-ST', icms_difal: 'DIFAL do ICMS', fcp: 'FCP', ipi: 'IPI', pis: 'PIS', cofins: 'COFINS', iss: 'ISS',
  irrf: 'IRRF', csll: 'CSLL', inss: 'INSS', pis_retido: 'PIS retido', cofins_retido: 'COFINS retida', cbs: 'CBS', ibs_uf: 'IBS estadual',
  ibs_mun: 'IBS municipal', is: 'Imposto Seletivo',
};

export const taxKindLabel = (kind: TaxKind): string => TAX_LABELS[kind];

const ESTABLISHMENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const ruleRef = (rule: Pick<TaxRule, 'id' | 'version'>) => `${rule.id}@v${rule.version}`;

const REGIME_LABELS: Readonly<Record<TaxRegime, string>> = { simples_nacional: 'Simples Nacional', simples_excesso_sublimite: 'Simples acima do sublimite', mei: 'MEI',
  lucro_presumido: 'lucro presumido', lucro_real: 'lucro real', imune_isenta: 'imune ou isenta' };
const BUYER_LABELS: Readonly<Record<string, string>> = { 1: 'cliente contribuinte do ICMS', 2: 'cliente isento de inscrição estadual', 9: 'cliente não contribuinte do ICMS' };
const DOCUMENT_LABELS: Readonly<Record<string, string>> = { nfe: 'NF-e', nfce: 'NFC-e', nfse: 'NFS-e' };

/** O que foi procurado, como a pessoa lê. A regra de operação fica de fora: é um id interno, e a tela já diz qual é a operação. */
function describeCriteria(match: TaxRuleMatch, jurisdiction: { uf: string | null; cityIbge: string | null }): string {
  const parts = [
    match.documentType && DOCUMENT_LABELS[match.documentType],
    match.ncmPrefix && `NCM ${match.ncmPrefix}`,
    match.cest && `CEST ${match.cest}`,
    match.nbs && `NBS ${match.nbs}`,
    match.lc116 && `serviço ${match.lc116.slice(0, 2)}.${match.lc116.slice(2)} da LC 116`,
    match.cfop && `CFOP ${match.cfop}`,
    match.cclasstrib && `classificação ${match.cclasstrib} da CBS e do IBS`,
    match.regime && `empresa do regime ${REGIME_LABELS[match.regime]}`,
    match.ufOrigin && `saída de ${match.ufOrigin}`,
    match.ufDestination && `destino ${match.ufDestination}`,
    match.recipientIcmsTaxpayer && BUYER_LABELS[match.recipientIcmsTaxpayer],
    match.finalConsumer !== undefined && (match.finalConsumer ? 'consumidor final' : 'cliente que revende ou industrializa'),
    jurisdiction.uf && jurisdiction.uf !== match.ufOrigin && jurisdiction.uf !== match.ufDestination && `estado ${jurisdiction.uf}`,
    jurisdiction.cityIbge && `município ${jurisdiction.cityIbge}`,
  ].filter((part): part is string => typeof part === 'string' && part !== '');
  return parts.length === 0 ? 'qualquer operação' : parts.join(', ');
}

const endedText = (ended: TaxRule): string => `${taxKindLabel(ended.taxKind)} acabou em ${brDate(ended.validFrom)} (${ended.source.act.split(':')[0]})`;

/** Cadastro: regra da empresa que passa do fim do tributo é recusada. `catalog`: regras correntes do catálogo. */
export function assertTaxNotEnded(content: Pick<TaxRuleContent, 'taxKind' | 'validFrom' | 'validTo'>, catalog: readonly TaxRule[]): void {
  const ended = endedTaxWithin(content, catalog);
  if (!ended) return;
  throw new TaxRuleError('TAX_RULE_INVALID', `${endedText(ended)} e não volta por regra da empresa. `
    + (content.validFrom < ended.validFrom ? `Grave a regra com fim de vigência em ${brDate(ended.validFrom)}.` : 'Esta regra não é necessária.'));
}

const isCompanyRule = (rule: Pick<TaxRule, 'scope'>): boolean => rule.scope.kind === 'empresa' || rule.scope.kind === 'estabelecimento';

/**
 * Cadastro: a empresa só escolhe se a CBS e o IBS entram na base do ICMS onde o estado não publicou ato, um estado por regra, com o
 * motivo. Quem decidiu fica em `source.validatedBy`, na validação. `catalog`: regras correntes do catálogo.
 */
export function assertIcmsBaseChoice(content: TaxRuleContent, catalog: readonly TaxRule[]): void {
  if (content.taxKind !== 'icms' || content.match.operationId !== ICMS_BASE_DECISION_CRITERION) return;
  const refuse = (detail: string) => new TaxRuleError('TAX_RULE_INVALID', `CBS e IBS na base do ICMS: ${detail}`);
  const uf = content.match.ufOrigin;
  if (!uf || uf === 'EX' || Object.keys(content.match).length !== 2) throw refuse('a escolha vale para um estado. Informe só ele, uma regra para cada.');
  if (content.ratePpm !== null || content.scenarios.includes(ICMS_BASE_TAGS.included) === content.scenarios.includes(ICMS_BASE_TAGS.excluded)) {
    throw refuse('a escolha diz dentro ou fora, sem alíquota.');
  }
  if (!content.notes) throw refuse('escreva o motivo da escolha.');
  if (content.scenarios.includes(VOID_EXCEPTION_TAG)) return;
  const exception = content.scenarios.includes(GUIDANCE_EXCEPTION_TAG);
  if (exception && !content.source.article) throw refuse('diga quem confirmou a exceção.');
  const act = catalog.find((rule) => !(exception && rule.scenarios.includes(STATE_GUIDANCE_TAG)) && rule.match.operationId === ICMS_BASE_DECISION_CRITERION && rule.source.status === 'oficial' && rule.scope.kind === 'uf' && rule.scope.uf === uf
    && (content.validTo === null || rule.validFrom < content.validTo) && (rule.validTo === null || content.validFrom < rule.validTo));
  if (act) {
    throw refuse(`${uf} já respondeu${act.scenarios.includes(STATE_GUIDANCE_TAG) ? '' : ' por ato oficial'} (${act.source.act}), que vale de ${brDate(act.validFrom)}${act.validTo ? ` até antes de ${brDate(act.validTo)}` : ' em diante'}. A escolha da empresa não entra nesse período.`);
  }
}

function scopeApplies(rule: TaxRule, scope: TaxRuleResolverScope, jurisdiction: { uf: string | null; cityIbge: string | null }): boolean {
  switch (rule.scope.kind) {
    case 'nacional': return true;
    case 'uf': return jurisdiction.uf !== null && rule.scope.uf === jurisdiction.uf;
    case 'municipio': return jurisdiction.cityIbge !== null && rule.scope.ibge === jurisdiction.cityIbge;
    case 'empresa': return rule.scope.companyId === scope.companyId;
    case 'estabelecimento': return rule.scope.establishmentId === scope.establishmentId.toLowerCase();
  }
}

function normalizeJurisdiction(query: TaxRuleQuery, match: TaxRuleMatch): { uf: string | null; cityIbge: string | null } {
  const raw = query.jurisdiction;
  if (raw !== undefined && (raw === null || typeof raw !== 'object')) throw new TaxRuleError('TAX_RULE_QUERY_INVALID', 'Jurisdição inválida.');
  const uf = raw?.uf ?? (match.ufOrigin !== undefined && match.ufOrigin !== 'EX' ? match.ufOrigin : null);
  const cityIbge = raw?.cityIbge ?? null;
  if (uf !== null && (typeof uf !== 'string' || !/^[A-Z]{2}$/u.test(uf))) throw new TaxRuleError('TAX_RULE_QUERY_INVALID', 'UF da jurisdição inválida.');
  if (cityIbge !== null && (typeof cityIbge !== 'string' || !/^[0-9]{7}$/u.test(cityIbge))) {
    throw new TaxRuleError('TAX_RULE_QUERY_INVALID', 'Município da jurisdição inválido (IBGE de 7 dígitos).');
  }
  return { uf, cityIbge };
}

/** Confere a consulta; devolve os critérios normalizados e a jurisdição. Não lê relógio. */
export function validateQuery(query: TaxRuleQuery): { match: TaxRuleMatch; jurisdiction: { uf: string | null; cityIbge: string | null } } {
  if (!query || typeof query !== 'object') throw new TaxRuleError('TAX_RULE_QUERY_INVALID');
  if (!isTaxKind(query.taxKind)) throw new TaxRuleError('TAX_RULE_QUERY_INVALID', 'Imposto (taxKind) desconhecido.');
  if (!isCalendarDate(query.factDate)) throw new TaxRuleError('TAX_FACT_DATE_INVALID');
  if (!(query.knownAt instanceof Date) || Number.isNaN(query.knownAt.getTime())) throw new TaxRuleError('TAX_KNOWN_AT_INVALID');
  const match = normalizeMatch(query.match, 'TAX_RULE_QUERY_INVALID');
  return { match, jurisdiction: normalizeJurisdiction(query, match) };
}

/**
 * Escolhe a regra entre as candidatas (puro: sem banco e sem relógio). As candidatas podem vir de qualquer fonte; as
 * que não valem na data, não eram conhecidas em `knownAt`, são de outro imposto ou de outro escopo são descartadas.
 */
export function selectTaxRule(candidates: readonly TaxRule[], scope: TaxRuleResolverScope, query: TaxRuleQuery): ResolveOutcome {
  const { match, jurisdiction } = validateQuery(query);
  const asksIcmsBase = query.taxKind === 'icms' && match.operationId === ICMS_BASE_DECISION_CRITERION;
  const matching = candidates.filter((rule) => rule.taxKind === query.taxKind
    && (!asksIcmsBase || (rule.match.operationId === ICMS_BASE_DECISION_CRITERION && !rule.scenarios.includes(VOID_EXCEPTION_TAG)))
    && isVisibleAt(rule, query.factDate, query.knownAt)
    && scopeApplies(rule, scope, jurisdiction)
    && matchApplies(rule.match, match));
  const stateActs = asksIcmsBase ? matching.filter((rule) => rule.source.status === 'oficial' && (CATALOG_SCOPE_KINDS as readonly string[]).includes(rule.scope.kind)) : [];
  const laws = stateActs.filter((rule) => !rule.scenarios.includes(STATE_GUIDANCE_TAG));
  const exceptions = asksIcmsBase ? matching.filter((rule) => isCompanyRule(rule) && rule.scenarios.includes(GUIDANCE_EXCEPTION_TAG)) : [];
  const applicable = [laws, exceptions, stateActs].find((rules) => rules.length > 0) ?? matching;

  if (applicable.length === 0) {
    return {
      ok: false,
      code: 'TAX_RULE_NOT_FOUND',
      taxKind: query.taxKind,
      missing: `Nenhuma regra de ${taxKindLabel(query.taxKind)} vale em ${brDate(query.factDate)} para: ${describeCriteria(match, jurisdiction)}. `
        + 'Cadastre a regra em Configurações fiscais (o contador valida).',
    };
  }

  const ordered = [...applicable].sort((a, b) => compareSpecificity(b, a));
  const best = ordered[0]!;
  const ended = applicable.find(isEndedTaxRule);
  const revived = ended ? ordered.filter(isCompanyRule) : [];
  if (ended && revived.length > 0) {
    return {
      ok: false,
      code: 'TAX_RULE_NOT_APPLICABLE',
      taxKind: query.taxKind,
      missing: `${endedText(ended)}, mas a empresa ainda tem regra própria desse tributo valendo em ${brDate(query.factDate)}. `
        + `Nada foi calculado. Encerre a regra da empresa com fim de vigência em ${brDate(ended.validFrom)} (o contador valida).`,
      ruleIds: revived.map(ruleRef),
    };
  }
  const tied = ordered.filter((rule) => compareSpecificity(rule, best) === 0);
  if (tied.length > 1) {
    return {
      ok: false,
      code: 'TAX_RULE_AMBIGUOUS',
      taxKind: query.taxKind,
      missing: `Duas ou mais regras de ${taxKindLabel(query.taxKind)} empatam (mesmo escopo e mesmos critérios): `
        + `${tied.map(ruleRef).join(', ')}. Encerre uma delas com uma versão nova.`,
      ruleIds: tied.map(ruleRef),
    };
  }
  if (best.source.status === 'pendente_fonte') {
    const article = best.source.article ? `, ${best.source.article}` : '';
    return {
      ok: false,
      code: 'TAX_RULE_PENDING_OFFICIAL_SOURCE',
      taxKind: query.taxKind,
      missing: `A regra ${ruleRef(best)} de ${taxKindLabel(query.taxKind)} aguarda a fonte oficial (${best.source.act}${article}). `
        + 'A alíquota oficial ainda não foi publicada ou capturada; o contador pode cadastrar a regra quando o ato sair.',
      ruleIds: [ruleRef(best)],
    };
  }
  return { ok: true, rule: best };
}

/** Resolvedor com repositório e relógio injetados (o relógio não tem padrão: quem monta passa). */
export function createTaxRuleResolver(dependencies: { repository: TaxRuleRepository; clock: TaxClock }): TaxRuleResolver {
  if (!dependencies?.repository || typeof dependencies.clock?.now !== 'function') {
    throw new TaxRuleError('TAX_RULE_QUERY_INVALID', 'Resolvedor sem repositório ou sem relógio injetado.');
  }
  return {
    async resolve(rawScope, query) {
      validateQuery(query);
      if (!rawScope?.tenantId?.trim() || !rawScope.companyId?.trim() || !rawScope.establishmentId?.trim()) {
        throw new TaxRuleError('TAX_RULE_QUERY_INVALID', 'Escopo sem inquilino, empresa ou estabelecimento.');
      }
      // FIX-O2: o estabelecimento é um uuid; normalizado uma vez (sem espaços, minúsculo), como o da regra gravada.
      const establishmentId = rawScope.establishmentId.trim().toLowerCase();
      if (!ESTABLISHMENT_UUID.test(establishmentId)) {
        throw new TaxRuleError('TAX_RULE_QUERY_INVALID', 'Estabelecimento do escopo inválido (uuid).');
      }
      const scope: TaxRuleResolverScope = { ...rawScope, establishmentId };
      const reference = dependencies.clock.now();
      if (!(reference instanceof Date) || Number.isNaN(reference.getTime())) throw new TaxRuleError('TAX_KNOWN_AT_INVALID', 'Relógio injetado inválido.');
      if (query.knownAt.getTime() > reference.getTime()) throw new TaxRuleError('TAX_KNOWN_AT_IN_FUTURE');
      const candidates = await dependencies.repository.findCandidates(scope, {
        taxKind: query.taxKind, factDate: query.factDate, knownAt: query.knownAt,
      });
      return selectTaxRule(candidates, scope, query);
    },
  };
}
