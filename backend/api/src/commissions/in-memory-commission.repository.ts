import { randomUUID } from 'node:crypto';

import { InMemoryCommissionPayables } from './commission-payables.port.js';
import { CommissionError } from './commission.types.js';

import type { CommissionRule, InMemoryPricingRepository, Salesperson } from '../pricing/index.js';
import type {
  CommissionDirectory,
  CommissionEntryChange,
  CommissionListQuery,
  CommissionPageQuery,
  CommissionRepository,
  CommissionStore,
  NewCommissionPayout,
} from './commission.repository.js';
import type {
  CommissionEntry,
  CommissionEntryDraft,
  CommissionPayout,
  CommissionPayoutLine,
  CommissionPayoutStatus,
  CommissionSaleTaxes,
  CommissionScope,
} from './commission.types.js';

/** Transação em memória: carrega a empresa (a porta de vendas não recebe o escopo de outro jeito). */
export type InMemoryCommissionTransaction = { readonly id: number; readonly scope: CommissionScope };

type Scoped<T> = T & { tenantId: string; companyId: string };
type StoredPayout = Scoped<Omit<CommissionPayout, 'entryCount'>>;
type StoredLine = Scoped<CommissionPayoutLine & { payoutId: string }>;
type State = { entries: Array<Scoped<CommissionEntry>>; payouts: StoredPayout[]; lines: StoredLine[] };

