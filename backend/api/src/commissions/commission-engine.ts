import { allocateProportionally, applyBp } from '../../../shared/src/money.js';
import { resolveCommissionRule } from '../pricing/index.js';
import { CommissionError } from './commission.types.js';

import type { SalesDocument } from '../../../shared/src/sales.js';
import type { CommissionRule, Salesperson } from '../pricing/index.js';
import type { SaleReceivableStatus } from '../sales/index.js';
import type { CommissionEntry, CommissionEntryDraft, CommissionPayoutLine, CommissionSaleTaxes } from './commission.types.js';

/**
 * F2-C6: motor de comissão. Funções puras (sem banco, sem relógio); toda conta de dinheiro passa
 * por `money.ts` (centavos inteiros, NBR 5891 — empate → par —, rateio pelo maior resto).
 */

export type CommissionContext = {
  /** O vendedor da venda (`null` quando a venda não tem vendedor). */
  salesperson: Salesperson | null;
  rules: readonly CommissionRule[];
  /** Categoria do catálogo de cada item vendido (para a regra por categoria). */
  categoriesByItem: ReadonlyMap<string, string>;
  /** R27 (D3): ausente = o preço combinado, como sempre. */
  taxes?: CommissionSaleTaxes;
};

/**
 * R27 (D3, PEND-142): a base da linha sem CBS e IBS. Só muda quando o preço combinado os traz dentro; quando eles somam por fora, o combinado
 * já não os tem. A linha da conta inclui o frete, que não paga comissão: a base sai na proporção (sem frete, é o líquido exato).
 * `null`: não há CBS nem IBS a tirar.
 */
function baseWithoutTaxes(agreedCents: number, saleItemId: string, taxes: CommissionSaleTaxes | undefined): number | null {
  if (taxes?.base !== 'sem_cbs_ibs' || !taxes.split) return null;
  const line = taxes.split.lines.find((candidate) => candidate.itemId === saleItemId);
  const taxCents = line ? line.cbsCents + line.ibsCents : 0;
  if (!line || taxCents <= 0) return null;
  return taxes.split.mode === 'sem' ? agreedCents : allocateProportionally(agreedCents, [line.netCents, taxCents])[0]!;
}

/**
 * Uma entrada por linha da venda confirmada que tem regra (precedência da C1,
 * `resolveCommissionRule`, na data de emissão da venda). Base da linha = total da linha − desconto
 * do cabeçalho rateado nela: frete e outros custos nunca entram. Valor = `applyBp(base, percentual)`.
 * Linha sem regra, ou com 0 %, não gera entrada. Dono da comissão ("só as suas"): o usuário
 * vinculado ao vendedor; sem vínculo, o dono da venda.
 */
export function computeCommissionEntries(sale: SalesDocument, context: CommissionContext): CommissionEntryDraft[] {
  if (sale.kind !== 'venda' || sale.status !== 'confirmada' || !sale.salespersonId) return [];
  const { salesperson } = context;
  if (!salesperson) return [];
  if (salesperson.id !== sale.salespersonId) throw new CommissionError('COMMISSION_SALESPERSON_MISMATCH');
  const ownerId = salesperson.userId ?? sale.ownerId;
  const drafts: CommissionEntryDraft[] = [];
  for (const item of sale.items) {
    const categoryId = context.categoriesByItem.get(item.itemId);
    const resolved = resolveCommissionRule({
      salesperson,
      itemId: item.itemId,
      ...(categoryId !== undefined ? { categoryId } : {}),
      rules: context.rules,
      on: sale.issueDate,
    });
    if (!resolved || resolved.percentBp <= 0) continue;
    const agreedCents = item.lineTotalCents - item.allocatedDiscountCents;
    if (!Number.isSafeInteger(agreedCents) || agreedCents < 0) throw new CommissionError('COMMISSION_INVALID');
    const withoutTaxes = baseWithoutTaxes(agreedCents, item.id, context.taxes);
    const baseCents = withoutTaxes ?? agreedCents;
    const amountCents = applyBp(baseCents, resolved.percentBp);
    if (amountCents <= 0) continue;
    drafts.push({
      saleId: sale.id,
      saleNumber: sale.number,
      saleIssueDate: sale.issueDate,
      saleItemId: item.id,
      itemId: item.itemId,
      salespersonId: salesperson.id,
      ruleId: resolved.ruleId,
      kind: 'comissao',
      baseMode: resolved.base,
      baseCents,
      percentBp: resolved.percentBp,
      amountCents,
      ownerId,
      reversedEntryId: null,
      ...(withoutTaxes !== null ? { taxBase: 'sem_cbs_ibs' as const } : {}),
    });
  }
  return drafts;
}

type ReleaseSubject = Pick<CommissionEntry, 'kind' | 'status' | 'baseMode' | 'amountCents' | 'paidCents'>;

