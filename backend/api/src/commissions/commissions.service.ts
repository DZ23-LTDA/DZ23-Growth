import { randomUUID } from 'node:crypto';

import { formatBRL } from '../../../shared/src/money.js';
import {
  computeCommissionEntries,
  planPayout,
  planSaleCancellation,
  releasedCents,
  salesNeedingReceivables,
  statusAfterPayment,
} from './commission-engine.js';
import { CommissionError } from './commission.types.js';

import type { SalesDocument } from '../../../shared/src/sales.js';
import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { CommissionsPort, ReceivablesPort, SaleReceivableStatus } from '../sales/index.js';
import type { CommissionEntryChange, CommissionListQuery, CommissionPageQuery, CommissionStore } from './commission.repository.js';
import type {
  CommissionEntry,
  CommissionEntryView,
  CommissionPayout,
  CommissionScope,
  CommissionSummaryRow,
} from './commission.types.js';

/** O que a comissão lê dos recebíveis da venda (C5): só o estado das parcelas. */
export type CommissionReceivablesReader = Pick<ReceivablesPort, 'statusForSale'>;

export type CommissionAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export type CommissionWriteContext = {
  scope: CommissionScope;
  actorId: string;
  /** Grava na trilha na transação da mudança; falha desfaz tudo. */
  audit: CommissionAuditWriter;
};

export type CreatePayoutInput = { salespersonId: string; from: string; to: string; dueDate: string; idempotencyKey: string };

export type CommissionSummary = {
  items: CommissionSummaryRow[];
  totals: Pick<CommissionSummaryRow, 'expectedCents' | 'releasedCents' | 'paidCents' | 'payableCents'>;
};

/** Quem grava as entradas que a venda gera (a porta não recebe a pessoa; a venda já é auditada pela C4). */
export const COMMISSION_SYSTEM_ACTOR = 'dz23:vendas';

/**
 * F2-C6: comissão automática.
 *
 * Como `CommissionsPort` (ligada em `app.ts` para a C4), roda NA transação da venda: a venda
 * confirmada gera as entradas (idempotente: a mesma linha não ganha segunda comissão); a venda
 * cancelada estorna (prevista → estornada; o já pago vira estorno negativo). Falha aqui desfaz a
 * venda inteira. A auditoria dessas entradas é a da própria venda (`sales.sale.confirm|cancel`).
 *
 * Como serviço da API: lista e resumo com o liberado calculado na leitura; pagamento (soma o
 * liberado e não pago, cria UM título a pagar e marca as entradas) e cancelamento do pagamento
 * (só com o título aberto), cada um numa transação com a auditoria.
 */
export class CommissionsService<Tx = DatabaseTransaction> implements CommissionsPort<Tx> {
  constructor(
    private readonly store: CommissionStore<Tx>,
    private readonly options: { receivables: CommissionReceivablesReader },
  ) {}

  async onSaleConfirmed(tx: Tx, sale: SalesDocument): Promise<void> {
    if (sale.kind !== 'venda' || sale.status !== 'confirmada' || !sale.salespersonId) return;
    const scope = await this.store.scopeOf(tx);
    const { directory, repository } = this.store;
    const salesperson = await directory.salesperson(scope, sale.salespersonId, tx);
    if (!salesperson) throw new CommissionError('COMMISSION_SALESPERSON_NOT_FOUND');
    const rules = await directory.rules(scope, tx);
    const categoriesByItem = await directory.categoriesOf(scope, sale.items.map((item) => item.itemId), tx);
    const drafts = computeCommissionEntries(sale, { salesperson, rules, categoriesByItem });
    if (drafts.length > 0) await repository.insertEntries(tx, scope, drafts, COMMISSION_SYSTEM_ACTOR);
  }

  async onSaleCancelled(tx: Tx, saleId: string): Promise<void> {
    const scope = await this.store.scopeOf(tx);
    const { repository } = this.store;
    const entries = await repository.lockSaleEntries(tx, scope, saleId);
    const plan = planSaleCancellation(entries);
    if (plan.reverse.length === 0) return;
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    await repository.updateEntries(tx, scope, plan.reverse.map((id) => ({ id, status: 'estornada', paidCents: byId.get(id)!.paidCents })), COMMISSION_SYSTEM_ACTOR);
    if (plan.reversals.length > 0) await repository.insertEntries(tx, scope, plan.reversals, COMMISSION_SYSTEM_ACTOR);
  }

  async list(scope: CommissionScope, query: CommissionPageQuery): Promise<{ items: CommissionEntryView[]; total: number }> {
    const page = await this.store.repository.page(scope, query);
    const receivables = await this.receivablesFor(scope, page.items);
    return { items: page.items.map((entry) => view(entry, receivables)), total: page.total };
  }

