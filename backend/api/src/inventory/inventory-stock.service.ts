import { sql } from 'drizzle-orm';

import { multiplyQty, numericToQtyMilli, parseQuantityMachine, quantityToDecimalString } from '../../../shared/src/quantity.js';
import { toCents } from '../../../shared/src/money.js';
import { PosError } from '../pos/pos.errors.js';
import { InventoryLedgerError, PostgresStockLedgerRepository, StockLedgerService, numericToFactor4 } from './ledger/index.js';

import { auditTrail, computeAuditChanges } from '../audit-trail/index.js';
import type { DatabaseTransaction } from '../database/connection/client.js';
import type { DatabaseService } from '../database/index.js';
import type { PosSaleItem, PosScope } from '../pos/pos.types.js';
import type { LedgerAuditEvent, LedgerSqlClient, PostedMovement, RoundedToZeroComponent, StockLedgerRepository, StockMovementRequest, StoredMovementRow } from './ledger/index.js';

/**
 * F2-I3 → F5-B2: o estoque lê o CATÁLOGO NOVO (`catalog_items` / `catalog_item_variants` / `catalog_kit_components`) e,
 * desde a F5-B2, TODA escrita passa pelo razão (`inventory/ledger`, `StockLedgerPort.post`): venda e estorno do PDV antigo
 * e o movimento manual da tela antiga entram pela porta, que grava o movimento com depósito, valor (custo médio) e os três
 * saldos (empresa, unidade e depósito × lote) — antes o PDV baixava só a empresa e a venda num caixa com unidade era
 * recusada pelo banco (ADR-0007 P-05, provado no passo 0 da B2). O contrato público desta classe (PDV antigo, rotas
 * antigas) não mudou: quantidade em `Number` por fora, milésimos inteiros por dentro.
 *
 * - Depósito: o padrão de venda da unidade da venda (sem unidade → o da empresa). Empresa/unidade sem nenhum depósito
 *   (criada depois da abertura da F5-B1) ganha o mesmo depósito que a abertura cria (ver `defaultSalesLocation`).
 * - Chave de efeito: a chave por operação do PDV antigo vira `<chave>:<productId>` por movimento (ADR-0007 §2.10); o
 *   estorno aponta cada saída original (`reversesMovementId`) e volta pelo valor exato dela.
 * - Venda/estorno gravados ANTES da B2 (movimento legado com a chave exata) continuam reconhecidos (idempotência antiga).
 * - Kit não tem saldo próprio: baixa os componentes (fator de 4 casas, NBR 5891 por componente, `multiplyQty`).
 */
export type StockProductRow = {
  /** Id que o PDV vende (item ou variação). */
  id: string;
  itemId: string;
  variantId?: string;
  type: 'produto' | 'servico' | 'kit';
  name: string;
  /** Preço de venda do catálogo em centavos (variação sem preço usa o do item). */
  priceCents: number;
};

/** Componente do kit: `quantity` em Number (contrato antigo) e, quando vem do banco, o fator exato de 4 casas (×10⁴). */
export type KitComponent = { productId: string; quantity: number; factor4?: number };

/** Junção O3: só transação (o PDV antigo já chama dentro de `withTenantScope`; `LedgerSqlClient` = transação). */
type ScopedDatabaseClient = DatabaseTransaction;

type StockEffectInput = PosScope & {
  db: ScopedDatabaseClient;
  businessUnitId?: string;
  saleId?: string;
  effectKey: string;
  items: PosSaleItem[];
  actorId: string;
  reason: string;
};

export type PosInventoryEffect = {
  items: PosSaleItem[];
  lowStockProductIds: string[];
};

