import { randomUUID } from 'node:crypto';

import { versionAt } from '../database/row-version.js';
import { CatalogError } from './catalog.errors.js';
import {
  assertListQuery,
  assertScope,
  assertVariantIds,
  mergeCatalogPatch,
  prepareCatalogItem,
  prepareCategory,
  searchCompact,
  searchNormalize,
  skusToCheck,
} from './catalog-prepare.js';
import { kitPriceCents } from './catalog-rules.js';

import type { PreparedCatalogItem } from './catalog-prepare.js';
import type {
  CatalogCategory,
  CatalogCategoryInput,
  CatalogComponentInfo,
  CatalogCreateOptions,
  CatalogItem,
  CatalogItemInput,
  CatalogItemPatch,
  CatalogListQuery,
  CatalogListResult,
  CatalogPriceChange,
  CatalogPriceTarget,
  CatalogPriceTargetFilter,
  CatalogPriceWriter,
  CatalogRepository,
  CatalogScope,
  CatalogSkuMatch,
} from './catalog.types.js';

/**
 * F2-C3: fonte de uso do item FORA do catálogo (tabela de preço, venda, contrato) — o mesmo que o
 * Postgres olha em `FUTURE_ITEM_REFERENCES`. Adaptadores prontos em `in-memory-item-references.ts`.
 */
export type CatalogItemReferenceSource = (scope: CatalogScope, itemId: string) => boolean | Promise<boolean>;

/** F2-FIX15: fonte de uso de uma VARIAÇÃO (venda, contrato, tabela de preço, estoque...). */
export type CatalogVariantReferenceSource = (scope: CatalogScope, variantId: string) => boolean | Promise<boolean>;

export type InMemoryCatalogOptions = {
  /** Sem fontes, só o kit conta (app de teste que não liga preços, vendas e contratos). */
  references?: readonly CatalogItemReferenceSource[];
  /** F2-FIX15: sem fontes, só o componente de kit conta como uso da variação. */
  variantReferences?: readonly CatalogVariantReferenceSource[];
};

/** Transação em memória: só vale enquanto `InMemoryCatalogRepository.transaction` roda. */
export type InMemoryCatalogTransaction = { readonly id: number };

type StoredItem = { scopeKey: string; item: CatalogItem; deleted: boolean };
type StoredCategory = { scopeKey: string; category: CatalogCategory; deleted: boolean };
type State = { items: Map<string, StoredItem>; categories: Map<string, StoredCategory> };

/**
 * F2-B2: catálogo em memória (app de teste e desenvolvimento sem banco), com o mesmo contrato do
 * Postgres: empresa isolada, SKU único entre itens e variações, kit sem kit, exclusão lógica e
 * transações em série (a que falha desfaz tudo o que gravou).
 */
export class InMemoryCatalogRepository implements CatalogRepository<InMemoryCatalogTransaction>, CatalogPriceWriter<InMemoryCatalogTransaction> {
  private state: State = { items: new Map(), categories: new Map() };
  private queue: Promise<unknown> = Promise.resolve();
  private openTransaction: InMemoryCatalogTransaction | null = null;
  private transactionCount = 0;
  private clock = 0;
  private readonly references: readonly CatalogItemReferenceSource[];
  private readonly variantReferences: readonly CatalogVariantReferenceSource[];

  constructor(options: InMemoryCatalogOptions = {}) {
    this.references = options.references ?? [];
    this.variantReferences = options.variantReferences ?? [];
  }

