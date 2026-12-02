import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../database/index.js';
import type { CatalogItem, CatalogItemInput, CatalogRepository, CatalogScope } from './catalog.types.js';

/**
 * F2-E1: escrita e leitura em lote do catálogo para a importação por planilha, SEM editar o serviço
 * do catálogo (B4). A gravação passa pelo repositório (B2) — mesmas regras, SKU único entre itens e
 * variações, RLS — na transação de quem chama. Conferência de NCM contra a tabela oficial fica na
 * tela do item (a importação confere o formato).
 */
export interface CatalogBulkMatch {
  id: string;
  ownerId: string;
  /** O SKU é de uma variação (não de um item simples). */
  variant: boolean;
}

export async function createManyCatalogItems<Tx>(
  repository: CatalogRepository<Tx>,
  tx: Tx,
  scope: CatalogScope,
  inputs: readonly CatalogItemInput[],
  actorId: string,
): Promise<CatalogItem[]> {
  const created: CatalogItem[] = [];
  for (const input of inputs) created.push(await repository.create(tx, scope, input, actorId));
  return created;
}

export interface CatalogBulkLookup {
  /** Chave: SKU em minúsculas. */
  bySkus(scope: CatalogScope, skus: readonly string[]): Promise<Map<string, CatalogBulkMatch>>;
  byIds(scope: CatalogScope, ids: readonly string[]): Promise<Map<string, CatalogBulkMatch>>;
}

export function repositoryCatalogLookup<Tx>(repository: CatalogRepository<Tx>): CatalogBulkLookup {
  return {
    async bySkus(scope, skus) {
      const found = new Map<string, CatalogBulkMatch>();
      for (const sku of new Set(skus.map((value) => value.toLowerCase()))) {
        const match = await repository.findBySku(scope, sku);
        if (!match) continue;
        const item = await repository.get(scope, match.itemId);
        if (item) found.set(sku, { id: item.id, ownerId: item.ownerId, variant: match.variantId !== undefined });
      }
      return found;
    },
    async byIds(scope, ids) {
      const found = new Map<string, CatalogBulkMatch>();
      for (const id of ids) {
        const item = await repository.get(scope, id);
        if (item) found.set(id, { id: item.id, ownerId: item.ownerId, variant: false });
      }
      return found;
    },
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CHUNK = 500;

type SkuRow = { sku: string; item_id: string; owner_id: string; variant: boolean };

export function postgresCatalogLookup(database: DatabaseService): CatalogBulkLookup {
  return {
    async bySkus(scope, skus) {
      const found = new Map<string, CatalogBulkMatch>();
      const lowered = [...new Set(skus.map((sku) => sku.trim().toLowerCase()).filter(Boolean))];
      for (let start = 0; start < lowered.length; start += CHUNK) {
        const list = sql.join(lowered.slice(start, start + CHUNK).map((sku) => sql`${sku}`), sql`, `);
        const result = await database.withTenantScope(scope, (tx) => tx.execute(sql`
          SELECT pg_catalog.lower(i.sku) AS sku, i.id::text AS item_id, i.owner_id, false AS variant
            FROM public.catalog_items i
           WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.deleted_at IS NULL
             AND pg_catalog.lower(i.sku) IN (${list})
          UNION ALL
          SELECT pg_catalog.lower(v.sku) AS sku, i.id::text AS item_id, i.owner_id, true AS variant
            FROM public.catalog_item_variants v
            JOIN public.catalog_items i ON i.tenant_id = v.tenant_id AND i.company_id = v.company_id AND i.id = v.item_id
           WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId} AND v.deleted_at IS NULL AND i.deleted_at IS NULL
             AND pg_catalog.lower(v.sku) IN (${list})
        `));
        for (const row of result.rows as SkuRow[]) {
          if (!found.has(row.sku) || !row.variant) found.set(row.sku, { id: row.item_id, ownerId: row.owner_id, variant: row.variant === true });
        }
      }
      return found;
    },
    async byIds(scope, ids) {
      const found = new Map<string, CatalogBulkMatch>();
      const valid = [...new Set(ids.filter((id) => UUID_PATTERN.test(id)))];
      for (let start = 0; start < valid.length; start += CHUNK) {
        const list = sql.join(valid.slice(start, start + CHUNK).map((id) => sql`${id}::uuid`), sql`, `);
        const result = await database.withTenantScope(scope, (tx) => tx.execute(sql`
          SELECT id::text AS item_id, owner_id FROM public.catalog_items
           WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL AND id IN (${list})
        `));
        for (const row of result.rows as Array<{ item_id: string; owner_id: string }>) found.set(row.item_id, { id: row.item_id, ownerId: row.owner_id, variant: false });
      }
      return found;
    },
  };
}
