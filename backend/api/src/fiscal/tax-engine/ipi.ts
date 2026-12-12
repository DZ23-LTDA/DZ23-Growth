/**
 * F4-C3: IPI pela TIPI (B5) quando a regra de operação manda (`ipi.useTipi`).
 *
 * - Alíquota: primeiro a regra `ipi` da empresa/estabelecimento (o contador cadastra quando o produto cai numa exceção
 *   "Ex" ou tem tratamento próprio); sem ela, a TIPI vigente na data do fato (tabela `tipi`, atributos `aliquota_ppm`,
 *   `nt`, `excecoes`; fonte: Decreto 11.158/2022 com as atualizações da RFB, SHA-256 do PDF no manifesto das tabelas).
 * - PEND-58: NCM com `excecoes > 0` na TIPI e sem regra da empresa → RECUSA (o DZ23 não sabe se o produto cai numa
 *   exceção "Ex"); nunca a alíquota geral calada.
 * - PEND-50: data do fato fora da vigência da TIPI carregada → recusa.
 * - "NT" (não tributado) → sem destaque.
 * - CST (MOC 7.0 Anexo I, O09) da regra de operação: 50 (ou vazio) calcula; 51 a 55 não destacam; 99 fica de fora.
 * - Base: valor do item − desconto + frete + seguro + outras despesas (valor da operação; o contador confere, fonte do
 *   RIPI não capturada na K1).
 */

import { taxOf } from '../../../../shared/src/fiscal-math.js';
import { itemLabel, lookupRule, rateOf, refOf } from './rule-lookup.js';

import type { TaxRuleMatch } from '../tax-rules/tax-rule.types.js';
import type { BoundTaxRuleResolve, FiscalCodeLookup } from './calculation.types.js';
import type { CalculationLog, RuleRef } from './rule-lookup.js';

export const IPI_TAXED_CSTS: readonly (string | null)[] = [null, '50'];
export const IPI_UNTAXED_CSTS: readonly string[] = ['51', '52', '53', '54', '55'];

export function ipiAmount(baseCents: number, ratePpm: number): number {
  return taxOf(baseCents, ratePpm);
}

export type IpiRate = { kind: 'rate'; ratePpm: number; ref: RuleRef } | { kind: 'nt'; ref: RuleRef };

/** Id da "regra" TIPI no snapshot: NCM + início da vigência da linha da tabela (muda quando a TIPI muda). */
export const tipiRuleId = (ncm: string, validFrom: string) => `tipi:${ncm}:${validFrom}`;

/** Alíquota do IPI do item: regra da empresa, senão TIPI. `null` = lacuna registrada. */
export async function resolveIpiRate(dependencies: { resolve: BoundTaxRuleResolve; codes: FiscalCodeLookup },
  query: { itemId: string; ncm: string; factDate: string; knownAt: Date; ufOrigin: string; match: TaxRuleMatch }, log: CalculationLog): Promise<IpiRate | null> {
  const where = itemLabel(query.itemId);
  const ruleQuery = { taxKind: 'ipi' as const, factDate: query.factDate, knownAt: query.knownAt, match: query.match, jurisdiction: { uf: query.ufOrigin } };
  const outcome = await dependencies.resolve(ruleQuery);
  if (outcome.ok || outcome.code !== 'TAX_RULE_NOT_FOUND') {
    // Regra da empresa (ou regra pendente/empatada, que vira lacuna): vence a TIPI.
    const rule = await lookupRule(() => outcome, ruleQuery, log, { itemId: query.itemId });
    if (!rule) return null;
    const ratePpm = rateOf(rule, log, query.itemId);
    return ratePpm === null ? null : { kind: 'rate', ratePpm, ref: refOf(rule) };
  }
  const tipi = await dependencies.codes('tipi', query.ncm, query.factDate);
  if (tipi.status === 'table_missing') {
    return log.gap('FISCAL_CODE_TABLE_MISSING', query.itemId, 'ipi', `${where}: a tabela TIPI não foi carregada; o IPI não é calculado sem ela. Carregue as tabelas fiscais.`);
  }
  if (tipi.status !== 'valid') {
    const date = `${query.factDate.slice(8, 10)}/${query.factDate.slice(5, 7)}/${query.factDate.slice(0, 4)}`;
    return log.gap('IPI_TIPI_NOT_FOUND', query.itemId, 'ipi',
      `${where}: a TIPI carregada não cobre a NCM ${query.ncm} em ${date} (histórico da TIPI antes da carga atual não reconstruído, PEND-50). `
      + 'Confira a NCM ou cadastre a regra de IPI do produto com o contador.');
  }
  const ref = { id: tipiRuleId(query.ncm, tipi.validFrom), version: 1 };
  const rawExceptions = tipi.attributes.excecoes;
  if (rawExceptions === undefined || rawExceptions === null) {
    // C11: ausência não é zero; a alíquota geral só vale com "0 exceções" explícito na tabela.
    return log.gap('IPI_TIPI_EXCEPTION_UNIDENTIFIED', query.itemId, 'ipi',
      `${where}: a linha da TIPI da NCM ${query.ncm} não informa a quantidade de exceções "Ex"; o DZ23 não usa a alíquota geral sem saber se `
      + 'o produto cai numa exceção. Recarregue as tabelas fiscais ou cadastre a regra de IPI do produto em Configurações fiscais, com o contador.');
  }
  const exceptions = typeof rawExceptions === 'number' ? rawExceptions
    : typeof rawExceptions === 'string' && /^[0-9]+$/u.test(rawExceptions) ? Number(rawExceptions) : Number.NaN;
  if (!Number.isSafeInteger(exceptions) || exceptions < 0) {
    return log.gap('IPI_TIPI_EXCEPTION_UNIDENTIFIED', query.itemId, 'ipi',
      `${where}: a linha da TIPI da NCM ${query.ncm} traz a quantidade de exceções "Ex" ilegível; o DZ23 não usa a alíquota geral sem saber se `
      + 'o produto cai numa exceção. Confira a tabela ou cadastre a regra de IPI do produto em Configurações fiscais, com o contador.');
  }
  if (exceptions > 0) {
    return log.gap('IPI_TIPI_EXCEPTION_UNIDENTIFIED', query.itemId, 'ipi',
      `${where}: a NCM ${query.ncm} tem ${exceptions} exceção(ões) "Ex" na TIPI e o DZ23 não sabe se o produto cai numa delas. `
      + 'Cadastre a regra de IPI do produto (NCM de 8 dígitos) em Configurações fiscais, com a alíquota que o contador confirmar.');
  }
  if (tipi.attributes.nt === true) return { kind: 'nt', ref };
  const rate = tipi.attributes.aliquota_ppm;
  if (typeof rate !== 'number' || !Number.isSafeInteger(rate) || rate < 0) {
    return log.gap('IPI_TIPI_NOT_FOUND', query.itemId, 'ipi', `${where}: a TIPI carregada não traz alíquota para a NCM ${query.ncm}. Confira a tabela.`);
  }
  return { kind: 'rate', ratePpm: rate, ref };
}
