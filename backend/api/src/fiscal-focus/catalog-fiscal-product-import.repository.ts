import { toCents } from '../../../shared/src/money.js';
import { COMMERCIAL_UNITS, validateCatalogItem } from '../catalog/catalog-rules.js';
import { CATALOG_LIMITS } from '../catalog/catalog-rules.js';
import { FiscalFocusError } from './fiscal-focus.errors.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { CatalogBackend } from '../catalog/catalog.service.js';
import type { CatalogItem, CatalogItemInput, CatalogItemPatch, CatalogScope } from '../catalog/catalog.types.js';
import type { FiscalActorContext } from './fiscal-focus.types.js';
import type {
  FiscalImportedProduct,
  FiscalProductImportRepository,
  FiscalProductImportResult,
} from './fiscal-product-import.types.js';

/**
 * F2-I2: importação de produtos da NF-e recebida no CATÁLOGO NOVO (`catalog_items`). Antes gravava
 * no recurso antigo de produtos (registros genéricos da empresa); agora nada desse fluxo lê nem grava lá.
 *
 * Regras (as mesmas de antes, no catálogo):
 * - Idempotente pela chave de acesso por empresa (registro em `fiscal_received_product_imports`):
 *   repetir devolve o resultado gravado (`replayed: true`); outra unidade de negócio com a mesma
 *   chave → 409 FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED.
 * - Item casado pelo código do fornecedor (cProd) com o SKU do catálogo, sem diferenciar maiúscula.
 *   Existente: atualiza o CUSTO (preço da nota é preço de compra) e completa NCM, GTIN e unidade
 *   que faltavam; o nome e o preço de venda do cadastro ficam (o dono decide). Novo: produto simples
 *   com nome, unidade (uCom; fora da lista → UN), NCM, GTIN válido, custo = preço de venda inicial
 *   = valor unitário da nota, dono = quem importou.
 * - Tudo numa transação no escopo da empresa (RLS), com `catalog.item.create|update` na trilha na
 *   MESMA transação: falha da trilha desfaz itens, estoque e o registro da chave.
 * - Entrada de estoque continua registrada por item (porta `stock`, `inventory_stock_movements`).
 */
export type FiscalImportLedgerRecord = Omit<FiscalProductImportResult, 'accessKey' | 'replayed'>;

/** Registro da chave de acesso já importada (por empresa). */
export interface FiscalImportLedger<Tx = unknown> {
  find(scope: CatalogScope, accessKey: string): Promise<FiscalImportLedgerRecord | undefined>;
  /** Grava na transação da importação; chave repetida (corrida) → erro de unicidade. */
  save(tx: Tx, scope: CatalogScope, accessKey: string, actorId: string, record: FiscalImportLedgerRecord): Promise<void>;
  /** A falha de `save` foi a chave já gravada por outra importação ao mesmo tempo. */
  isDuplicate(error: unknown): boolean;
}

/**
 * Entrada de estoque da nota para o item (movimento + saldo da unidade, quando houver). FIX-F5-O4 (M3): a entrada leva o
 * PRÓPRIO produto da nota (`product`, com o que o razão precisa) — quem grava nunca casa entradas e produtos pela posição.
 * FIX-F5-O4b (B3): `product` é OBRIGATÓRIO (sem ele a entrada não teria custo, lote nem nItem da nota); a entrada sem ele é
 * recusada com erro explícito (`FISCAL_IMPORT_STOCK_PRODUCT_REQUIRED`).
 */
export interface FiscalStockEntry {
  accessKey: string;
  productId: string;
  quantity: number;
  businessUnitId?: string;
  product: FiscalImportedProduct;
}

export interface FiscalStockEntries<Tx = unknown> {
  record(tx: Tx, context: FiscalActorContext, entry: FiscalStockEntry): Promise<void>;
}

export type FiscalImportAuditWriter<Tx = unknown> = (events: readonly AuditEvent[], tx: Tx) => Promise<void>;

