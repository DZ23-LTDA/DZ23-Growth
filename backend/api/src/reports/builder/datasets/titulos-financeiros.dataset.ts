import { sql } from 'drizzle-orm';

import { FINANCE_DIRECTIONS, FINANCE_ORIGINS } from '../../../../../shared/src/finance.js';
import { decideAccess } from '../../../access-control/access-policy.js';
import { isRestrictedVisibility } from '../../../finance/ledger/title-visibility.js';
import { dateRangeFilter, isUuid, sqlList, textInFilter, uuidInFilter, valuesOf } from '../compile.js';
import { ReportBuilderError } from '../dataset.types.js';

import type { SQL } from 'drizzle-orm';
import type { FinanceDirection } from '../../../../../shared/src/finance.js';
import type { TitleVisibility } from '../../../finance/ledger/ledger.types.js';
import type { Dataset, DatasetDimension, DatasetFilter, DatasetMeasure, DatasetScope, FilterValue } from '../dataset.types.js';

/*
 * F6-B3 — conjunto `titulos_financeiros` (REQ-F6-010, REQ-F6-036; ADR-0009 §2.3 "Contas a pagar" e §2.6): parcelas a
 * receber e a pagar (`fin_installments` + `fin_documents`) pela competência do documento. Canceladas e renegociadas
 * (trocadas por parcelas novas) não entram, para não contar duas vezes.
 *
 * Visibilidade = a da API de títulos (`titleVisibilityFor`, `finance/ledger/title-visibility.ts:53`, mesma regra SQL de
 * `ledger.repository.ts` `titleConditions`), por direção:
 * - "só os seus" → só as parcelas do ator (`i.owner_id`);
 * - escopo de centro de custo → só documentos com TODO o rateio em centros visíveis (rateio sem centro = fora);
 * - escopo de conta → parcela sem conta esperada ou com conta do escopo;
 * - direção que o perfil não vê não entra no SQL; pedir essa direção (ou as duas, sem filtro) → 403
 *   `REPORT_DATASET_DENIED` (nunca some metade em silêncio).
 */

const RECEBER_OU_PAGAR = FINANCE_DIRECTIONS;
const SITUACOES = Object.freeze(['aberta', 'parcial', 'paga'] as const);

const idList = (ids: readonly string[] | 'all'): string[] => (ids === 'all' ? [] : [...new Set(ids.map((id) => id.toLowerCase()).filter(isUuid))]);

/** Condição da visibilidade de UMA direção (os mesmos critérios do repositório de títulos). */
function visibilityCondition(visibility: TitleVisibility): SQL {
  const parts: SQL[] = [];
  if (visibility.ownerId !== undefined) parts.push(sql`i.owner_id = ${visibility.ownerId}`);
  if (visibility.costCenterIds !== 'all') {
    const ids = idList(visibility.costCenterIds);
    const outside = ids.length === 0 ? sql`TRUE` : sql`(a.cost_center_id IS NULL OR a.cost_center_id NOT IN (${sqlList(ids, 'uuid')}))`;
    parts.push(sql`NOT EXISTS (SELECT 1 FROM public.fin_allocations AS a WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id
      AND a.document_id = d.id AND ${outside})`);
  }
  if (visibility.bankAccountIds !== 'all') {
    const ids = idList(visibility.bankAccountIds);
    parts.push(ids.length === 0
      ? sql`i.expected_bank_account_id IS NULL`
      : sql`(i.expected_bank_account_id IS NULL OR i.expected_bank_account_id IN (${sqlList(ids, 'uuid')}))`);
  }
  return parts.length === 0 ? sql`TRUE` : sql.join(parts, sql` AND `);
}

function directionBranch(direction: FinanceDirection, visibility: TitleVisibility): SQL {
  return direction === 'receber'
    ? sql`(d.direction = 'receber' AND ${visibilityCondition(visibility)})`
    : sql`(d.direction = 'pagar' AND ${visibilityCondition(visibility)})`;
}

const visibleOf = (scope: DatasetScope, direction: FinanceDirection): TitleVisibility | null => scope.titleVisibility?.[direction] ?? null;

/** Centros de custo pedidos no filtro estão no escopo de toda direção visível com escopo restrito? */
function costCentersWithinScope(value: FilterValue, scope: DatasetScope): boolean {
  const requested = valuesOf(value).map((id) => id.toLowerCase());
  return RECEBER_OU_PAGAR.every((direction) => {
    const visibility = visibleOf(scope, direction);
    if (visibility === null || visibility.costCenterIds === 'all') return true;
    const allowed = idList(visibility.costCenterIds);
    return requested.every((id) => allowed.includes(id));
  });
}

const BASE_JOINS = sql`FROM public.fin_installments AS i
  JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
  LEFT JOIN public.parties AS pa ON pa.tenant_id = d.tenant_id AND pa.company_id = d.company_id AND pa.id = d.party_id`;

