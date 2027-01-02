import { createHash } from 'node:crypto';

import { applyEntry, averageUnitCostDisplay } from '../../../../shared/src/inventory-math.js';
import { PurchaseCostError, allocatePurchaseCosts } from '../../../../shared/src/purchase-cost.js';
import { InventoryMathError, multiplyQty, quantityToDecimalString } from '../../../../shared/src/quantity.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { purchaseFingerprint } from '../purchase-fingerprint.js';
import { PurchaseReceiptError } from './receipt.errors.js';

import type { StockPosition } from '../../../../shared/src/inventory-math.js';
import type { Divergence, DivergenceKind, Receipt, ReceiptHeaderCosts, ReceiptLine, ReceiptLineInput, ReceiptStockEffect } from './receipt.types.js';

/**
 * F5-C2: contas puras do recebimento (sem banco), usadas pelo serviço e provadas em `purchase-receipt-divergences.test.ts`.
 *
 * - Quantidade de estoque = `multiplyQty(qtyMilli, conversionFactor4)` (NBR 5891 em 3 casas; "CX com 12" = 120000).
 * - Produto da linha = `divideRoundHalfEven(qtyMilli × unitPriceCents, 1000)` (o mesmo do pedido, C1).
 * - Custo de aquisição = `allocatePurchaseCosts` (A5): produto − desconto + IPI + ST da linha + a parte do cabeçalho
 *   (frete, seguro, outras − desconto) rateada pelo líquido. Σ custos = Σ produtos − descontos + IPI + ST + cabeçalho,
 *   exato (maior resto).
 * - Divergências: por item do pedido (Σ das linhas do recebimento que o citam, dois lotes do mesmo item somam) a mais /
 *   a menos contra o saldo em aberto; preço diferente por linha; linha sem item do pedido = não pedido. Id determinístico
 *   (o mesmo conteúdo dá o mesmo id; outro saldo, outro id), então aceitar uma conferência velha não passa.
 * - previewHash: o que a pessoa decide e o custo INFORMADO; o custo médio estimado fica fora (R-F5-04).
 */
const KIND_ORDER: Readonly<Record<DivergenceKind, number>> = { quantidade_a_mais: 0, quantidade_a_menos: 1, preco_diferente: 2, item_nao_pedido: 3 };

export function receiptLineProductCents(qtyMilli: number, unitPriceCents: number): number {
  const value = divideRoundHalfEven(BigInt(qtyMilli) * BigInt(unitPriceCents), 1000n);
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_INVALID', 'Valor do item acima do limite seguro de centavos. Divida o recebimento.');
  return result;
}

/** `credits`: o crédito de imposto de cada linha (`receipt-credits.ts`), abatido do custo depois do rateio. */
export function computeReceiptLines(lines: ReadonlyArray<Omit<ReceiptLineInput, 'lot'> & { id: string }>, header: ReceiptHeaderCosts, credits?: readonly number[]):
  Array<{ id: string; stockQtyMilli: number; productCents: number; costCents: number }> {
  try {
    const shaped = lines.map((line) => ({ id: line.id, stockQtyMilli: multiplyQty(line.qtyMilli, line.conversionFactor4), productCents: receiptLineProductCents(line.qtyMilli, line.unitPriceCents) }));
    const costs = allocatePurchaseCosts(lines.map((line, index) => ({
      lineId: line.id, productCents: shaped[index]!.productCents, discountCents: line.discountCents, freightCents: null, insuranceCents: null, otherCents: null,
      ipiCents: line.ipiCents, icmsStCents: line.icmsStCents, ...(credits ? { recoverableCreditCents: credits[index]! } : {}),
    })), header);
    const computed = shaped.map((item, index) => {
      if (item.stockQtyMilli <= 0) throw new PurchaseReceiptError('PURCHASE_RECEIPT_INVALID', 'A quantidade convertida para o estoque ficou zero. Confira a quantidade e o fator de conversão.');
      return { ...item, costCents: costs[index]!.costCents };
    });
    assertReceiptTotals(computed);
    return computed;
  } catch (error) {
    if (error instanceof PurchaseCostError) throw new PurchaseReceiptError('PURCHASE_RECEIPT_COST_INVALID', error.message, { field: error.field ?? null, reason: error.code });
    if (error instanceof InventoryMathError) throw new PurchaseReceiptError('PURCHASE_RECEIPT_INVALID', error.message, { reason: error.code });
    throw error;
  }
}

/** Teto do total dos produtos do recebimento (o mesmo do CHECK `goods_cents`, R$ 999.999.999.999,99). */
export const RECEIPT_MAX_GOODS_CENTS = 99_999_999_999_999n;
/** Teto do custo total (o mesmo do CHECK `total_cost_cents`: o maior inteiro seguro do JavaScript). */
export const RECEIPT_MAX_COST_CENTS = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * FIX-F5-O3 (B1): a soma dos itens não tem teto por linha — dois itens no teto passavam e o banco recusava (500). Soma em
 * BigInt (exata) e recusa com 422 em português antes de gravar. FIX-F5-O3b (B1): cada teto com a SUA mensagem (antes o do
 * custo citava o limite dos produtos).
 */
