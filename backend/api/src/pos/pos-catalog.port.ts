import { sql } from 'drizzle-orm';

import { PosError } from './pos.errors.js';

import type { CatalogItem } from '../catalog/catalog.types.js';
import type { DatabaseClient, DatabaseTransaction } from '../database/connection/client.js';
import type { PosSaleItem, PosScope } from './pos.types.js';

/**
 * F2-F1: o PDV vende o que está no catálogo novo (`catalog_items` / `catalog_item_variants`, B2/B4).
 *
 * `productId` do PDV é o id do item (produto, serviço ou kit) OU o id de uma variação: os produtos
 * antigos (`workspace_records.products`) foram copiados para o catálogo com o MESMO id (E3), então o
 * carrinho do PDV continua mandando o mesmo id. Item ou variação inativo, excluído ou de outra empresa
 * → `null` → `422 POS_PRODUCT_NOT_FOUND`.
 */
export interface PosSellable {
  /** O id que o PDV mandou (item ou variação). */
  id: string;
  itemId: string;
  variantId?: string;
  /** Nome do catálogo (com os atributos da variação, ex.: "Camiseta (cor: azul)"). */
  name: string;
  /** Preço de venda do catálogo (variação sem preço usa o do item). */
  unitPriceCents: number;
  isService: boolean;
}

