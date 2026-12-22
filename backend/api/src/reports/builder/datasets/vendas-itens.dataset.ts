import { sql } from 'drizzle-orm';

import { SALES_ORIGINS } from '../../../../../shared/src/sales.js';
import { accessWithOwnerFilter, isOwnOnly, milliHalfEven, textContainsFilter, textInFilter, uuidInFilter } from '../compile.js';

import type { Dataset, DatasetDimension, DatasetFilter, DatasetMeasure } from '../dataset.types.js';

/*
 * F6-B3 — conjunto `vendas_itens` (REQ-F6-010; ADR-0009 §2.7): itens das vendas CONFIRMADAS de Vendas (`kind = 'venda'`,
 * `status = 'confirmada'`, sem as apagadas), pela data de emissão. Mesma regra do relatório de vendas da F2-C8: cancelada
 * não entra; valor do item líquido de desconto (o da linha e o rateado do cabeçalho), sem frete nem outros custos.
 *
 * Onda 2 (esta tarefa): a base é SÓ `sales_documents` — a venda do PDV entra pelo espelho em Vendas (origem `pdv`,
 * `pos/pos-sales-sync.ts`), uma vez. Na onda 4 a D1 passa a ser dona deste arquivo e troca a base pela
 * `salesBaseExcludingMirrors` da C5, com o teste "soma igual à biblioteca" (plano, B3/D1).
 *
 * Acesso = o da fonte (relatório de vendas): `sales.view`; "só os seus" → só as vendas do dono (`s.owner_id`), como o
 * `ownerIds` do repositório de vendas. Vendas não têm unidade de negócio (a empresa inteira; limitação escrita).
 */

const BASE_JOINS = sql`FROM public.sales_document_items AS i
  JOIN public.sales_documents AS s ON s.tenant_id = i.tenant_id AND s.company_id = i.company_id AND s.id = i.document_id
  LEFT JOIN public.catalog_items AS p ON p.tenant_id = i.tenant_id AND p.company_id = i.company_id AND p.id = i.item_id
  LEFT JOIN public.parties AS pa ON pa.tenant_id = s.tenant_id AND pa.company_id = s.company_id AND pa.id = s.party_id
  LEFT JOIN public.salespeople AS sp ON sp.tenant_id = s.tenant_id AND sp.company_id = s.company_id AND sp.id = s.salesperson_id`;

export const VENDAS_ITENS_DATASET: Dataset = Object.freeze<Dataset>({
  key: 'vendas_itens',
  label: 'Vendas por item',
  module: 'vendas',
  access: (actorId, access) => accessWithOwnerFilter(actorId, access, 'sales'),
  base: (scope) => {
    const conditions = [
      sql`i.tenant_id = ${scope.tenantId}`,
      sql`i.company_id = ${scope.companyId}`,
      sql`s.kind = 'venda'`,
      sql`s.status = 'confirmada'`,
      sql`s.deleted_at IS NULL`,
    ];
    if (isOwnOnly(scope.access, 'sales')) conditions.push(sql`s.owner_id = ${scope.actorId}`);
    return sql`${BASE_JOINS} WHERE ${sql.join(conditions, sql` AND `)}`;
  },
  periodColumn: () => sql`s.issue_date`,
  periodGrain: 'dia',
  periodBasis: 'emissao',
  dimensions: Object.freeze<DatasetDimension[]>([
    { key: 'produto', label: 'Produto', kind: 'texto', sql: sql`COALESCE(p.name, 'Produto sem cadastro')`, groupKey: sql`i.item_id` },
    { key: 'cliente', label: 'Cliente', kind: 'texto', sql: sql`COALESCE(pa.name, 'Cliente sem cadastro')`, groupKey: sql`s.party_id` },
    { key: 'vendedor', label: 'Vendedor', kind: 'texto', sql: sql`COALESCE(sp.name, 'Sem vendedor')`, groupKey: sql`s.salesperson_id` },
    { key: 'origem', label: 'Origem da venda', kind: 'texto', sql: sql`s.origin` },
    { key: 'dia', label: 'Dia da emissão', kind: 'data', sql: sql`to_char(s.issue_date, 'YYYY-MM-DD')` },
    { key: 'mes', label: 'Mês da emissão', kind: 'mes', sql: sql`to_char(s.issue_date, 'YYYY-MM')` },
  ]),
  measures: Object.freeze<DatasetMeasure[]>([
    {
      key: 'faturamento_liquido', metricKey: 'faturamento', label: 'Faturamento líquido', kind: 'centavos',
      // numeric(14,2) × 100 é exato: centavos inteiros, sem ponto flutuante.
      aggregate: { fn: 'sum', expr: sql`((i.line_total - i.allocated_discount) * 100)::bigint` },
    },
    { key: 'vendas_quantidade', metricKey: 'vendas_quantidade', label: 'Quantidade de vendas', kind: 'inteiro', aggregate: { fn: 'count_distinct', expr: sql`s.id` } },
    // numeric(14,4) → milésimos por linha, NBR 5891 (metade para o par).
    { key: 'quantidade_itens', metricKey: 'vendas_itens_quantidade', label: 'Quantidade vendida', kind: 'milesimos', aggregate: { fn: 'sum', expr: milliHalfEven(sql`i.quantity`) } },
  ]),
  filters: Object.freeze<DatasetFilter[]>([
    { key: 'cliente', label: 'Clientes', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`s.party_id`) },
    { key: 'produto', label: 'Produtos', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`i.item_id`) },
    { key: 'vendedor', label: 'Vendedores', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`s.salesperson_id`) },
    { key: 'origem', label: 'Origens da venda', kind: 'em_lista', valueType: 'lista_fechada', allowedValues: SALES_ORIGINS, sql: textInFilter(sql`s.origin`) },
    { key: 'descricao', label: 'Descrição do item contém', kind: 'texto_contem', valueType: 'texto', sql: textContainsFilter(sql`i.description`) },
  ]),
  limitations: Object.freeze<string[]>([
    'Vendas confirmadas de Vendas pela data de emissão; cancelada, orçamento e pedido não entram.',
    'A venda do PDV entra pelo espelho em Vendas (origem pdv), uma vez; a regra única de contagem da biblioteca (C5) entra no construtor na D1.',
    'Valor do item líquido de desconto, sem frete nem outros custos (mesma regra do relatório de vendas da F2).',
    'Vendas não têm unidade de negócio: o conjunto soma a empresa inteira (ou só as vendas de quem vê, no perfil "só os seus").',
    'Quantidade com mais de 3 casas é arredondada por item em milésimos (NBR 5891).',
  ]),
  partial: (scope) => isOwnOnly(scope.access, 'sales'),
});
