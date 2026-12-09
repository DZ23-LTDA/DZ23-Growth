import { pageLedgerPartyReceivables as pagePartyReceivables } from '../../api/src/finance/ledger-receivables.adapter.js';

import type { SalesDocument } from '../../shared/src/sales.js';
import type { LedgerPartyReceivable as PartyReceivable, LedgerPartyReceivablesPage as PartyReceivablesPage, LedgerPartyReceivablesQuery as PartyReceivablesQuery } from '../../api/src/finance/ledger-receivables.adapter.js';
import type {
  CommissionsPort,
  InventoryPort,
  ReceivablesPort,
  SaleReceivableStatus,
  Scope,
} from '../../api/src/sales/sales.ports.js';

/*
 * F2-C4: portas de vendas em memória para testes (serviço, rotas e app de teste). NÃO são os
 * adaptadores reais: recebíveis de verdade são do razão (F3-C1, `LedgerReceivablesAdapter`)
 * e comissões da C6 (`CommissionsService`). Aqui só se registra o que a venda pediu, com a mesma
 * idempotência por `effectKey` do contrato da porta, para o teste conferir "uma chamada, um título".
 */

type StoredReceivable = SaleReceivableStatus & { saleId: string; partyId: string; scopeKey: string; effectKey: string };

export class RecordingReceivablesPort<Tx = unknown> implements ReceivablesPort<Tx> {
  readonly calls: Array<{ method: 'createForSale' | 'cancelForSale'; saleId: string; effectKey?: string; reason?: string }> = [];
  private readonly receivables: StoredReceivable[] = [];
  private nextId = 0;
  /** Quando definido, `createForSale` falha com este erro (prova que a venda inteira desfaz). */
  failNextCreate: Error | null = null;

  /** Uma empresa só: o documento não traz escopo (na C5 o RLS da transação decide). */
  constructor(private readonly scope: Scope = { tenantId: 'tenant', companyId: 'company' }) {}

  async createForSale(_tx: Tx, input: { sale: SalesDocument; party: { id: string; name: string }; effectKey: string }): Promise<{ receivableIds: string[] }> {
    this.calls.push({ method: 'createForSale', saleId: input.sale.id, effectKey: input.effectKey });
    if (this.failNextCreate) {
      const error = this.failNextCreate;
      this.failNextCreate = null;
      throw error;
    }
    const existing = this.receivables.filter((row) => row.effectKey === input.effectKey);
    if (existing.length > 0) return { receivableIds: existing.map((row) => row.receivableId) };
    const scopeKey = keyOf(this.scope);
    const created = input.sale.installments.map((installment) => {
      this.nextId += 1;
      const row: StoredReceivable = {
        installment: installment.number,
        receivableId: `receber-${this.nextId}`,
        status: 'aberta',
        amountCents: installment.amountCents,
        paidCents: 0,
        dueDate: installment.dueDate,
        saleId: input.sale.id,
        partyId: input.sale.partyId,
        scopeKey,
        effectKey: input.effectKey,
      };
      this.receivables.push(row);
      return row.receivableId;
    });
    return { receivableIds: created };
  }

  async cancelForSale(_tx: Tx, input: { saleId: string; reason: string }): Promise<{ cancelled: number; paid: number }> {
    this.calls.push({ method: 'cancelForSale', saleId: input.saleId, reason: input.reason });
    let cancelled = 0;
    let paid = 0;
    for (const row of this.receivables.filter((candidate) => candidate.saleId === input.saleId)) {
      if (row.status === 'paga') paid += 1;
      else if (row.status === 'aberta' || row.status === 'vencida') {
        row.status = 'cancelada';
        cancelled += 1;
      }
    }
    return { cancelled, paid };
  }

  async statusForSale(_scope: Scope, saleId: string): Promise<SaleReceivableStatus[]> {
    return this.receivables
      .filter((row) => row.saleId === saleId)
      .map(({ installment, receivableId, status, amountCents, paidCents, dueDate }) => ({ installment, receivableId, status, amountCents, paidCents, dueDate }));
  }

  async openAmountForParty(scope: Scope, partyId: string): Promise<number> {
    const key = keyOf(scope);
    return this.receivables
      .filter((row) => row.scopeKey === key && row.partyId === partyId && (row.status === 'aberta' || row.status === 'vencida'))
      .reduce((total, row) => total + row.amountCents - row.paidCents, 0);
  }