export function assertReceiptTotals(lines: ReadonlyArray<{ productCents: number; costCents: number }>): void {
  const goods = lines.reduce((sum, line) => sum + BigInt(line.productCents), 0n);
  const cost = lines.reduce((sum, line) => sum + BigInt(line.costCents), 0n);
  const details = { goodsCents: goods.toString(), totalCostCents: cost.toString() };
  if (goods > RECEIPT_MAX_GOODS_CENTS) {
    throw new PurchaseReceiptError('PURCHASE_RECEIPT_INVALID',
      'O total dos produtos do recebimento passa do limite de R$ 999.999.999.999,99. Divida a entrada em mais de um recebimento.', details);
  }
  if (cost > RECEIPT_MAX_COST_CENTS) {
    throw new PurchaseReceiptError('PURCHASE_RECEIPT_INVALID',
      'O custo total do recebimento (produtos, despesas e impostos) passa do limite de R$ 90.071.992.547.409,91. Divida a entrada em mais de um recebimento.', details);
  }
}

/** Id determinístico (formato UUID, versão 8) do conteúdo da divergência. */
export function divergenceId(receiptId: string, lineId: string, kind: DivergenceKind, expected: string, received: string): string {
  const hex = createHash('sha256').update(`purchase-receipt-divergence:v1|${receiptId}|${lineId}|${kind}|${expected}|${received}`, 'utf8').digest('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export type OrderLineState = { id: string; productId: string; qtyMilli: number; receivedQtyMilli: number; unitPriceCents: number };
type DivergenceLine = Pick<ReceiptLine, 'id' | 'orderLineId' | 'productId' | 'qtyMilli' | 'unitPriceCents'>;

const qtyText = (qtyMilli: number) => quantityToDecimalString(qtyMilli);

export function computeDivergences(receiptId: string, lines: readonly DivergenceLine[], orderLines: readonly OrderLineState[] | null): Divergence[] {
  const found: Array<{ position: number; kind: DivergenceKind; lineId: string; expected: string; received: string }> = [];
  const byOrderLine = new Map<string, { position: number; lineId: string; qtyMilli: number }>();
  const orderLineOf = new Map((orderLines ?? []).map((line) => [line.id, line]));
  lines.forEach((line, position) => {
    const orderLine = line.orderLineId === null ? undefined : orderLineOf.get(line.orderLineId);
    if (!orderLine) {
      found.push({ position, kind: 'item_nao_pedido', lineId: line.id, expected: qtyText(0), received: qtyText(line.qtyMilli) });
      return;
    }
    const group = byOrderLine.get(orderLine.id);
    if (group) group.qtyMilli += line.qtyMilli;
    else byOrderLine.set(orderLine.id, { position, lineId: line.id, qtyMilli: line.qtyMilli });
    if (line.unitPriceCents !== orderLine.unitPriceCents) {
      found.push({ position, kind: 'preco_diferente', lineId: line.id, expected: String(orderLine.unitPriceCents), received: String(line.unitPriceCents) });
    }
  });
  for (const [orderLineId, group] of byOrderLine) {
    const orderLine = orderLineOf.get(orderLineId)!;
    const remaining = Math.max(0, orderLine.qtyMilli - orderLine.receivedQtyMilli);
    if (group.qtyMilli === remaining) continue;
    found.push({ position: group.position, kind: group.qtyMilli > remaining ? 'quantidade_a_mais' : 'quantidade_a_menos', lineId: group.lineId,
      expected: qtyText(remaining), received: qtyText(group.qtyMilli) });
  }
  return found
    .sort((left, right) => left.position - right.position || KIND_ORDER[left.kind] - KIND_ORDER[right.kind])
    .map(({ kind, lineId, expected, received }) => ({
      id: divergenceId(receiptId, lineId, kind, expected, received), kind, lineId, expected, received, blocking: kind !== 'quantidade_a_menos', acceptedAt: null, acceptedBy: null,
    }));
}

/**
 * Conferência do pedido JÁ TRAVADO (T6): soma por item do pedido e, se o recebido passar do pedido, exige a divergência
 * "a mais" ACEITA com o MESMO saldo em aberto de agora (se outra entrada mudou o saldo depois da conferência, recusa).
 */
export function checkOrderReceiving(lines: readonly Pick<ReceiptLine, 'id' | 'orderLineId' | 'qtyMilli'>[], divergences: readonly Divergence[], orderLines: readonly OrderLineState[]):
  { ok: true; increments: Array<{ lineId: string; qtyMilli: number }>; allReceived: boolean } | { ok: false; orderLineId: string; remaining: string; receiving: string } {
  const sums = new Map<string, { qtyMilli: number; firstLineId: string }>();
  for (const line of lines) {
    if (line.orderLineId === null) continue;
    const current = sums.get(line.orderLineId);
    if (current) current.qtyMilli += line.qtyMilli;
    else sums.set(line.orderLineId, { qtyMilli: line.qtyMilli, firstLineId: line.id });
  }
  const increments: Array<{ lineId: string; qtyMilli: number }> = [];
  const after = new Map<string, number>();
  for (const orderLine of [...orderLines].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))) {
    const sum = sums.get(orderLine.id);
    const received = orderLine.receivedQtyMilli + (sum?.qtyMilli ?? 0);
    after.set(orderLine.id, received);
    if (!sum) continue;
    const remaining = Math.max(0, orderLine.qtyMilli - orderLine.receivedQtyMilli);
    if (received > orderLine.qtyMilli) {
      const accepted = divergences.some((item) => item.kind === 'quantidade_a_mais' && item.lineId === sum.firstLineId && item.acceptedAt !== null
        && item.expected === qtyText(remaining) && item.received === qtyText(sum.qtyMilli));
      if (!accepted) return { ok: false, orderLineId: orderLine.id, remaining: qtyText(remaining), receiving: qtyText(sum.qtyMilli) };
    }
    increments.push({ lineId: orderLine.id, qtyMilli: sum.qtyMilli });
  }
  for (const orderLineId of sums.keys()) {
    if (!after.has(orderLineId)) return { ok: false, orderLineId, remaining: qtyText(0), receiving: qtyText(sums.get(orderLineId)!.qtyMilli) };
  }
  const allReceived = orderLines.every((line) => (after.get(line.id) ?? line.receivedQtyMilli) >= line.qtyMilli);
  return { ok: true, increments, allReceived };
}

