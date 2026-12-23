import { sql } from 'drizzle-orm';

import { accessWithOwnerFilter, isOwnOnly, unitScopeCondition, unitsWithinScope, uuidInFilter, valuesOf, visibleUnitIds } from '../compile.js';

import type { Dataset, DatasetDimension, DatasetFilter, DatasetMeasure } from '../dataset.types.js';

/*
 * F6-B3 — conjunto `compras_recebimentos` (REQ-F6-010, REQ-F6-036): linhas dos recebimentos de compra CONFIRMADOS
 * (`purchase_receipts` + `purchase_receipt_lines`) pela data de negócio da confirmação, no fuso da empresa (parâmetro na
 * junção LATERAL). Mesmo critério de "recebido" da C1 (`compras_recebido`, base `movimento` = data da confirmação):
 * custo da linha com o rateio de frete/seguro/outros/desconto (`cost_cents`).
 *
 * Acesso = o das telas de compras: `purchases.view`; "só os seus" → só o que a pessoa criou (`r.created_by`, como
 * `purchaseViewIsOwnOnly` nas listas de compras). Unidade pela coluna do recebimento (dono todas; os demais só sem
 * unidade + as suas). Quem vê compras vê o custo da compra (R-F5-08: `purchases.view` dá custo).
 */

const BASE_JOINS = sql`FROM public.purchase_receipt_lines AS rl
  JOIN public.purchase_receipts AS r ON r.tenant_id = rl.tenant_id AND r.company_id = rl.company_id AND r.id = rl.receipt_id
  LEFT JOIN public.parties AS pa ON pa.tenant_id = r.tenant_id AND pa.company_id = r.company_id AND pa.id = r.supplier_party_id
  LEFT JOIN public.catalog_items AS p ON p.tenant_id = rl.tenant_id AND p.company_id = rl.company_id AND p.id = rl.product_id
  LEFT JOIN public.inventory_locations AS l ON l.tenant_id = r.tenant_id AND l.company_id = r.company_id AND l.id = r.location_id`;

export const COMPRAS_RECEBIMENTOS_DATASET: Dataset = Object.freeze<Dataset>({
  key: 'compras_recebimentos',
  label: 'Entradas de mercadoria (recebimentos de compra)',
  module: 'compras',
  access: (actorId, access) => accessWithOwnerFilter(actorId, access, 'purchases'),
  base: (scope) => {
    const conditions = [sql`rl.tenant_id = ${scope.tenantId}`, sql`rl.company_id = ${scope.companyId}`, sql`r.status = 'confirmado'`];
    const unit = unitScopeCondition(sql`r.business_unit_id`, scope);
    if (unit) conditions.push(unit);
    if (isOwnOnly(scope.access, 'purchases')) conditions.push(sql`r.created_by = ${scope.actorId}`);
    return sql`${BASE_JOINS}
      CROSS JOIN LATERAL (SELECT (r.confirmed_at AT TIME ZONE ${scope.timeZone})::date AS business_date) AS bd
      WHERE ${sql.join(conditions, sql` AND `)}`;
  },
  periodColumn: () => sql`bd.business_date`,
  periodGrain: 'dia',
  periodBasis: 'movimento',
  dimensions: Object.freeze<DatasetDimension[]>([
    { key: 'fornecedor', label: 'Fornecedor', kind: 'texto', sql: sql`COALESCE(pa.name, 'Fornecedor sem cadastro')`, groupKey: sql`r.supplier_party_id` },
    { key: 'produto', label: 'Produto', kind: 'texto', sql: sql`COALESCE(p.name, 'Produto sem cadastro')`, groupKey: sql`rl.product_id` },
    { key: 'deposito', label: 'Depósito', kind: 'texto', sql: sql`COALESCE(l.name, 'Sem depósito')`, groupKey: sql`r.location_id` },
    { key: 'dia', label: 'Dia da confirmação', kind: 'data', sql: sql`to_char(bd.business_date, 'YYYY-MM-DD')` },
    { key: 'mes', label: 'Mês da confirmação', kind: 'mes', sql: sql`to_char(bd.business_date, 'YYYY-MM')` },
  ]),
  measures: Object.freeze<DatasetMeasure[]>([
    { key: 'valor_recebido', metricKey: 'compras_recebido', label: 'Entradas de mercadoria (valor)', kind: 'centavos', aggregate: { fn: 'sum', expr: sql`rl.cost_cents` } },
    // numeric(15,3) × 1000 é exato.
    { key: 'quantidade_recebida', metricKey: 'compras_quantidade_recebida', label: 'Quantidade que entrou (unidade de estoque)', kind: 'milesimos',
      aggregate: { fn: 'sum', expr: sql`(rl.stock_qty * 1000)::bigint` } },
    { key: 'recebimentos_quantidade', metricKey: 'compras_recebimentos_quantidade', label: 'Recebimentos confirmados', kind: 'inteiro',
      aggregate: { fn: 'count_distinct', expr: sql`r.id` } },
  ]),
  filters: Object.freeze<DatasetFilter[]>([
    { key: 'fornecedor', label: 'Fornecedores', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`r.supplier_party_id`) },
    { key: 'produto', label: 'Produtos', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`rl.product_id`) },
    { key: 'deposito', label: 'Depósitos', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`r.location_id`) },
    {
      key: 'unidade', label: 'Unidades de negócio', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`r.business_unit_id`),
      withinScope: (value, scope) => unitsWithinScope(valuesOf(value), scope),
    },
  ]),
  limitations: Object.freeze<string[]>([
    'Só recebimentos confirmados, pela data de negócio da confirmação no fuso da empresa; rascunho, em conferência e cancelado não entram.',
    'Devolução de compra não abate aqui: o recebido líquido (recebido − devolvido) é do relatório de compras da biblioteca (C1).',
    'Valor = custo da linha com o rateio de frete, seguro, outros e desconto do recebimento; na entrada por XML, já sem os créditos de impostos recuperáveis pelo regime da empresa.',
    'Quem não é dono vê só recebimentos sem unidade e os das suas unidades; no perfil "só os seus", só os que criou.',
  ]),
  partial: (scope) => visibleUnitIds(scope) !== 'all' || isOwnOnly(scope.access, 'purchases'),
});