  async summary(scope: CommissionScope, query: CommissionListQuery): Promise<CommissionSummary> {
    const entries = await this.store.repository.all(scope, query);
    const receivables = await this.receivablesFor(scope, entries);
    const names = new Map((await this.store.directory.salespeople(scope)).map((person) => [person.id, person.name]));
    const rows = new Map<string, CommissionSummaryRow>();
    for (const entry of entries) {
      const row = rows.get(entry.salespersonId) ?? {
        salespersonId: entry.salespersonId,
        salespersonName: names.get(entry.salespersonId) ?? 'Vendedor removido',
        entryCount: 0, expectedCents: 0, releasedCents: 0, paidCents: 0, payableCents: 0,
      };
      const released = releasedCents(entry, receivables.get(entry.saleId) ?? []);
      row.entryCount += 1;
      if (entry.kind === 'comissao' && entry.status !== 'estornada') row.expectedCents += entry.amountCents;
      row.releasedCents += released;
      row.paidCents += entry.paidCents;
      row.payableCents += released - entry.paidCents;
      rows.set(entry.salespersonId, row);
    }
    const items = [...rows.values()].sort((left, right) => left.salespersonName.localeCompare(right.salespersonName, 'pt-BR') || left.salespersonId.localeCompare(right.salespersonId));
    const totals = { expectedCents: 0, releasedCents: 0, paidCents: 0, payableCents: 0 };
    for (const row of items) {
      totals.expectedCents += row.expectedCents;
      totals.releasedCents += row.releasedCents;
      totals.paidCents += row.paidCents;
      totals.payableCents += row.payableCents;
    }
    return { items, totals };
  }

  async createPayout(context: CommissionWriteContext, input: CreatePayoutInput): Promise<{ payout: CommissionPayout; replayed: boolean }> {
    assertPeriod(input.from, input.to);
    try {
      return await this.store.transaction(context.scope, (tx) => this.createPayoutIn(tx, context, input));
    } catch (error) {
      // Mesma chave em corrida com outro vendedor (outra trava): quem perdeu devolve o de quem ganhou.
      if (!isPayoutKeyConflict(error)) throw error;
      const existing = await this.store.transaction(context.scope, (tx) => this.store.repository.findPayoutByKey(tx, context.scope, input.idempotencyKey));
      if (!existing) throw error;
      return { payout: replayOrRefuse(existing, input), replayed: true };
    }
  }

  async cancelPayout(context: CommissionWriteContext, id: string, input: { reason?: string }): Promise<CommissionPayout> {
    const { scope, actorId } = context;
    const { repository, payables } = this.store;
    return this.store.transaction(scope, async (tx) => {
      const payout = await repository.lockPayout(tx, scope, id);
      if (!payout) throw new CommissionError('COMMISSION_PAYOUT_NOT_FOUND');
      await repository.lockSalesperson(tx, scope, payout.salespersonId);
      if (payout.status !== 'aberto') throw new CommissionError('COMMISSION_PAYOUT_NOT_OPEN');
      const title = await payables.statusOf(tx, scope, payout.payableRecordId);
      // Só com o título aberto (ou já cancelado/removido no Financeiro); pago ou desconhecido: recusa.
      if (title !== null && title !== 'aberta' && title !== 'cancelada') throw new CommissionError('COMMISSION_PAYOUT_ALREADY_PAID');
      const lines = await repository.payoutLines(tx, scope, payout.id);
      const entries = new Map((await repository.lockEntries(tx, scope, lines.map((line) => line.entryId))).map((entry) => [entry.id, entry]));
      const changes: CommissionEntryChange[] = [];
      for (const line of lines) {
        const entry = entries.get(line.entryId);
        if (!entry) throw new CommissionError('COMMISSION_PAYOUT_NOT_FOUND');
        if (entry.kind === 'comissao' && entry.status === 'estornada') throw new CommissionError('COMMISSION_PAYOUT_HAS_REVERSED_SALE');
        const paidCents = entry.paidCents - line.amountCents;
        changes.push({ id: entry.id, status: statusAfterPayment(entry, paidCents), paidCents });
      }
      await repository.updateEntries(tx, scope, changes, actorId);
      const reason = input.reason?.trim() || 'cancelado pela empresa';
      if (title === 'aberta') await payables.cancel(tx, scope, payout.payableRecordId, { reason, actorId });
      const updated = await repository.setPayoutStatus(tx, scope, payout.id, 'cancelado', actorId);
      await context.audit({
        action: 'commission.payout.cancel',
        resource: 'commission_payouts',
        recordId: payout.id,
        summary: `Pagamento de comissão cancelado (${formatBRL(payout.totalCents)}): ${reason}`,
        before: { status: payout.status, totalCents: payout.totalCents },
        after: { status: updated.status, reason, entries: changes.length },
        scope,
      }, this.store.auditTransaction(tx));
      return updated;
    });
  }