/** previewHash do confirm: recebimento, versão, itens, quantidades, lotes, custo informado e divergências (sem custo médio). */
export function receiptPreviewHash(receipt: Receipt): string {
  return purchaseFingerprint({
    kind: 'purchase-receipt-confirm:v1',
    id: receipt.id,
    version: receipt.version,
    status: receipt.status,
    purchaseOrderId: receipt.purchaseOrderId,
    supplierPartyId: receipt.supplierPartyId,
    locationId: receipt.locationId,
    header: { freightCents: receipt.header.freightCents, insuranceCents: receipt.header.insuranceCents, otherCents: receipt.header.otherCents, discountCents: receipt.header.discountCents },
    goodsCents: receipt.goodsCents,
    totalCostCents: receipt.totalCostCents,
    lines: receipt.lines.map((line) => ({
      id: line.id, lineNo: line.lineNo, orderLineId: line.orderLineId, productId: line.productId, qtyMilli: line.qtyMilli, purchaseUnit: line.purchaseUnit,
      conversionFactor4: line.conversionFactor4, stockQtyMilli: line.stockQtyMilli, unitPriceCents: line.unitPriceCents, discountCents: line.discountCents,
      ipiCents: line.ipiCents, icmsStCents: line.icmsStCents, productCents: line.productCents, costCents: line.costCents,
      lot: line.lot ? { code: line.lot.code, expiresOn: line.lot.expiresOn ?? null, manufacturedOn: line.lot.manufacturedOn ?? null } : null,
      // F5-C3: só a linha do XML leva o nItem (a do recebimento manual fica com o mesmo hash de antes).
      xmlItemNumber: line.xmlItemNumber ?? undefined,
      // Só a linha com os dados da nota de papel leva o imposto: as outras ficam com o mesmo hash de antes.
      invoiceTax: line.invoiceTax ?? undefined,
    })),
    divergences: receipt.divergences.map((item) => ({ id: item.id, kind: item.kind, lineId: item.lineId, expected: item.expected, received: item.received, blocking: item.blocking })),
  });
}

/** Custo médio da empresa depois de cada entrada, ESTIMADO sobre a posição de agora (linhas do mesmo produto acumulam). */
export function estimateStockEffects(lines: readonly ReceiptLine[], positions: ReadonlyMap<string, StockPosition>): ReceiptStockEffect[] {
  const running = new Map<string, StockPosition>();
  return lines.map((line) => {
    const current = running.get(line.productId) ?? positions.get(line.productId) ?? { qtyMilli: 0, valueCents: 0 };
    const next = applyEntry(current, line.stockQtyMilli, line.costCents);
    running.set(line.productId, next);
    return { lineId: line.id, productId: line.productId, qtyMilli: line.stockQtyMilli, valueCents: line.costCents, estimatedAverageCost: averageUnitCostDisplay(next) };
  });
}

/** R-F5-08: quem não pode ver custo recebe só a quantidade (o servidor omite os campos). */
export function shapeStockEffects(effects: readonly ReceiptStockEffect[], costVisible: boolean): Array<Partial<ReceiptStockEffect> & Pick<ReceiptStockEffect, 'lineId' | 'productId' | 'qtyMilli'>> {
  if (costVisible) return effects.map((effect) => ({ ...effect }));
  return effects.map(({ lineId, productId, qtyMilli }) => ({ lineId, productId, qtyMilli }));
}
