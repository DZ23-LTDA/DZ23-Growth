/**
 * F4-C3: ISS da NFS-e.
 *
 * Fonte: LC 116/2003 (`planalto-lc-116-2003/lcp116.htm`, SHA-256 a1be84b2…7adaa2): art. 3º (o imposto é devido no local
 * do estabelecimento prestador, salvo as exceções dos incisos — o município de incidência vem do insumo quando a pessoa
 * indica a exceção); art. 7º (base = preço do serviço). A alíquota é LEI MUNICIPAL, não embarcada: vem da regra de
 * operação (C2) ou da regra `iss` da empresa/estabelecimento/município (jurisdição = município de incidência), validada
 * pelo contador. Sem regra → recusa dizendo o que cadastrar.
 *
 * Retido: a regra de operação diz (`iss.retained`); vazio = padrão do perfil (`issRetentionDefault`). Retido reduz o
 * líquido esperado do título (ADR-0006). No Simples sem retenção o ISS vai no DAS: a linha sai só como informação.
 */

import { taxOf } from '../../../../shared/src/fiscal-math.js';
import { lookupRule, rateOf, refOf } from './rule-lookup.js';

import type { TaxRuleMatch } from '../tax-rules/tax-rule.types.js';
import type { BoundTaxRuleResolve } from './calculation.types.js';
import type { CalculationLog, RuleRef } from './rule-lookup.js';

export function issAmount(baseCents: number, ratePpm: number): number {
  return taxOf(baseCents, ratePpm);
}

/** Alíquota do ISS do item no município de incidência (regra da empresa ou do município). */
export async function resolveIssRate(resolve: BoundTaxRuleResolve, query: { itemId: string; factDate: string; knownAt: Date; ufOrigin: string;
  cityIbge: string; lc116: string; match: TaxRuleMatch }, log: CalculationLog): Promise<{ ratePpm: number; ref: RuleRef } | null> {
  const rule = await lookupRule(resolve, {
    taxKind: 'iss', factDate: query.factDate, knownAt: query.knownAt, match: { ...query.match, lc116: query.lc116 },
    jurisdiction: { uf: query.ufOrigin, cityIbge: query.cityIbge },
  }, log, { itemId: query.itemId, notFound: `sem alíquota de ISS para o item ${query.lc116.slice(0, 2)}.${query.lc116.slice(2)} da LC 116 no município ${query.cityIbge}. `
    + 'Cadastre a alíquota (lei municipal) na regra de operação ou em Configurações fiscais (o contador valida).' });
  if (!rule) return null;
  const ratePpm = rateOf(rule, log, query.itemId);
  return ratePpm === null ? null : { ratePpm, ref: refOf(rule) };
}