  transaction<T>(work: (tx: InMemoryCatalogTransaction) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.transactionCount += 1;
      const tx: InMemoryCatalogTransaction = Object.freeze({ id: this.transactionCount });
      const snapshot = structuredClone(this.state);
      this.openTransaction = tx;
      try {
        return await work(tx);
      } catch (error) {
        this.state = snapshot;
        throw error;
      } finally {
        this.openTransaction = null;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async list(scope: CatalogScope, query: CatalogListQuery): Promise<CatalogListResult> {
    const key = scopeKey(assertScope(scope));
    assertListQuery(query);
    const needle = query.search ? searchNormalize(query.search) : '';
    const code = query.code?.trim().toLowerCase() ?? '';
    const matches = [...this.state.items.values()]
      .filter((stored) => stored.scopeKey === key && !stored.deleted)
      .map((stored) => stored.item)
      .filter((item) => !query.types?.length || query.types.includes(item.type))
      .filter((item) => query.categoryId === undefined || item.categoryId === query.categoryId)
      .filter((item) => query.active === undefined || item.active === query.active)
      .filter((item) => query.ownerId === undefined || item.ownerId === query.ownerId)
      .filter((item) => !needle || haystack(item).includes(needle))
      .filter((item) => !code || matchesCode(item, code))
      .sort(compareItems);
    const start = (query.page - 1) * query.pageSize;
    return { items: matches.slice(start, start + query.pageSize).map(clone), total: matches.length };
  }

  async get(scope: CatalogScope, id: string): Promise<CatalogItem | null> {
    const stored = this.findItem(assertScope(scope), id);
    return stored ? clone(stored.item) : null;
  }

  async findBySku(scope: CatalogScope, sku: string): Promise<CatalogSkuMatch | null> {
    return this.skuOwner(assertScope(scope), sku, null);
  }

  async findByCodes(scope: CatalogScope, codes: { gtins: readonly string[]; skus: readonly string[] }): Promise<{ byGtin: Map<string, CatalogItem>; bySku: Map<string, CatalogItem> }> {
    const checked = assertScope(scope);
    const active = [...this.state.items.values()].filter((stored) => stored.scopeKey === scopeKey(checked) && !stored.deleted && stored.item.active).map((stored) => stored.item).sort(compareItems);
    const byGtin = codes.gtins.flatMap((gtin) => {
      const item = active.find((row) => row.gtin === gtin || row.variants.some((variant) => variant.gtin === gtin));
      return item ? [[gtin, clone(item)] as const] : [];
    });
    const bySku = codes.skus.flatMap((sku) => {
      const owner = this.skuOwner(checked, sku, null);
      return owner ? [[sku.trim().toLowerCase(), clone(this.findItem(checked, owner.itemId)!.item)] as const] : [];
    });
    return { byGtin: new Map(byGtin), bySku: new Map(bySku) };
  }

  async create(tx: InMemoryCatalogTransaction, scope: CatalogScope, input: CatalogItemInput, actorId: string, options: CatalogCreateOptions = {}): Promise<CatalogItem> {
    this.assertOpen(tx);
    const checked = assertScope(scope);
    const prepared = prepareCatalogItem(input, { components: this.componentInfo(checked, input) });
    this.assertReferences(checked, prepared, null);
    // F2-B4: id fixo (criação idempotente) já usado, mesmo por item excluído: como a chave primária do banco.
    if (options.id !== undefined && this.state.items.has(options.id)) throw new CatalogError('CATALOG_ITEM_ID_TAKEN');
    const now = this.now();
    const item: CatalogItem = {
      id: options.id ?? randomUUID(),
      ...toItemFields(prepared),
      variants: prepared.variants.map((variant) => ({ ...variant, id: randomUUID() })),
      ownerId: actorId,
      createdAt: now,
      updatedAt: now,
      version: versionAt(now),
      updatedBy: actorId,
    };
    this.state.items.set(item.id, { scopeKey: scopeKey(checked), item, deleted: false });
    return clone(item);
  }

  async update(tx: InMemoryCatalogTransaction, scope: CatalogScope, id: string, patch: CatalogItemPatch, actorId: string): Promise<{ before: CatalogItem; after: CatalogItem }> {
    this.assertOpen(tx);
    const checked = assertScope(scope);
    const stored = this.findItem(checked, id);
    if (!stored) throw new CatalogError('CATALOG_ITEM_NOT_FOUND');
    const before = clone(stored.item);
    const input = mergeCatalogPatch(before, patch);
    const prepared = prepareCatalogItem(input, { components: this.componentInfo(checked, input), selfId: id });
    assertVariantIds(before, prepared);
    this.assertReferences(checked, prepared, id);
    const kept = new Set(prepared.variants.flatMap((variant) => (variant.id ? [variant.id] : [])));
    for (const variant of before.variants) {
      if (!kept.has(variant.id) && await this.variantInUse(checked, variant.id)) throw new CatalogError('VARIANT_IN_USE');
    }
    const now = this.now();
    const after: CatalogItem = {
      ...toItemFields(prepared),
      id,
      variants: prepared.variants.map((variant) => ({ ...variant, id: variant.id ?? randomUUID() })),
      ownerId: before.ownerId,
      createdAt: before.createdAt,
      updatedAt: now,
      version: versionAt(now),
      updatedBy: actorId,
    };
    stored.item = after;
    return { before, after: clone(after) };
  }

  async softDelete(tx: InMemoryCatalogTransaction, scope: CatalogScope, id: string, actorId: string): Promise<void> {
    this.assertOpen(tx);
    void actorId;
    const checked = assertScope(scope);
    const stored = this.findItem(checked, id);
    if (!stored) throw new CatalogError('CATALOG_ITEM_NOT_FOUND');
    if (this.usedInKit(checked, id) || await this.referencedElsewhere(checked, id)) throw new CatalogError('CATALOG_ITEM_IN_USE');
    stored.deleted = true;
  }

  async isReferenced(scope: CatalogScope, id: string, _tx?: InMemoryCatalogTransaction): Promise<boolean> {
    const checked = assertScope(scope);
    return this.usedInKit(checked, id) || this.referencedElsewhere(checked, id);
  }

  /** Mesmas tabelas do Postgres: item de tabela de preço, de venda e de contrato (da mesma empresa). */
  private async referencedElsewhere(scope: CatalogScope, id: string): Promise<boolean> {
    for (const source of this.references) {
      if (await source(scope, id)) return true;
    }
    return false;
  }

  /** F2-B4: itens do reajuste em lote (mesma ordem do Postgres: nome sem acento, depois id). */
  async listPriceTargets(tx: InMemoryCatalogTransaction, scope: CatalogScope, filter: CatalogPriceTargetFilter, options: { limit: number; lock?: boolean }): Promise<CatalogPriceTarget[]> {
    this.assertOpen(tx);
    const key = scopeKey(assertScope(scope));
    const ids = filter.itemIds ? new Set(filter.itemIds) : null;
    return [...this.state.items.values()]
      .filter((stored) => stored.scopeKey === key && !stored.deleted)
      .map((stored) => stored.item)
      .filter((item) => (filter.categoryId === undefined || item.categoryId === filter.categoryId)
        && (filter.type === undefined || item.type === filter.type)
        && (ids === null || ids.has(item.id)))
      .sort((left, right) => compareText(searchNormalize(left.name), searchNormalize(right.name)) || compareText(left.id, right.id))
      .slice(0, Math.max(0, options.limit))
      .map((item) => ({ id: item.id, name: item.name, type: item.type, salePriceCents: item.salePriceCents, kitPricing: item.kit?.pricing ?? null }));
  }

  /** F2-B4: troca o preço só de quem ainda está com o preço de antes; devolve quantos trocou. */
  async applySalePrices(tx: InMemoryCatalogTransaction, scope: CatalogScope, changes: readonly CatalogPriceChange[], actorId: string): Promise<number> {
    this.assertOpen(tx);
    const checked = assertScope(scope);
    let updated = 0;
    for (const change of changes) {
      const stored = this.findItem(checked, change.id);
      if (!stored || stored.item.salePriceCents !== change.beforeCents) continue;
      const now = this.now();
      stored.item = { ...stored.item, salePriceCents: change.afterCents, updatedAt: now, version: versionAt(now), updatedBy: actorId };
      updated += 1;
    }
    return updated;
  }

  /** F2-FIX2: o mesmo do Postgres — componente que seguia o item acompanha; kit "soma" recalculado. */
  async recalculateSumKits(tx: InMemoryCatalogTransaction, scope: CatalogScope, changes: readonly CatalogPriceChange[], actorId: string): Promise<number> {
    this.assertOpen(tx);
    const key = scopeKey(assertScope(scope));
    const byItem = new Map(changes.filter((change) => change.afterCents !== change.beforeCents).map((change) => [change.id, change] as const));
    let recalculated = 0;
    for (const stored of this.state.items.values()) {
      const kit = stored.item.kit;
      if (stored.scopeKey !== key || stored.deleted || stored.item.type !== 'kit' || kit?.pricing !== 'soma') continue;
      let touched = false;
      const components = kit.components.map((component) => {
        const change = byItem.get(component.componentItemId);
        if (!change || component.unitPriceCents !== change.beforeCents) return component;
        if (component.componentVariantId !== undefined) {
          const variant = this.state.items.get(component.componentItemId)?.item.variants.find((candidate) => candidate.id === component.componentVariantId);
          if (variant?.salePriceCents !== undefined) return component;
        }
        touched = true;
        return { ...component, unitPriceCents: change.afterCents };
      });
      if (!touched) continue;
      const next = { ...stored.item, kit: { ...kit, components } };
      const price = kitPriceCents(next);
      const now = this.now();
      stored.item = { ...next, salePriceCents: price, updatedAt: now, version: versionAt(now), updatedBy: actorId };
      if (price !== next.salePriceCents) recalculated += 1;
    }
    return recalculated;
  }

  /** F2-FIX2: item vivo da empresa, na transação aberta (em memória as transações já são em série). */
  async lock(tx: InMemoryCatalogTransaction, scope: CatalogScope, id: string): Promise<CatalogItem> {
    this.assertOpen(tx);
    const stored = this.findItem(assertScope(scope), id);
    if (!stored) throw new CatalogError('CATALOG_ITEM_NOT_FOUND');
    return clone(stored.item);
  }

  async listCategories(scope: CatalogScope): Promise<CatalogCategory[]> {
    const key = scopeKey(assertScope(scope));
    return [...this.state.categories.values()]
      .filter((stored) => stored.scopeKey === key && !stored.deleted)
      .map((stored) => ({ ...stored.category }))
      .sort((left, right) => compareText(searchNormalize(left.name), searchNormalize(right.name)) || compareText(left.id, right.id));
  }

  async createCategory(tx: InMemoryCatalogTransaction, scope: CatalogScope, input: CatalogCategoryInput, actorId: string): Promise<CatalogCategory> {
    this.assertOpen(tx);
    void actorId;
    const checked = assertScope(scope);
    const prepared = prepareCategory(input);
    this.assertCategory(checked, prepared, null);
    const now = this.now();
    const category: CatalogCategory = { id: randomUUID(), ...prepared, createdAt: now, updatedAt: now };
    this.state.categories.set(category.id, { scopeKey: scopeKey(checked), category, deleted: false });
    return { ...category };
  }

  async updateCategory(tx: InMemoryCatalogTransaction, scope: CatalogScope, id: string, patch: Partial<CatalogCategoryInput>, actorId: string): Promise<{ before: CatalogCategory; after: CatalogCategory }> {
    this.assertOpen(tx);
    void actorId;
    const checked = assertScope(scope);
    const stored = this.findCategory(checked, id);
    if (!stored) throw new CatalogError('CATEGORY_NOT_FOUND');
    const before = { ...stored.category };
    const prepared = prepareCategory(patch, { name: before.name, ...(before.parentId ? { parentId: before.parentId } : {}) });
    this.assertCategory(checked, prepared, id);
    const after: CatalogCategory = { id, ...prepared, createdAt: before.createdAt, updatedAt: this.now() };
    stored.category = after;
    return { before, after: { ...after } };
  }

  async softDeleteCategory(tx: InMemoryCatalogTransaction, scope: CatalogScope, id: string, actorId: string): Promise<void> {
    this.assertOpen(tx);
    void actorId;
    const checked = assertScope(scope);
    const stored = this.findCategory(checked, id);
    if (!stored) throw new CatalogError('CATEGORY_NOT_FOUND');
    const key = scopeKey(checked);
    const inUse = [...this.state.items.values()].some((item) => item.scopeKey === key && !item.deleted && item.item.categoryId === id)
      || [...this.state.categories.values()].some((category) => category.scopeKey === key && !category.deleted && category.category.parentId === id);
    if (inUse) throw new CatalogError('CATEGORY_IN_USE');
    stored.deleted = true;
  }

  private findItem(scope: CatalogScope, id: string): StoredItem | null {
    const stored = this.state.items.get(id);
    return stored && stored.scopeKey === scopeKey(scope) && !stored.deleted ? stored : null;
  }

  private findCategory(scope: CatalogScope, id: string): StoredCategory | null {
    const stored = this.state.categories.get(id);
    return stored && stored.scopeKey === scopeKey(scope) && !stored.deleted ? stored : null;
  }

  private componentInfo(scope: CatalogScope, input: CatalogItemInput): Map<string, CatalogComponentInfo> {
    const info = new Map<string, CatalogComponentInfo>();
    for (const component of input.kit?.components ?? []) {
      const stored = this.findItem(scope, component.componentItemId);
      if (stored) info.set(stored.item.id, { type: stored.item.type, active: stored.item.active, variantIds: stored.item.variants.map((variant) => variant.id) });
    }
    return info;
  }

  private assertReferences(scope: CatalogScope, prepared: PreparedCatalogItem, selfId: string | null): void {
    if (prepared.categoryId !== undefined && !this.findCategory(scope, prepared.categoryId)) throw new CatalogError('CATEGORY_NOT_FOUND');
    for (const { field, sku } of skusToCheck(prepared)) {
      const owner = this.skuOwner(scope, sku, selfId);
      if (owner) throw new CatalogError('SKU_DUPLICATE', { details: { field, sku, existingItemId: owner.itemId } });
    }
  }

  private skuOwner(scope: CatalogScope, sku: string, exceptItemId: string | null): CatalogSkuMatch | null {
    const wanted = sku.trim().toLowerCase();
    const key = scopeKey(scope);
    for (const stored of this.state.items.values()) {
      if (stored.scopeKey !== key || stored.deleted || stored.item.id === exceptItemId) continue;
      if (stored.item.sku.toLowerCase() === wanted) return { itemId: stored.item.id };
      const variant = stored.item.variants.find((candidate) => candidate.sku.toLowerCase() === wanted);
      if (variant) return { itemId: stored.item.id, variantId: variant.id };
    }
    return null;
  }

  /** F2-FIX15: variação como componente de kit (vivo) ou apontada por uma fonte de uso. */
  private async variantInUse(scope: CatalogScope, variantId: string): Promise<boolean> {
    const key = scopeKey(scope);
    const inKit = [...this.state.items.values()].some((stored) => stored.scopeKey === key && !stored.deleted
      && (stored.item.kit?.components ?? []).some((component) => component.componentVariantId === variantId));
    if (inKit) return true;
    for (const source of this.variantReferences) {
      if (await source(scope, variantId)) return true;
    }
    return false;
  }

  /** F2-FIX15: a categoria `ancestorId` está acima de `parentId` (ou é ela)? */
  private isAncestor(scope: CatalogScope, ancestorId: string, parentId: string): boolean {
    const seen = new Set<string>();
    for (let current: string | undefined = parentId; current !== undefined && !seen.has(current); current = this.findCategory(scope, current)?.category.parentId) {
      if (current === ancestorId) return true;
      seen.add(current);
    }
    return false;
  }

  private usedInKit(scope: CatalogScope, id: string): boolean {
    const key = scopeKey(scope);
    return [...this.state.items.values()].some((stored) => stored.scopeKey === key && !stored.deleted
      && (stored.item.kit?.components ?? []).some((component) => component.componentItemId === id));
  }

  private assertCategory(scope: CatalogScope, prepared: CatalogCategoryInput, selfId: string | null): void {
    if (prepared.parentId !== undefined) {
      if (prepared.parentId === selfId) throw new CatalogError('CATEGORY_INVALID');
      if (!this.findCategory(scope, prepared.parentId)) throw new CatalogError('CATEGORY_NOT_FOUND');
      if (selfId !== null && this.isAncestor(scope, selfId, prepared.parentId)) throw new CatalogError('CATEGORY_CYCLE');
    }
    const key = scopeKey(scope);
    const wanted = prepared.name.toLowerCase();
    const duplicate = [...this.state.categories.values()].some((stored) => stored.scopeKey === key && !stored.deleted
      && stored.category.id !== selfId && stored.category.name.toLowerCase() === wanted);
    if (duplicate) throw new CatalogError('CATEGORY_DUPLICATE');
  }

  private assertOpen(tx: InMemoryCatalogTransaction): void {
    if (this.openTransaction !== tx) throw new Error('CATALOG_TRANSACTION_CLOSED');
  }

  private now(): string {
    this.clock += 1;
    return new Date(Date.UTC(2026, 0, 1) + this.clock).toISOString();
  }
}

function toItemFields(prepared: PreparedCatalogItem): Omit<CatalogItem, 'id' | 'variants' | 'ownerId' | 'createdAt' | 'updatedAt' | 'version' | 'updatedBy'> {
  const { variants: _variants, legacySource: _legacySource, ...fields } = prepared;
  return fields;
}

/** F2-FIX14: SKU sem caixa ou GTIN igual, do item ou de uma variação (o `code` já vem em minúsculas). */
function matchesCode(item: CatalogItem, code: string): boolean {
  return [{ sku: item.sku, gtin: item.gtin }, ...item.variants].some((entry) => entry.sku.toLowerCase() === code || (entry.gtin ?? '').toLowerCase() === code);
}

function haystack(item: CatalogItem): string {
  return [
    searchNormalize([item.name, item.sku, item.gtin, item.fiscal.ncm].filter(Boolean).join(' ')),
    searchCompact(item.sku),
    searchNormalize(item.description),
    ...item.variants.flatMap((variant) => [variant.sku.toLowerCase(), variant.gtin ?? '']),
  ].join(' ');
}

function compareItems(left: CatalogItem, right: CatalogItem): number {
  return compareText(searchNormalize(left.name), searchNormalize(right.name))
    || compareText(left.sku.toLowerCase(), right.sku.toLowerCase())
    || compareText(left.id, right.id);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function scopeKey(scope: CatalogScope): string {
  return JSON.stringify([scope.tenantId, scope.companyId]);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