export const TITULOS_FINANCEIROS_DATASET: Dataset = Object.freeze<Dataset>({
  key: 'titulos_financeiros',
  label: 'Contas a receber e a pagar (parcelas)',
  module: 'financeiro',
  access: (actorId, access) => {
    const receber = decideAccess(actorId, access, { resource: 'finance_receivables', action: 'view' });
    return receber.allowed ? receber : decideAccess(actorId, access, { resource: 'finance_payables', action: 'view' });
  },
  base: (scope) => {
    const branches = RECEBER_OU_PAGAR.flatMap((direction) => {
      const visibility = visibleOf(scope, direction);
      return visibility === null ? [] : [directionBranch(direction, visibility)];
    });
    const visible = branches.length === 0 ? sql`FALSE` : sql`(${sql.join(branches, sql` OR `)})`;
    return sql`${BASE_JOINS} WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
      AND i.status IN ('aberta', 'parcial', 'paga') AND ${visible}`;
  },
  periodColumn: () => sql`d.competence_date`,
  periodGrain: 'dia',
  periodBasis: 'competencia',
  dimensions: Object.freeze<DatasetDimension[]>([
    { key: 'direcao', label: 'Receber ou pagar', kind: 'texto', sql: sql`d.direction` },
    { key: 'situacao', label: 'Situação da parcela', kind: 'texto', sql: sql`i.status` },
    { key: 'pessoa', label: 'Cliente ou fornecedor', kind: 'texto', sql: sql`COALESCE(pa.name, 'Sem pessoa')`, groupKey: sql`d.party_id` },
    { key: 'origem', label: 'Origem do título', kind: 'texto', sql: sql`d.origin` },
    { key: 'competencia_mes', label: 'Mês da competência', kind: 'mes', sql: sql`to_char(d.competence_date, 'YYYY-MM')` },
    { key: 'vencimento_mes', label: 'Mês do vencimento', kind: 'mes', sql: sql`to_char(i.due_date, 'YYYY-MM')` },
    { key: 'vencimento', label: 'Dia do vencimento', kind: 'data', sql: sql`to_char(i.due_date, 'YYYY-MM-DD')` },
  ]),
  measures: Object.freeze<DatasetMeasure[]>([
    { key: 'valor_parcelas', metricKey: 'titulos_valor', label: 'Valor das parcelas', kind: 'centavos', aggregate: { fn: 'sum', expr: sql`i.amount_cents` } },
    {
      key: 'em_aberto', metricKey: 'titulos_em_aberto', label: 'Em aberto das parcelas', kind: 'centavos',
      // mesma regra de `openCentsOf` (ledger.types.ts): aberta/parcial → valor − pago; paga → 0.
      aggregate: { fn: 'sum', expr: sql`CASE WHEN i.status IN ('aberta', 'parcial') THEN i.amount_cents - i.paid_cents ELSE 0 END` },
    },
    { key: 'parcelas_quantidade', metricKey: 'titulos_quantidade', label: 'Quantidade de parcelas', kind: 'inteiro', aggregate: { fn: 'count', expr: sql`i.id` } },
  ]),
  filters: Object.freeze<DatasetFilter[]>([
    { key: 'direcao', label: 'Receber ou pagar', kind: 'igual', valueType: 'lista_fechada', allowedValues: RECEBER_OU_PAGAR, sql: textInFilter(sql`d.direction`) },
    { key: 'situacao', label: 'Situações da parcela', kind: 'em_lista', valueType: 'lista_fechada', allowedValues: SITUACOES, sql: textInFilter(sql`i.status`) },
    { key: 'pessoa', label: 'Clientes ou fornecedores', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`d.party_id`) },
    {
      key: 'centro_custo', label: 'Centros de custo', kind: 'em_lista', valueType: 'uuid',
      sql: (value) => sql`EXISTS (SELECT 1 FROM public.fin_allocations AS a WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id
        AND a.document_id = d.id AND a.cost_center_id IN (${sqlList(valuesOf(value), 'uuid')}))`,
      withinScope: costCentersWithinScope,
    },
    { key: 'vencimento', label: 'Vencimento entre', kind: 'intervalo_data', valueType: 'data', sql: dateRangeFilter(sql`i.due_date`) },
    { key: 'origem', label: 'Origens do título', kind: 'em_lista', valueType: 'lista_fechada', allowedValues: FINANCE_ORIGINS, sql: textInFilter(sql`d.origin`) },
  ]),
  limitations: Object.freeze<string[]>([
    'Parcelas pela competência do documento; canceladas e renegociadas não entram (a renegociação gera parcelas novas).',
    '"Em aberto" é a posição na hora da consulta (valor − pago das parcelas abertas ou parciais), não a de uma data passada.',
    'O financeiro não tem unidade de negócio: soma a empresa inteira, cortada pelo centro de custo, pela conta e pelo "só os seus" de quem vê.',
    'Não inclui juros, multa nem desconto da baixa: é o valor das parcelas.',
  ]),
  partial: (scope) => RECEBER_OU_PAGAR.some((direction) => {
    const visibility = visibleOf(scope, direction);
    return visibility !== null && isRestrictedVisibility(visibility);
  }),
  guard: (selection, scope) => {
    const chosen = selection.filters.find((filter) => filter.key === 'direcao');
    const directions = chosen ? valuesOf(chosen.value) : RECEBER_OU_PAGAR;
    for (const direction of RECEBER_OU_PAGAR) {
      if (directions.includes(direction) && visibleOf(scope, direction) === null) {
        throw new ReportBuilderError('REPORT_DATASET_DENIED', { dataset: 'titulos_financeiros', direction });
      }
    }
  },
});