  /** F3-H3: dono novo nos títulos em aberto da venda (aqui só registra; o adaptador real está em sales-owner-transfer.test.ts). */
  readonly ownerTransfers: Array<{ saleId: string; ownerId: string }> = [];

  async transferOwner(_tx: Tx, input: { saleId: string; ownerId: string }): Promise<{ moved: number }> {
    this.ownerTransfers.push({ saleId: input.saleId, ownerId: input.ownerId });
    return { moved: this.receivables.filter((row) => row.saleId === input.saleId && (row.status === 'aberta' || row.status === 'vencida')).length };
  }

  /** F2-FIX7: títulos da pessoa para a ficha, com a mesma ordem, filtro e página do adaptador real. */
  async listForParty(scope: Scope, partyId: string, query: PartyReceivablesQuery): Promise<PartyReceivablesPage> {
    const key = keyOf(scope);
    const items: PartyReceivable[] = this.receivables
      .filter((row) => row.scopeKey === key && row.partyId === partyId)
      .map((row) => ({
        id: row.receivableId,
        description: row.saleId.startsWith('externa-') ? 'Conta a receber' : `Venda · parcela ${row.installment}`,
        amountCents: row.amountCents,
        paidCents: row.paidCents,
        openCents: row.status === 'aberta' || row.status === 'vencida' ? row.amountCents - row.paidCents : 0,
        dueDate: row.dueDate || null,
        status: row.status,
        origin: row.saleId.startsWith('externa-') ? null : 'venda',
        saleId: row.saleId.startsWith('externa-') ? null : row.saleId,
        saleNumber: null,
        installment: row.installment,
        installments: null,
      }));
    return pagePartyReceivables(items, query);
  }

  /** Marca a parcela como vencida no registro (o que o Financeiro gravaria). */
  markOverdue(saleId: string, installment: number): void {
    const row = this.receivables.find((candidate) => candidate.saleId === saleId && candidate.installment === installment);
    if (!row) throw new Error('parcela inexistente');
    row.status = 'vencida';
  }

  /** Dá baixa numa parcela (o que o Financeiro faria). */
  markPaid(saleId: string, installment: number): void {
    const row = this.receivables.find((candidate) => candidate.saleId === saleId && candidate.installment === installment);
    if (!row) throw new Error('parcela inexistente');
    row.status = 'paga';
    row.paidCents = row.amountCents;
  }

  /** Conta a receber em aberto de outra origem (para o limite de crédito). */
  addOpen(partyId: string, amountCents: number): void {
    this.nextId += 1;
    this.receivables.push({
      installment: 1, receivableId: `receber-${this.nextId}`, status: 'aberta', amountCents, paidCents: 0, dueDate: '2026-12-31',
      saleId: `externa-${this.nextId}`, partyId, scopeKey: keyOf(this.scope), effectKey: `externa-${this.nextId}`,
    });
  }

  countForSale(saleId: string): number {
    return this.receivables.filter((row) => row.saleId === saleId).length;
  }

  creates(): number {
    return this.calls.filter((call) => call.method === 'createForSale').length;
  }
}

function keyOf(scope: Scope): string {
  return `${scope.tenantId}\u0000${scope.companyId}`;
}

export class RecordingCommissionsPort<Tx = unknown> implements CommissionsPort<Tx> {
  readonly confirmed: string[] = [];
  readonly cancelled: string[] = [];

  async onSaleConfirmed(_tx: Tx, sale: SalesDocument): Promise<void> {
    this.confirmed.push(sale.id);
  }

  async onSaleCancelled(_tx: Tx, saleId: string): Promise<void> {
    this.cancelled.push(saleId);
  }
}

export class RecordingInventoryPort<Tx = unknown> implements InventoryPort<Tx> {
  readonly confirmed: string[] = [];
  readonly cancelled: string[] = [];

  async onSaleConfirmed(_tx: Tx, sale: SalesDocument): Promise<void> {
    this.confirmed.push(sale.id);
  }

  async onSaleCancelled(_tx: Tx, saleId: string): Promise<void> {
    this.cancelled.push(saleId);
  }
}
