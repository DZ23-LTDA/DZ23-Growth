import { MoneyError, allocateProportionally, toCents } from '../../../shared/src/money.js';
import { computeTotals } from '../sales/sales-totals.js';

import type { PaymentMethod, SalesInstallment, SalesItemInput } from '../../../shared/src/sales.js';
import type { PosPaymentMethod, PosSale } from '../pos/pos.types.js';
import type { PosSellable } from '../pos/pos-catalog.port.js';
import type { Salesperson } from '../pricing/index.js';
import type { SalesDocumentCommand } from '../sales/sales.service.js';
import type { SalesOrigin } from '../../../shared/src/sales.js';

/**
 * F2-F1: ponte entre a venda do PDV e o motor ÚNICO de comissão (C6).
 *
 * A comissão do PDV deixa de ser calculada à parte (`computeSaleCommission` sobre
 * `pos-commission-rules`): a venda do PDV vira um documento `venda` (origem `pdv`) no domínio de
 * vendas e a C6 calcula com as regras e vendedores da C1 (`commission_rules`, `salespeople`), as
 * mesmas das outras vendas. Funções puras; quem grava é `pos/pos-sales.bridge.ts`.
 */

export type PosSalespersonWarning = 'vendedor_sem_cadastro' | 'vendedor_ambiguo';

export type PosSalespersonMatch =
  | { salesperson: Salesperson; via: 'nome' | 'operador' }
  | { salesperson: null; warning: PosSalespersonWarning | null };

/** Comparação do nome do vendedor: sem espaços nas pontas e sem diferenciar maiúscula (como a E3). */
function sameName(left: string, right: string): boolean {
  return left.trim().toLocaleLowerCase('pt-BR') === right.trim().toLocaleLowerCase('pt-BR');
}

/**
 * Vendedor do PDV (texto livre) → vendedor do cadastro. Nunca comissão para o vendedor errado:
 *   - com vendedor digitado: só o cadastro ATIVO com esse nome exato; nenhum → `vendedor_sem_cadastro`;
 *     dois ou mais → `vendedor_ambiguo` (nos dois casos, ninguém; o operador NÃO entra no lugar);
 *   - sem vendedor digitado: o vendedor ativo vinculado ao usuário do operador; sem vínculo, ninguém
 *     (venda sem vendedor, como antes) e sem aviso.
 */
export function resolvePosSalesperson(input: { vendor?: string | undefined; operatorUserId: string; salespeople: readonly Salesperson[] }): PosSalespersonMatch {
  const active = input.salespeople.filter((person) => person.active);
  const vendor = input.vendor?.trim();
  if (vendor) {
    const named = active.filter((person) => sameName(person.name, vendor));
    if (named.length === 1) return { salesperson: named[0]!, via: 'nome' };
    return { salesperson: null, warning: named.length === 0 ? 'vendedor_sem_cadastro' : 'vendedor_ambiguo' };
  }
  const linked = active.filter((person) => person.userId === input.operatorUserId);
  if (linked.length === 1) return { salesperson: linked[0]!, via: 'operador' };
  return { salesperson: null, warning: null };
}

/** Forma de pagamento do PDV → forma da parcela da venda. */
export function posPaymentMethod(method: PosPaymentMethod): PaymentMethod {
  switch (method) {
    case 'dinheiro': return 'dinheiro';
    case 'pix': return 'pix';
    case 'debito': return 'cartao_debito';
    case 'credito': return 'cartao_credito';
    case 'fiado':
    case 'crediario': return 'a_combinar';
    default: return 'outro';
  }
}

/**
 * Reais do PDV (número com até 2 casas) → centavos, sem conta em float (F2-FIX13: sem `toFixed`, que
 * arredondava 1,005 para 1,00 em silêncio). O número vai como decimal exato para `toCents`; ruído de
 * float da soma (0,1 + 0,2 = 0,30000000000000004) é lido com 15 dígitos significativos (0,3). Mais de 2
 * casas de verdade → `MONEY_PRECISION`; não finito → `MONEY_INVALID`.
 */
export function posMoneyCents(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new MoneyError('MONEY_INVALID');
  try {
    return toCents(value);
  } catch (error) {
    const normalized = Number(value.toPrecision(15));
    if (!(error instanceof MoneyError) || error.code !== 'MONEY_PRECISION' || normalized === value) throw error;
    return toCents(normalized);
  }
}

/** F2-FIX13: valor em reais com no máximo 2 casas (o mesmo critério de `posMoneyCents`). */
export function isPosMoney(value: number): boolean {
  try {
    posMoneyCents(value);
    return true;
  } catch {
    return false;
  }
}

/** Quantidade do PDV → texto decimal com até 4 casas. */
export function posQuantity(value: number): string {
  const fixed = Number(value).toFixed(4);
  return fixed.includes('.') ? fixed.replace(/0+$/u, '').replace(/\.$/u, '') : fixed;
}

