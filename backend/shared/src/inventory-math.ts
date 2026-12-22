/**
 * F5-A5 (ADR-0007 §3–§5; decisões 3 e 4 do plano da F5): custo médio ponderado móvel por empresa e produto, guardado
 * como VALOR TOTAL do estoque em centavos (`inventory_item_stock.stock_value_cents`). Nunca se grava custo unitário.
 *
 *   entrada:  valor += valorEntrada; qtd += qtdEntrada
 *   saída:    valorSaída = qtd == qtdSaída ? valor : divideRoundHalfEven(valor × qtdSaída, qtd)   (NBR 5891)
 *   estorno / devolução de venda: volta pelo valor EXATO da saída original (proporcional; a última parte leva o resto)
 *   devolução de compra: sai pelo custo da entrada original, limitado ao valor em estoque (o excesso é diferença de custo)
 *
 * Invariantes garantidos por toda função daqui: qtd ≥ 0; valor ≥ 0; qtd == 0 ⇒ valor == 0 (o centavo nunca fica
 * órfão); valor == Σ dos valores com sinal das operações. Quantidade em milésimos (`quantity.ts`); dinheiro em centavos
 * inteiros seguros (ADR-0001). Toda multiplicação passa por BigInt; o arredondamento é só o `divideRoundHalfEven`.
 */

import { divideRoundHalfEven } from './rounding.js';
import { assertQtyMilli, formatQuantityBR, fromQtyBig, InventoryMathError, MAX_QTY_MILLI } from './quantity.js';

export interface StockPosition {
  qtyMilli: number;
  valueCents: number;
}

/** Posição de um produto sem estoque (qtd 0, valor 0). */
export const EMPTY_STOCK_POSITION: Readonly<StockPosition> = Object.freeze({ qtyMilli: 0, valueCents: 0 });

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
/** Custo unitário exibido em reais com 4 casas: valorCents/100 ÷ qtdMilli/1000 = valorCents × 10 / qtdMilli. */
const DISPLAY_SCALE_BIG = 10n * 10_000n;

/**
 * Entrada (compra, estorno de saída, devolução de venda, transferência que chega, produção): soma quantidade e valor.
 * `qtyMilli = 0` só vale como complemento de custo (por exemplo, frete que chegou depois) de um estoque que existe.
 */
export function applyEntry(pos: StockPosition, qtyMilli: number, valueCents: number): StockPosition {
  const current = assertPosition(pos);
  const qty = assertQtyMilli(qtyMilli, 'qtyMilli');
  const value = assertValueCents(valueCents, 'valueCents');
  if (qty === 0 && (value === 0 || current.qtyMilli === 0)) {
    throw new InventoryMathError(
      'INVENTORY_QUANTITY_INVALID',
      'Entrada sem quantidade: informe a quantidade que entrou. Sem quantidade, só vale complemento de custo de um produto que tem saldo.',
      'qtyMilli',
    );
  }
  return {
    qtyMilli: fromQtyBig(BigInt(current.qtyMilli) + BigInt(qty)),
    valueCents: fromValueBig(BigInt(current.valueCents) + BigInt(value)),
  };
}

/**
 * Valor (positivo) que sai do estoque numa saída pelo custo médio: `divideRoundHalfEven(valor × qtdSaída, qtdSaldo)`;
 * a saída que zera o saldo leva o valor inteiro. Saída maior que o saldo → `INVENTORY_INSUFFICIENT_STOCK`.
 */
export function outflowValue(pos: StockPosition, qtyMilli: number): number {
  const current = assertPosition(pos);
  const qty = assertOutflowQty(current, qtyMilli);
  if (qty === current.qtyMilli) return current.valueCents;
  return fromValueBig(divideRoundHalfEven(BigInt(current.valueCents) * BigInt(qty), BigInt(current.qtyMilli)));
}

/**
 * Saída pelo custo médio (venda, consumo, ajuste para menos, transferência que sai). `valueCents` é o valor que SAI
 * (positivo, o mesmo de `outflowValue`); o movimento do razão grava `−valueCents`.
 */
export function applyOutflow(pos: StockPosition, qtyMilli: number): { pos: StockPosition; valueCents: number } {
  const valueCents = outflowValue(pos, qtyMilli);
  const current = assertPosition(pos);
  return {
    pos: { qtyMilli: current.qtyMilli - qtyMilli, valueCents: current.valueCents - valueCents },
    valueCents,
  };
}

