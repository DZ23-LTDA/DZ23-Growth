/**
 * F3-ARRED (GOAL V3.2 §5.11; ADR-0001 §2.3 e L-01; PEND-12 decidido em autonomia, aguarda ratificação da dona):
 * a ÚNICA regra de arredondamento do dinheiro do DZ23 — ABNT NBR 5891.
 *
 * - Descartado menor que meio → mantém; maior que meio → sobe (no valor absoluto).
 * - Empate EXATO (o descartado é 5 seguido só de zeros) → o último algarismo mantido fica PAR: sobe se for ímpar,
 *   fica se for par. Ex.: 12,5 → 12; 13,5 → 14; −12,5 → −12; 0,5 → 0.
 * - Simétrica no sinal (o negativo arredonda como o positivo e devolve com sinal) e toda em BigInt: nenhum float
 *   participa; vale para qualquer tamanho.
 *
 * Valor que o provedor fixa (boleto/Pix emitido pelo PSP) NÃO passa por aqui: o valor do provedor prevalece.
 */

/** Versão da regra gravada no `AccountingEvent` (`ruleVersion.money`, ADR-0003); fatos anteriores: `half-away-v1`. */
export const MONEY_ROUNDING_RULE_VERSION = 'nbr5891-half-even-v1';

/**
 * F3-FIX9: a regra de ANTES da F3-ARRED ("meio para cima, afastando do zero"). Só para refazer a conta de fato antigo
 * gravado com ela (baixa sem o retrato dos encargos): nunca para valor novo.
 */
export const LEGACY_ROUNDING_RULE_VERSION = 'half-away-v1';

/** As regras que um fato gravado pode citar. */
export const MONEY_ROUNDING_RULE_VERSIONS = [MONEY_ROUNDING_RULE_VERSION, LEGACY_ROUNDING_RULE_VERSION] as const;
export type MoneyRoundingRuleVersion = (typeof MONEY_ROUNDING_RULE_VERSIONS)[number];

/** `numerator / denominator` arredondado pela NBR 5891 (empate → par). `denominator` precisa ser > 0. */
export function divideRoundHalfEven(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError('divideRoundHalfEven: denominador precisa ser maior que zero.');
  const negative = numerator < 0n;
  const absolute = negative ? -numerator : numerator;
  let quotient = absolute / denominator;
  const twiceRemainder = (absolute % denominator) * 2n;
  if (twiceRemainder > denominator || (twiceRemainder === denominator && quotient % 2n === 1n)) quotient += 1n;
  return negative ? -quotient : quotient;
}

/** Regra antiga (`half-away-v1`): empate exato afasta do zero (0,5 → 1; −0,5 → −1). Só para refazer conta de fato legado. */
export function divideRoundHalfAwayLegacy(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError('divideRoundHalfAwayLegacy: denominador precisa ser maior que zero.');
  const negative = numerator < 0n;
  const absolute = negative ? -numerator : numerator;
  const quotient = (absolute * 2n + denominator) / (denominator * 2n);
  return negative ? -quotient : quotient;
}

/**
 * `numerator / denominator` pela regra citada no fato.
 * F3-FIX10: regra desconhecida (texto do banco que não é de nenhuma versão) FALHA com `MONEY_ROUNDING_RULE_UNKNOWN` —
 * nunca cai calada no meio-par: refazer a conta de um fato com a regra errada mudaria centavos sem ninguém ver.
 */
export function divideByRule(numerator: bigint, denominator: bigint, rule: MoneyRoundingRuleVersion): bigint {
  if (rule === MONEY_ROUNDING_RULE_VERSION) return divideRoundHalfEven(numerator, denominator);
  if (rule === LEGACY_ROUNDING_RULE_VERSION) return divideRoundHalfAwayLegacy(numerator, denominator);
  throw new RangeError(`MONEY_ROUNDING_RULE_UNKNOWN: regra de arredondamento desconhecida (${String(rule).slice(0, 40)}).`);
}