export interface PosCatalogPort<Tx = DatabaseClient | DatabaseTransaction> {
  /** Com `tx`, lê na transação de quem chama (a da venda do PDV, já no escopo da empresa). */
  getSellable(scope: PosScope, productId: string, tx?: Tx): Promise<PosSellable | null>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Erro do PDV para item fora do catálogo (422, com próxima ação). */
export function posProductNotFound(productId: string): PosError {
  const error = new PosError(
    'POS_PRODUCT_NOT_FOUND',
    'Produto não encontrado no catálogo ou inativo. Atualize a lista de produtos do caixa e tente de novo.',
    422,
  );
  return Object.assign(error, { details: { productId } });
}

/**
 * Confere cada item da venda no catálogo e grava o NOME do catálogo. O preço cobrado no caixa é
 * mantido (o operador pode alterar o preço no PDV, com trilha `alteracao_preco`, e a venda offline
 * sincroniza com o valor que o cliente pagou); o preço do catálogo fica no `PosSellable` para quem
 * precisar comparar.
 */
export async function resolvePosSaleItems<Tx>(
  port: PosCatalogPort<Tx>,
  scope: PosScope,
  items: readonly PosSaleItem[],
  tx?: Tx,
): Promise<Array<PosSaleItem & { sellable: PosSellable }>> {
  const cache = new Map<string, PosSellable | null>();
  const resolved: Array<PosSaleItem & { sellable: PosSellable }> = [];
  for (const item of items) {
    const productId = item.productId.trim();
    if (!cache.has(productId)) cache.set(productId, await port.getSellable(scope, productId, tx));
    const sellable = cache.get(productId);
    if (!sellable) throw posProductNotFound(productId);
    resolved.push({ ...item, productId, name: sellable.name, sellable });
  }
  return resolved;
}

/** Nome da variação: "Camiseta (cor: azul, tamanho: M)". */
export function variantDisplayName(itemName: string, attributes: Record<string, unknown> | null | undefined): string {
  const parts = Object.entries(attributes ?? {})
    .filter(([, value]) => typeof value === 'string' && value.trim() !== '')
    .map(([key, value]) => `${key}: ${String(value).trim()}`);
  return parts.length > 0 ? `${itemName} (${parts.join(', ')})` : itemName;
}

/** Item do catálogo (repositório da B2) → o que o PDV vende; `null` se inativo. */
export function sellableFromCatalogItem(item: CatalogItem | null, productId: string): PosSellable | null {
  if (!item || !item.active) return null;
  if (item.id === productId) {
    return { id: productId, itemId: item.id, name: item.name, unitPriceCents: item.salePriceCents, isService: item.type === 'servico' };
  }
  const variant = item.variants.find((candidate) => candidate.id === productId);
  if (!variant || !variant.active) return null;
  return {
    id: productId,
    itemId: item.id,
    variantId: variant.id,
    name: variantDisplayName(item.name, variant.attributes),
    unitPriceCents: variant.salePriceCents ?? item.salePriceCents,
    isService: item.type === 'servico',
  };
}

/**
 * Sobre o repositório do catálogo (memória, testes e app sem banco): acha o item pelo id. Variação
 * só pelo item (o repositório não busca por id de variação); o Postgres acha os dois.
 */
export function catalogRepositoryPosCatalog(repository: { get(scope: { tenantId: string; companyId: string }, id: string): Promise<CatalogItem | null> }): PosCatalogPort<never> {
  return {
    async getSellable(scope, productId) {
      if (!UUID_PATTERN.test(productId)) return null;
      return sellableFromCatalogItem(await repository.get({ tenantId: scope.tenantId, companyId: scope.companyId }, productId), productId);
    },
  };
}

/**
 * Postgres: lê direto as tabelas do catálogo, na transação da venda (RLS da empresa) ou num escopo
 * próprio. Só item ativo e não excluído; variação ativa, não excluída, de item ativo.
 */
export class DrizzlePosCatalogPort implements PosCatalogPort<DatabaseClient | DatabaseTransaction> {
  constructor(private readonly database?: { withTenantScope<T>(scope: { tenantId: string; companyId: string }, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> }) {}

  async getSellable(scope: PosScope, productId: string, tx?: DatabaseClient | DatabaseTransaction): Promise<PosSellable | null> {
    if (!UUID_PATTERN.test(productId)) return null;
    if (tx) return this.read(tx, scope, productId);
    if (!this.database) throw new Error('POS_CATALOG_DATABASE_REQUIRED');
    return this.database.withTenantScope(scope, (scoped) => this.read(scoped, scope, productId));
  }

  private async read(db: DatabaseClient | DatabaseTransaction, scope: PosScope, productId: string): Promise<PosSellable | null> {
    const items = await db.execute(sql`
      SELECT i.id::text AS id, i.name, i.type, i.sale_price::text AS sale_price
      FROM public.catalog_items i
      WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
        AND i.id = ${productId}::uuid AND i.deleted_at IS NULL AND i.active
      LIMIT 1
    `);
    const item = items.rows[0];
    if (item) {
      return {
        id: productId,
        itemId: String(item.id),
        name: String(item.name),
        unitPriceCents: numericCents(item.sale_price),
        isService: item.type === 'servico',
      };
    }
    const variants = await db.execute(sql`
      SELECT v.id::text AS id, v.item_id::text AS item_id, v.attributes, v.sale_price::text AS variant_price,
             i.name, i.type, i.sale_price::text AS item_price
      FROM public.catalog_item_variants v
      JOIN public.catalog_items i ON i.id = v.item_id AND i.tenant_id = v.tenant_id AND i.company_id = v.company_id
      WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId}
        AND v.id = ${productId}::uuid AND v.deleted_at IS NULL AND v.active
        AND i.deleted_at IS NULL AND i.active
      LIMIT 1
    `);
    const variant = variants.rows[0];
    if (!variant) return null;
    return {
      id: productId,
      itemId: String(variant.item_id),
      variantId: String(variant.id),
      name: variantDisplayName(String(variant.name), variant.attributes as Record<string, unknown> | null),
      unitPriceCents: numericCents(variant.variant_price ?? variant.item_price),
      isService: variant.type === 'servico',
    };
  }
}

/** `numeric(14,2)` em texto → centavos (sem float). */
function numericCents(value: unknown): number {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/u.exec(text);
  if (!match) return 0;
  const cents = Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  return match[1] === '-' ? -cents : cents;
}
