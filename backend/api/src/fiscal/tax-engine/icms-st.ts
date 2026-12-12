/**
 * F4-C3: ICMS-ST (substituição tributária) com MVA.
 *
 * Fonte: LC 87/1996 (`planalto-lc-87-1996/lcp87.htm`), art. 8º, II (base = valor da operação própria + seguro, frete e
 * outros encargos transferíveis ao adquirente — o IPI entra — + a margem de valor agregado) e § 5º (o imposto por ST é
 * a diferença entre a alíquota interna do destino sobre essa base e o imposto da operação própria). A MVA, a alíquota
 * interna do destino e a redução da base da ST são CONFIGURAÇÃO DA EMPRESA (regra `icms_st` da UF de destino, com
 * `mvaPpm`), validada pelo contador; a MVA ajustada da interestadual, quando houver, é o próprio número cadastrado.
 *
 * Base com MVA = NBR 5891(base × (1.000.000 + mvaPpm) / 1.000.000) (ADR-0004 §2.5). Fica de fora (recusa clara):
 * CST 30 e CSOSN 203 (sem a regra do imposto próprio a deduzir), FCP sobre a ST, pauta/PMPF.
 */

import { assertMvaPpm, PPM, reduceBase, taxOf } from '../../../../shared/src/fiscal-math.js';
import { assertSafeCents } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { itemLabel, lookupRule, refOf } from './rule-lookup.js';

import type { TaxRuleMatch } from '../tax-rules/tax-rule.types.js';
import type { BoundTaxRuleResolve } from './calculation.types.js';
import type { CalculationLog, RuleRef } from './rule-lookup.js';

/** Base × (1 + MVA), NBR 5891. */
export function applyMva(baseCents: number, mvaPpm: number): number {
  const base = BigInt(assertSafeCents(baseCents, 'baseCents'));
  const factor = BigInt(PPM) + BigInt(assertMvaPpm(mvaPpm, 'mvaPpm'));
  return Number(divideRoundHalfEven(base * factor, BigInt(PPM)));
}

/** ICMS-ST: base com MVA (e redução da ST, se houver) e valor = taxOf(base ST, interna do destino) − ICMS próprio (mínimo 0). */
export function icmsSt(parts: { baseBeforeMvaCents: number; mvaPpm: number; baseReductionPpm: number; ratePpm: number; ownIcmsCents: number }):
  { baseCents: number; amountCents: number } {
  const withMva = applyMva(parts.baseBeforeMvaCents, parts.mvaPpm);
  const base = parts.baseReductionPpm > 0 ? reduceBase(withMva, parts.baseReductionPpm) : withMva;
  const gross = taxOf(base, parts.ratePpm);
  return { baseCents: base, amountCents: Math.max(0, gross - parts.ownIcmsCents) };
}

export interface IcmsStRule {
  mvaPpm: number;
  ratePpm: number;
  baseReductionPpm: number;
  ref: RuleRef;
}

/** Regra de ST da UF de destino (jurisdição = destino). Sem regra, sem MVA ou sem alíquota → lacuna com o que cadastrar. */
export async function resolveIcmsStRule(resolve: BoundTaxRuleResolve, query: { itemId: string; factDate: string; knownAt: Date;
  ufDestination: string; match: TaxRuleMatch }, log: CalculationLog): Promise<IcmsStRule | null> {
  const where = itemLabel(query.itemId);
  const rule = await lookupRule(resolve, {
    taxKind: 'icms_st', factDate: query.factDate, knownAt: query.knownAt, match: query.match, jurisdiction: { uf: query.ufDestination },
  }, log, { itemId: query.itemId, notFound: `a operação tem substituição tributária, mas não há regra de ICMS-ST de ${query.ufDestination} para o item. `
    + 'Cadastre a MVA e a alíquota interna do destino em Configurações fiscais (o contador valida).' });
  if (!rule) return null;
  if (rule.mvaPpm === null || rule.ratePpm === null) {
    return log.gap('TAX_RULE_NOT_APPLICABLE', query.itemId, 'icms_st',
      `${where}: a regra ${rule.id}@v${rule.version} de ICMS-ST precisa da MVA e da alíquota interna do destino. Complete a regra.`, [`${rule.id}@v${rule.version}`]);
  }
  return { mvaPpm: rule.mvaPpm, ratePpm: rule.ratePpm, baseReductionPpm: rule.baseReductionPpm, ref: refOf(rule) };
}