  private async createPayoutIn(tx: Tx, context: CommissionWriteContext, input: CreatePayoutInput): Promise<{ payout: CommissionPayout; replayed: boolean }> {
    const { scope, actorId } = context;
    const { repository, directory, payables } = this.store;
    // Pagamentos do mesmo vendedor em fila: o segundo vê o que o primeiro pagou (e a chave dele).
    await repository.lockSalesperson(tx, scope, input.salespersonId);
    const existing = await repository.findPayoutByKey(tx, scope, input.idempotencyKey);
    if (existing) return { payout: replayOrRefuse(existing, input), replayed: true };
    const salesperson = await directory.salesperson(scope, input.salespersonId, tx);
    if (!salesperson) throw new CommissionError('COMMISSION_SALESPERSON_NOT_FOUND');
    const entries = await repository.lockPayable(tx, scope, { salespersonId: input.salespersonId, from: input.from, to: input.to });
    const plan = planPayout(entries, await this.receivablesFor(scope, entries));
    const payoutId = randomUUID();
    const ownerId = salesperson.userId ?? actorId;
    const { recordId } = await payables.createForPayout(tx, scope, {
      payoutId,
      salespersonId: salesperson.id,
      salespersonName: salesperson.name,
      totalCents: plan.totalCents,
      dueDate: input.dueDate,
      periodFrom: input.from,
      periodTo: input.to,
      ownerId,
      actorId,
    });
    const payout = await repository.createPayout(tx, scope, {
      id: payoutId,
      salespersonId: salesperson.id,
      periodFrom: input.from,
      periodTo: input.to,
      dueDate: input.dueDate,
      totalCents: plan.totalCents,
      payableRecordId: recordId,
      status: 'aberto',
      idempotencyKey: input.idempotencyKey,
      ownerId,
    }, plan.lines, actorId);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    await repository.updateEntries(tx, scope, plan.lines.map((line) => {
      const entry = byId.get(line.entryId)!;
      const paidCents = entry.paidCents + line.amountCents;
      return { id: entry.id, status: statusAfterPayment(entry, paidCents), paidCents };
    }), actorId);
    await context.audit({
      action: 'commission.payout.create',
      resource: 'commission_payouts',
      recordId: payout.id,
      summary: `Pagamento de comissão de ${salesperson.name}: ${formatBRL(plan.totalCents)} (${input.from} a ${input.to})`,
      after: {
        salespersonId: salesperson.id,
        periodFrom: input.from,
        periodTo: input.to,
        dueDate: input.dueDate,
        totalCents: plan.totalCents,
        payableRecordId: recordId,
        entries: plan.lines.length,
      },
      scope,
    }, this.store.auditTransaction(tx));
    return { payout, replayed: false };
  }

  /** Parcelas das vendas cujo liberado depende do recebimento (uma leitura por venda). */
  private async receivablesFor(scope: CommissionScope, entries: readonly CommissionEntry[]): Promise<Map<string, SaleReceivableStatus[]>> {
    const saleIds = salesNeedingReceivables(entries);
    const statuses = await Promise.all(saleIds.map((saleId) => this.options.receivables.statusForSale(scope, saleId)));
    return new Map(saleIds.map((saleId, index) => [saleId, statuses[index]!]));
  }
}

function view(entry: CommissionEntry, receivables: ReadonlyMap<string, readonly SaleReceivableStatus[]>): CommissionEntryView {
  const released = releasedCents(entry, receivables.get(entry.saleId) ?? []);
  return { ...entry, releasedCents: released, payableCents: released - entry.paidCents };
}

function assertPeriod(from: string, to: string): void {
  if (to < from) throw new CommissionError('COMMISSION_PERIOD_INVALID');
}

function replayOrRefuse(existing: CommissionPayout, input: CreatePayoutInput): CommissionPayout {
  const same = existing.salespersonId === input.salespersonId && existing.periodFrom === input.from
    && existing.periodTo === input.to && existing.dueDate === input.dueDate;
  if (!same) throw new CommissionError('COMMISSION_IDEMPOTENCY_KEY_REUSED');
  return existing;
}

function isPayoutKeyConflict(error: unknown): boolean {
  if (error instanceof CommissionError) return false;
  const candidates = [error, (error as { cause?: unknown } | null)?.cause];
  return candidates.some((candidate) => typeof candidate === 'object' && candidate !== null
    && (candidate as { code?: unknown }).code === '23505'
    && (candidate as { constraint?: unknown }).constraint === 'commission_payouts_idempotency_key');
}
