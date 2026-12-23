/**
 * F7-B4 (REQ-F7-042; decisão 14): anúncio da loja → produto do catálogo. A pessoa liga uma vez; nada é criado nem adivinhado. O produto é
 * conferido de novo a cada pedido: pode ter sido arquivado, removido ou ganhado variações depois da ligação.
 */
import { itemKeyOf } from './orders/order-mapper.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { CatalogItem, CatalogRepository } from '../catalog/catalog.types.js';
import type { Attention, AttentionCode, LinkedItem } from './orders/order-mapper.js';
import type { MarketplaceOrderItem } from './marketplace.port.js';
import type { MappingRecord, MarketplaceScope, OrdersRepository } from './orders/orders.repository.js';

const MESSAGES = {
  MARKETPLACE_STORE_NOT_FOUND: [404, 'Loja não encontrada nesta empresa.'],
  MARKETPLACE_ORDER_NOT_FOUND: [404, 'Pedido da loja não encontrado nesta empresa.'],
  MARKETPLACE_LOCATION_REQUIRED: [409, 'Escolha um depósito ativo para a loja antes de ligar: é dele que o estoque sai.'],
  MARKETPLACE_CONNECTION_REQUIRED: [409, 'Conecte a loja em Integrações antes de ligar.'],
  MARKETPLACE_ORDER_NOT_WAITING: [409, 'Este pedido não está esperando uma decisão. Atualize a tela.'],
  MARKETPLACE_PAYERS_INVALID: [422, 'Informe quem pagou cada valor que falta, e só eles. As partes têm de somar o desconto e o frete do pedido, sem mudar o que a loja já informou.'],
  MARKETPLACE_MAPPING_KEY_REQUIRED: [422, 'Informe o anúncio da loja ou, se não houver anúncio, o SKU.'],
  MARKETPLACE_MAPPING_ITEM_NOT_FOUND: [422, 'Produto ou variação não encontrado nesta empresa. Escolha um item do catálogo.'],
  MARKETPLACE_MAPPING_ITEM_INACTIVE: [422, 'Este produto está arquivado. Reative ou escolha outro.'],
  MARKETPLACE_MAPPING_VARIANT_REQUIRED: [422, 'Este produto tem variações. Escolha qual delas o anúncio vende.'],
} as const;
export type MarketplaceOrderErrorCode = keyof typeof MESSAGES;
export const MARKETPLACE_ORDER_ERROR_CODES = Object.keys(MESSAGES) as MarketplaceOrderErrorCode[];

/** `{ code, message }` com o que fazer, para a rota. */
export class MarketplaceOrderError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: MarketplaceOrderErrorCode) {
    super(MESSAGES[code][1]);
    this.name = 'MarketplaceOrderError';
    this.statusCode = MESSAGES[code][0];
  }
}

export type MarketplaceAudit<Tx> = (event: AuditEvent, tx: Tx) => Promise<void>;
export interface LinkItemInput { listingId: string | null; variationId: string | null; sku: string | null; itemId: string; variantId: string | null }

export interface ItemMappingDeps<Tx> {
  repository: OrdersRepository<Tx>;
  transaction<T>(scope: MarketplaceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Lê com conexão própria: chamado sempre fora de transação. */
  catalog: Pick<CatalogRepository<never>, 'get'>;
  audit: MarketplaceAudit<Tx>;
  now?: () => Date;
}

function problemOf(item: CatalogItem | null, variantId: string | null): { attention: AttentionCode; error: MarketplaceOrderErrorCode } | null {
  if (!item) return { attention: 'PRODUTO_REMOVIDO', error: 'MARKETPLACE_MAPPING_ITEM_NOT_FOUND' };
  if (!item.active) return { attention: 'PRODUTO_INATIVO', error: 'MARKETPLACE_MAPPING_ITEM_INACTIVE' };
  if (variantId === null) return item.format === 'com_variacao' ? { attention: 'VARIACAO_NAO_ESCOLHIDA', error: 'MARKETPLACE_MAPPING_VARIANT_REQUIRED' } : null;
  const variant = item.variants.find((candidate) => candidate.id === variantId.toLowerCase());
  if (!variant) return { attention: 'PRODUTO_REMOVIDO', error: 'MARKETPLACE_MAPPING_ITEM_NOT_FOUND' };
  return variant.active ? null : { attention: 'PRODUTO_INATIVO', error: 'MARKETPLACE_MAPPING_ITEM_INACTIVE' };
}

export class ItemMappingService<Tx = unknown> {
  constructor(private readonly deps: ItemMappingDeps<Tx>) {}

