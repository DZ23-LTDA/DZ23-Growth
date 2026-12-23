import { sql } from 'drizzle-orm';

import { uuidInFilter } from '../compile.js';

import type { SQL } from 'drizzle-orm';
import type { DatasetFilter, DatasetScope } from '../dataset.types.js';

/**
 * FIX-REV-B (B5): o id de "produto" do razão de estoque e do item vendido no caixa pode ser o de uma VARIAÇÃO
 * (`catalog_item_variants`), que não está em `catalog_items`. Esta junção (apelido `pv`) dá o nome com que o caixa a mostra
 * (`variantDisplayName` de `pos/pos-catalog.port.ts`): "Camiseta (cor: azul, tamanho: M)"; sem atributo preenchido, só o nome do
 * produto. A subconsulta é montada uma vez por consulta, não por linha, e no máximo uma variação casa com cada linha: as somas não mudam.
 */
export function variantNameJoin(scope: Pick<DatasetScope, 'tenantId' | 'companyId'>, productColumn: SQL): SQL {
  return sql`LEFT JOIN (
      SELECT v.id, v.item_id, ci.name || COALESCE(' (' || (
               SELECT string_agg(a.key || ': ' || btrim(a.value #>> '{}'), ', ' ORDER BY a.posicao)
                 FROM jsonb_each(CASE WHEN jsonb_typeof(v.attributes) = 'object' THEN v.attributes ELSE '{}'::jsonb END) WITH ORDINALITY AS a(key, value, posicao)
                WHERE jsonb_typeof(a.value) = 'string' AND btrim(a.value #>> '{}') <> ''
             ) || ')', '') AS nome
        FROM public.catalog_item_variants AS v
        JOIN public.catalog_items AS ci ON ci.tenant_id = v.tenant_id AND ci.company_id = v.company_id AND ci.id = v.item_id
       WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId}
    ) AS pv ON pv.id = ${productColumn}`;
}

/** Filtro de produto: o próprio id (produto ou variação) ou as variações do produto escolhido. */
export function productOrVariantFilter(productColumn: SQL): DatasetFilter['sql'] {
  const own = uuidInFilter(productColumn);
  const parent = uuidInFilter(sql`pv.item_id`);
  return (value) => sql`(${own(value)} OR ${parent(value)})`;
}
