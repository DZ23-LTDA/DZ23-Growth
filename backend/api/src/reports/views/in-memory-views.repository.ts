import type { CompanyScope } from '../builder/definitions.repository.js';
import type { NewView, StoredView, ViewChange, ViewChangeOutcome, ViewCreateOutcome, ViewsRepository } from './views.repository.js';

/*
 * F6-D1: visões salvas EM MEMÓRIA (testes e desenvolvimento sem banco). Mesmo contrato do Postgres: espaço por empresa
 * (id de outra empresa = inexistente), transação numa CÓPIA publicada só no fim (tudo ou nada), versão otimista, chave de
 * idempotência única por dono, nada apagado (arquivar = marcar `archivedAt`).
 */

export interface InMemoryViewsTx {
  readonly key: string;
  readonly views: Map<string, StoredView>;
}

const keyOf = (scope: CompanyScope): string => `${scope.tenantId}\u0000${scope.companyId}`;
const copyView = (view: StoredView): StoredView => ({ ...view, target: { ...view.target }, filters: structuredClone(view.filters) });

export class InMemoryViewsRepository implements ViewsRepository<InMemoryViewsTx> {
  readonly persistent = false;
  private readonly companies = new Map<string, Map<string, StoredView>>();

  async transaction<T>(scope: CompanyScope, work: (tx: InMemoryViewsTx) => Promise<T>): Promise<T> {
    const key = keyOf(scope);
    const tx: InMemoryViewsTx = { key, views: new Map([...(this.companies.get(key) ?? new Map<string, StoredView>())].map(([id, view]) => [id, copyView(view)])) };
    const result = await work(tx);
    this.companies.set(key, tx.views);
    return result;
  }

  async findView(tx: InMemoryViewsTx, scope: CompanyScope, id: string): Promise<StoredView | null> {
    this.assertScope(tx, scope);
    const found = tx.views.get(id);
    return found ? copyView(found) : null;
  }

  async findViewByKey(tx: InMemoryViewsTx, scope: CompanyScope, ownerId: string, idempotencyKey: string): Promise<StoredView | null> {
    this.assertScope(tx, scope);
    const found = [...tx.views.values()].find((view) => view.ownerId === ownerId && view.idempotencyKey === idempotencyKey);
    return found ? copyView(found) : null;
  }

  async listViews(tx: InMemoryViewsTx, scope: CompanyScope, filter: { actorId: string }): Promise<StoredView[]> {
    this.assertScope(tx, scope);
    return [...tx.views.values()]
      .filter((view) => view.archivedAt === null && (view.ownerId === filter.actorId || view.visibility === 'empresa'))
      .sort((left, right) => left.name.toLocaleLowerCase('pt-BR').localeCompare(right.name.toLocaleLowerCase('pt-BR'), 'pt-BR') || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      .map(copyView);
  }

  async createView(tx: InMemoryViewsTx, scope: CompanyScope, input: NewView): Promise<ViewCreateOutcome> {
    this.assertScope(tx, scope);
    if (input.idempotencyKey !== null && [...tx.views.values()].some((view) => view.ownerId === input.ownerId && view.idempotencyKey === input.idempotencyKey)) {
      return { kind: 'idempotency_taken' };
    }
    const at = input.at.toISOString();
    const view: StoredView = {
      id: input.id, tenantId: scope.tenantId, companyId: scope.companyId, ownerId: input.ownerId, name: input.name, target: { ...input.target },
      filters: structuredClone(input.filters), comparison: input.comparison, visibility: 'privada', version: 1, idempotencyKey: input.idempotencyKey,
      requestFingerprint: input.requestFingerprint, archivedAt: null, createdAt: at, updatedAt: at, createdBy: input.actorId, updatedBy: null,
    };
    tx.views.set(view.id, view);
    return { kind: 'created', view: copyView(view) };
  }

  async changeView(tx: InMemoryViewsTx, scope: CompanyScope, id: string, change: ViewChange): Promise<ViewChangeOutcome> {
    this.assertScope(tx, scope);
    const current = tx.views.get(id);
    if (!current || current.archivedAt !== null) return { kind: 'not_found' };
    if (current.version !== change.expectedVersion) return { kind: 'version_conflict' };
    const next: StoredView = {
      ...current, name: change.name, filters: structuredClone(change.filters), comparison: change.comparison, visibility: change.visibility,
      version: current.version + 1, updatedAt: change.at.toISOString(), updatedBy: change.actorId,
    };
    tx.views.set(id, next);
    return { kind: 'changed', view: copyView(next) };
  }

  async shareView(tx: InMemoryViewsTx, scope: CompanyScope, id: string, input: { expectedVersion: number; actorId: string; at: Date }): Promise<ViewChangeOutcome> {
    this.assertScope(tx, scope);
    const current = tx.views.get(id);
    if (!current || current.archivedAt !== null) return { kind: 'not_found' };
    if (current.version !== input.expectedVersion) return { kind: 'version_conflict' };
    const next: StoredView = { ...current, visibility: 'empresa', updatedAt: input.at.toISOString(), updatedBy: input.actorId };
    tx.views.set(id, next);
    return { kind: 'changed', view: copyView(next) };
  }

  async archiveView(tx: InMemoryViewsTx, scope: CompanyScope, id: string, input: { actorId: string; at: Date }): Promise<StoredView | null> {
    this.assertScope(tx, scope);
    const current = tx.views.get(id);
    if (!current) return null;
    if (current.archivedAt !== null) return copyView(current);
    const at = input.at.toISOString();
    const next: StoredView = { ...current, archivedAt: at, updatedAt: at, updatedBy: input.actorId };
    tx.views.set(id, next);
    return copyView(next);
  }

  /** Leitura dos testes (fora de transação). */
  count(scope: CompanyScope): number {
    return this.companies.get(keyOf(scope))?.size ?? 0;
  }

  private assertScope(tx: InMemoryViewsTx, scope: CompanyScope): void {
    if (tx.key !== keyOf(scope)) throw new Error('REPORT_VIEWS_TX_SCOPE_MISMATCH');
  }
}