const sameScope = (row: { tenantId: string; companyId: string }, scope: CommissionScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const unscoped = <T extends { tenantId: string; companyId: string }>({ tenantId: _tenantId, companyId: _companyId, ...rest }: T) => rest;

/**
 * F2-C6: comissões em memória (app de teste e desenvolvimento sem banco), com as mesmas recusas
 * do Postgres que importam ao serviço (única por linha da venda e tipo; único por chave do
 * pagamento). As transações rodam em série; a que falha desfaz o que gravou.
 */
export class InMemoryCommissionRepository implements CommissionRepository<InMemoryCommissionTransaction> {
  private state: State = { entries: [], payouts: [], lines: [] };
  private open = new Set<number>();
  private counter = 0;
  private queue: Promise<unknown> = Promise.resolve();
  /** Quem mais precisa desfazer junto (o financeiro em memória). */
  readonly participants: Array<{ snapshot(): unknown; restore(state: unknown): void }> = [];

  transaction<T>(scope: CommissionScope, work: (tx: InMemoryCommissionTransaction) => Promise<T>): Promise<T> {
    const run = async () => {
      this.counter += 1;
      const tx: InMemoryCommissionTransaction = Object.freeze({ id: this.counter, scope: { ...scope } });
      const before = structuredClone(this.state);
      const others = this.participants.map((participant) => participant.snapshot());
      this.open.add(tx.id);
      try {
        return await work(tx);
      } catch (error) {
        this.state = before;
        this.participants.forEach((participant, index) => participant.restore(others[index]));
        throw error;
      } finally {
        this.open.delete(tx.id);
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Cópia do que está gravado (para os testes conferirem). */
  snapshot(): { entries: CommissionEntry[]; payouts: Array<Omit<CommissionPayout, 'entryCount'>>; lines: Array<CommissionPayoutLine & { payoutId: string }> } {
    const copy = structuredClone(this.state);
    return { entries: copy.entries.map(unscoped), payouts: copy.payouts.map(unscoped), lines: copy.lines.map(unscoped) };
  }

  async insertEntries(tx: InMemoryCommissionTransaction, scope: CommissionScope, drafts: readonly CommissionEntryDraft[]): Promise<void> {
    this.assertOpen(tx);
    const now = new Date().toISOString();
    for (const draft of drafts) {
      if (this.state.entries.some((entry) => sameScope(entry, scope) && entry.saleItemId === draft.saleItemId && entry.kind === draft.kind)) continue;
      this.state.entries.push({ ...structuredClone(draft), ...scope, id: randomUUID(), paidCents: 0, status: 'prevista', createdAt: now, updatedAt: now });
    }
  }

  async lockSaleEntries(tx: InMemoryCommissionTransaction, scope: CommissionScope, saleId: string): Promise<CommissionEntry[]> {
    this.assertOpen(tx);
    return this.select(scope, (entry) => entry.saleId === saleId);
  }

  async updateEntries(tx: InMemoryCommissionTransaction, scope: CommissionScope, changes: readonly CommissionEntryChange[]): Promise<void> {
    this.assertOpen(tx);
    const now = new Date().toISOString();
    for (const change of changes) {
      const entry = this.state.entries.find((candidate) => sameScope(candidate, scope) && candidate.id === change.id);
      if (!entry) continue;
      entry.status = change.status;
      entry.paidCents = change.paidCents;
      entry.updatedAt = now;
    }
  }

  async page(scope: CommissionScope, query: CommissionPageQuery): Promise<{ items: CommissionEntry[]; total: number }> {
    const matching = this.filter(scope, query)
      .sort((left, right) => (right.saleIssueDate.localeCompare(left.saleIssueDate)) || (right.saleNumber - left.saleNumber) || left.kind.localeCompare(right.kind));
    const start = (query.page - 1) * query.pageSize;
    return { items: matching.slice(start, start + query.pageSize), total: matching.length };
  }

  async all(scope: CommissionScope, query: CommissionListQuery): Promise<CommissionEntry[]> {
    return this.filter(scope, query);
  }

  async lockSalesperson(tx: InMemoryCommissionTransaction): Promise<void> {
    this.assertOpen(tx);
  }

  async lockPayable(tx: InMemoryCommissionTransaction, scope: CommissionScope, input: { salespersonId: string; from: string; to: string }): Promise<CommissionEntry[]> {
    this.assertOpen(tx);
    return this.select(scope, (entry) => entry.salespersonId === input.salespersonId && entry.status === 'prevista'
      && (entry.kind === 'estorno' || (entry.saleIssueDate >= input.from && entry.saleIssueDate <= input.to)));
  }

  async lockEntries(tx: InMemoryCommissionTransaction, scope: CommissionScope, ids: readonly string[]): Promise<CommissionEntry[]> {
    this.assertOpen(tx);
    return this.select(scope, (entry) => ids.includes(entry.id));
  }

  async findPayoutByKey(tx: InMemoryCommissionTransaction, scope: CommissionScope, idempotencyKey: string): Promise<CommissionPayout | null> {
    this.assertOpen(tx);
    const found = this.state.payouts.find((payout) => sameScope(payout, scope) && payout.idempotencyKey === idempotencyKey);
    return found ? this.present(found) : null;
  }

  async lockPayout(tx: InMemoryCommissionTransaction, scope: CommissionScope, id: string): Promise<CommissionPayout | null> {
    this.assertOpen(tx);
    const found = this.state.payouts.find((payout) => sameScope(payout, scope) && payout.id === id);
    return found ? this.present(found) : null;
  }

  async createPayout(tx: InMemoryCommissionTransaction, scope: CommissionScope, payout: NewCommissionPayout, lines: readonly CommissionPayoutLine[]): Promise<CommissionPayout> {
    this.assertOpen(tx);
    if (this.state.payouts.some((stored) => sameScope(stored, scope) && stored.idempotencyKey === payout.idempotencyKey)) {
      throw new CommissionError('COMMISSION_IDEMPOTENCY_KEY_REUSED');
    }
    const now = new Date().toISOString();
    const stored: StoredPayout = { ...structuredClone(payout), ...scope, createdAt: now, updatedAt: now };
    this.state.payouts.push(stored);
    for (const line of lines) this.state.lines.push({ ...line, payoutId: payout.id, ...scope });
    return this.present(stored);
  }

  async payoutLines(tx: InMemoryCommissionTransaction, scope: CommissionScope, payoutId: string): Promise<CommissionPayoutLine[]> {
    this.assertOpen(tx);
    return this.state.lines.filter((line) => sameScope(line, scope) && line.payoutId === payoutId).map(({ entryId, amountCents }) => ({ entryId, amountCents }));
  }

  async setPayoutStatus(tx: InMemoryCommissionTransaction, scope: CommissionScope, id: string, status: CommissionPayoutStatus): Promise<CommissionPayout> {
    this.assertOpen(tx);
    const found = this.state.payouts.find((payout) => sameScope(payout, scope) && payout.id === id);
    if (!found) throw new CommissionError('COMMISSION_PAYOUT_NOT_FOUND');
    found.status = status;
    found.updatedAt = new Date().toISOString();
    return this.present(found);
  }

  private filter(scope: CommissionScope, query: CommissionListQuery): CommissionEntry[] {
    if (query.ownerIds !== undefined && query.ownerIds.length === 0) return [];
    return this.select(scope, (entry) => (query.salespersonId === undefined || entry.salespersonId === query.salespersonId)
      && (query.ownerIds === undefined || query.ownerIds.includes(entry.ownerId))
      && (query.from === undefined || entry.saleIssueDate >= query.from)
      && (query.to === undefined || entry.saleIssueDate <= query.to)
      && (query.status === undefined || entry.status === query.status));
  }

  private select(scope: CommissionScope, predicate: (entry: CommissionEntry) => boolean): CommissionEntry[] {
    return this.state.entries.filter((entry) => sameScope(entry, scope)).map((entry) => structuredClone(unscoped(entry))).filter(predicate);
  }

  private present(payout: StoredPayout): CommissionPayout {
    const entryCount = this.state.lines.filter((line) => sameScope(line, payout) && line.payoutId === payout.id).length;
    return { ...structuredClone(unscoped(payout)), entryCount };
  }

  private assertOpen(tx: InMemoryCommissionTransaction): void {
    if (!this.open.has(tx.id)) throw new Error('IN_MEMORY_COMMISSION_TRANSACTION_CLOSED');
  }
}

/** Preços em memória (C1) + categorias informadas pelo teste. */
export class InMemoryCommissionDirectory implements CommissionDirectory<InMemoryCommissionTransaction> {
  /** R27 (D3): o que o teste quer que a venda tenha; sem isso, o preço combinado. */
  saleTaxes: CommissionSaleTaxes | null = null;

  constructor(readonly pricing: InMemoryPricingRepository, readonly categories = new Map<string, string>()) {}

  salesperson(scope: CommissionScope, id: string): Promise<Salesperson | null> {
    return this.pricing.getSalesperson(scope, id);
  }

  salespeople(scope: CommissionScope): Promise<Salesperson[]> {
    return this.pricing.listSalespeople(scope);
  }

  rules(scope: CommissionScope): Promise<CommissionRule[]> {
    return this.pricing.listCommissionRules(scope);
  }

  async saleTaxesOf(): Promise<CommissionSaleTaxes | null> {
    return this.saleTaxes;
  }

  async categoriesOf(_scope: CommissionScope, itemIds: readonly string[]): Promise<Map<string, string>> {
    return new Map(itemIds.filter((id) => this.categories.has(id)).map((id) => [id, this.categories.get(id)!]));
  }
}

export type InMemoryCommissionStore = CommissionStore<InMemoryCommissionTransaction> & {
  readonly repository: InMemoryCommissionRepository;
  readonly directory: InMemoryCommissionDirectory;
  readonly payables: InMemoryCommissionPayables;
};

/** App de teste e desenvolvimento sem banco. O financeiro em memória desfaz junto com as comissões. */
export function inMemoryCommissionStore(options: {
  pricing: InMemoryPricingRepository;
  categories?: Map<string, string>;
}): InMemoryCommissionStore {
  const repository = new InMemoryCommissionRepository();
  const payables = new InMemoryCommissionPayables();
  repository.participants.push({ snapshot: () => payables.snapshot(), restore: (state) => payables.restore(state as ReturnType<InMemoryCommissionPayables['snapshot']>) });
  return {
    repository,
    directory: new InMemoryCommissionDirectory(options.pricing, options.categories),
    payables,
    transaction: (scope, work) => repository.transaction(scope, work),
    auditTransaction: () => undefined,
    scopeOf: async (tx) => tx.scope,
  };
}
