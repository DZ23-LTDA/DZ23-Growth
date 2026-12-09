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
