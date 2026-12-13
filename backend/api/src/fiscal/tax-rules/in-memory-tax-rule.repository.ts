/**
 * F4-C1: repositório de regras em memória para testes e para o motor puro (C3/C4/C5). Imita o banco:
 * - `record` fecha a versão corrente e grava a seguinte NO MESMO instante (`at`, dado por quem chama: no banco é o
 *   instante da transação), nessa ordem;
 * - recusa sobreposição (mesmo dono, escopo, imposto e critérios, vigência e conhecimento sobrepostos), como a
 *   restrição de exclusão da migração 20261210000400;
 * - nunca edita conteúdo; `supersededAt` só é preenchido uma vez.
 */

import { canonicalMatchKey, instantKey, normalizeRuleContent, scopeKey } from './tax-rule.model.js';
import { CATALOG_SCOPE_KINDS, TaxRuleError } from './tax-rule.types.js';

import type { TaxRuleCandidateQuery, TaxRuleRepository } from './tax-rule.repository.js';
import type { TaxRule, TaxRuleResolverScope } from './tax-rule.types.js';

type Owner = { tenantId: string; companyId: string } | null;
type Row = { owner: Owner; rule: TaxRule };

const sameOwner = (a: Owner, b: Owner) => (a === null ? b === null : b !== null && a.tenantId === b.tenantId && a.companyId === b.companyId);
const isCatalog = (rule: Pick<TaxRule, 'scope'>) => (CATALOG_SCOPE_KINDS as readonly string[]).includes(rule.scope.kind);

/** Intervalos `[a, b)` (b nulo = sem fim) se sobrepõem. Vazio (`a = b`) não sobrepõe nada. */
function overlaps(a1: string, a2: string | null, b1: string, b2: string | null): boolean {
  if (a2 !== null && a2 <= a1) return false;
  if (b2 !== null && b2 <= b1) return false;
  return (a2 === null || b1 < a2) && (b2 === null || a1 < b2);
}

export class InMemoryTaxRuleRepository implements TaxRuleRepository {
  private readonly rows: Row[] = [];

  /**
   * Grava a versão seguinte da regra `id` (ou a 1) no instante `at`. Regra do catálogo: dono `null`; regra da empresa:
   * `owner` obrigatório.
   */
  record(id: string, content: unknown, at: Date, owner: Owner = null): TaxRule {
    const at6 = instantKey(at);
    const normalized = normalizeRuleContent(content, { catalog: owner === null });
    if (typeof id !== 'string' || id.trim() === '') throw new TaxRuleError('TAX_RULE_INVALID', 'Id da regra ausente.');
    const history = this.rows.filter((row) => row.rule.id === id && sameOwner(row.owner, owner));
    const current = history.find((row) => row.rule.supersededAt === null);
    if (current && instantKey(current.rule.recordedAt) > at6) throw new TaxRuleError('TAX_RULE_INVALID', 'Instante anterior à versão corrente.');
    if (history.length > 0 && !current) throw new TaxRuleError('TAX_RULE_INVALID', 'A regra foi fechada sem versão seguinte.');
    if (current && (current.rule.taxKind !== normalized.taxKind || scopeKey(current.rule.scope) !== scopeKey(normalized.scope))) {
      throw new TaxRuleError('TAX_RULE_INVALID', 'A versão nova mantém o imposto e o escopo da regra.');
    }
    const next: TaxRule = { ...normalized, id, version: history.length + 1, recordedAt: at6, supersededAt: null };

    // Mesma ordem do banco: fecha a corrente; depois confere a exclusão e insere.
    const closed = current ? { ...current.rule, supersededAt: at6 } : null;
    const live = this.rows.map((row) => (row === current && closed ? { owner: row.owner, rule: closed } : row));
    const clash = live.find((row) => sameOwner(row.owner, owner)
      && row.rule.taxKind === next.taxKind
      && scopeKey(row.rule.scope) === scopeKey(next.scope)
      && canonicalMatchKey(row.rule.match) === canonicalMatchKey(next.match)
      && overlaps(row.rule.validFrom, row.rule.validTo, next.validFrom, next.validTo)
      && overlaps(instantKey(row.rule.recordedAt), row.rule.supersededAt === null ? null : instantKey(row.rule.supersededAt), at6, null));
    if (clash) {
      throw new TaxRuleError('TAX_RULE_INVALID', `Sobrepõe a regra ${clash.rule.id}@v${clash.rule.version} (mesmo escopo, imposto e critérios).`);
    }
    if (current && closed) current.rule = closed;
    this.rows.push({ owner, rule: next });
    return { ...next };
  }

  /** Todas as versões gravadas (cópia), para conferência em teste. */
  all(): TaxRule[] {
    return this.rows.map((row) => ({ ...row.rule }));
  }

  async findCandidates(scope: TaxRuleResolverScope, query: TaxRuleCandidateQuery): Promise<TaxRule[]> {
    const known = instantKey(query.knownAt);
    return this.rows
      .filter((row) => (isCatalog(row.rule) ? row.owner === null : sameOwner(row.owner, { tenantId: scope.tenantId, companyId: scope.companyId })))
      .filter((row) => row.rule.scope.kind !== 'estabelecimento' || row.rule.scope.establishmentId === scope.establishmentId.toLowerCase())
      .map((row) => row.rule)
      .filter((rule) => rule.taxKind === query.taxKind
        && rule.validFrom <= query.factDate && (rule.validTo === null || query.factDate < rule.validTo)
        && instantKey(rule.recordedAt) <= known && (rule.supersededAt === null || known < instantKey(rule.supersededAt)))
      .map((rule) => ({ ...rule }));
  }
}
