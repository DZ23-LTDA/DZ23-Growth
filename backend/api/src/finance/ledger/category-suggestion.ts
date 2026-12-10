import { sql } from 'drizzle-orm';

import { addMonthsClamped } from '../../../../shared/src/finance.js';

import type { FinanceDirection } from '../../../../shared/src/finance.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceCategory, FinanceScope, FinanceSetupRepository } from '../setup/setup.repository.js';
import type { FinanceLedgerRepository } from './ledger.repository.js';

/**
 * F3-B5: sugestão de categoria ao lançar um título (`GET /api/finance/suggestions/category`). SEMPRE só
 * sugestão — nada é gravado e a pessoa escolhe:
 *
 * 1. com pessoa: a categoria mais usada com ela na mesma direção nos últimos 12 meses (pela competência;
 *    títulos cancelados não contam; empate → a usada mais recentemente);
 * 2. sem histórico: a regra de conciliação que casa com a descrição (porta da D4; até lá, nenhuma);
 * 3. nada: `null`.
 *
 * Só categoria ATIVA e do tipo da direção (receber → receita, pagar → despesa).
 */
export type CategorySuggestion = {
  categoryId: string;
  categoryName: string;
  source: 'historico' | 'regra_conciliacao';
  /** Quantos títulos com a pessoa usaram a categoria (só no histórico). */
  uses?: number;
};

export type CategoryUsage = { categoryId: string; uses: number };

/** Uso das categorias com a pessoa (mais usada primeiro). */
export interface CategoryHistory<Tx> {
  usage(tx: Tx, scope: FinanceScope, input: { direction: FinanceDirection; partyId: string; since: string }): Promise<CategoryUsage[]>;
}

/** Porta da D4 (regras de conciliação aprendidas): categoria da regra que casa com a descrição. */
export interface ReconciliationRuleSuggester<Tx> {
  categoryFor(tx: Tx, scope: FinanceScope, input: { direction: FinanceDirection; description: string }): Promise<string | null>;
}

export const NO_RECONCILIATION_RULES: ReconciliationRuleSuggester<unknown> = { categoryFor: async () => null };

const KIND: Readonly<Record<FinanceDirection, 'receita' | 'despesa'>> = Object.freeze({ receber: 'receita', pagar: 'despesa' });

export async function suggestCategory<Tx>(deps: { history: CategoryHistory<Tx>; rules: ReconciliationRuleSuggester<Tx>; setup: FinanceSetupRepository<Tx> },
  tx: Tx, scope: FinanceScope, input: { direction: FinanceDirection; partyId?: string; description?: string; today: string }): Promise<CategorySuggestion | null> {
  const categories = new Map<string, FinanceCategory>((await deps.setup.listCategories(tx, scope, { kind: KIND[input.direction], active: true }))
    .map((category) => [category.id, category]));
  if (input.partyId) {
    const since = addMonthsClamped(input.today, -12);
    for (const usage of await deps.history.usage(tx, scope, { direction: input.direction, partyId: input.partyId.toLowerCase(), since })) {
      const category = categories.get(usage.categoryId);
      if (category) return { categoryId: category.id, categoryName: category.name, source: 'historico', uses: usage.uses };
    }
  }
  const description = input.description?.trim();
  if (description) {
    const id = await deps.rules.categoryFor(tx, scope, { direction: input.direction, description });
    const category = id ? categories.get(id.toLowerCase()) : undefined;
    if (category) return { categoryId: category.id, categoryName: category.name, source: 'regra_conciliacao' };
  }
  return null;
}

/** Postgres: conta os títulos (não cancelados) com a pessoa por categoria do rateio, desde a data. */
export class PostgresCategoryHistory implements CategoryHistory<DatabaseTransaction> {
  async usage(tx: DatabaseTransaction, scope: FinanceScope, input: { direction: FinanceDirection; partyId: string; since: string }): Promise<CategoryUsage[]> {
    const result = await tx.execute(sql`
      SELECT a.category_id::text AS category_id,
             pg_catalog.count(DISTINCT d.id)::int AS uses,
             pg_catalog.max(d.created_at) AS last_used
        FROM public.fin_documents AS d
        JOIN public.fin_allocations AS a ON a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id
       WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId}
         AND d.direction = ${input.direction} AND d.party_id = ${input.partyId}::uuid
         AND d.competence_date >= ${input.since}::date AND d.status <> 'cancelado'
       GROUP BY a.category_id
       ORDER BY uses DESC, last_used DESC, category_id
       LIMIT 20
    `);
    return (result.rows as Array<{ category_id: string; uses: number }>).map((row) => ({ categoryId: row.category_id, uses: Number(row.uses) }));
  }
}

/**
 * Memória (app de teste): pela lista de títulos do repositório (todas as parcelas da pessoa), contando
 * cada documento uma vez por categoria. Empate: o documento visto por último (lançado depois).
 */
export class LedgerCategoryHistory<Tx> implements CategoryHistory<Tx> {
  constructor(private readonly ledger: FinanceLedgerRepository<Tx>) {}

  async usage(tx: Tx, scope: FinanceScope, input: { direction: FinanceDirection; partyId: string; since: string }): Promise<CategoryUsage[]> {
    const seen = new Set<string>();
    const counts = new Map<string, { uses: number; last: number }>();
    let order = 0;
    for (let page = 1; page <= 50; page += 1) {
      const list = await this.ledger.listTitles(tx, scope, { direction: input.direction, partyId: input.partyId, page, pageSize: 200 },
        { costCenterIds: 'all', bankAccountIds: 'all' });
      for (const row of list.items) {
        if (seen.has(row.documentId) || row.documentStatus === 'cancelado' || row.competenceDate < input.since) continue;
        seen.add(row.documentId);
        order += 1;
        for (const categoryId of row.categoryIds) {
          const current = counts.get(categoryId) ?? { uses: 0, last: 0 };
          counts.set(categoryId, { uses: current.uses + 1, last: Math.max(current.last, order) });
        }
      }
      if (page * 200 >= list.total) break;
    }
    return [...counts.entries()].sort((left, right) => right[1].uses - left[1].uses || right[1].last - left[1].last || (left[0] < right[0] ? -1 : 1))
      .map(([categoryId, value]) => ({ categoryId, uses: value.uses }));
  }
}
