import { sql } from 'drizzle-orm';

import { isLedgerUuid } from './ledger/index.js';
import { DrizzleFinanceSetupRepository } from './setup/index.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { FinanceScope, FinanceSetupRepository } from './setup/index.js';

/**
 * F3-C1: a categoria financeira, o centro de custo e a conta bancária da venda (e do contrato) são
 * conferidos nos cadastros do razão (B1: `fin_categories`, `fin_cost_centers`, `fin_bank_accounts`)
 * antes de gravar a venda. Mesmo contrato do `SalesFinanceRefsLookup` da F2 (`sales-finance-refs.ts`):
 * devolve os campos cujo id NÃO é desta empresa, na ordem categoria, centro, conta; a venda responde
 * 422 `SALES_FINANCE_REF_UNKNOWN`.
 *
 * - Categoria: do razão desta empresa e de RECEITA (a de despesa não serve para venda → desconhecida,
 *   mesmo que o id exista no JSON antigo).
 * - Até o corte (C5) aceita também os ids antigos do JSON (`workspace_records`: `finance-categories`,
 *   `finance-cost-centers` e ids usados em lançamentos), como a F2 aceitava. O adaptador do razão usa a
 *   regra padrão para o que não é do razão (tipo do item, sem centro, conta padrão). A C5 tira o `legacy`.
 */
export interface LedgerSalesFinanceRefs {
  financeCategoryId?: string;
  costCenterId?: string;
  bankAccountId?: string;
}

export type LedgerSalesFinanceRefField = keyof LedgerSalesFinanceRefs;

const FIELDS: readonly LedgerSalesFinanceRefField[] = ['financeCategoryId', 'costCenterId', 'bankAccountId'];

/** Ids antigos (JSON) aceitos até o corte. */
export interface LegacyFinanceRefsLookup {
  unknownRefs(scope: FinanceScope, refs: LedgerSalesFinanceRefs): Promise<LedgerSalesFinanceRefField[]>;
}

export interface LedgerFinanceRefsBackend<Tx = unknown> {
  setup: FinanceSetupRepository<Tx>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  legacy?: LegacyFinanceRefsLookup;
}

export class LedgerFinanceRefs<Tx = unknown> {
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
    const missing = informed.filter((field) => verdict.get(field) === 'missing');
    const legacyUnknown = missing.length > 0 && this.backend.legacy
      ? new Set(await this.backend.legacy.unknownRefs(scope, Object.fromEntries(missing.map((field) => [field, refs[field]]))))
      : new Set(missing);
    return informed.filter((field) => verdict.get(field) === 'wrong_kind' || (verdict.get(field) === 'missing' && legacyUnknown.has(field)));
  }
}

/** Ids antigos no Postgres: o mesmo critério da F2 (`DrizzleSalesFinanceRefs`), até o corte. */
export class PostgresLegacyFinanceRefs implements LegacyFinanceRefsLookup {
  constructor(private readonly database: DatabaseService) {}

  async unknownRefs(scope: FinanceScope, refs: LedgerSalesFinanceRefs): Promise<LedgerSalesFinanceRefField[]> {
    const informed = FIELDS.filter((field) => typeof refs[field] === 'string' && refs[field] !== '');
    if (informed.length === 0) return [];
    return this.database.withTenantScope(scope, async (tx) => {
      const unknown: LedgerSalesFinanceRefField[] = [];
      for (const field of informed) {
        const id = refs[field]!;
        const result = await tx.execute(field === 'bankAccountId'
          ? sql`
            SELECT 1 FROM public.workspace_records AS record
             WHERE record.tenant_id = ${scope.tenantId} AND record.company_id = ${scope.companyId}
               AND record.deleted_at IS NULL AND record.data->>'bankAccountId' = ${id}
             LIMIT 1`
          : sql`
            SELECT 1 FROM public.workspace_records AS record
             WHERE record.tenant_id = ${scope.tenantId} AND record.company_id = ${scope.companyId}
               AND record.deleted_at IS NULL
               AND ((record.resource = ${field === 'costCenterId' ? 'finance-cost-centers' : 'finance-categories'} AND record.id::text = ${id})
                    OR record.data->>${field === 'costCenterId' ? 'costCenterId' : 'categoryId'} = ${id})
             LIMIT 1`);
        if (result.rows.length === 0) unknown.push(field);
      }
      return unknown;
    });
  }
}

/** Postgres: cadastros do razão e, até o corte, os ids antigos do JSON. */
export function createLedgerFinanceRefs(database: DatabaseService): LedgerFinanceRefs<DatabaseTransaction> {
  return new LedgerFinanceRefs<DatabaseTransaction>({
    setup: new DrizzleFinanceSetupRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    legacy: new PostgresLegacyFinanceRefs(database),
  });
}

/** Memória (testes): cadastros em memória e ids antigos por empresa (`tenant\0company`). */
export function inMemoryLedgerFinanceRefsBackend(
  setup: FinanceSetupRepository<unknown>,
  options: { legacy?: Map<string, { categories?: readonly string[]; costCenters?: readonly string[]; bankAccounts?: readonly string[] }> } = {},
): LedgerFinanceRefsBackend<unknown> {
  const legacy = options.legacy;
  return {
    setup,
    transaction: (_scope, work) => work(null),
    ...(legacy ? {
      legacy: {
        async unknownRefs(scope: FinanceScope, refs: LedgerSalesFinanceRefs) {
          const known = legacy.get(`${scope.tenantId}\u0000${scope.companyId}`);
          const sets: Record<LedgerSalesFinanceRefField, readonly string[]> = {
            financeCategoryId: known?.categories ?? [], costCenterId: known?.costCenters ?? [], bankAccountId: known?.bankAccounts ?? [],
          };
          return FIELDS.filter((field) => typeof refs[field] === 'string' && refs[field] !== '' && !sets[field].includes(refs[field]!));
        },
      },
    } : {}),
  };
}
