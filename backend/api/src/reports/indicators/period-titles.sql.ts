import { sql } from 'drizzle-orm';

import { isRestrictedVisibility } from '../../finance/ledger/title-visibility.js';

import type { SQL } from 'drizzle-orm';
import type { FinanceDirection } from '../../../../shared/src/finance.js';
import type { Period } from '../../../../shared/src/report-period.js';
import type { TitleVisibility } from '../../finance/ledger/ledger.types.js';

/*
 * FIX-L1 (R-F6-33): as "Faturas" do período, a regra da antiga página de Relatórios, num SQL só. A contagem do resumo e a lista
 * exportada usam este mesmo trecho, então não têm como divergir.
 *
 * - Parcela PAGA entra pelo dia do pagamento (a última baixa não estornada, como na lista de títulos);
 * - as demais (abertas, parciais, canceladas e renegociadas) entram pelo dia em que o título foi criado, no fuso da empresa.
 *
 * Visibilidade por direção: os mesmos critérios de `titleConditions` (`finance/ledger/ledger.repository.ts`): "só os seus", todo o
 * rateio em centros visíveis e a conta esperada no escopo. Direção que o perfil não vê (`null`) não entra.
 */
export type TitleViews = Readonly<Record<FinanceDirection, TitleVisibility | null>>;

export interface PeriodTitlesScope { tenantId: string; companyId: string; timeZone: string; period: Period }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const uuids = (ids: readonly string[]): SQL => sql`${`{${ids.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()).join(',')}}`}::uuid[]`;

function visibleBranch(direction: FinanceDirection, view: TitleVisibility): SQL {
  const parts: SQL[] = [sql`d.direction = ${direction}`];
  if (view.ownerId !== undefined) parts.push(sql`i.owner_id = ${view.ownerId}`);
  if (view.costCenterIds !== 'all') {
    parts.push(sql`NOT EXISTS (SELECT 1 FROM public.fin_allocations AS a
      WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id
        AND (a.cost_center_id IS NULL OR NOT (a.cost_center_id = ANY (${uuids(view.costCenterIds)}))))`);
  }
  if (view.bankAccountIds !== 'all') parts.push(sql`(i.expected_bank_account_id IS NULL OR i.expected_bank_account_id = ANY (${uuids(view.bankAccountIds)}))`);
  return sql`(${sql.join(parts, sql` AND `)})`;
}

/** Quem vê o quê: as direções visíveis juntas; nenhuma → nada (nunca "sem filtro"). */
export function titleViewsCondition(views: TitleViews): SQL {
  const branches = (['receber', 'pagar'] as const).flatMap((direction) => {
    const view = views[direction];
    return view === null ? [] : [visibleBranch(direction, view)];
  });
  return branches.length === 0 ? sql`FALSE` : sql`(${sql.join(branches, sql` OR `)})`;
}

/** As duas direções sem nenhum recorte: dá para usar o primeiro registro da empresa direto, sem cruzar tabelas. */
export function seesEveryTitle(views: TitleViews): boolean {
  return [views.receber, views.pagar].every((view) => view !== null && !isRestrictedVisibility(view));
}

/** Conta do lançamento de caixa (`e`) dentro do escopo de quem vê, por direção do título (`d`). */
export function ledgerAccountsCondition(views: TitleViews): SQL {
  const branches = (['receber', 'pagar'] as const).flatMap((direction) => {
    const view = views[direction];
    if (view === null) return [];
    return [view.bankAccountIds === 'all' ? sql`d.direction = ${direction}` : sql`(d.direction = ${direction} AND e.bank_account_id = ANY (${uuids(view.bankAccountIds)}))`];
  });
  return branches.length === 0 ? sql`FALSE` : sql`(${sql.join(branches, sql` OR `)})`;
}

/** `FROM … WHERE …` das parcelas do período (`i` = parcela, `d` = documento, `pago.paid_on` = dia do pagamento). */
export function periodTitlesFromWhere(scope: PeriodTitlesScope, views: TitleViews): SQL {
  return sql`FROM public.fin_installments AS i
    JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
    LEFT JOIN (
      SELECT s.installment_id, pg_catalog.max(s.paid_on) AS paid_on FROM public.fin_settlements AS s
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.kind = 'baixa'
         AND NOT EXISTS (SELECT 1 FROM public.fin_settlements AS r
                          WHERE r.tenant_id = s.tenant_id AND r.company_id = s.company_id AND r.kind = 'estorno' AND r.reversal_of = s.id)
       GROUP BY s.installment_id
    ) AS pago ON pago.installment_id = i.id AND i.status = 'paga'
    WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND ${titleViewsCondition(views)}
      AND CASE WHEN i.status = 'paga' THEN pago.paid_on BETWEEN ${scope.period.from}::date AND ${scope.period.to}::date
               ELSE d.created_at >= ((${scope.period.from}::date)::timestamp AT TIME ZONE ${scope.timeZone})
                AND d.created_at < ((${scope.period.to}::date + 1)::timestamp AT TIME ZONE ${scope.timeZone}) END`;
}

/**
 * F6-FIX-PERF: `FROM … WHERE …` das MESMAS parcelas de `periodTitlesFromWhere`, só para contar (sem o dia do pagamento, que a lista
 * mostra). A paga entra pela lista de pagas no período, montada uma vez; assim o tempo não depende da estimativa do banco, e a paga de
 * fora sai antes de juntar com o documento. A baixa anterior ao período não muda quem entra, então nem é lida.
 */
export function periodTitlesCountFromWhere(scope: PeriodTitlesScope, views: TitleViews): SQL {
  return sql`FROM public.fin_installments AS i
    JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
    WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND ${titleViewsCondition(views)}
      AND (i.status <> 'paga' OR i.id IN (
        SELECT s.installment_id FROM public.fin_settlements AS s
         WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.kind = 'baixa' AND s.paid_on >= ${scope.period.from}::date
           AND s.id NOT IN (SELECT r.reversal_of FROM public.fin_settlements AS r
                             WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.kind = 'estorno' AND r.reversal_of IS NOT NULL)
         GROUP BY s.installment_id HAVING pg_catalog.max(s.paid_on) <= ${scope.period.to}::date))
      AND (i.status = 'paga' OR (d.created_at >= ((${scope.period.from}::date)::timestamp AT TIME ZONE ${scope.timeZone})
                             AND d.created_at < ((${scope.period.to}::date + 1)::timestamp AT TIME ZONE ${scope.timeZone})))`;
}
