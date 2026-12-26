import { sql } from 'drizzle-orm';

import { decideAccess } from '../../../access-control/access-policy.js';
import { canViewInventoryCost } from '../../../inventory/ledger/cost-visibility.js';
import { companyWideDatasetAccess, unitScopeCondition, unitsWithinScope, uuidInFilter, textInFilter, valuesOf, visibleUnitIds } from '../compile.js';
import { productOrVariantFilter, variantNameJoin } from './variant-name.js';

import type { SQL } from 'drizzle-orm';
import type { Dataset, DatasetDimension, DatasetFilter, DatasetMeasure, DatasetScope } from '../dataset.types.js';

/*
 * F6-B3 — conjunto `movimentos_estoque` (REQ-F6-010, REQ-F6-036; ADR-0007; ADR-0009 §2.6): o razão de estoque
 * (`inventory_stock_movements`) pela data de negócio do movimento no fuso da empresa (o fuso vai como parâmetro numa
 * junção LATERAL, para as dimensões de dia/mês ficarem sem parâmetro e o GROUP BY repetir a mesma expressão).
 *
 * Acesso = o das rotas do estoque: `inventory.view` da empresa inteira (só "só os seus" → 403: não há dono por
 * movimento, como `requireCompanyWideAccess`). Unidade pela coluna do movimento: dono vê todas; os demais só sem unidade
 * + as do seu acesso (lista vazia = só sem unidade). Valor do movimento = custo: só para quem vê custo (R-F5-08/R-F5-20,
 * `canViewInventoryCost`); pedido sem permissão → 403 REPORT_DATASET_DENIED na compilação.
 * Contagem cega (FIX-O11A; FIX-F6-W4): a soma dos movimentos é o saldo. Enquanto houver contagem cega ativa, quem não aprova
 * inventário não recebe os movimentos do produto em contagem (em QUALQUER depósito da empresa; depósito inteiro em contagem
 * esconde todos), como no extrato do estoque (`blindScopeOf`). A linha sai inteira: nem o total nem outra linha a deixam deduzir.
 * O resultado sai marcado (`partial` + `blindCount`, R-F6-86) sempre que há contagem cega ativa na empresa, com qualquer filtro: o
 * sinal não diz qual produto nem quantos.
 */

const MOVEMENT_TYPES = Object.freeze([
  'entry', 'output', 'adjustment', 'pos_sale', 'pos_reversal', 'purchase_receipt', 'purchase_return', 'sale_output', 'sale_reversal', 'transfer_out',
  'transfer_in', 'count_adjustment', 'production_consume', 'production_output', 'service_order_consume', 'service_order_reversal', 'opening_balance',
] as const);

const BASE_JOINS = sql`FROM public.inventory_stock_movements AS m
  LEFT JOIN public.inventory_locations AS l ON l.tenant_id = m.tenant_id AND l.company_id = m.company_id AND l.id = m.location_id
  LEFT JOIN public.catalog_items AS p ON p.tenant_id = m.tenant_id AND p.company_id = m.company_id AND p.id = m.product_id`;

/** Contagens cegas ativas da empresa (`c`), para quem não aprova inventário; o dono e quem aprova veem tudo (`null`). */
function activeBlindCounts(scope: DatasetScope): SQL | null {
  if (decideAccess(scope.actorId, scope.access, { resource: 'inventory', action: 'approve' }).allowed) return null;
  return sql`SELECT 1 FROM public.inventory_counts AS c WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId}
        AND c.blind AND c.status IN ('aberta', 'contando', 'em_revisao')`;
}

/** Tira os movimentos dos produtos em contagem cega ativa. */
function blindCountCondition(scope: DatasetScope): SQL | null {
  const counts = activeBlindCounts(scope);
  return counts && sql`NOT EXISTS (${counts} AND (c.product_ids IS NULL OR m.product_id = ANY (c.product_ids)))`;
}

