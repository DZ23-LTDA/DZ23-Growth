import { CatalogError } from './catalog.errors.js';
import {
  hasCatalogErrors,
  isValidCatalogQuantity,
  kitPriceCents,
  normalizeVariantAttributes,
  validateCatalogItem,
} from './catalog-rules.js';

import type {
  CatalogCategoryInput,
  CatalogFiscal,
  CatalogFiscalInput,
  CatalogFormat,
  CatalogItem,
  CatalogItemInput,
  CatalogItemPatch,
  CatalogItemType,
  CatalogKit,
  CatalogListQuery,
  CatalogRuleContext,
  CatalogScope,
} from './catalog.types.js';

/**
 * F2-B2: o que os dois repositórios (Postgres e memória) fazem igual antes de gravar: aparar e
 * normalizar a entrada, validar com as regras puras (erro → CATALOG_ITEM_INVALID com a lista),
 * calcular o preço do kit "soma" e juntar a atualização parcial com o item atual.
 */
export interface PreparedVariant {
  id?: string;
  attributes: Record<string, string>;
  sku: string;
  gtin?: string;
  salePriceCents?: number;
  costPriceCents?: number;
  active: boolean;
}

export interface PreparedCatalogItem {
  type: CatalogItemType;
  format: CatalogFormat;
  name: string;
  sku: string;
  gtin?: string;
  unit: string;
  salePriceCents: number;
  costPriceCents?: number;
  categoryId?: string;
  description?: string;
  fiscal: CatalogFiscal;
  grossWeightKg?: string;
  netWeightKg?: string;
  variants: PreparedVariant[];
  kit: CatalogKit | null;
  active: boolean;
  /** FIX-O11B: controle de lote e de validade (`catalog_items.tracks_lots/tracks_expiry`). */
  tracksLots: boolean;
  tracksExpiry: boolean;
  importBatchId?: string;
  isDemo: boolean;
  legacySource?: string;
}

/** Normaliza, valida (lança no erro) e calcula o preço do kit "soma". */
export function prepareCatalogItem(input: CatalogItemInput, context: CatalogRuleContext): PreparedCatalogItem {
  const normalized = normalizeCatalogInput(input);
  const issues = validateCatalogItem(normalized, context);
  if (hasCatalogErrors(issues)) {
    throw new CatalogError('CATALOG_ITEM_INVALID', { issues: issues.filter((issue) => issue.severity === 'error') });
  }
  const kit = normalized.type === 'kit' ? (normalized.kit ?? null) : null;
  return {
    type: normalized.type,
    format: normalized.format,
    name: normalized.name,
    sku: normalized.sku,
    ...optional('gtin', normalized.gtin),
    unit: normalized.unit,
    salePriceCents: kit ? kitPriceCents({ salePriceCents: normalized.salePriceCents, kit }) : normalized.salePriceCents,
    ...optional('costPriceCents', normalized.costPriceCents),
    ...optional('categoryId', normalized.categoryId),
    ...optional('description', normalized.description),
    fiscal: (normalized.fiscal ?? {}) as CatalogFiscal,
    ...optional('grossWeightKg', normalized.grossWeightKg),
    ...optional('netWeightKg', normalized.netWeightKg),
    variants: (normalized.variants ?? []).map((variant) => ({
      ...optional('id', variant.id),
      attributes: variant.attributes,
      sku: variant.sku,
      ...optional('gtin', variant.gtin),
      ...optional('salePriceCents', variant.salePriceCents),
      ...optional('costPriceCents', variant.costPriceCents),
      active: variant.active ?? true,
    })),
    kit,
    active: normalized.active ?? true,
    tracksLots: normalized.tracksLots === true,
    tracksExpiry: normalized.tracksExpiry === true,
    ...optional('importBatchId', normalized.importBatchId),
    isDemo: normalized.isDemo ?? false,
    ...optional('legacySource', normalized.legacySource),
  };
}

