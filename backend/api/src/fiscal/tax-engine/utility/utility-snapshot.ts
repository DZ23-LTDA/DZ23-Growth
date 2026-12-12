/**
 * F4-M5/M6: peças comuns da prévia e da emissão da NFCom e da NFGas — o motor ligado ao escopo (resolvedor da C1 com as
 * regras usadas guardadas, tabelas oficiais), o `previewHash` (insumo sem o `knownAt` + resultado; a emissão recalcula com
 * o próprio `knownAt` e dá o mesmo hash se nada mudou — regra 6) e o snapshot do cálculo (C1). Sem relógio próprio.
 */
import { createHash } from 'node:crypto';

import { canonicalJson } from '../calculation.repository.js';
import { TaxCalculationError } from '../calculation.types.js';
import { bindTaxRuleResolver } from '../engine-ports.js';
import { FiscalPreviewError, missingByItem } from '../preview.service.js';

import type { TaxRule } from '../../tax-rules/tax-rule.types.js';
import type { TaxCalculationSnapshotInput } from '../calculation.repository.js';
import type { BoundTaxRuleResolve, TaxGap } from '../calculation.types.js';
import type { FiscalPreviewDependencies, FiscalPreviewScope, RuleSourceView } from '../preview.service.js';
import type { UtilityTaxDependencies, UtilityTaxModel, UtilityTaxSuccess } from './utility-tax.js';

export const UTILITY_PREVIEW_HASH_INFO = 'dz23:fiscal-utility-preview:v1';

export function refusedUtility(gaps: TaxGap[]): FiscalPreviewError {
  const error = new TaxCalculationError('TAX_CALCULATION_GAPS', gaps);
  return new FiscalPreviewError('TAX_CALCULATION_GAPS', error.message, { gaps, items: missingByItem(gaps) });
}

/** Motor ligado ao escopo do estabelecimento; guarda as regras achadas para mostrar a fonte. */
export function boundEngine(engine: Pick<FiscalPreviewDependencies, 'resolver' | 'codes'>, scope: FiscalPreviewScope, establishmentId: string):
  { deps: UtilityTaxDependencies; seen: Map<string, TaxRule> } {
  const seen = new Map<string, TaxRule>();
  const bound = bindTaxRuleResolver(engine.resolver, { ...scope, establishmentId });
  const resolve: BoundTaxRuleResolve = async (query) => {
    const outcome = await bound(query);
    if (outcome.ok) seen.set(`${outcome.rule.id}@${outcome.rule.version}`, outcome.rule);
    return outcome;
  };
  return { deps: { resolve, codes: engine.codes(scope.tenantId) }, seen };
}

const labelOf = (act: string, article: string | null) => `${act}${article ? `, ${article}` : ''}`;

/** Fonte de cada regra usada (regra do catálogo, regra da empresa ou a regra de operação). */
export function utilityRuleSources(result: UtilityTaxSuccess, seen: Map<string, TaxRule>, operation: { id: string; version: number; name: string; validatedBy: string | null }):
  Array<{ id: string; version: number; source: RuleSourceView }> {
  return result.rules.map(({ id, version }) => {
    const rule = seen.get(`${id}@${version}`);
    if (rule) {
      const company = rule.scope.kind === 'empresa' || rule.scope.kind === 'estabelecimento';
      return { id, version, source: { kind: company ? 'empresa' : 'catalogo', status: rule.source.status, act: rule.source.act, article: rule.source.article,
        url: rule.source.url === '' ? null : rule.source.url, documentSha256: rule.source.documentSha256 === '' ? null : rule.source.documentSha256,
        validatedBy: rule.source.validatedBy, label: labelOf(rule.source.act, rule.source.article) } };
    }
    if (id === `operacao:${operation.id}`) {
      const act = `Regra de operação "${operation.name}" v${version} (configuração da empresa)`;
      return { id, version, source: { kind: 'regra_operacao', status: 'configurada_empresa', act, article: null, url: null, documentSha256: null,
        validatedBy: operation.validatedBy, label: act } };
    }
    return { id, version, source: { kind: 'desconhecida', status: 'desconhecida', act: id, article: null, url: null, documentSha256: null, validatedBy: null, label: id } };
  });
}

/** Hash da prévia: insumo SEM o `knownAt` + o que foi calculado (grupos, linhas e regras com versão). */
export function utilityPreviewHash(parts: { model: UtilityTaxModel; establishmentId: string; input: Record<string, unknown>; result: UtilityTaxSuccess }): string {
  const { knownAt: _knownAt, ...input } = parts.input;
  const { result } = parts;
  return createHash('sha256').update(canonicalJson({
    info: UTILITY_PREVIEW_HASH_INFO, model: parts.model, establishmentId: parts.establishmentId.toLowerCase(), input,
    result: { items: result.items.map((item) => ({ itemId: item.itemId, icms: item.icms, pis: item.pis, cofins: item.cofins, ibsCbs: item.ibsCbs, lines: item.lines })),
      cfop: result.cfop, rules: result.rules, engineVersion: result.engineVersion, roundingRule: result.roundingRule },
  }), 'utf8').digest('hex');
}

/** Snapshot do cálculo (C1): total de cada imposto = soma das linhas; total geral = soma de todas as linhas. */
export function utilityCalculationSnapshot(parts: { scope: { tenantId: string; companyId: string }; establishmentId: string; actorId: string; factDate: string;
  knownAt: Date; model: UtilityTaxModel; input: Record<string, unknown>; result: UtilityTaxSuccess; previewHash: string }): TaxCalculationSnapshotInput {
  const totals: Record<string, { baseCents: number; amountCents: number }> = {};
  let totalCents = 0;
  for (const item of parts.result.items) {
    for (const tax of item.lines) {
      const bucket = totals[tax.taxKind] ?? { baseCents: 0, amountCents: 0 };
      bucket.baseCents += tax.baseCents;
      bucket.amountCents += tax.amountCents;
      totals[tax.taxKind] = bucket;
      totalCents += tax.amountCents;
    }
  }
  return {
    tenantId: parts.scope.tenantId,
    companyId: parts.scope.companyId,
    establishmentId: parts.establishmentId,
    input: { ...parts.input, knownAt: parts.knownAt },
    factDate: parts.factDate,
    knownAt: parts.knownAt,
    engineVersion: parts.result.engineVersion,
    roundingRule: parts.result.roundingRule,
    rules: parts.result.rules,
    result: {
      items: parts.result.items.map((item) => ({ itemId: item.itemId, taxes: item.lines })),
      totals,
      warnings: parts.result.warnings,
      previewHash: parts.previewHash,
      model: parts.model,
    },
    totalCents,
    createdBy: parts.actorId,
  };
}