export const MOVIMENTOS_ESTOQUE_DATASET: Dataset = Object.freeze<Dataset>({
  key: 'movimentos_estoque',
  label: 'Movimentos do estoque',
  module: 'estoque',
  access: (actorId, access) => companyWideDatasetAccess(actorId, access, 'inventory'),
  base: (scope) => {
    const unit = unitScopeCondition(sql`m.business_unit_id`, scope);
    const blind = blindCountCondition(scope);
    return sql`${BASE_JOINS}
      ${variantNameJoin(scope, sql`m.product_id`)}
      CROSS JOIN LATERAL (SELECT (m.created_at AT TIME ZONE ${scope.timeZone})::date AS business_date) AS bd
      WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId}${unit ? sql` AND ${unit}` : sql``}${blind ? sql` AND ${blind}` : sql``}`;
  },
  periodColumn: () => sql`bd.business_date`,
  periodGrain: 'dia',
  periodBasis: 'movimento',
  dimensions: Object.freeze<DatasetDimension[]>([
    { key: 'produto', label: 'Produto', kind: 'texto', sql: sql`COALESCE(p.name, pv.nome, 'Produto sem cadastro')`, groupKey: sql`m.product_id` },
    { key: 'deposito', label: 'Depósito', kind: 'texto', sql: sql`COALESCE(l.name, 'Sem depósito (movimento antigo)')`, groupKey: sql`m.location_id` },
    { key: 'tipo', label: 'Tipo de movimento', kind: 'texto', sql: sql`m.movement_type` },
    { key: 'dia', label: 'Dia do movimento', kind: 'data', sql: sql`to_char(bd.business_date, 'YYYY-MM-DD')` },
    { key: 'mes', label: 'Mês do movimento', kind: 'mes', sql: sql`to_char(bd.business_date, 'YYYY-MM')` },
  ]),
  measures: Object.freeze<DatasetMeasure[]>([
    {
      key: 'quantidade_movimentada', metricKey: 'estoque_quantidade_movimentada', label: 'Quantidade movimentada no estoque', kind: 'milesimos',
      // numeric(15,3) × 1000 é exato: milésimos inteiros com sinal (entrada +, saída −).
      // R-F6-84 (d): o movimento de antes da F5 (sem depósito) já está no saldo de abertura; aparece na lista, mas não soma de novo.
      aggregate: { fn: 'sum', expr: sql`CASE WHEN m.location_id IS NOT NULL THEN (m.quantity * 1000)::bigint ELSE 0 END` },
    },
    {
      key: 'valor_estoque', metricKey: 'estoque_valor_movimentado', label: 'Valor movimentado no estoque', kind: 'centavos',
      aggregate: { fn: 'sum', expr: sql`m.value_cents` },
      requires: { allowed: (scope) => canViewInventoryCost(scope.access), reason: 'custo_estoque' },
    },
  ]),
  filters: Object.freeze<DatasetFilter[]>([
    { key: 'produto', label: 'Produtos', kind: 'em_lista', valueType: 'uuid', sql: productOrVariantFilter(sql`m.product_id`) },
    { key: 'deposito', label: 'Depósitos', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`m.location_id`) },
    { key: 'tipo', label: 'Tipos de movimento', kind: 'em_lista', valueType: 'lista_fechada', allowedValues: MOVEMENT_TYPES, sql: textInFilter(sql`m.movement_type`) },
    {
      key: 'unidade', label: 'Unidades de negócio', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`m.business_unit_id`),
      withinScope: (value, scope) => unitsWithinScope(valuesOf(value), scope),
    },
  ]),
  limitations: Object.freeze<string[]>([
    'Movimentos do razão pela data de negócio do registro no fuso da empresa. Os movimentos antigos, sem depósito, aparecem com quantidade e valor zero: o saldo deles já entrou na abertura do estoque.',
    'Valor = custo do movimento pelo custo médio do razão; só aparece para quem vê custo.',
    'Quantidade com sinal: entrada soma, saída subtrai; a soma do período é a variação, não o saldo numa data.',
    'Cada variação sai numa linha com o nome do produto e da variação; o filtro por produto traz também as variações dele.',
    'Quem não é dono vê só movimentos sem unidade e os das suas unidades.',
    'Durante uma contagem cega, os produtos em contagem ficam fora para quem não aprova inventário.',
  ]),
  partial: (scope) => visibleUnitIds(scope) !== 'all',
  blindCount: (scope) => {
    const counts = activeBlindCounts(scope);
    return counts && sql`EXISTS (${counts})`;
  },
});
