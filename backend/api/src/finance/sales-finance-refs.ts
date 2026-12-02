import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../database/index.js';

/**
 * F2-FIX3 (achado 6 da revisão da onda 3): a categoria financeira, o centro de custo e a conta
 * bancária da venda vão para o título a receber (`buildSaleReceivableData`). Antes de gravar a venda,
 * cada id informado precisa ser DESTA empresa — o mesmo critério do Financeiro da F1 para o escopo
 * dos perfis (`DatabaseAccessProfileStore.unknownScopeIds`):
 *   - centro de custo: registro `finance-cost-centers` da empresa, ou id já usado em lançamento dela;
 *   - conta bancária: id já usado em lançamento da empresa (a F1 não tem cadastro próprio de conta);
 *   - categoria: registro `finance-categories` da empresa, ou id já usado como categoria em título dela.
 * Registro apagado não vale. Tudo no escopo da empresa (RLS) e com tenant_id/company_id explícitos.
 */
export interface SalesFinanceRefs {
  financeCategoryId?: string;
  costCenterId?: string;
  bankAccountId?: string;
}

export type SalesFinanceRefField = keyof SalesFinanceRefs;

export const SALES_FINANCE_REF_FIELDS: readonly SalesFinanceRefField[] = ['financeCategoryId', 'costCenterId', 'bankAccountId'];

type Scope = { tenantId: string; companyId: string };

export interface SalesFinanceRefsLookup {
  /** Os campos informados cujo id NÃO é desta empresa (na ordem de `SALES_FINANCE_REF_FIELDS`). */
  unknownRefs(scope: Scope, refs: SalesFinanceRefs): Promise<SalesFinanceRefField[]>;
}

/** Postgres: `workspace_records` da empresa, como a F1 confere o escopo dos perfis. */
export class DrizzleSalesFinanceRefs implements SalesFinanceRefsLookup {
  constructor(private readonly database: DatabaseService) {}

  async unknownRefs(scope: Scope, refs: SalesFinanceRefs): Promise<SalesFinanceRefField[]> {
    const informed = SALES_FINANCE_REF_FIELDS.filter((field) => typeof refs[field] === 'string' && refs[field] !== '');
    if (informed.length === 0) return [];
    return this.database.withTenantScope(scope, async (tx) => {
      const unknown: SalesFinanceRefField[] = [];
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

/** Em memória (testes): ids conhecidos por empresa. */
export class InMemorySalesFinanceRefs implements SalesFinanceRefsLookup {
  private readonly known = new Map<string, { categories: Set<string>; costCenters: Set<string>; bankAccounts: Set<string> }>();

  add(scope: Scope, ids: { categories?: readonly string[]; costCenters?: readonly string[]; bankAccounts?: readonly string[] }): void {
    const key = `${scope.tenantId}\u0000${scope.companyId}`;
    const current = this.known.get(key) ?? { categories: new Set<string>(), costCenters: new Set<string>(), bankAccounts: new Set<string>() };
    for (const id of ids.categories ?? []) current.categories.add(id);
    for (const id of ids.costCenters ?? []) current.costCenters.add(id);
    for (const id of ids.bankAccounts ?? []) current.bankAccounts.add(id);
    this.known.set(key, current);
  }

  async unknownRefs(scope: Scope, refs: SalesFinanceRefs): Promise<SalesFinanceRefField[]> {
    const known = this.known.get(`${scope.tenantId}\u0000${scope.companyId}`);
    const sets: Record<SalesFinanceRefField, Set<string> | undefined> = {
      financeCategoryId: known?.categories,
      costCenterId: known?.costCenters,
      bankAccountId: known?.bankAccounts,
    };
    return SALES_FINANCE_REF_FIELDS.filter((field) => {
      const id = refs[field];
      return typeof id === 'string' && id !== '' && !sets[field]?.has(id);
    });
  }
}
