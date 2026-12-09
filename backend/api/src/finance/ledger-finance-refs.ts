import { isLedgerUuid } from './ledger/index.js';
import { DrizzleFinanceSetupRepository } from './setup/index.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { FinanceScope, FinanceSetupRepository } from './setup/index.js';

/**
 * F3-C1: a categoria financeira, o centro de custo e a conta bancária da venda (e do contrato) são
 * conferidos nos cadastros do razão (B1: `fin_categories`, `fin_cost_centers`, `fin_bank_accounts`)
 * antes de gravar a venda. Mesmo contrato da F2 (`SalesFinanceRefsLookup`, hoje definido aqui):
 * devolve os campos cujo id NÃO é desta empresa, na ordem categoria, centro, conta; a venda responde
 * 422 `SALES_FINANCE_REF_UNKNOWN`.
 *
 * - Categoria: do razão desta empresa e de RECEITA (a de despesa não serve para venda → desconhecida).
 * - F3-C5: desde o corte, SÓ os cadastros do razão contam. Os ids antigos do JSON (`workspace_records`) não
 *   são mais aceitos — a C3 copiou categoria, centro e conta citada com o MESMO id, e o banco liga a venda às
 *   tabelas novas por FK composta (migração 20261203001900).
 */
export interface LedgerSalesFinanceRefs {
  financeCategoryId?: string;
  costCenterId?: string;
  bankAccountId?: string;
}

export type LedgerSalesFinanceRefField = keyof LedgerSalesFinanceRefs;

/** Campos de referência do financeiro na venda, na ordem do 422 (categoria, centro, conta). */
export const LEDGER_SALES_FINANCE_REF_FIELDS: readonly LedgerSalesFinanceRefField[] = ['financeCategoryId', 'costCenterId', 'bankAccountId'];
const FIELDS = LEDGER_SALES_FINANCE_REF_FIELDS;

/** O que a venda usa para conferir as referências (Postgres e memória). */
export interface SalesFinanceRefsLookup {
  /** Os campos informados cujo id NÃO é desta empresa (na ordem de `LEDGER_SALES_FINANCE_REF_FIELDS`). */
  unknownRefs(scope: FinanceScope, refs: LedgerSalesFinanceRefs): Promise<LedgerSalesFinanceRefField[]>;
}

export interface LedgerFinanceRefsBackend<Tx = unknown> {
  setup: FinanceSetupRepository<Tx>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

export class LedgerFinanceRefs<Tx = unknown> implements SalesFinanceRefsLookup {
  constructor(private readonly backend: LedgerFinanceRefsBackend<Tx>) {}

  async unknownRefs(scope: FinanceScope, refs: LedgerSalesFinanceRefs): Promise<LedgerSalesFinanceRefField[]> {
    const informed = FIELDS.filter((field) => typeof refs[field] === 'string' && refs[field] !== '');
    if (informed.length === 0) return [];
    const { setup } = this.backend;
    const verdict = await this.backend.transaction(scope, async (tx) => {
      const result = new Map<LedgerSalesFinanceRefField, 'ok' | 'wrong_kind' | 'missing'>();
      if (refs.financeCategoryId) {
        const id = refs.financeCategoryId.toLowerCase();
        const category = isLedgerUuid(id) ? (await setup.listCategories(tx, scope)).find((row) => row.id === id) : undefined;
        result.set('financeCategoryId', !category ? 'missing' : category.kind === 'receita' ? 'ok' : 'wrong_kind');
      }
      const unknown = await setup.unknownIds(tx, scope, {
        ...(refs.costCenterId ? { costCenterIds: [refs.costCenterId] } : {}),
        ...(refs.bankAccountId ? { bankAccountIds: [refs.bankAccountId] } : {}),
      });
      if (refs.costCenterId) result.set('costCenterId', unknown.some((row) => row.field === 'costCenterIds') ? 'missing' : 'ok');
      if (refs.bankAccountId) result.set('bankAccountId', unknown.some((row) => row.field === 'bankAccountIds') ? 'missing' : 'ok');
      return result;
    });
    return informed.filter((field) => verdict.get(field) !== 'ok');
  }
}

/** Postgres: cadastros do razão. */
export function createLedgerFinanceRefs(database: DatabaseService): LedgerFinanceRefs<DatabaseTransaction> {
  return new LedgerFinanceRefs<DatabaseTransaction>({
    setup: new DrizzleFinanceSetupRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
  });
}

/** Memória (testes): cadastros em memória. */
export function inMemoryLedgerFinanceRefsBackend(setup: FinanceSetupRepository<unknown>): LedgerFinanceRefsBackend<unknown> {
  return { setup, transaction: (_scope, work) => work(null) };
}
