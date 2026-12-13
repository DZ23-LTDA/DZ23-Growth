/**
 * Centavos lidos do banco nas telas fiscais (auditoria Codex, lote TRADUTOR-2, achado 7). `sum(bigint)` no Postgres é
 * `numeric` (sem teto) e o repositório o lê como TEXTO para não passar por float; a conversão para `number` tem de conferir
 * o inteiro seguro do JavaScript (2^53 − 1) — acima disso `Number()` perderia centavos sem aviso. Fora da faixa, fracionado
 * ou não numérico: `FiscalAmountOutOfRangeError` (erro do servidor, com o campo), nunca valor arredondado.
 */

const INTEGER_TEXT = /^-?\d{1,30}$/u;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export class FiscalAmountOutOfRangeError extends Error {
  readonly code = 'FISCAL_AMOUNT_OUT_OF_RANGE';

  constructor(readonly field: string) {
    super(`FISCAL_AMOUNT_OUT_OF_RANGE (campo ${field}): o valor em centavos lido do banco não cabe no inteiro seguro. Nada foi arredondado.`);
    this.name = 'FiscalAmountOutOfRangeError';
  }
}

/** Centavos de uma coluna ou soma do banco (texto inteiro ou número inteiro); `null`/ausente = 0 (soma vazia). */
export function centsFromDb(value: string | number | bigint | null | undefined, field: string): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new FiscalAmountOutOfRangeError(field);
    return value === 0 ? 0 : value;
  }
  const big = typeof value === 'bigint' ? value : INTEGER_TEXT.test(value) ? BigInt(value) : null;
  if (big === null || big > MAX_SAFE || big < -MAX_SAFE) throw new FiscalAmountOutOfRangeError(field);
  return Number(big);
}