  async list(scope: MarketplaceScope, storeId: string): Promise<MappingRecord[]> {
    return this.deps.transaction(scope, async (tx) => {
      if (!await this.deps.repository.storeById(tx, scope, storeId)) throw new MarketplaceOrderError('MARKETPLACE_STORE_NOT_FOUND');
      return this.deps.repository.mappings(tx, scope, storeId);
    });
  }

  /** Liga (ou troca) e põe de volta na fila os pedidos parados por este item. */
  async link(scope: MarketplaceScope, storeId: string, input: LinkItemInput, actorId: string): Promise<MappingRecord> {
    const matchKey = itemKeyOf(input);
    if (!matchKey) throw new MarketplaceOrderError('MARKETPLACE_MAPPING_KEY_REQUIRED');
    const problem = problemOf(await this.deps.catalog.get(scope, input.itemId), input.variantId);
    if (problem) throw new MarketplaceOrderError(problem.error);
    const now = this.deps.now?.() ?? new Date();
    return this.deps.transaction(scope, async (tx) => {
      const { repository } = this.deps;
      if (!await repository.storeById(tx, scope, storeId)) throw new MarketplaceOrderError('MARKETPLACE_STORE_NOT_FOUND');
      const [before] = await repository.mappings(tx, scope, storeId, [matchKey]);
      const saved = await repository.saveMapping(tx, scope, storeId, { matchKey, itemId: input.itemId.toLowerCase(), variantId: input.variantId?.toLowerCase() ?? null }, actorId, now);
      const waiting = await repository.requeueWaitingFor(tx, scope, storeId, matchKey, now);
      await this.deps.audit({
        action: 'marketplace.item.link', resource: 'marketplace_item_mappings', recordId: saved.id, summary: `Anúncio da loja ligado a um produto (${waiting} pedido(s) voltaram à fila)`,
        ...(before ? { before: { itemId: before.itemId, variantId: before.variantId } } : {}), after: { matchKey, itemId: saved.itemId, variantId: saved.variantId }, actorId, scope,
      }, tx);
      return saved;
    });
  }

  /** Todos os itens do pedido, ou o que falta resolver. */
  async resolve(scope: MarketplaceScope, storeId: string, items: readonly MarketplaceOrderItem[]): Promise<{ links: Map<string, LinkedItem>; attention: Attention | null }> {
    const keys = [...new Set(items.map(itemKeyOf).filter((key): key is string => key !== null))];
    const found = new Map((await this.deps.transaction(scope, (tx) => this.deps.repository.mappings(tx, scope, storeId, keys))).map((row) => [row.matchKey, row]));
    const describe = (item: MarketplaceOrderItem) => ({ chave: itemKeyOf(item), listingId: item.listingId, variationId: item.variationId, sku: item.sku });
    const missing = items.filter((item) => !found.has(itemKeyOf(item) ?? ''));
    if (missing.length > 0) return { links: new Map(), attention: { code: 'ITEM_SEM_LIGACAO', detail: { itens: missing.slice(0, 50).map(describe) } } };
    const catalog = new Map<string, CatalogItem | null>();
    const links = new Map<string, LinkedItem>();
    for (const item of items) {
      const row = found.get(itemKeyOf(item)!)!;
      if (!catalog.has(row.itemId)) catalog.set(row.itemId, await this.deps.catalog.get(scope, row.itemId));
      const problem = problemOf(catalog.get(row.itemId)!, row.variantId);
      if (problem) return { links: new Map(), attention: { code: problem.attention, detail: { itens: [{ ...describe(item), itemId: row.itemId, variantId: row.variantId }] } } };
      links.set(row.matchKey, { itemId: row.itemId, variantId: row.variantId });
    }
    return { links, attention: null };
  }
}
