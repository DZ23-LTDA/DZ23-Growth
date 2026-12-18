import { createHash } from 'node:crypto';

import { MAX_MONEY_CENTS, allocateProportionally, sumCents } from '../../../../shared/src/money.js';
import { MAX_QTY_MILLI } from '../../../../shared/src/quantity.js';
import { divideRoundHalfAwayLegacy, divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { CARD_METHODS, POS_PAYMENT_METHODS, SaleV2Error } from './sale-v2.types.js';

import type { PosPaymentMethod } from '../pos.types.js';
import type { PosSaleV2Input, PosSaleV2ItemInput, PosSaleV2PaymentInput } from './sale-v2.types.js';

/**
 * F5-D3: contas da venda do PDV v2, puras (sem banco), tudo em centavos e milésimos inteiros (ADR-0001, ADR-0008 §2.3).
 *
 * - Linha: `divideRoundHalfEven(qtd × preço, 1000)` (NBR 5891) − desconto da linha (desconto ≤ bruto da linha).
 * - Subtotal = Σ linhas; desconto do cabeçalho ≤ subtotal, rateado pelas linhas por `allocateProportionally` (só para mostrar);
 *   total = subtotal − desconto do cabeçalho.
 * - Pagamentos: `Σ pagamentos − troco = total` (senão 422 POS_PAYMENTS_MISMATCH); troco só de dinheiro, no máximo o dinheiro
 *   entregue (teto; senão 422 POS_CHANGE_INVALID). Forma em dinheiro que o troco zera não vai ao financeiro (valor líquido 0).
 * - Chave idempotente derivada (ADR-0008 §2.6): `pos-v2:<deviceId>:<clientSaleId>` — igual online e offline.
 * - Impressão digital (ADR-0008 §2.6): SHA-256 de `"pos-sale-v2:" + JSON canônico` do conteúdo comercial; FORA: o envelope offline.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const isMethod = (value: unknown): value is PosPaymentMethod => typeof value === 'string' && (POS_PAYMENT_METHODS as readonly string[]).includes(value);

function invalid(message: string, details?: Record<string, unknown>): SaleV2Error {
  return new SaleV2Error('POS_SALE_INVALID', message, details);
}

function cents(value: unknown, field: string, { positive }: { positive: boolean }): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_MONEY_CENTS || (positive && value === 0)) {
    throw invalid(`${field}: use um valor em centavos inteiro${positive ? ' maior que zero' : ', zero ou positivo'}.`, { field });
  }
  return value;
}

/** Chave idempotente da venda v2: `pos-v2:<deviceId>:<clientSaleId>` (UUIDs em minúsculas; cabe em 16–128). */
export function deriveSaleIdempotencyKey(deviceId: string, clientSaleId: string): string {
  if (!isUuid(deviceId)) throw invalid('Aparelho (deviceId): use o id do aparelho no formato UUID.', { field: 'deviceId' });
  if (!isUuid(clientSaleId)) throw invalid('Venda do aparelho (clientSaleId): use o id do carrinho no formato UUID.', { field: 'clientSaleId' });
  return `pos-v2:${deviceId.toLowerCase()}:${clientSaleId.toLowerCase()}`;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const lower = (value: string | undefined | null): string | null => (typeof value === 'string' && value !== '' ? value.toLowerCase() : null);
const textOrNull = (value: string | undefined | null): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/**
 * Impressão digital da venda v2 (ADR-0008 §2.6): `terminalId`, `shiftId`, `clientId`, `vendor`, itens na ordem enviada
 * (`productId`, `qtyMilli`, `unitPriceCents`, `discountCents`, `lotId`), `discountCents`, pagamentos na ordem (`method`,
 * `amountCents`, `installments`, `tefTransactionId`), `changeCents`, `observations`. Fora: `soldAt` e a marca offline.
 */
export function saleV2Fingerprint(input: Omit<PosSaleV2Input, 'deviceId' | 'clientSaleId' | 'offline'>): string {
  return sha256(`pos-sale-v2:${canonicalJson({
    terminalId: lower(input.terminalId),
    shiftId: lower(input.shiftId),
    clientId: textOrNull(input.clientId),
    vendor: textOrNull(input.vendor),
    items: input.items.map((item) => ({
      productId: lower(item.productId), qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, discountCents: item.discountCents, lotId: lower(item.lotId),
    })),
    discountCents: input.discountCents,
    payments: input.payments.map((payment) => ({
      method: payment.method, amountCents: payment.amountCents, installments: payment.installments ?? null, tefTransactionId: lower(payment.tefTransactionId),
    })),
    changeCents: input.changeCents,
    observations: textOrNull(input.observations),
  })}`);
}

/** Impressão digital da rota antiga (reais → o que ela recebeu, normalizado): outra chave de domínio, a mesma regra. */
export function legacySaleFingerprint(input: Record<string, unknown>): string {
  return sha256(`pos-sale-legacy:${canonicalJson(input)}`);
}

export interface SaleTotals {
  lines: Array<{ grossCents: number; discountCents: number; totalCents: number; headerDiscountCents: number }>;
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
}

/** Totais da venda no servidor (ADR-0008 §2.3). Exemplo: 1,500 × R$ 33,33 = 4999,5 → 5000 (meio-par). */
export function computeSaleTotals(items: readonly PosSaleV2ItemInput[], headerDiscountCents: number): SaleTotals {
  if (!Array.isArray(items) || items.length === 0 || items.length > 500) throw invalid('Itens: informe de 1 a 500 itens.', { field: 'items' });
  const lines = items.map((item, index) => {
    if (!isUuid(item.productId)) throw invalid(`Item ${index + 1}: produto fora do formato (UUID).`, { field: `items.${index}.productId` });
    if (typeof item.qtyMilli !== 'number' || !Number.isSafeInteger(item.qtyMilli) || item.qtyMilli <= 0 || item.qtyMilli > MAX_QTY_MILLI) {
      throw invalid(`Item ${index + 1}: quantidade em milésimos inteiros maior que zero (1,500 = 1500).`, { field: `items.${index}.qtyMilli` });
    }
    if (item.lotId !== undefined && item.lotId !== null && !isUuid(item.lotId)) throw invalid(`Item ${index + 1}: lote fora do formato (UUID).`, { field: `items.${index}.lotId` });
    const unitPriceCents = cents(item.unitPriceCents, `Item ${index + 1}: preço`, { positive: false });
    const discountCents = cents(item.discountCents, `Item ${index + 1}: desconto`, { positive: false });
    const gross = divideRoundHalfEven(BigInt(item.qtyMilli) * BigInt(unitPriceCents), 1000n);
    if (gross > BigInt(MAX_MONEY_CENTS)) throw invalid(`Item ${index + 1}: valor da linha acima do limite.`, { field: `items.${index}` });
    const grossCents = Number(gross);
    if (discountCents > grossCents) throw new SaleV2Error('POS_DISCOUNT_INVALID', `Item ${index + 1}: o desconto é maior que o valor da linha.`, { line: index + 1 });
    return { grossCents, discountCents, totalCents: grossCents - discountCents };
  });
  const subtotalCents = sumCents(lines.map((line) => line.totalCents));
  const discountCents = cents(headerDiscountCents, 'Desconto da venda', { positive: false });
  if (discountCents > subtotalCents) throw new SaleV2Error('POS_DISCOUNT_INVALID');
  const shares = discountCents > 0 ? allocateProportionally(discountCents, lines.map((line) => line.totalCents)) : lines.map(() => 0);
  return {
    lines: lines.map((line, index) => ({ ...line, headerDiscountCents: shares[index]! })),
    subtotalCents,
    discountCents,
    totalCents: subtotalCents - discountCents,
  };
}

/**
 * FIX-F5-O4 (M4): o total como a TELA antiga calcula (`src/lib/money.ts`, `cartTotals`): cada linha arredondada com o meio
 * para CIMA (meio longe do zero, `divideRoundHalfAwayLegacy`, em BigInt — sem o ponto flutuante da tela), menos o desconto da
 * linha; total = subtotal − desconto do cabeçalho (nunca negativo). Só para CONFERIR o que a rota antiga recebe: o que se
 * grava é sempre `computeSaleTotals` (meio-par, NBR 5891). Ex.: 0,5 × R$ 5,25 = 262,5 → tela 263, servidor 262.
 */
export function legacyScreenTotals(items: readonly PosSaleV2ItemInput[], headerDiscountCents: number): { subtotalCents: number; totalCents: number } {
  const subtotalCents = items.reduce((sum, item) => sum + Number(divideRoundHalfAwayLegacy(BigInt(item.qtyMilli) * BigInt(item.unitPriceCents), 1000n)) - Math.max(0, item.discountCents), 0);
  return { subtotalCents, totalCents: Math.max(0, subtotalCents - Math.max(0, headerDiscountCents)) };
}

/**
 * FIX-F5-O4 (M4) / FIX-F5-O4b (M2): os pagamentos da rota antiga conferidos contra o total do SERVIDOR (o que fica gravado) e
 * ajustados a ele, para venda, pagamentos, caixa e título baterem com o centavo:
 * - a soma pode ficar no máximo 1 centavo ABAIXO do servidor (a folga de sempre do caminho antigo, R-F5-14); a falta entra no
 *   último pagamento que NÃO é dinheiro (a gaveta não fica abaixo do registrado) — só dinheiro: no último pagamento;
 * - a soma pode ficar ACIMA do servidor em até 1 centavo ou, no empate da tela, até a diferença tela − servidor
 *   (`screenTotalCents`, a tela arredonda cada linha com o meio para cima); a sobra sai do DINHEIRO (do último para o
 *   primeiro); o que o dinheiro não cobre sai do último pagamento só se for 1 centavo;
 * - fora disso → 422 POS_PAYMENTS_MISMATCH (a rota antiga responde com o código que publicou). Forma que zera sai da lista.
 */
export function fitLegacyPayments<T extends { method: PosPaymentMethod; amountCents: number }>(payments: readonly T[], totalCents: number, screenTotalCents: number): T[] {
  const fitted = payments.map((payment) => ({ ...payment }));
  const paidCents = sumCents(fitted.map((payment) => payment.amountCents));
  const mismatch = () => new SaleV2Error('POS_PAYMENTS_MISMATCH', undefined, { paidCents, totalCents, screenTotalCents });
  const difference = paidCents - totalCents;
  const allowedExcess = Math.max(1, screenTotalCents - totalCents);
  if (fitted.length === 0 || difference < -1 || difference > allowedExcess) throw mismatch();
  if (difference < 0) {
    const nonCash = fitted.map((payment, index) => (payment.method === 'dinheiro' ? -1 : index)).filter((index) => index >= 0);
    fitted[nonCash.length > 0 ? nonCash[nonCash.length - 1]! : fitted.length - 1]!.amountCents -= difference;
  } else {
    let excess = difference;
    for (let index = fitted.length - 1; index >= 0 && excess > 0; index -= 1) {
      if (fitted[index]!.method !== 'dinheiro') continue;
      const taken = Math.min(excess, fitted[index]!.amountCents);
      fitted[index]!.amountCents -= taken;
      excess -= taken;
    }
    if (excess > 1) throw mismatch();
    if (excess === 1) {
      let last = fitted.length - 1;
      while (last >= 0 && fitted[last]!.amountCents === 0) last -= 1;
      if (last < 0) throw mismatch();
      fitted[last]!.amountCents -= 1;
    }
  }
  // Junção O5 (pendência a): saída ÚNICA — a forma que zera sai da lista também no ramo de 1 centavo abaixo.
  return fitted.filter((payment) => payment.amountCents > 0);
}

export interface CheckedPayments {
  payments: Array<{ method: PosPaymentMethod; amountCents: number; installments: number | null; tefTransactionId: string | null }>;
  cashDeliveredCents: number;
  changeCents: number;
  /** Pagamentos líquidos (o troco sai do dinheiro, do último pagamento em dinheiro para trás): o que vai para o financeiro. */
  net: Array<{ method: PosPaymentMethod; amountCents: number; installments: number | null }>;
}

/**
 * Confere pagamentos e troco contra o total do servidor. `toleranceCents` só para a rota antiga (R-F5-14: diferença de no
 * máximo 1 centavo, do arredondamento em reais do caminho antigo, que não tem troco).
 */
export function checkPayments(payments: readonly PosSaleV2PaymentInput[], changeCents: number, totalCents: number, options: { toleranceCents?: number } = {}): CheckedPayments {
  if (!Array.isArray(payments) || payments.length === 0 || payments.length > 20) throw invalid('Pagamentos: informe de 1 a 20 formas.', { field: 'payments' });
  const checked = payments.map((payment, index) => {
    if (!isMethod(payment.method)) throw invalid(`Pagamento ${index + 1}: forma desconhecida.`, { field: `payments.${index}.method` });
    const amountCents = cents(payment.amountCents, `Pagamento ${index + 1}: valor`, { positive: true });
    const installments = payment.installments === undefined || payment.installments === null ? null : payment.installments;
    if (installments !== null && (!Number.isSafeInteger(installments) || installments < 1 || installments > 120)) {
      throw invalid(`Pagamento ${index + 1}: parcelas de 1 a 120.`, { field: `payments.${index}.installments` });
    }
    // FIX-F5-O4 (B2): parcelas só existem no cartão de crédito.
    if (installments !== null && payment.method !== 'credito') {
      throw invalid(`Pagamento ${index + 1}: parcelas só no cartão de crédito; tire as parcelas desta forma de pagamento.`, { field: `payments.${index}.installments` });
    }
    const tef = payment.tefTransactionId === undefined || payment.tefTransactionId === null ? null : payment.tefTransactionId;
    if (tef !== null && (!isUuid(tef) || !CARD_METHODS.has(payment.method))) {
      throw invalid(`Pagamento ${index + 1}: a cobrança da maquininha só vale em débito ou crédito, com o id da cobrança.`, { field: `payments.${index}.tefTransactionId` });
    }
    return { method: payment.method, amountCents, installments, tefTransactionId: tef === null ? null : tef.toLowerCase() };
  });
  const change = cents(changeCents, 'Troco', { positive: false });
  const paid = sumCents(checked.map((payment) => payment.amountCents));
  const cashDeliveredCents = sumCents(checked.filter((payment) => payment.method === 'dinheiro').map((payment) => payment.amountCents));
  if (change > cashDeliveredCents) {
    throw new SaleV2Error('POS_CHANGE_INVALID', undefined, { changeCents: change, cashDeliveredCents });
  }
  const tolerance = options.toleranceCents ?? 0;
  if (Math.abs(paid - change - totalCents) > tolerance) {
    throw new SaleV2Error('POS_PAYMENTS_MISMATCH', undefined, { paidCents: paid, changeCents: change, totalCents });
  }
  const net = checked.map((payment) => ({ method: payment.method, amountCents: payment.amountCents, installments: payment.installments }));
  let remaining = change;
  for (let index = net.length - 1; index >= 0 && remaining > 0; index -= 1) {
    if (net[index]!.method !== 'dinheiro') continue;
    const taken = Math.min(remaining, net[index]!.amountCents);
    net[index] = { ...net[index]!, amountCents: net[index]!.amountCents - taken };
    remaining -= taken;
  }
  return { payments: checked, cashDeliveredCents, changeCents: change, net: net.filter((payment) => payment.amountCents > 0) };
}

/** Dinheiro que volta ao cliente no cancelamento = Σ dinheiro entregue − troco (nunca negativo). */
export function cashRefundOf(payments: ReadonlyArray<{ method: string; amountCents: number }>, changeCents: number): number {
  const cash = sumCents(payments.filter((payment) => payment.method === 'dinheiro').map((payment) => payment.amountCents));
  return Math.max(0, cash - changeCents);
}

/**
 * `previewHash` do cancelamento (regra 6): o que a pessoa decide — a venda, o estado, os valores e o dinheiro que volta. O custo
 * do estorno de estoque NÃO entra (é o valor exato da saída, calculado pelo razão na confirmação; ADR-0007 §2.10).
 */
export function cancelPreviewHash(input: { saleId: string; status: string; totalCents: number; changeCents: number; refundCashCents: number;
  payments: ReadonlyArray<{ method: string; amountCents: number }>; cardTransactionIds: readonly string[] }): string {
  return sha256(canonicalJson({
    acao: 'cancelar_venda',
    saleId: input.saleId.toLowerCase(),
    status: input.status,
    totalCents: input.totalCents,
    changeCents: input.changeCents,
    refundCashCents: input.refundCashCents,
    payments: input.payments.map((payment) => [payment.method, payment.amountCents]),
    cartoes: [...input.cardTransactionIds].sort(),
  }));
}

/** Motivo do cancelamento: 10 a 500 caracteres depois de aparar. */
export function requireCancelReason(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < 10 || text.length > 500) throw new SaleV2Error('POS_SALE_CANCEL_REASON_REQUIRED');
  return text;
}