/** Item atual + atualização parcial → entrada completa (o tipo não muda: TYPE_IMMUTABLE). */
export function mergeCatalogPatch(before: CatalogItem, patch: CatalogItemPatch): CatalogItemInput {
  if (patch.type !== undefined && patch.type !== before.type) throw new CatalogError('TYPE_IMMUTABLE');
  const current: CatalogItemInput = {
    type: before.type,
    format: before.format,
    name: before.name,
    sku: before.sku,
    ...optional('gtin', before.gtin),
    unit: before.unit,
    salePriceCents: before.salePriceCents,
    ...optional('costPriceCents', before.costPriceCents),
    ...optional('categoryId', before.categoryId),
    ...optional('description', before.description),
    fiscal: { ...before.fiscal },
    ...optional('grossWeightKg', before.grossWeightKg),
    ...optional('netWeightKg', before.netWeightKg),
    variants: before.variants.map((variant) => ({ ...variant })),
    kit: before.kit ? { pricing: before.kit.pricing, components: before.kit.components.map((component) => ({ ...component })) } : null,
    active: before.active,
    tracksLots: before.tracksLots === true,
    tracksExpiry: before.tracksExpiry === true,
    ...optional('importBatchId', before.importBatchId),
    isDemo: before.isDemo,
  };
  const merged: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged as unknown as CatalogItemInput;
}

/** Variações da atualização: toda variação com id precisa ser deste item (VARIANT_NOT_FOUND). */
export function assertVariantIds(before: CatalogItem, prepared: PreparedCatalogItem): void {
  const known = new Set(before.variants.map((variant) => variant.id));
  if (prepared.variants.some((variant) => variant.id !== undefined && !known.has(variant.id))) {
    throw new CatalogError('VARIANT_NOT_FOUND');
  }
}

/** SKUs a conferir na empresa: o do item e os das variações, com o campo de cada um. */
export function skusToCheck(prepared: PreparedCatalogItem): Array<{ field: string; sku: string }> {
  return [
    { field: 'sku', sku: prepared.sku },
    ...prepared.variants.map((variant, index) => ({ field: `variants.${index}.sku`, sku: variant.sku })),
  ];
}

export function prepareCategory(input: Partial<CatalogCategoryInput>, fallback?: CatalogCategoryInput): CatalogCategoryInput {
  const name = (input.name ?? fallback?.name ?? '').trim();
  if (name.length < 1 || name.length > 80) throw new CatalogError('CATEGORY_INVALID');
  const parent = input.parentId !== undefined ? input.parentId.trim() : fallback?.parentId;
  return { name, ...optional('parentId', parent || undefined) };
}

export function assertScope(scope: CatalogScope): CatalogScope {
  const tenantId = typeof scope?.tenantId === 'string' ? scope.tenantId.trim() : '';
  const companyId = typeof scope?.companyId === 'string' ? scope.companyId.trim() : '';
  if (!tenantId || !companyId) throw new CatalogError('CATALOG_SCOPE_REQUIRED');
  return { tenantId, companyId };
}

export const MAX_CATALOG_PAGE_SIZE = 200;

export function assertListQuery(query: CatalogListQuery): void {
  if (!Number.isSafeInteger(query.page) || query.page < 1
    || !Number.isSafeInteger(query.pageSize) || query.pageSize < 1 || query.pageSize > MAX_CATALOG_PAGE_SIZE
    || (query.search !== undefined && query.search.length > 200)
    || (query.code !== undefined && query.code.length > 200)) {
    throw new CatalogError('CATALOG_QUERY_INVALID');
  }
}

/** "2.0000" → "2", "0.2500" → "0.25", "007" → "7" (forma mínima, como a API devolve). */
export function normalizeDecimal(value: string): string {
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(value);
  if (!match) return value;
  const integer = BigInt(match[1]!).toString();
  const fraction = (match[2] ?? '').replace(/0+$/u, '');
  return fraction ? `${integer}.${fraction}` : integer;
}

