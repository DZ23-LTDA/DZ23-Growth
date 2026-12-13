/**
 * F4-C1 (ADR-0004 §2.1, §2.3 e §2.7): resolvedor das regras tributárias pelo par `(factDate, knownAt)`.
 *
 * 1. `knownAt` no futuro do relógio injetado → `TAX_KNOWN_AT_IN_FUTURE` (não se consulta o que ainda não se sabe).
 * 2. Candidatas = regras do imposto com vigência na data do fato E conhecidas em `knownAt` (o repositório filtra; o
 *    resolvedor confere de novo), do escopo que vale para a empresa, o estabelecimento e a jurisdição.
 * 3. Só valem as regras cujos critérios TODOS batem com o item. Vence o escopo mais específico e, no mesmo escopo, o
 *    maior vetor de especificidade. Empate → `TAX_RULE_AMBIGUOUS` (o motor nunca escolhe calado).
 * 4. A vencedora `pendente_fonte` → `TAX_RULE_PENDING_OFFICIAL_SOURCE` com o que falta; nenhuma → `TAX_RULE_NOT_FOUND`
 *    com o imposto e os critérios.
 */

import { compareSpecificity, isCalendarDate, isTaxKind, isVisibleAt, matchApplies, normalizeMatch } from './tax-rule.model.js';
import { TaxRuleError } from './tax-rule.types.js';

import type { TaxRuleRepository } from './tax-rule.repository.js';
import type {
  ResolveOutcome,
  TaxClock,
  TaxKind,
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

function describeCriteria(match: TaxRuleMatch, jurisdiction: { uf: string | null; cityIbge: string | null }): string {
  const parts = Object.entries(match).map(([key, value]) => `${key}=${String(value)}`);
  if (jurisdiction.uf) parts.push(`UF da regra=${jurisdiction.uf}`);
  if (jurisdiction.cityIbge) parts.push(`município da regra=${jurisdiction.cityIbge}`);
  return parts.length === 0 ? 'sem critérios' : parts.join(', ');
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
  const applicable = candidates.filter((rule) => rule.taxKind === query.taxKind
    && isVisibleAt(rule, query.factDate, query.knownAt)
    && scopeApplies(rule, scope, jurisdiction)
    && matchApplies(rule.match, match));

  if (applicable.length === 0) {
    return {
      ok: false,
      code: 'TAX_RULE_NOT_FOUND',
      taxKind: query.taxKind,
      missing: `Nenhuma regra de ${taxKindLabel(query.taxKind)} vale em ${query.factDate} para: ${describeCriteria(match, jurisdiction)}. `
        + 'Cadastre a regra em Configurações fiscais (o contador valida).',
    };
  }

  const ordered = [...applicable].sort((a, b) => compareSpecificity(b, a));
  const best = ordered[0]!;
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