export interface CatalogFiscalProductImportDependencies<Tx> {
  backend: CatalogBackend<Tx>;
  ledger: FiscalImportLedger<Tx>;
  /** Trilha na transação da importação (obrigatória: sem trilha, nada é gravado). */
  audit: FiscalImportAuditWriter<Tx>;
  stock?: FiscalStockEntries<Tx>;
}

export const FISCAL_IMPORT_DEFAULT_UNIT = 'UN';

export class CatalogFiscalProductImportRepository<Tx = unknown> implements FiscalProductImportRepository {
  constructor(private readonly dependencies: CatalogFiscalProductImportDependencies<Tx>) {}

  async import(
    context: FiscalActorContext,
    accessKey: string,
    products: FiscalImportedProduct[],
    businessUnitId?: string,
  ): Promise<FiscalProductImportResult> {
    const scope: CatalogScope = { tenantId: context.tenantId, companyId: context.companyId };
    const existing = await this.dependencies.ledger.find(scope, accessKey);
    if (existing) return replayOf(accessKey, existing, businessUnitId);
    const { backend, ledger, audit, stock } = this.dependencies;
    try {
      return await backend.transaction(scope, async (tx) => {
        const result: FiscalImportLedgerRecord = { created: 0, updated: 0, products: [], ...(businessUnitId ? { businessUnitId } : {}) };
        const events: AuditEvent[] = [];
        for (const product of products) {
          const match = await backend.repository.findBySku(scope, product.sku.slice(0, CATALOG_LIMITS.sku));
          let item: CatalogItem;
          if (match) {
            const current = await backend.repository.lock(tx, scope, match.itemId);
            const changed = await backend.repository.update(tx, scope, current.id, patchFor(product, current), context.actorId);
            item = changed.after;
            events.push(itemEvent('catalog.item.update', item, `Item atualizado pela nota fiscal recebida: ${item.name} (código ${item.sku}).`, changed.before, item));
            result.updated += 1;
          } else {
            item = await backend.repository.create(tx, scope, inputFor(product), context.actorId);
            events.push(itemEvent('catalog.item.create', item, `Item cadastrado pela nota fiscal recebida: ${item.name} (código ${item.sku}).`, undefined, item));
            result.created += 1;
          }
          result.products.push({ id: item.id, sku: product.sku, name: item.name });
          await stock?.record(tx, context, { accessKey, productId: item.id, quantity: product.quantity, product, ...(businessUnitId ? { businessUnitId } : {}) });
        }
        await audit(events, tx);
        await ledger.save(tx, scope, accessKey, context.actorId, result);
        return { accessKey, ...result, replayed: false };
      });
    } catch (error) {
      if (ledger.isDuplicate(error)) {
        const replay = await ledger.find(scope, accessKey);
        if (replay) return replayOf(accessKey, replay, businessUnitId);
        throw alreadyImported();
      }
      throw error;
    }
  }
}

function replayOf(accessKey: string, record: FiscalImportLedgerRecord, businessUnitId: string | undefined): FiscalProductImportResult {
  if ((record.businessUnitId ?? undefined) !== (businessUnitId ?? undefined)) throw alreadyImported();
  return { accessKey, ...structuredClone(record), replayed: true };
}

function alreadyImported(): FiscalFocusError {
  return new FiscalFocusError('FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED', 'This received invoice was already imported for this company.', 409);
}

/** Valor unitário da nota (até 10 casas) em centavos, arredondado. */
export function unitPriceCents(unitPrice: number): number {
  return toCents(Math.max(0, unitPrice).toFixed(2));
}

/** uCom da nota na lista de unidades do catálogo (maiúscula); fora dela → UN. */
export function catalogUnit(unit: string | undefined): string {
  const normalized = (unit ?? '').trim().toUpperCase();
  return COMMERCIAL_UNITS.includes(normalized) ? normalized : FISCAL_IMPORT_DEFAULT_UNIT;
}

function validGtin(barcode: string | undefined, base: Omit<CatalogItemInput, 'gtin'>): string | undefined {
  if (!barcode) return undefined;
  const issues = validateCatalogItem({ ...base, gtin: barcode });
  return issues.some((issue) => issue.code === 'GTIN_INVALID') ? undefined : barcode;
}

