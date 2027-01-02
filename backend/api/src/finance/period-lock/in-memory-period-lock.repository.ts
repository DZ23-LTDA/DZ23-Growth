import { FinancePeriodError } from './period-lock.types.js';

import type { InMemoryFinanceLedgerRepository } from '../ledger/in-memory-ledger.repository.js';
import type { FinanceScope } from '../ledger/ledger.types.js';
import type { FinancePeriodRepository } from './period-lock.repository.js';
import type { LateFact, LateFactFilter, LateFactViews, NewPeriodEvent, PeriodEvent, PeriodRange, PeriodSummary } from './period-lock.types.js';

const visible = (fact: LateFact, views: LateFactViews) => {
  const view = fact.direction === null ? views.other : views[fact.direction];
  return view === 'all' || (view !== null && fact.ownerId === view.ownerId);
};

/** Trava do mês em memória (app de teste), sobre o MESMO razão em memória. Extrato em memória não é lido aqui (0 linhas pendentes). */
export class InMemoryFinancePeriodRepository implements FinancePeriodRepository<unknown> {
  private readonly events = new Map<string, PeriodEvent[]>();

  constructor(private readonly ledger: InMemoryFinanceLedgerRepository, private readonly now: () => Date = () => new Date()) {}

  businessTimeZone(tx: unknown, scope: FinanceScope): Promise<string> {
    return this.ledger.businessTimeZone(tx, scope);
  }

  closedThrough(tx: unknown, scope: FinanceScope): Promise<string | null> {
    return this.ledger.closedThrough(tx, scope);
  }

  async lockForChange(): Promise<void> {}

  async findEvent(_tx: unknown, scope: FinanceScope, idempotencyKey: string): Promise<PeriodEvent | null> {
    return this.of(scope).find((event) => event.idempotencyKey === idempotencyKey) ?? null;
  }

  async insertEvent(tx: unknown, scope: FinanceScope, event: NewPeriodEvent): Promise<PeriodEvent> {
    if (event.fromThrough !== await this.closedThrough(tx, scope)) throw new FinancePeriodError('FINANCE_PERIOD_CHANGED');
    const stored = { ...event, createdAt: this.now().toISOString() };
    this.of(scope).push(stored);
    this.ledger.setClosedThrough(scope, event.toThrough);
    return { ...stored };
  }

  async listEvents(_tx: unknown, scope: FinanceScope, limit: number): Promise<PeriodEvent[]> {
    return [...this.of(scope)].reverse().slice(0, limit);
  }

  async summary(tx: unknown, scope: FinanceScope, range: PeriodRange): Promise<PeriodSummary> {
    const rows = (await this.ledger.listEntries(tx, scope, {})).filter((row) => row.entryDate <= range.through && (range.after === null || row.entryDate > range.after));
    const cash = rows.filter((row) => row.basis === 'caixa' && row.transferId === null);
    return { entries: rows.length, cashInCents: cash.reduce((sum, row) => sum + Math.max(row.amountCents, 0), 0), cashOutCents: cash.reduce((sum, row) => sum + Math.max(-row.amountCents, 0), 0),
      openLateFacts: this.ledger.lateFacts(scope).filter((fact) => fact.status === 'aberta').length, pendingStatementLines: 0 };
  }

  async listLateFacts(_tx: unknown, scope: FinanceScope, views: LateFactViews, filter: LateFactFilter): Promise<{ items: LateFact[]; total: number }> {
    const rows = this.ledger.lateFacts(scope).filter((fact) => fact.status === filter.status && visible(fact, views)).reverse();
    return { items: rows.slice((filter.page - 1) * filter.pageSize, filter.page * filter.pageSize).map((row) => ({ ...row })), total: rows.length };
  }

  async findLateFact(_tx: unknown, scope: FinanceScope, views: LateFactViews, id: string): Promise<LateFact | null> {
    const fact = this.ledger.lateFacts(scope).find((row) => row.id === id.toLowerCase() && visible(row, views));
    return fact ? { ...fact } : null;
  }

  async resolveLateFact(_tx: unknown, scope: FinanceScope, id: string, input: { resolvedBy: string; resolvedAt: string; note: string }): Promise<boolean> {
    const fact = this.ledger.lateFacts(scope).find((row) => row.id === id.toLowerCase());
    if (!fact || fact.status !== 'aberta') return false;
    Object.assign(fact, { status: 'resolvida', resolvedBy: input.resolvedBy, resolvedAt: input.resolvedAt, resolutionNote: input.note });
    return true;
  }

  private of(scope: FinanceScope): PeriodEvent[] {
    const key = `${scope.tenantId}\u0000${scope.companyId}`;
    const list = this.events.get(key) ?? [];
    this.events.set(key, list);
    return list;
  }
}
