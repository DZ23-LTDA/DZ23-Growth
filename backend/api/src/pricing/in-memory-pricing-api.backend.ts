import { InMemoryDocumentSequenceStore } from '../sequences/in-memory-document-sequence.store.js';
import { InMemoryPricingRepository } from './in-memory-pricing.repository.js';
import { pricingItemOf } from './pricing-api.service.js';
import { InMemorySalesRepository } from '../sales/in-memory-sales.repository.js';

import type { ReachableParty } from '../parties/party-reach.js';
import type { CatalogItem } from '../catalog/catalog.types.js';
import type { DocumentSequenceRepository } from '../sequences/index.js';
import type { PricingRepository, PricingScope } from './pricing.repository.js';
import type { MissingReference, PricingApiBackend, PricingSettingsStore } from './pricing-api.service.js';

/**
 * F2-C3: a API de preços sem banco (app de teste e desenvolvimento). Cada repositório em memória tem
 * a própria transação; a unidade de trabalho abre as três aninhadas (preços → configurações de
 * venda → numeração), sempre na mesma ordem, e a transação da API é o trio: o que falhar dentro
 * desfaz as três (inclusive quando a trilha de auditoria falha).
 */
type MemoryTx = { readonly pricing: unknown; readonly sales: unknown; readonly sequences: unknown };

const MEMORY_TX = Symbol('pricing-memory-tx');
type TaggedTx = MemoryTx & { readonly [MEMORY_TX]: true };

function isMemoryTx(value: unknown): value is TaggedTx {
  return typeof value === 'object' && value !== null && (value as Partial<TaggedTx>)[MEMORY_TX] === true;
}

/** O repositório recebe a SUA transação no lugar do trio (qualquer argumento que seja o trio). */
function bound<T extends object>(target: T, pick: (tx: MemoryTx) => unknown): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => (value as (...inner: unknown[]) => unknown).apply(object, args.map((arg) => (isMemoryTx(arg) ? pick(arg) : arg)));
    },
  });
}

/** Catálogo (B2) em memória visto pela API de preços: só o que não foi excluído existe. */
export type MemoryCatalogReader = { get(scope: PricingScope, id: string): Promise<CatalogItem | null> };
export type MemoryCategoryReader = { listCategories(scope: PricingScope): Promise<ReadonlyArray<{ id: string }>> };
export type MemoryPartyReader = { get(scope: PricingScope, id: string): Promise<(ReachableParty & { defaultPriceListId?: string }) | null> };

export type InMemoryPricingApiOptions = {
  pricing?: InMemoryPricingRepository;
  sales?: InMemorySalesRepository;
  sequences?: InMemoryDocumentSequenceStore;
  /** Sem catálogo: nenhum item existe (toda referência é recusada — falha fechada). */
  catalog?: MemoryCatalogReader & MemoryCategoryReader;
  /** Sem pessoas: nenhuma pessoa existe (`unit-price` com `partyId` → 422). */
  parties?: MemoryPartyReader;
};

export function inMemoryPricingApiBackend(options: InMemoryPricingApiOptions = {}): PricingApiBackend<unknown> & {
  readonly memory: { pricing: InMemoryPricingRepository; sales: InMemorySalesRepository; sequences: InMemoryDocumentSequenceStore };
} {
  const pricing = options.pricing ?? new InMemoryPricingRepository();
  const sales = options.sales ?? new InMemorySalesRepository();
  const sequences = options.sequences ?? new InMemoryDocumentSequenceStore();
  const catalog = options.catalog;
  return {
    memory: { pricing, sales, sequences },
    pricing: bound(pricing, (tx) => tx.pricing) as unknown as PricingRepository<unknown>,
    settings: bound(sales, (tx) => tx.sales) as unknown as PricingSettingsStore<unknown>,
    sequences: bound(sequences, (tx) => tx.sequences) as unknown as DocumentSequenceRepository<unknown>,
    catalog: {
      async findItem(scope, itemId) {
        const item = catalog ? await catalog.get(scope, itemId) : null;
        return item ? pricingItemOf(item) : null;
      },
      async firstMissing(_tx, scope, references): Promise<MissingReference | null> {
        if (references.categoryId !== undefined) {
          const categories = catalog ? await catalog.listCategories(scope) : [];
          if (!categories.some((category) => category.id === references.categoryId)) return { field: 'category', categoryId: references.categoryId };
        }
        const cache = new Map<string, CatalogItem | null>();
        for (const reference of references.items ?? []) {
          if (!cache.has(reference.itemId)) cache.set(reference.itemId, catalog ? await catalog.get(scope, reference.itemId) : null);
          const item = cache.get(reference.itemId);
          if (!item) return { field: 'item', itemId: reference.itemId };
          if (reference.variantId !== undefined && !item.variants.some((variant) => variant.id === reference.variantId)) {
            return { field: 'variant', itemId: reference.itemId, variantId: reference.variantId };
          }
        }
        return null;
      },
    },
    async partyDefaultPriceList(scope, partyId) {
      const party = options.parties ? await options.parties.get(scope, partyId) : null;
      return party ? { party, listId: party.defaultPriceListId ?? null } : undefined;
    },
    transaction: (_scope, work) => pricing.transaction((pricingTx) => sales.transaction((salesTx) => sequences.transaction((sequencesTx) => {
      const tx: TaggedTx = Object.freeze({ pricing: pricingTx, sales: salesTx, sequences: sequencesTx, [MEMORY_TX]: true as const });
      return work(tx);
    }))),
    auditTransaction: () => undefined,
  };
}