/** Centavos → texto para numeric(14,2): 2990 → "29.90". */
export function centsToNumeric(cents: number): string {
  const value = BigInt(cents);
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  return `${negative ? '-' : ''}${(absolute / 100n).toString()}.${(absolute % 100n).toString().padStart(2, '0')}`;
}

/** numeric(14,2) em texto → centavos: "29.90" → 2990. */
export function numericToCents(value: string): number {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/u.exec(value.trim());
  if (!match) throw new Error('CATALOG_NUMERIC_INVALID');
  const cents = BigInt(match[2]!) * 100n + BigInt((match[3] ?? '').padEnd(2, '0') || '0');
  return Number(match[1] === '-' ? -cents : cents);
}

/** Texto para comparar e buscar como o banco (dz23_private.search_normalize): sem acento, minúsculo. */
export function searchNormalize(value: string | undefined | null): string {
  return (value ?? '').normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

export function searchCompact(value: string | undefined | null): string {
  return searchNormalize(value).replace(/[^0-9a-z]/gu, '');
}

function normalizeCatalogInput(input: CatalogItemInput): CatalogItemInput {
  return {
    type: input.type,
    format: input.format ?? 'simples',
    name: trim(input.name) ?? '',
    sku: trim(input.sku) ?? '',
    ...optional('gtin', trim(input.gtin)),
    unit: (trim(input.unit) ?? '').toUpperCase(),
    salePriceCents: input.salePriceCents,
    ...optional('costPriceCents', input.costPriceCents),
    ...optional('categoryId', trim(input.categoryId)),
    ...optional('description', trim(input.description)),
    fiscal: normalizeFiscal(input.fiscal),
    ...optional('grossWeightKg', decimalOrRaw(trim(input.grossWeightKg))),
    ...optional('netWeightKg', decimalOrRaw(trim(input.netWeightKg))),
    variants: (input.variants ?? []).map((variant) => ({
      ...optional('id', trim(variant.id)),
      attributes: normalizeVariantAttributes(variant.attributes ?? {}),
      sku: trim(variant.sku) ?? '',
      ...optional('gtin', trim(variant.gtin)),
      ...optional('salePriceCents', variant.salePriceCents),
      ...optional('costPriceCents', variant.costPriceCents),
      active: variant.active ?? true,
    })),
    kit: input.kit
      ? {
          pricing: input.kit.pricing,
          components: (input.kit.components ?? []).map((component) => ({
            componentItemId: trim(component.componentItemId) ?? '',
            ...optional('componentVariantId', trim(component.componentVariantId)),
            quantity: isValidCatalogQuantity(trim(component.quantity)) ? normalizeDecimal(trim(component.quantity)!) : String(component.quantity ?? ''),
            unitPriceCents: component.unitPriceCents,
          })),
        }
      : null,
    active: input.active ?? true,
    tracksLots: input.tracksLots === true,
    tracksExpiry: input.tracksExpiry === true,
    ...optional('importBatchId', trim(input.importBatchId)),
    isDemo: input.isDemo ?? false,
    ...optional('legacySource', trim(input.legacySource)),
  };
}

function normalizeFiscal(fiscal: CatalogFiscalInput | undefined): CatalogFiscalInput {
  const result: CatalogFiscalInput = {};
  if (!fiscal) return result;
  for (const key of ['ncm', 'cest', 'nbs', 'cClassTrib', 'indOp', 'serviceCodeLc116', 'cTribNac'] as const) {
    const value = trim(fiscal[key]);
    if (value) result[key] = value;
  }
  if (fiscal.origin !== undefined && fiscal.origin !== null) result.origin = fiscal.origin;
  return result;
}

function decimalOrRaw(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return /^\d{1,10}(?:\.\d{1,4})?$/u.test(value) ? normalizeDecimal(value) : value;
}

function trim(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const result = value.trim();
  return result.length > 0 ? result : undefined;
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}