/**
 * Saída por um valor dado (devolução de compra pelo custo da entrada original, ADR-0007 §4). O valor que sai é
 * limitado ao valor em estoque; a saída que zera o saldo leva TODO o valor restante (o centavo nunca fica órfão).
 * `costDifferenceCents = desejado − efetivo`, com sinal (positivo: faltou valor em estoque porque parte já saiu por
 * venda; negativo: a saída que zerou levou mais que o desejado). A diferença NÃO é linha do razão (o razão continua =
 * valor do estoque): vai para `purchase_return_lines` (C5) e para o evento `inventory.purchase_return.posted` (H1).
 * `valueCents` é o valor que SAI (positivo); o movimento grava `−valueCents`.
 */
export function applyValuedOutflow(
  pos: StockPosition,
  qtyMilli: number,
  desiredValueCents: number,
): { pos: StockPosition; valueCents: number; costDifferenceCents: number } {
  const current = assertPosition(pos);
  const qty = assertOutflowQty(current, qtyMilli);
  const desired = assertValueCents(desiredValueCents, 'desiredValueCents');
  const zeroes = qty === current.qtyMilli;
  const valueCents = zeroes ? current.valueCents : Math.min(desired, current.valueCents);
  return {
    pos: { qtyMilli: current.qtyMilli - qty, valueCents: current.valueCents - valueCents },
    valueCents,
    costDifferenceCents: desired - valueCents,
  };
}

/**
 * Valor de uma parte de uma operação original (devolução parcial de venda pelo valor da saída; devolução parcial de
 * compra pelo custo da entrada): `divideRoundHalfEven(valorOriginal × qtdParte, qtdOriginal)`, LIMITADO ao valor que
 * ainda não voltou; a parte que completa a quantidade original leva o resto exato. A soma das partes é sempre o valor
 * original, nenhuma parte é negativa.
 */
export function proportionalValue(
  originalValueCents: number,
  originalQtyMilli: number,
  partQtyMilli: number,
  alreadyReturnedQtyMilli: number,
  alreadyReturnedValueCents: number,
): number {
  const originalValue = assertValueCents(originalValueCents, 'originalValueCents');
  const originalQty = assertQtyMilli(originalQtyMilli, 'originalQtyMilli');
  const part = assertQtyMilli(partQtyMilli, 'partQtyMilli');
  const returnedQty = assertQtyMilli(alreadyReturnedQtyMilli, 'alreadyReturnedQtyMilli');
  const returnedValue = assertValueCents(alreadyReturnedValueCents, 'alreadyReturnedValueCents');
  if (originalQty === 0 || part === 0) {
    throw new InventoryMathError(
      'INVENTORY_QUANTITY_INVALID',
      'Devolução sem quantidade: a operação original e a parte devolvida precisam ter quantidade maior que zero.',
      originalQty === 0 ? 'originalQtyMilli' : 'partQtyMilli',
    );
  }
  if (returnedQty + part > originalQty || returnedValue > originalValue) {
    throw new InventoryMathError(
      'INVENTORY_RETURN_EXCEEDS_ORIGINAL',
      `Devolução maior que a operação original: saiu ${formatQuantityBR(originalQty)}, já voltou ${formatQuantityBR(returnedQty)} e a parte pedida é ${formatQuantityBR(part)}. Reduza a quantidade devolvida.`,
      'partQtyMilli',
    );
  }
  const remainingValue = originalValue - returnedValue;
  if (returnedQty + part === originalQty) return remainingValue;
  const share = fromValueBig(divideRoundHalfEven(BigInt(originalValue) * BigInt(part), BigInt(originalQty)));
  return Math.min(share, remainingValue);
}

/**
 * F5-B5 (ADR-0007 §2.6 (2) e §5): valor da SOBRA de inventário (ajuste para mais sem vínculo). Entra pela quantidade × custo
 * médio da ÚLTIMA posição não zerada, numa fórmula só: `divideRoundHalfEven(valorRef × qtdSobra, qtdRef)` (NBR 5891). A
 * referência é a posição atual se a quantidade é > 0; com saldo zero, a do movimento mais recente do caminho novo com saldo
 * > 0 (o razão lê); `null` se o produto nunca teve posição — aí valor 0 e custo desconhecido. Sobra MAIOR que o saldo é
 * aceita (é multiplicação pelo custo médio, não saída).
 */