function validNcm(ncm: string | undefined): string | undefined {
  return ncm && /^\d{8}$/u.test(ncm) ? ncm : undefined;
}

/** Produto novo do catálogo a partir do item da nota (também usado pela importação da nota recebida v2, F4-F3). */
export function catalogInputForImportedProduct(product: FiscalImportedProduct): CatalogItemInput {
  return inputFor(product);
}

function inputFor(product: FiscalImportedProduct): CatalogItemInput {
  const cents = unitPriceCents(product.unitPrice);
  const ncm = validNcm(product.ncm);
  const base: Omit<CatalogItemInput, 'gtin'> = {
    type: 'produto',
    format: 'simples',
    name: product.name.trim().slice(0, CATALOG_LIMITS.name),
    sku: product.sku.trim().slice(0, CATALOG_LIMITS.sku),
    unit: catalogUnit(product.unit),
    salePriceCents: cents,
    costPriceCents: cents,
    ...(ncm ? { fiscal: { ncm } } : {}),
    active: true,
  };
  const gtin = validGtin(product.barcode, base);
  return { ...base, ...(gtin ? { gtin } : {}) };
}

function patchFor(product: FiscalImportedProduct, current: CatalogItem): CatalogItemPatch {
  const patch: CatalogItemPatch = { costPriceCents: unitPriceCents(product.unitPrice) };
  const ncm = validNcm(product.ncm);
  if (!current.fiscal.ncm && ncm) patch.fiscal = { ...current.fiscal, ncm };
  if (!current.gtin && current.format === 'simples') {
    const gtin = validGtin(product.barcode, { type: current.type, format: current.format, name: current.name, sku: current.sku, unit: current.unit, salePriceCents: current.salePriceCents });
    if (gtin) patch.gtin = gtin;
  }
  return patch;
}

/** Mesmo formato do evento do catálogo (`catalog.item.*`, recurso `catalog_items`). */
function itemEvent(action: string, item: CatalogItem, summary: string, before: CatalogItem | undefined, after: CatalogItem | undefined): AuditEvent {
  return {
    action,
    resource: 'catalog_items',
    recordId: item.id,
    summary,
    ...(before ? { before: snapshot(before) } : {}),
    ...(after ? { after: snapshot(after) } : {}),
  };
}

function snapshot(item: CatalogItem): Record<string, unknown> {
  return {
    type: item.type, format: item.format, name: item.name, sku: item.sku, unit: item.unit,
    salePriceCents: item.salePriceCents, costPriceCents: item.costPriceCents ?? null,
    gtin: item.gtin ?? null, ncm: item.fiscal.ncm ?? null, active: item.active, origin: 'nfe_recebida',
  };
}

/** Memória (app de teste): registro das chaves por empresa, desfeito junto se a transação falhar. */
export class InMemoryFiscalImportLedger implements FiscalImportLedger<unknown> {
  private readonly records = new Map<string, FiscalImportLedgerRecord>();

  async find(scope: CatalogScope, accessKey: string): Promise<FiscalImportLedgerRecord | undefined> {
    const found = this.records.get(key(scope, accessKey));
    return found ? structuredClone(found) : undefined;
  }

  async save(_tx: unknown, scope: CatalogScope, accessKey: string, _actorId: string, record: FiscalImportLedgerRecord): Promise<void> {
    const recordKey = key(scope, accessKey);
    if (this.records.has(recordKey)) throw Object.assign(new Error('FISCAL_IMPORT_DUPLICATE'), { code: '23505' });
    this.records.set(recordKey, structuredClone(record));
  }

  isDuplicate(error: unknown): boolean {
    return databaseErrorCode(error) === '23505';
  }
}

function key(scope: CatalogScope, accessKey: string): string {
  return `${scope.tenantId}:${scope.companyId}:${accessKey}`;
}

export function databaseErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const value = error as { code?: unknown; cause?: { code?: unknown } };
  return typeof value.code === 'string'
    ? value.code
    : typeof value.cause?.code === 'string' ? value.cause.code : undefined;
}