export type InventoryMovementView = {
  id: string;
  productId: string;
  businessUnitId?: string;
  type: 'entrada' | 'saida' | 'ajuste';
  quantity: number;
  reason?: string;
  reference?: string;
  previousStock: number;
  resultingStock: number;
  createdAt: string;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** O razão que esta classe usa (Postgres por padrão; o teste injeta o de memória). */
export type InventoryStockLedger = {
  service: StockLedgerService<ScopedDatabaseClient>;
  repository: StockLedgerRepository<ScopedDatabaseClient>;
};

export function postgresInventoryStockLedger(): InventoryStockLedger {
  const repository: StockLedgerRepository<LedgerSqlClient> = new PostgresStockLedgerRepository();
  return { service: new StockLedgerService(repository), repository };
}

/**
 * Trilha do estoque do PDV antigo na MESMA transação da venda (junção O3, auditoria F5-O2: a trilha
 * `inventory.component.rounded_to_zero` nunca era gravada porque o PDV antigo não passava escritor ao `post`).
 */
export type PosInventoryAuditWriter = (event: LedgerAuditEvent, tx: ScopedDatabaseClient, context: { scope: PosScope; actorId: string }) => Promise<void>;

/** Padrão: grava em `audit_trail` pela transação recebida (o PDV antigo não tem a requisição aqui: sem ip/requestId). */
export const recordPosInventoryAudit: PosInventoryAuditWriter = async (event, tx, { scope, actorId }) => {
  await tx.insert(auditTrail).values({
    tenantId: scope.tenantId, companyId: scope.companyId, actorId, actorKind: 'user', action: event.action, resource: event.resource,
    recordId: event.recordId, summary: event.summary, changes: computeAuditChanges(event.before, event.after), requestId: null, ipHash: null,
  }).execute();
};

export class InventoryStockService {
  private readonly ledger: InventoryStockLedger;
  private readonly audit: PosInventoryAuditWriter;

  constructor(private readonly database?: DatabaseService, ledger?: InventoryStockLedger, audit: PosInventoryAuditWriter = recordPosInventoryAudit) {
    this.ledger = ledger ?? postgresInventoryStockLedger();
    this.audit = audit;
  }

  async decrementForPosSale(input: StockEffectInput): Promise<PosInventoryEffect> {
    if (await this.ledger.repository.movementByExactEffectKey(input.db, input, input.effectKey)) return { items: [], lowStockProductIds: [] };
    const items = consolidateItems(input.items);
    const products = await loadCatalogProducts(input.db, input, items.map((item) => item.productId));
    const components = await loadKitComponents(input.db, input, kitIdsOf(products, items));
    const missing = [...new Set([...components.values()].flat().map((component) => component.productId))].filter((id) => !products.has(id));
    if (missing.length > 0) for (const [id, row] of await loadCatalogProducts(input.db, input, missing)) products.set(id, row);
    const expanded = expandToMilli(products, components, items, { kind: 'pdv_venda', id: input.saleId ?? input.effectKey });
    const physical = expanded.lines.filter((line) => requiredProduct(products, line.productId).type === 'produto');
    if (physical.length === 0) {
      // Nada físico sai (só serviço, ou kit com TODOS os componentes zerados): a trilha do componente zerado sai mesmo assim.
      if (expanded.roundedToZero.length > 0) await this.postForPos(input, [], expanded.roundedToZero);
      return { items: expanded.lines.map(toLegacyItem), lowStockProductIds: [] };
    }

    const location = await this.ledger.service.resolveDefaultSalesLocation(input.db, input, input.actorId, input.businessUnitId ?? null);
    const requests: StockMovementRequest[] = physical.map((line) => ({
      kind: 'pos_sale',
      productId: line.productId,
      locationId: location.id,
      lotId: null,
      qtyMilli: line.qtyMilli,
      origin: { kind: 'pdv_venda', id: input.saleId ?? input.effectKey, lineId: line.productId },
      effectKey: `${input.effectKey}:${line.productId}`,
      reason: input.reason,
      ...(input.saleId ? { posSaleId: input.saleId } : {}),
    }));
    const posted = await this.postForPos(input, requests, expanded.roundedToZero);
    return {
      items: expanded.lines.map(toLegacyItem),
      lowStockProductIds: [...new Set(posted.filter((movement) => movement.lowStock).map((movement) => movement.productId))],
    };
  }

  /**
   * Devolve ao saldo o que a venda baixou: cada saída original (`pos_sale` com a chave da venda) volta pelo valor EXATO dela
   * (`pos_reversal` com `reversesMovementId`). `items` são os itens FÍSICOS gravados no efeito da venda; serviço e item sem
   * baixa não voltam. Venda gravada antes da B2 (legado, sem depósito) volta para o depósito padrão pelo custo médio atual.
   */
  async reversePosSale(input: StockEffectInput & { originalEffectKey: string }): Promise<void> {
    if (await this.ledger.repository.movementByExactEffectKey(input.db, input, input.effectKey)) return;
    const originals = (await this.ledger.repository.movementsByEffectPrefix(input.db, input, 'pos_sale', input.originalEffectKey))
      .map((row) => ({ id: row.id, productId: row.productId.toLowerCase(), locationId: row.locationId, qtyMilli: Math.abs(row.qtyMilli) }));
    if (originals.length === 0) return;
    const wanted = new Set(consolidateItems(input.items).map((item) => item.productId.toLowerCase()));
    const chosen = originals.filter((original) => wanted.has(original.productId));
    if (chosen.length === 0) return;
    const needsDefault = chosen.some((original) => original.locationId === null);
    const fallback = needsDefault ? await this.ledger.service.resolveDefaultSalesLocation(input.db, input, input.actorId, input.businessUnitId ?? null) : null;
    const perProduct = new Map<string, number>();
    for (const original of chosen) perProduct.set(original.productId, (perProduct.get(original.productId) ?? 0) + 1);
    const seen = new Map<string, number>();
    const requests: StockMovementRequest[] = chosen.map((original) => {
      const position = (seen.get(original.productId) ?? 0) + 1;
      seen.set(original.productId, position);
      return {
        kind: 'pos_reversal',
        productId: original.productId,
        locationId: original.locationId ?? fallback!.id,
        lotId: null,
        qtyMilli: original.qtyMilli,
        reversesMovementId: original.id,
        origin: { kind: 'pdv_cancelamento', id: input.saleId ?? input.effectKey, lineId: original.id },
        effectKey: perProduct.get(original.productId)! > 1 ? `${input.effectKey}:${original.productId}:${position}` : `${input.effectKey}:${original.productId}`,
        reason: input.reason,
        ...(input.saleId ? { posSaleId: input.saleId } : {}),
      };
    });
    await this.postForPos(input, requests, []);
  }

  async recordManualMovement(input: PosScope & {
    businessUnitId?: string;
    productId: string;
    type: 'entrada' | 'saida' | 'ajuste';
    quantity: number;
    reason?: string;
    actorId: string;
    idempotencyKey: string;
  }): Promise<InventoryMovementView> {
    if (!this.database) throw new Error('INVENTORY_DATABASE_REQUIRED');
    return this.database.withTenantScope(input, async (db) => this.recordManualMovementIn(db, input));
  }

  private async recordManualMovementIn(db: ScopedDatabaseClient, input: PosScope & {
    businessUnitId?: string; productId: string; type: 'entrada' | 'saida' | 'ajuste'; quantity: number; reason?: string; actorId: string; idempotencyKey: string;
  }): Promise<InventoryMovementView> {
    const effectKey = `inventory-manual:${input.tenantId}:${input.companyId}:${input.businessUnitId ?? 'legacy'}:${input.idempotencyKey}`;
    const existing = await this.ledger.repository.movementByExactEffectKey(db, input, effectKey);
    if (existing) return storedToView(existing);

    const products = await loadCatalogProducts(db, input, [input.productId]);
    const product = requiredProduct(products, input.productId);
    if (product.type !== 'produto') {
      throw new PosError('INVENTORY_SERVICE_ITEM_UNSUPPORTED', 'Serviço e kit não têm estoque próprio: o kit baixa os componentes e o serviço não movimenta estoque.', 409);
    }
    const quantityMilli = legacyQuantityMilli(input.quantity, input.type === 'ajuste');
    const location = await this.ledger.service.resolveDefaultSalesLocation(db, input, input.actorId, input.businessUnitId ?? null);
    // T3 antes de ler o saldo da unidade/empresa (o ajuste é para um valor absoluto): quem muda o saldo trava T3 primeiro.
    const ledgerProducts = await this.ledger.repository.loadProducts(db, input, [product.id]);
    const company = (await this.ledger.repository.lockCompanyStock(db, input, input.actorId, [...ledgerProducts.values()])).get(product.id.toLowerCase());
    const companyBefore = company?.qtyMilli ?? 0;
    const unitBefore = input.businessUnitId ? await this.ledger.repository.readUnitStock(db, input, input.businessUnitId, product.id) : null;
    const reference = unitBefore ?? companyBefore;
    const delta = input.type === 'entrada' ? quantityMilli : input.type === 'saida' ? -quantityMilli : quantityMilli - reference;
    const reason = input.reason ?? manualReason(input.type);
    if (delta === 0) {
      // Ajuste para o mesmo saldo: nada muda (o razão novo não grava movimento de quantidade zero).
      return {
        id: effectKey, productId: product.id, ...(input.businessUnitId ? { businessUnitId: input.businessUnitId } : {}), type: 'ajuste', quantity: 0, reason,
        reference: effectKey, previousStock: legacyNumber(reference), resultingStock: legacyNumber(reference), createdAt: new Date().toISOString(),
      };
    }
    const kind = input.type === 'entrada' ? 'entry' : input.type === 'saida' ? 'output' : 'adjustment';
    let posted: PostedMovement[];
    try {
      posted = await this.ledger.service.post(db, input, input.actorId, [{
        kind,
        productId: product.id,
        locationId: location.id,
        lotId: null,
        qtyMilli: Math.abs(delta),
        ...(kind === 'adjustment' ? { direction: delta > 0 ? 'in' as const : 'out' as const } : {}),
        origin: { kind: 'estoque_manual', id: input.idempotencyKey.slice(0, 200), lineId: product.id },
        effectKey,
        reason,
      }]);
    } catch (error) {
      throw manualError(error);
    }
    const first = posted[0]!;
    const last = posted[posted.length - 1]!;
    const companyAfter = last.resulting.companyQtyMilli;
    return {
      id: first.id,
      productId: product.id,
      ...(input.businessUnitId ? { businessUnitId: input.businessUnitId } : {}),
      type: input.type,
      quantity: legacyNumber(Math.abs(delta)),
      reason,
      reference: effectKey,
      previousStock: legacyNumber(unitBefore ?? companyBefore),
      resultingStock: legacyNumber(unitBefore === null ? companyAfter : unitBefore + delta),
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * Movimentos da empresa. Unidade: `allUnits` (só o DONO — FIX-F5-O3b, B9) = todas, com e sem unidade; `includeLegacy` = só os
   * sem unidade (empresa sem unidades); `businessUnitIds` = só as unidades da lista (vazia = nenhum, falha fechada).
   */
  async listMovements(scope: PosScope & { productId?: string; businessUnitIds?: string[]; includeLegacy?: boolean; allUnits?: true }): Promise<InventoryMovementView[]> {
    if (!this.database) throw new Error('INVENTORY_DATABASE_REQUIRED');
    const productFilter = scope.productId ? sql`AND product_id::text = ${scope.productId}` : sql``;
    const unitFilter = scope.allUnits === true ? sql`` : scope.includeLegacy
      ? sql`AND business_unit_id IS NULL`
      : scope.businessUnitIds?.length
        ? sql`AND business_unit_id::text IN (${sql.join(scope.businessUnitIds.map((id) => sql`${id}`), sql`, `)})`
        : sql`AND FALSE`;
    const result = await this.database.withTenantScope(scope, async (db) => db.execute(sql`
        SELECT id::text, product_id::text AS product_id, business_unit_id::text AS business_unit_id,
          movement_type, quantity::text,
          COALESCE(previous_unit_stock, previous_stock)::text AS previous_stock,
          COALESCE(resulting_unit_stock, resulting_stock)::text AS resulting_stock,
          reason, effect_key, created_at
        FROM inventory_stock_movements
        WHERE tenant_id = ${scope.tenantId}
          AND company_id = ${scope.companyId}
          ${productFilter}
          ${unitFilter}
        ORDER BY created_at DESC, id DESC
        LIMIT 500
      `));
    return result.rows.map(toMovementView);
  }

  async productBalances(scope: PosScope & { businessUnitIds: string[]; productIds?: string[] }): Promise<Map<string, number>> {
    if (!this.database) throw new Error('INVENTORY_DATABASE_REQUIRED');
    if (scope.businessUnitIds.length === 0) return new Map();
    const productFilter = scope.productIds?.length
      ? sql`AND product_id::text IN (${sql.join(scope.productIds.map((id) => sql`${id}`), sql`, `)})`
      : sql``;
    const result = await this.database.withTenantScope(scope, async (db) => db.execute(sql`
      SELECT product_id::text AS product_id, SUM(stock)::text AS stock
      FROM inventory_stock_balances
      WHERE tenant_id = ${scope.tenantId}
        AND company_id = ${scope.companyId}
        AND business_unit_id::text IN (${sql.join(scope.businessUnitIds.map((id) => sql`${id}`), sql`, `)})
        ${productFilter}
      GROUP BY product_id
    `));
    return new Map(result.rows.map((row) => [String(row.product_id), legacyNumber(numericToQtyMilli(String(row.stock)))]));
  }

  async hasBusinessUnits(scope: PosScope): Promise<boolean> {
    if (!this.database) throw new Error('INVENTORY_DATABASE_REQUIRED');
    const result = await this.database.withTenantScope(scope, async (db) => db.execute(sql`
      SELECT 1 FROM business_units
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
      LIMIT 1
    `));
    return result.rows.length > 0;
  }

  /**
   * FIX-F5-O3c (B3): a unidade existe NESTA empresa? Unidade de outra empresa e inexistente dão o mesmo `false` (RLS e filtro
   * por inquilino e empresa); texto que não é UUID também (sem erro de conversão no banco). Só leitura.
   */
  async businessUnitExists(scope: PosScope, businessUnitId: string): Promise<boolean> {
    if (!this.database) throw new Error('INVENTORY_DATABASE_REQUIRED');
    if (!UUID_PATTERN.test(businessUnitId)) return false;
    const result = await this.database.withTenantScope(scope, async (db) => db.execute(sql`
      SELECT 1 FROM business_units
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${businessUnitId.toLowerCase()}::uuid
      LIMIT 1
    `));
    return result.rows.length > 0;
  }

  /** Pedidos do PDV antigo pela porta; saldo insuficiente mantém o código do PDV (`POS_INSUFFICIENT_STOCK`, 409). */
  private async postForPos(input: StockEffectInput, requests: StockMovementRequest[], roundedToZero: RoundedToZeroComponent[]): Promise<PostedMovement[]> {
    try {
      return await this.ledger.service.post(input.db, input, input.actorId, requests, {
        roundedToZero,
        audit: (event, tx) => this.audit(event, tx, { scope: input, actorId: input.actorId }),
      });
    } catch (error) {
      if (error instanceof InventoryLedgerError && error.code === 'INVENTORY_INSUFFICIENT_STOCK') {
        throw Object.assign(new PosError('POS_INSUFFICIENT_STOCK', error.message, 409), { details: error.details });
      }
      throw error;
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * Catálogo, kit e quantidade (contrato antigo em Number; por dentro, milésimos)
 * ---------------------------------------------------------------------------------------------- */

type MilliLine = { productId: string; name: string; unitPrice: number; qtyMilli: number };

/** Quantidade do contrato antigo (Number) → milésimos, sem float: lida como texto de máquina (até 3 casas). */
function legacyQuantityMilli(quantity: number, allowZero = false): number {
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity < 0 || (!allowZero && quantity === 0)) {
    throw new PosError('INVENTORY_QUANTITY_INVALID', 'Quantidade fora do formato: informe um número maior que zero com até 3 casas decimais.', 422);
  }
  try {
    return parseQuantityMachine(String(quantity));
  } catch {
    throw new PosError('INVENTORY_QUANTITY_INVALID', 'Quantidade com mais de 3 casas decimais: o estoque guarda até o milésimo (0,001). Arredonde a quantidade e tente de novo.', 422);
  }
}

/** Milésimos → Number do contrato antigo (pelo texto exato do numeric). */
function legacyNumber(qtyMilli: number): number {
  return Number(quantityToDecimalString(qtyMilli));
}

function toLegacyItem(line: MilliLine): PosSaleItem {
  return { productId: line.productId, name: line.name, unitPrice: line.unitPrice, quantity: legacyNumber(line.qtyMilli) };
}

/**
 * Kits viram os componentes físicos (quantidade do kit × fator do componente, NBR 5891 em 3 casas, por componente);
 * serviço e produto passam como estão. Confere o preço do carrinho com o do catálogo (1 centavo de folga).
 */
export function expandInventoryStockItems(
  products: Map<string, StockProductRow>,
  components: Map<string, KitComponent[]>,
  saleItems: PosSaleItem[],
): PosSaleItem[] {
  return expandToMilli(products, components, saleItems, { kind: 'pdv_venda', id: 'previa' }).lines.map(toLegacyItem);
}

function expandToMilli(
  products: Map<string, StockProductRow>,
  components: Map<string, KitComponent[]>,
  saleItems: PosSaleItem[],
  origin: { kind: string; id: string },
): { lines: MilliLine[]; roundedToZero: RoundedToZeroComponent[] } {
  const lines: MilliLine[] = [];
  const roundedToZero: RoundedToZeroComponent[] = [];
  for (const item of saleItems) {
    const product = requiredProduct(products, item.productId);
    assertCatalogIdentity(product, item);
    const qtyMilli = legacyQuantityMilli(item.quantity);
    if (product.type !== 'kit') { lines.push({ productId: item.productId, name: item.name, unitPrice: item.unitPrice, qtyMilli }); continue; }
    const parts = components.get(product.id) ?? [];
    if (parts.length === 0) {
      throw new PosError('POS_KIT_COMPONENTS_REQUIRED', `O kit ${product.name} está sem componentes. Cadastre os componentes do kit no catálogo antes de vender.`, 409);
    }
    for (const component of parts) {
      const componentProduct = requiredProduct(products, component.productId);
      if (componentProduct.type !== 'produto') {
        throw new PosError('POS_KIT_COMPONENT_INVALID', `O kit ${product.name} tem um componente que não é produto. Corrija os componentes do kit no catálogo.`, 409);
      }
      const factor4 = component.factor4 ?? numericToFactor4(String(component.quantity));
      const componentMilli = multiplyQty(qtyMilli, factor4);
      if (componentMilli === 0) {
        roundedToZero.push({
          kitProductId: product.id, componentProductId: componentProduct.id, qtyMilli, factor4,
          exactQuantity: exactQuantity(qtyMilli, factor4), origin,
        });
        continue;
      }
      lines.push({ productId: componentProduct.id, name: componentProduct.name, unitPrice: componentProduct.priceCents / 100, qtyMilli: componentMilli });
    }
  }
  return { lines: consolidateMilli(lines), roundedToZero };
}

function exactQuantity(qtyMilli: number, factor4: number): string {
  const scaled = BigInt(qtyMilli) * BigInt(factor4);
  return `${(scaled / 10_000_000n).toString()}.${(scaled % 10_000_000n).toString().padStart(7, '0')}`;
}

function kitIdsOf(products: Map<string, StockProductRow>, items: PosSaleItem[]): string[] {
  return [...new Set(items.map((item) => products.get(item.productId)).filter((product): product is StockProductRow => product?.type === 'kit').map((product) => product.id))];
}

function consolidateMilli(lines: MilliLine[]): MilliLine[] {
  const grouped = new Map<string, MilliLine>();
  for (const line of lines) {
    const current = grouped.get(line.productId);
    grouped.set(line.productId, current ? { ...current, qtyMilli: current.qtyMilli + line.qtyMilli } : { ...line });
  }
  return [...grouped.values()].sort((left, right) => left.productId.localeCompare(right.productId));
}

/** Soma os itens repetidos (em milésimos, sem float) e devolve no contrato antigo, em ordem de produto. */
function consolidateItems(items: PosSaleItem[]): PosSaleItem[] {
  const grouped = new Map<string, { item: PosSaleItem; qtyMilli: number }>();
  for (const item of items) {
    const current = grouped.get(item.productId);
    const qtyMilli = legacyQuantityMilli(item.quantity);
    grouped.set(item.productId, current ? { item: current.item, qtyMilli: current.qtyMilli + qtyMilli } : { item, qtyMilli });
  }
  return [...grouped.values()]
    .map(({ item, qtyMilli }) => ({ ...item, quantity: legacyNumber(qtyMilli) }))
    .sort((left, right) => left.productId.localeCompare(right.productId));
}

/** Item (ou variação) do catálogo, não excluído, desta empresa. Id que não é UUID nunca acha nada. */
async function loadCatalogProducts(db: ScopedDatabaseClient, scope: PosScope, productIds: string[]): Promise<Map<string, StockProductRow>> {
  const ids = [...new Set(productIds)].filter((id) => UUID_PATTERN.test(id));
  if (ids.length === 0) return new Map();
  const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const result = await db.execute(sql`
    SELECT i.id::text AS id, i.id::text AS item_id, NULL::text AS variant_id, i.type, i.name, i.sale_price::text AS price
      FROM public.catalog_items i
     WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
       AND i.deleted_at IS NULL AND i.id::text IN (${list})
    UNION ALL
    SELECT v.id::text AS id, v.item_id::text AS item_id, v.id::text AS variant_id, i.type, i.name,
           COALESCE(v.sale_price, i.sale_price)::text AS price
      FROM public.catalog_item_variants v
      JOIN public.catalog_items i ON i.id = v.item_id AND i.tenant_id = v.tenant_id AND i.company_id = v.company_id
     WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId}
       AND v.deleted_at IS NULL AND i.deleted_at IS NULL AND v.id::text IN (${list})
  `);
  return new Map((result.rows as Array<Record<string, unknown>>).map((row) => {
    const product: StockProductRow = {
      id: String(row.id),
      itemId: String(row.item_id),
      ...(typeof row.variant_id === 'string' && row.variant_id ? { variantId: row.variant_id } : {}),
      type: row.type === 'servico' ? 'servico' : row.type === 'kit' ? 'kit' : 'produto',
      name: String(row.name),
      priceCents: numericCents(row.price),
    };
    return [product.id, product];
  }));
}

async function loadKitComponents(db: ScopedDatabaseClient, scope: PosScope, kitIds: string[]): Promise<Map<string, KitComponent[]>> {
  if (kitIds.length === 0) return new Map();
  const result = await db.execute(sql`
    SELECT kit_item_id::text AS kit_id, COALESCE(component_variant_id, component_item_id)::text AS product_id, quantity::text AS quantity
      FROM public.catalog_kit_components
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL
       AND kit_item_id::text IN (${sql.join(kitIds.map((id) => sql`${id}`), sql`, `)})
     ORDER BY kit_item_id, position, id
  `);
  const components = new Map<string, KitComponent[]>();
  for (const row of result.rows as Array<Record<string, unknown>>) {
    const factor4 = numericToFactor4(String(row.quantity));
    if (factor4 <= 0) continue;
    const kitId = String(row.kit_id);
    components.set(kitId, [...(components.get(kitId) ?? []), { productId: String(row.product_id), quantity: Number(String(row.quantity)), factor4 }]);
  }
  return components;
}

function requiredProduct(products: Map<string, StockProductRow>, productId: string): StockProductRow {
  const product = products.get(productId);
  if (!product) throw new PosError('POS_PRODUCT_NOT_FOUND', `Produto ${productId} não encontrado no catálogo desta empresa. Atualize o carrinho.`, 404);
  return product;
}

/** Preço do carrinho (reais, contrato antigo) × catálogo (centavos), com 1 centavo de folga — sem `Math.round(reais × 100)`. */
function assertCatalogIdentity(product: StockProductRow, item: PosSaleItem): void {
  let cents: number;
  try {
    cents = toCents(item.unitPrice);
  } catch {
    cents = Number.NaN;
  }
  if (!Number.isSafeInteger(cents) || Math.abs(cents - product.priceCents) > 1) {
    throw new PosError('POS_PRODUCT_PRICE_MISMATCH', `O preço de ${product.name} mudou no catálogo. Atualize o carrinho e confira o valor.`, 409);
  }
}

export function crossesMinimumStock(previousStock: number, resultingStock: number, minimumStock: number | undefined): boolean {
  return minimumStock !== undefined && minimumStock > 0 && previousStock > minimumStock && resultingStock <= minimumStock;
}





/** `numeric(14,2)` em texto → centavos (sem float). */
function numericCents(value: unknown): number {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/u.exec(text);
  if (!match) return 0;
  const cents = Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  return match[1] === '-' ? -cents : cents;
}

function toMovementView(row: Record<string, unknown>): InventoryMovementView {
  const movementType = String(row.movement_type);
  return {
    id: String(row.id),
    productId: String(row.product_id),
    ...(typeof row.business_unit_id === 'string' && row.business_unit_id ? { businessUnitId: row.business_unit_id } : {}),
    type: movementType === 'entry' ? 'entrada' : movementType === 'output' || movementType === 'pos_sale' ? 'saida' : 'ajuste',
    quantity: Math.abs(legacyNumber(numericToQtyMilli(String(row.quantity)))),
    ...(typeof row.reason === 'string' && row.reason ? { reason: row.reason } : {}),
    ...(typeof row.effect_key === 'string' && row.effect_key ? { reference: row.effect_key } : {}),
    previousStock: legacyNumber(numericToQtyMilli(String(row.previous_stock))),
    resultingStock: legacyNumber(numericToQtyMilli(String(row.resulting_stock))),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

/** Movimento gravado (qualquer caminho) → visão do contrato antigo (saldo da unidade quando há unidade). */
function storedToView(row: StoredMovementRow): InventoryMovementView {
  const resulting = row.resultingUnitMilli ?? row.resultingStockMilli;
  return {
    id: row.id,
    productId: row.productId,
    ...(row.businessUnitId ? { businessUnitId: row.businessUnitId } : {}),
    type: row.kind === 'entry' ? 'entrada' : row.kind === 'output' || row.kind === 'pos_sale' ? 'saida' : 'ajuste',
    quantity: Math.abs(legacyNumber(row.qtyMilli)),
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.effectKey ? { reference: row.effectKey } : {}),
    previousStock: legacyNumber(resulting - row.qtyMilli),
    resultingStock: legacyNumber(resulting),
    createdAt: row.createdAt,
  };
}

function manualReason(type: 'entrada' | 'saida' | 'ajuste'): string {
  if (type === 'entrada') return 'Entrada manual';
  if (type === 'saida') return 'Saída manual';
  return 'Ajuste manual';
}

/** Erros do razão no caminho manual antigo: mesmo código, mensagem em português. */
function manualError(error: unknown): unknown {
  if (error instanceof InventoryLedgerError && error.code === 'INVENTORY_INSUFFICIENT_STOCK') {
    return Object.assign(new PosError('INVENTORY_INSUFFICIENT_STOCK', error.message, 409), { details: error.details });
  }
  return error;
}