/**
 * Quanto da entrada está liberado para pagar:
 *   - estorno: inteiro (negativo), abate no próximo pagamento;
 *   - comissão estornada (venda cancelada): só o que já foi pago — o resto nunca sai;
 *   - faturamento: tudo, desde a confirmação;
 *   - recebimento: proporcional ao recebido da venda (rateio do valor entre recebido e a receber),
 *     nunca acima do valor. Sem parcelas conhecidas: nada.
 *
 * F2-FIX3 (achado 1): o esperado é a soma de TODAS as parcelas, inclusive as canceladas. Com a
 * comissão ainda não estornada a venda não foi cancelada (o cancelamento da venda estorna a comissão
 * antes, e quem vale então é o ramo `estornada`), então parcela cancelada aqui foi cancelada fora do
 * fluxo da venda (ou o título sumiu): não conta como recebida nem tira valor do esperado. Falha para
 * o lado seguro: nunca libera comissão de dinheiro que não entrou.
 */
export function releasedCents(entry: ReleaseSubject, receivables: readonly SaleReceivableStatus[]): number {
  if (entry.kind === 'estorno') return entry.amountCents;
  if (entry.status === 'estornada') return entry.paidCents;
  if (entry.baseMode === 'faturamento') return entry.amountCents;
  let received = 0;
  let expected = 0;
  for (const installment of receivables) {
    received += Math.max(0, installment.paidCents);
    expected += Math.max(0, installment.amountCents);
  }
  if (received <= 0) return 0;
  if (received >= expected) return entry.amountCents;
  return allocateProportionally(entry.amountCents, [received, expected - received])[0]!;
}

/** O que falta pagar da entrada: liberado − já pago (negativo no estorno pendente). */
export function payableCents(entry: ReleaseSubject, receivables: readonly SaleReceivableStatus[]): number {
  return releasedCents(entry, receivables) - entry.paidCents;
}

/** Estado da comissão depois de mudar o pago (estornada nunca volta por aqui). */
export function statusAfterPayment(entry: Pick<CommissionEntry, 'kind' | 'status' | 'amountCents'>, paidCents: number): CommissionEntry['status'] {
  if (entry.status === 'estornada') return 'estornada';
  return paidCents === entry.amountCents && (entry.amountCents !== 0) ? 'paga' : 'prevista';
}

/**
 * Cancelamento da venda: toda comissão ainda não estornada vira `estornada`; a que já tinha algo
 * pago gera um estorno negativo desse valor (abate no próximo pagamento). Rodar de novo não muda
 * nada (as estornadas ficam de fora).
 */
export function planSaleCancellation(entries: readonly CommissionEntry[]): { reverse: string[]; reversals: CommissionEntryDraft[] } {
  const reverse: string[] = [];
  const reversals: CommissionEntryDraft[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'comissao' || entry.status === 'estornada') continue;
    reverse.push(entry.id);
    if (entry.paidCents <= 0) continue;
    reversals.push({
      saleId: entry.saleId,
      saleNumber: entry.saleNumber,
      saleIssueDate: entry.saleIssueDate,
      saleItemId: entry.saleItemId,
      itemId: entry.itemId,
      salespersonId: entry.salespersonId,
      ruleId: entry.ruleId,
      kind: 'estorno',
      baseMode: entry.baseMode,
      baseCents: 0,
      percentBp: entry.percentBp,
      amountCents: -entry.paidCents,
      ownerId: entry.ownerId,
      reversedEntryId: entry.id,
      ...(entry.taxBase ? { taxBase: entry.taxBase } : {}),
    });
  }
  return { reverse, reversals };
}

/**
 * Pagamento: uma linha por entrada com algo a pagar (positivo ou, no estorno, negativo); total =
 * soma. Total zero ou negativo (nada liberado, ou o estorno come tudo): `COMMISSION_NOTHING_TO_PAY`.
 */
export function planPayout(
  entries: readonly CommissionEntry[],
  receivablesBySale: ReadonlyMap<string, readonly SaleReceivableStatus[]>,
): { lines: CommissionPayoutLine[]; totalCents: number } {
  const lines: CommissionPayoutLine[] = [];
  let totalCents = 0;
  for (const entry of entries) {
    const amountCents = payableCents(entry, receivablesBySale.get(entry.saleId) ?? []);
    if (amountCents === 0) continue;
    lines.push({ entryId: entry.id, amountCents });
    totalCents += amountCents;
  }
  if (totalCents <= 0) throw new CommissionError('COMMISSION_NOTHING_TO_PAY');
  return { lines, totalCents };
}

/** Só as vendas cujo liberado depende do recebimento precisam das parcelas. */
export function salesNeedingReceivables(entries: readonly CommissionEntry[]): string[] {
  return [...new Set(entries
    .filter((entry) => entry.kind === 'comissao' && entry.status !== 'estornada' && entry.baseMode === 'recebimento')
    .map((entry) => entry.saleId))];
}