export function surplusValue(reference: StockPosition | null, surplusQtyMilli: number): { valueCents: number; costUnknown: boolean } {
  const qty = assertQtyMilli(surplusQtyMilli, 'surplusQtyMilli');
  if (qty === 0) {
    throw new InventoryMathError('INVENTORY_QUANTITY_INVALID', 'Sobra sem quantidade: informe a quantidade que sobrou (maior que zero).', 'surplusQtyMilli');
  }
  if (reference === null) return { valueCents: 0, costUnknown: true };
  const current = assertPosition(reference);
  if (current.qtyMilli === 0) {
    throw new InventoryMathError(
      'INVENTORY_POSITION_INVALID',
      'A posição de referência da sobra precisa ter saldo maior que zero (a atual ou a última não zerada). Rode a conferência do estoque.',
      'reference',
    );
  }
  return { valueCents: fromValueBig(divideRoundHalfEven(BigInt(current.valueCents) * BigInt(qty), BigInt(current.qtyMilli))), costUnknown: false };
}

/** Custo unitário médio em reais com 4 casas, SÓ para exibir ("11.0000"); NBR 5891 na 4ª casa; sem saldo → "0.0000". */
export function averageUnitCostDisplay(pos: StockPosition): string {
  const current = assertPosition(pos);
  if (current.qtyMilli === 0) return '0.0000';
  const scaled = divideRoundHalfEven(BigInt(current.valueCents) * DISPLAY_SCALE_BIG, BigInt(current.qtyMilli));
  const integer = (scaled / 10_000n).toString();
  const decimal = (scaled % 10_000n).toString().padStart(4, '0');
  return `${integer}.${decimal}`;
}

function assertPosition(pos: StockPosition): StockPosition {
  const valid = typeof pos === 'object' && pos !== null
    && typeof pos.qtyMilli === 'number' && Number.isSafeInteger(pos.qtyMilli) && pos.qtyMilli >= 0
    && pos.qtyMilli <= MAX_QTY_MILLI
    && typeof pos.valueCents === 'number' && Number.isSafeInteger(pos.valueCents) && pos.valueCents >= 0
    && !(pos.qtyMilli === 0 && pos.valueCents !== 0);
  if (!valid) {
    throw new InventoryMathError(
      'INVENTORY_POSITION_INVALID',
      'Saldo do produto fora do formato: quantidade e valor precisam ser inteiros maiores ou iguais a zero, a quantidade cabe no limite do estoque (999.999.999.999,999) e saldo zerado não pode ter valor. Rode a conferência do estoque.',
      'pos',
    );
  }
  return { qtyMilli: pos.qtyMilli === 0 ? 0 : pos.qtyMilli, valueCents: pos.valueCents === 0 ? 0 : pos.valueCents };
}

function assertOutflowQty(current: StockPosition, qtyMilli: number): number {
  const qty = assertQtyMilli(qtyMilli, 'qtyMilli');
  if (qty === 0) {
    throw new InventoryMathError('INVENTORY_QUANTITY_INVALID', 'Saída sem quantidade: informe a quantidade que sai.', 'qtyMilli');
  }
  if (qty > current.qtyMilli) {
    throw new InventoryMathError(
      'INVENTORY_INSUFFICIENT_STOCK',
      `Saldo insuficiente: em mãos ${formatQuantityBR(current.qtyMilli)}, pedido ${formatQuantityBR(qty)}. Lance a entrada do produto ou reduza a quantidade.`,
      'qtyMilli',
    );
  }
  return qty;
}

function assertValueCents(value: number, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new InventoryMathError(
      'INVENTORY_VALUE_INVALID',
      `Valor fora do formato em ${field}: use centavos inteiros maiores ou iguais a zero.`,
      field,
    );
  }
  return value === 0 ? 0 : value;
}

function fromValueBig(value: bigint): number {
  if (value > MAX_SAFE_BIG || value < 0n) {
    throw new InventoryMathError(
      'INVENTORY_VALUE_INVALID',
      'Valor do estoque acima do limite seguro de centavos. Divida a operação em partes menores.',
      'valueCents',
    );
  }
  return value === 0n ? 0 : Number(value);
}
