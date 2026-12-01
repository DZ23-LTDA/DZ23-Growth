import { randomUUID } from 'node:crypto';

import type { SalesScope } from '../sales/sales.types.js';
import type { NewSaleReceivable, SaleReceivableLink, SalesReceivablesStore, StoredReceivable } from './sales-receivables.adapter.js';

/** Transação em memória: só carrega a empresa (no Postgres ela vem de `dz23.tenant_id`/`dz23.company_id`). */
export type InMemoryReceivablesTransaction = { readonly scope: SalesScope };

type Row = { scopeKey: string; id: string; data: Record<string, unknown>; deleted: boolean; createdBy: string; updatedBy: string };
type LinkRow = SaleReceivableLink & { scopeKey: string };

function scopeFromTransaction(tx: unknown): SalesScope {
  const scope = tx && typeof tx === 'object' && 'scope' in tx ? tx.scope : undefined;
  if (scope && typeof scope === 'object' && 'tenantId' in scope && 'companyId' in scope
    && typeof scope.tenantId === 'string' && typeof scope.companyId === 'string' && scope.tenantId && scope.companyId) {
    return { tenantId: scope.tenantId, companyId: scope.companyId };
  }
  throw new Error('IN_MEMORY_RECEIVABLES_SCOPE_REQUIRED');
}

const keyOf = (scope: SalesScope) => `${scope.tenantId}\u0000${scope.companyId}`;
const clone = <T>(value: T): T => structuredClone(value);

/**
 * F2-C5: títulos `finance` e vínculos da venda em memória, com o contrato do Postgres: isolamento por
 * empresa, uma parcela por venda e por efeito, título só de origem venda da mesma venda. Para testes
 * e para o app de teste (C4/C8). Não simula desfazer a transação.
 */
export class InMemorySalesReceivablesStore<Tx = InMemoryReceivablesTransaction> implements SalesReceivablesStore<Tx> {
  private readonly rows: Row[] = [];
  private readonly links: LinkRow[] = [];
  private readonly saleActors = new Map<string, string>();

  /** `resolveScope`: empresa da transação; padrão = `tx.scope` (`InMemoryReceivablesTransaction`). */
  constructor(private readonly resolveScope: (tx: Tx) => SalesScope = scopeFromTransaction) {}

  async scopeOf(tx: Tx): Promise<SalesScope> {
    return { ...this.resolveScope(tx) };
  }

  async lockSale(): Promise<void> {
    // Em memória as chamadas já rodam em série.
  }

  async saleActor(_tx: Tx, scope: SalesScope, saleId: string): Promise<string | undefined> {
    return this.saleActors.get(`${keyOf(scope)}\u0000${saleId}`);
  }

  async linkedReceivables(scope: SalesScope, saleId: string) {
    const scopeKey = keyOf(scope);
    return this.links
      .filter((link) => link.scopeKey === scopeKey && link.saleId === saleId)
      .sort((a, b) => a.installment - b.installment)
      .map(({ scopeKey: _scopeKey, ...link }) => {
        const row = this.rows.find((item) => item.scopeKey === scopeKey && item.id === link.receivableId);
        return { link: { ...link }, receivable: row ? { id: row.id, data: clone(row.data), deleted: row.deleted } : null };
      });
  }

  async insertReceivables(_tx: Tx, scope: SalesScope, input: { saleId: string; effectKey: string; actorId: string; receivables: NewSaleReceivable[] }): Promise<void> {
    const scopeKey = keyOf(scope);
    for (const receivable of input.receivables) {
      const duplicate = this.links.some((link) => link.scopeKey === scopeKey
        && ((link.saleId === input.saleId && link.installment === receivable.installment)
          || (link.effectKey === input.effectKey && link.installment === receivable.installment)))
        || this.links.some((link) => link.receivableId === receivable.id);
      if (duplicate) throw new Error('SALES_RECEIVABLE_LINK_DUPLICATE');
      if (receivable.data.origin !== 'venda' || receivable.data.saleId !== input.saleId) throw new Error('SALES_RECEIVABLE_LINK_INVALID');
    }
    for (const receivable of input.receivables) {
      this.rows.push({ scopeKey, id: receivable.id, data: clone(receivable.data), deleted: false, createdBy: input.actorId, updatedBy: input.actorId });
      this.links.push({ scopeKey, saleId: input.saleId, installment: receivable.installment, receivableId: receivable.id, effectKey: input.effectKey });
    }
  }

  async updateReceivable(_tx: Tx, scope: SalesScope, id: string, data: Record<string, unknown>, actorId: string): Promise<void> {
    const row = this.rows.find((item) => item.scopeKey === keyOf(scope) && item.id === id && !item.deleted);
    if (!row) return;
    row.data = clone(data);
    row.updatedBy = actorId;
  }

  async receivablesForParty(scope: SalesScope, partyId: string): Promise<StoredReceivable[]> {
    const scopeKey = keyOf(scope);
    return this.rows
      .filter((row) => row.scopeKey === scopeKey && !row.deleted && row.data.direction === 'receber' && row.data.partyId === partyId)
      .map((row) => ({ id: row.id, data: clone(row.data), deleted: false }));
  }

  // Apoio aos testes: ver e mexer no "Financeiro" como a tela faria.

  recordsOf(scope: SalesScope): Array<{ id: string; data: Record<string, unknown>; deleted: boolean; createdBy: string; updatedBy: string }> {
    const scopeKey = keyOf(scope);
    return this.rows.filter((row) => row.scopeKey === scopeKey).map(({ scopeKey: _scopeKey, ...row }) => clone(row));
  }

  linksOf(scope: SalesScope): SaleReceivableLink[] {
    const scopeKey = keyOf(scope);
    return this.links.filter((link) => link.scopeKey === scopeKey).map(({ scopeKey: _scopeKey, ...link }) => ({ ...link }));
  }

  /** Baixa, cancelamento ou exclusão feitos pelo Financeiro. */
  patchRecord(scope: SalesScope, id: string, patch: Record<string, unknown>, options: { deleted?: boolean } = {}): void {
    const row = this.rows.find((item) => item.scopeKey === keyOf(scope) && item.id === id);
    if (!row) throw new Error(`título ${id} não existe`);
    row.data = { ...row.data, ...clone(patch) };
    if (options.deleted !== undefined) row.deleted = options.deleted;
  }

  /** Título avulso (fora de venda) do Financeiro. */
  seedRecord(scope: SalesScope, data: Record<string, unknown>): string {
    const id = randomUUID();
    this.rows.push({ scopeKey: keyOf(scope), id, data: clone(data), deleted: false, createdBy: 'seed', updatedBy: 'seed' });
    return id;
  }

  /** Quem atualizou a venda por último (no Postgres, `sales_documents.updated_by`). */
  setSaleActor(scope: SalesScope, saleId: string, actorId: string): void {
    this.saleActors.set(`${keyOf(scope)}\u0000${saleId}`, actorId);
  }
}