/**
 * Marca estruturada nas observações internas do documento espelho (de qual venda do PDV ele veio). R27: `soldOn` é o dia em que a venda foi
 * feita (`pos/pos-sale-day.ts`), quando não é o dia dela nos livros: os livros seguem a chegada e a empresa, o imposto segue a venda.
 */
export function posMirrorMarker(posSaleId: string, soldOn?: string | null): string {
  return JSON.stringify({ pdvSaleId: posSaleId, ...(soldOn ? { soldOn } : {}) });
}

/** O dia do fato para o imposto, levado pelo espelho: o da marca, ou a data do documento quando são o mesmo. A nota lê o dia no caixa. */
export function posFactDateOf(sale: { issueDate: string; internalNotes?: string | null | undefined }): string {
  if (readPosMirrorMarker(sale.internalNotes) === null) return sale.issueDate;
  const { soldOn } = JSON.parse(sale.internalNotes!) as { soldOn?: unknown };
  return typeof soldOn === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(soldOn) ? soldOn : sale.issueDate;
}

/** Lê a marca do espelho (`null` se o documento não veio do PDV). */
export function readPosMirrorMarker(internalNotes: string | null | undefined): string | null {
  if (!internalNotes) return null;
  try {
    const parsed = JSON.parse(internalNotes) as { pdvSaleId?: unknown };
    return typeof parsed.pdvSaleId === 'string' ? parsed.pdvSaleId : null;
  } catch {
    return null;
  }
}

export type PosSaleCommand = SalesDocumentCommand & { idempotencyKey: string; origin: SalesOrigin };

/**
 * Venda do PDV → comando de venda confirmada (`createConfirmedSaleInTransaction`):
 *   - itens do catálogo (item/variação), com o PREÇO COBRADO no caixa e o desconto da linha;
 *   - desconto do cabeçalho em valor; total calculado pelas regras da venda (`computeTotals`);
 *   - uma parcela por forma de pagamento, vencendo na data da venda, rateando o total pelo maior
 *     resto (soma igual ao total ao centavo, mesmo com quantidade fracionada);
 *   - vendedor (quando houver), cliente (ou consumidor final), origem `pdv` e a marca da venda.
 * O `SalesDocument` que sai daí é o que entra em `computeCommissionEntries` (C6).
 */
export function posSaleToCommissionInput(sale: PosSale, input: {
  partyId: string;
  salespersonId?: string | undefined;
  issueDate: string;
  sellables: ReadonlyMap<string, PosSellable>;
}): PosSaleCommand {
  const items: SalesItemInput[] = sale.items.map((item) => {
    const sellable = input.sellables.get(item.productId);
    if (!sellable) throw new Error('POS_ITEM_NOT_IN_CATALOG');
    const discountCents = posMoneyCents(item.discount ?? 0);
    return {
      itemId: sellable.itemId,
      ...(sellable.variantId ? { variantId: sellable.variantId } : {}),
      description: item.name,
      quantity: posQuantity(item.quantity),
      unitPriceCents: posMoneyCents(item.unitPrice),
      ...(discountCents > 0 ? { discountCents } : {}),
    };
  });
  const headerDiscountCents = posMoneyCents(sale.discount);
  const discount = headerDiscountCents > 0 ? { type: 'valor' as const, value: headerDiscountCents } : undefined;
  const { totals } = computeTotals({ items, ...(discount ? { discount } : {}) });
  const payments = sale.payments.filter((payment) => payment.amount > 0);
  const weights = payments.map((payment) => posMoneyCents(payment.amount));
  const shares = totals.totalCents > 0 && weights.some((weight) => weight > 0)
    ? allocateProportionally(totals.totalCents, weights)
    : [];
  const installments: SalesInstallment[] = [];
  shares.forEach((amountCents, index) => {
    if (amountCents <= 0) return;
    installments.push({ number: installments.length + 1, dueDate: input.issueDate, amountCents, method: posPaymentMethod(payments[index]!.method) });
  });
  if (installments.length === 0) {
    installments.push({ number: 1, dueDate: input.issueDate, amountCents: totals.totalCents, method: 'dinheiro' });
  }
  const observations = sale.observations?.trim();
  return {
    partyId: input.partyId,
    ...(input.salespersonId ? { salespersonId: input.salespersonId } : {}),
    issueDate: input.issueDate,
    items,
    ...(discount ? { discount } : {}),
    installments,
    notes: observations ? `Venda do PDV · ${observations}`.slice(0, 2000) : 'Venda do PDV',
    internalNotes: posMirrorMarker(sale.id),
    origin: 'pdv',
    idempotencyKey: `pdv-venda:${sale.id}`,
  };
}
