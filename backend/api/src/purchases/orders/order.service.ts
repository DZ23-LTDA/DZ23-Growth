import { randomUUID } from 'node:crypto';

import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { approvalDecision } from '../approvals/approval.service.js';
import { purchaseViewIsOwnOnly } from '../purchase-access.js';
import { purchaseFingerprint } from '../purchase-fingerprint.js';
import { timeOrderedUuid } from '../purchase-ids.js';
import { PurchaseError, isConcurrencyFailure } from '../purchases.errors.js';
import { nextPurchaseOrderStatus } from './order-state.js';
import { computeOrderTotals, normalizePaymentTerms } from './order-totals.js';
import { PurchaseRepositoryConflict } from './order.types.js';
import { partyReach } from '../../parties/party-reach.js';

import type { AccessAction } from '../../access-control/access.types.js';
import type { PurchaseBackend } from '../purchases.backend.js';
import type {
  ApprovalRule, PaymentTerms, PurchaseActorContext, PurchaseOrder, PurchaseOrderEvent, PurchaseOrderEventKind, PurchaseOrderInput, PurchaseOrderLine,
  PurchaseOrderLineInput, PurchaseOrderPatch, PurchaseOrderStatus, PurchaseReadContext, PurchaseScope,
} from '../purchases.types.js';
import type { PurchaseOrderRecord, PurchaseOrderStatusChange } from './order.types.js';

/**
 * F5-C1: serviço do pedido de compra.
 *
 * - Uma operação = uma transação da empresa (RLS), com as leituras de cadastro (fornecedor, produto, depósito) e a
 *   escrita na MESMA conexão; nenhuma segunda conexão. Cada escrita trava só o próprio pedido (`FOR UPDATE`): na C1 não
 *   há estoque; para o estoque o pedido é sempre T6 (a C2 o trava depois do recebimento, ADR-0007 §2.9).
 * - Totais no servidor em centavos (`order-totals.ts`); o banco confere as mesmas contas.
 * - Idempotência: criar aceita `idempotencyKey` (16 a 128), que é DE QUEM ENVIA (índice único por empresa, autor e chave —
 *   FIX-F5-O1: a chave de outra pessoa nunca revela o pedido dela); mesma chave e mesmo corpo (SHA-256 do corpo
 *   normalizado) → o mesmo pedido (`replayed`); outro corpo → 409 PURCHASE_ORDER_IDEMPOTENCY_CONFLICT; o próprio pedido que a
 *   pessoa deixou de ver (unidade fora do alcance) → 404 igual ao inexistente. A numeração (PC-000001) é tirada
 *   no mesmo ponto de salvamento da gravação: a tentativa que perde a corrida devolve o número (sem buraco).
 * - Aprovar = confirmação vinculada (regra 6): pessoa com `purchases.approve`, prévia e `previewHash` (versão, itens,
 *   quantidades e valores informados; o pedido de compra não tem valor derivado de custo médio — ADR-0007 §2.10). Mudou
 *   depois da prévia → 409 PURCHASE_ORDER_PREVIEW_STALE. Alçada: `approvalDecision`.
 * - Visibilidade: outra empresa (RLS), unidade de negócio fora do alcance da pessoa ou pedido de outra pessoa com "só os
 *   seus" → 404 igual ao inexistente (nada revela que existe). Ação sem permissão no pedido visível → 403 ACCESS_*.
 * - Toda escrita grava evento na linha do tempo (`purchase_order_events`, só inserção) e na trilha, na mesma transação.
 */
const MAX_LINES = 500;
const MAX_FACTOR4 = 9_999_999_999;
const UNIT_PATTERN = /^[A-Z0-9]{1,6}$/u;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const DEFAULT_LIMIT = 50;

/** previewHash da aprovação: o que a pessoa decide (pedido, versão, itens, quantidades e valores informados). */
export function purchaseOrderPreviewHash(order: PurchaseOrder): string {
  return purchaseFingerprint({
    kind: 'purchase-order-approval:v1',
    id: order.id,
    number: order.number,
    version: order.version,
    status: order.status,
    supplierPartyId: order.supplierPartyId,
    businessUnitId: order.businessUnitId,
    locationId: order.locationId,
    expectedOn: order.expectedOn,
    paymentTerms: order.paymentTerms.installments.map((item) => ({ days: item.days, percentPpm: item.percentPpm })),
    goodsCents: order.goodsCents,
    freightCents: order.freightCents,
    insuranceCents: order.insuranceCents,
    otherCents: order.otherCents,
    discountCents: order.discountCents,
    totalCents: order.totalCents,
    quotationId: order.quotationId,
    notes: order.notes,
    lines: order.lines.map((line) => ({
      lineNo: line.lineNo, productId: line.productId, description: line.description, qtyMilli: line.qtyMilli, purchaseUnit: line.purchaseUnit,
      conversionFactor4: line.conversionFactor4, unitPriceCents: line.unitPriceCents, discountCents: line.discountCents, ipiCents: line.ipiCents,
      icmsStCents: line.icmsStCents, lineTotalCents: line.lineTotalCents,
    })),
  });
}

export type PurchaseOrderListQueryInput = { status?: PurchaseOrderStatus; supplierPartyId?: string; limit?: number; offset?: number };
/** FIX-O7 (P-d): o pedido no detalhe e na prévia, com o nome de quem criou (só o nome; null quando não é conhecido). */
export type PurchaseOrderWithCreator = PurchaseOrder & { createdByName: string | null };

/** Corpo do pedido já conferido no formato (sem cadastro): o que entra na impressão digital da idempotência. */
type OrderShape = {
  supplierPartyId: string;
  locationId: string;
  businessUnitId: string | null | undefined;
  expectedOn: string | null;
  paymentTerms: PaymentTerms;
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  discountCents: number;
  notes: string | null;
  lines: Array<{ productId: string; description: string | null; qtyMilli: number; purchaseUnit: string | null; conversionFactor4: number;
    unitPriceCents: number; discountCents: number; ipiCents: number; icmsStCents: number }>;
};

type PreparedOrder = Omit<OrderShape, 'businessUnitId' | 'lines'> & { businessUnitId: string | null; lines: Array<Omit<PurchaseOrderLine, 'id'>>;
  goodsCents: number; totalCents: number };

const invalid = (message: string) => new PurchaseError('PURCHASE_ORDER_INVALID', message);

function isValidDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function cents(value: number | undefined, field: string): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${field}: informe um valor em centavos inteiro maior ou igual a zero.`);
  return value;
}

function uuidOf(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw invalid(`${field}: identificador inválido.`);
  return value.toLowerCase();
}

function shapeLine(line: PurchaseOrderLineInput, index: number): OrderShape['lines'][number] {
  const label = `Item ${index + 1}`;
  if (!line || typeof line !== 'object') throw invalid(`${label}: item inválido.`);
  if (!Number.isSafeInteger(line.qtyMilli) || line.qtyMilli <= 0) throw invalid(`${label}: a quantidade precisa ser maior que zero (em milésimos: 1,5 = 1500).`);
  const description = line.description === undefined || line.description === null ? null : String(line.description).trim();
  if (description !== null && (description === '' || description.length > 300)) throw invalid(`${label}: a descrição tem de 1 a 300 caracteres.`);
  const unit = line.purchaseUnit === undefined || line.purchaseUnit === null ? null : String(line.purchaseUnit).trim().toUpperCase();
  if (unit !== null && !UNIT_PATTERN.test(unit)) throw invalid(`${label}: unidade de compra com até 6 letras ou números (ex.: CX, UN).`);
  const factor = line.conversionFactor4 === undefined ? 10_000 : line.conversionFactor4;
  if (!Number.isSafeInteger(factor) || factor <= 0 || factor > MAX_FACTOR4) {
    throw invalid(`${label}: o fator de conversão precisa ser maior que zero (×10⁴: "CX com 12" = 120000; 1 para 1 = 10000).`);
  }
  if (!Number.isSafeInteger(line.unitPriceCents) || line.unitPriceCents < 0) throw invalid(`${label}: preço unitário em centavos, maior ou igual a zero.`);
  return {
    productId: uuidOf(line.productId, `${label}: produto`),
    description,
    qtyMilli: line.qtyMilli,
    purchaseUnit: unit,
    conversionFactor4: factor,
    unitPriceCents: line.unitPriceCents,
    discountCents: cents(line.discountCents, `${label}: desconto`),
    ipiCents: cents(line.ipiCents, `${label}: IPI`),
    icmsStCents: cents(line.icmsStCents, `${label}: ICMS-ST`),
  };
}

/** Confere o formato do corpo (sem banco) e aplica os padrões; erro → 422 PURCHASE_ORDER_INVALID / PURCHASE_TERMS_INVALID. */
function shapeOrder(input: PurchaseOrderInput): OrderShape {
  if (!input || typeof input !== 'object') throw invalid('Corpo do pedido inválido.');
  if (!Array.isArray(input.lines) || input.lines.length === 0 || input.lines.length > MAX_LINES) {
    throw invalid(`Informe de 1 a ${MAX_LINES} itens no pedido.`);
  }
  const expectedOn = input.expectedOn === undefined || input.expectedOn === null ? null : String(input.expectedOn);
  if (expectedOn !== null && !isValidDate(expectedOn)) throw invalid('Previsão de entrega: use uma data válida no formato AAAA-MM-DD.');
  const notes = input.notes === undefined || input.notes === null ? null : String(input.notes).trim() || null;
  if (notes !== null && notes.length > 2000) throw invalid('Observação: até 2000 caracteres.');
  return {
    supplierPartyId: uuidOf(input.supplierPartyId, 'Fornecedor'),
    locationId: uuidOf(input.locationId, 'Depósito'),
    businessUnitId: input.businessUnitId === undefined ? undefined : input.businessUnitId === null ? null : uuidOf(input.businessUnitId, 'Unidade de negócio'),
    expectedOn,
    paymentTerms: normalizePaymentTerms(input.paymentTerms),
    freightCents: cents(input.freightCents, 'Frete'),
    insuranceCents: cents(input.insuranceCents, 'Seguro'),
    otherCents: cents(input.otherCents, 'Outras despesas'),
    discountCents: cents(input.discountCents, 'Desconto do pedido'),
    notes,
    lines: input.lines.map(shapeLine),
  };
}

function toView(record: PurchaseOrderRecord): PurchaseOrder {
  const { idempotencyKey: _key, requestFingerprint: _fingerprint, approvalIdempotencyKey: _approvalKey, approvalPreviewHash: _approvalHash, ...order } = record;
  return order;
}

function auditState(order: PurchaseOrder): Record<string, unknown> {
  return { number: order.number, status: order.status, version: order.version, supplierPartyId: order.supplierPartyId, locationId: order.locationId,
    businessUnitId: order.businessUnitId, totalCents: order.totalCents, lines: order.lines.length };
}

const scopeOf = (scope: PurchaseScope): PurchaseScope => ({ tenantId: scope.tenantId, companyId: scope.companyId });

export class PurchaseOrderService<Tx = unknown> {
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(private readonly deps: { backend: PurchaseBackend<Tx>; now?: () => Date; newId?: () => string }) {
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  get backend(): PurchaseBackend<Tx> {
    return this.deps.backend;
  }

  /* ------------------------------------------- acesso ----------------------------------------- */

  /** A pessoa vê o pedido? Unidade fora do alcance ou "só os seus" de outra pessoa → não (vira 404). */
  visible(ctx: PurchaseReadContext, order: Pick<PurchaseOrder, 'businessUnitId' | 'createdBy'>): boolean {
    if (order.businessUnitId !== null && ctx.access.isOwner !== true && !ctx.businessUnitIds.includes(order.businessUnitId)) return false;
    return decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action: 'view', record: { ownerId: order.createdBy } }).allowed;
  }

  private assertAction(ctx: PurchaseReadContext, action: AccessAction, order?: Pick<PurchaseOrder, 'createdBy'>): void {
    const decision = decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action, ...(order ? { record: { ownerId: order.createdBy } } : {}) });
    if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'purchases', action }));
  }

  private unitAllowed(ctx: PurchaseReadContext, unitId: string | null): boolean {
    return unitId === null || ctx.access.isOwner === true || ctx.businessUnitIds.includes(unitId);
  }

  private async load(tx: Tx, ctx: PurchaseReadContext, id: string, lock: boolean): Promise<PurchaseOrderRecord> {
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) throw new PurchaseError('PURCHASE_ORDER_NOT_FOUND');
    const record = await this.backend.orders.find(tx, ctx.scope, id.toLowerCase(), { lock });
    if (!record || !this.visible(ctx, record)) throw new PurchaseError('PURCHASE_ORDER_NOT_FOUND');
    return record;
  }

  private async run<T>(scope: PurchaseScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      if (isConcurrencyFailure(error)) throw new PurchaseError('PURCHASE_CONCURRENT_UPDATE');
      throw error;
    }
  }

  /* ------------------------------------------- preparo ---------------------------------------- */

  /**
   * Confere os cadastros na transação (RLS: só a empresa da transação) e calcula os totais. O fornecedor escolhido agora segue o alcance
   * de quem escolhe; `keptSupplierId` é o que já estava gravado no pedido ou na cotação e continua valendo.
   */
  private async prepare(tx: Tx, ctx: PurchaseReadContext, shape: OrderShape, keptSupplierId?: string): Promise<PreparedOrder> {
    const suppliers = await this.backend.references.suppliers(tx, ctx.scope, [shape.supplierPartyId]);
    const supplier = suppliers.get(shape.supplierPartyId);
    if (!supplier || !supplier.isSupplier || !supplier.active
      || (supplier.id !== keptSupplierId && !partyReach(ctx.actorId, ctx.access, ctx.scope)(supplier))) throw new PurchaseError('PURCHASE_SUPPLIER_INVALID');
    const location = await this.backend.references.location(tx, ctx.scope, shape.locationId);
    // Depósito de unidade fora do alcance: a MESMA resposta do inexistente, antes de qualquer outra conferência que dependa
    // dele (nada revela que ele existe; FIX-F5-O1).
    if (!location || !location.active || !this.unitAllowed(ctx, location.businessUnitId)) throw new PurchaseError('PURCHASE_LOCATION_INVALID');
    if (shape.businessUnitId !== undefined && shape.businessUnitId !== location.businessUnitId) throw new PurchaseError('PURCHASE_LOCATION_INVALID');
    const productIds = [...new Set(shape.lines.map((line) => line.productId))].sort();
    const products = await this.backend.references.products(tx, ctx.scope, productIds);
    for (const id of productIds) {
      const product = products.get(id);
      if (!product || product.type !== 'produto' || !product.active) throw new PurchaseError('PURCHASE_PRODUCT_INVALID', undefined, { productId: id });
    }
    const totals = computeOrderTotals({ ...shape, lines: shape.lines });
    const lines = shape.lines.map((line, index) => {
      const product = products.get(line.productId)!;
      const unit = line.purchaseUnit ?? (UNIT_PATTERN.test(product.unit) ? product.unit : 'UN');
      return {
        lineNo: index + 1,
        productId: line.productId,
        description: (line.description ?? product.name).slice(0, 300),
        qtyMilli: line.qtyMilli,
        purchaseUnit: unit,
        conversionFactor4: line.conversionFactor4,
        unitPriceCents: line.unitPriceCents,
        discountCents: line.discountCents,
        ipiCents: line.ipiCents,
        icmsStCents: line.icmsStCents,
        lineTotalCents: totals.lineTotals[index]!,
        receivedQtyMilli: 0,
      };
    });
    return { ...shape, businessUnitId: location.businessUnitId, lines, goodsCents: totals.goodsCents, totalCents: totals.totalCents };
  }

  private async event(tx: Tx, ctx: PurchaseReadContext, orderId: string, kind: PurchaseOrderEventKind, from: PurchaseOrderStatus | null,
    to: PurchaseOrderStatus | null, details: Record<string, unknown>, at: string): Promise<void> {
    const event: PurchaseOrderEvent = { id: timeOrderedUuid(new Date(at)), orderId, kind, fromStatus: from, toStatus: to, details, occurredAt: at, createdBy: ctx.actorId };
    await this.backend.orders.insertEvent(tx, ctx.scope, event);
  }

  /** Grava um pedido novo (rascunho) na transação recebida: número + cabeçalho + itens + evento "criado" + trilha. */
  private async insertNew(tx: Tx, ctx: PurchaseActorContext, prepared: PreparedOrder, key: string, fingerprint: string,
    quotationId: string | null, useSavepoint: boolean): Promise<PurchaseOrderRecord | PurchaseRepositoryConflict> {
    const at = this.now().toISOString();
    const id = this.newId();
    const attempt = async (inner: Tx): Promise<PurchaseOrderRecord> => {
      const number = await this.backend.orders.claimNumber(inner, ctx.scope);
      const record: PurchaseOrderRecord = {
        id,
        number: `PC-${String(number).padStart(6, '0')}`,
        supplierPartyId: prepared.supplierPartyId,
        businessUnitId: prepared.businessUnitId,
        locationId: prepared.locationId,
        status: 'rascunho',
        expectedOn: prepared.expectedOn,
        paymentTerms: prepared.paymentTerms,
        goodsCents: prepared.goodsCents,
        freightCents: prepared.freightCents,
        insuranceCents: prepared.insuranceCents,
        otherCents: prepared.otherCents,
        discountCents: prepared.discountCents,
        totalCents: prepared.totalCents,
        lines: prepared.lines.map((line) => ({ ...line, id: this.newId() })),
        quotationId,
        notes: prepared.notes,
        version: 1,
        createdBy: ctx.actorId,
        createdAt: at,
        updatedAt: at,
        updatedBy: ctx.actorId,
        submittedBy: null,
        submittedAt: null,
        approvedBy: null,
        approvedAt: null,
        cancelledBy: null,
        cancelledAt: null,
        cancelReason: null,
        legacySource: null,
        idempotencyKey: key,
        requestFingerprint: fingerprint,
        approvalIdempotencyKey: null,
        approvalPreviewHash: null,
      };
      await this.backend.orders.insert(inner, ctx.scope, record);
      return record;
    };
    let record: PurchaseOrderRecord;
    try {
      record = useSavepoint ? await this.backend.savepoint(tx, attempt) : await attempt(tx);
    } catch (error) {
      if (error instanceof PurchaseRepositoryConflict) return error;
      throw error;
    }
    await this.event(tx, ctx, record.id, 'criado', null, 'rascunho', { totalCents: record.totalCents, lines: record.lines.length,
      ...(quotationId ? { quotationId } : {}) }, at);
    await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.order.create', resource: 'purchase_orders', recordId: record.id,
      summary: `Pedido de compra ${record.number} criado (${record.lines.length} item(ns), total ${record.totalCents} centavos)`, after: auditState(record) },
    this.backend.auditTransaction(tx));
    return record;
  }

  private replay(ctx: PurchaseReadContext, existing: PurchaseOrderRecord, fingerprint: string): { order: PurchaseOrder; replayed: true } {
    // A chave é de quem envia (a busca já filtra pelo autor). O próprio pedido que a pessoa deixou de ver (unidade fora do
    // alcance) → 404 igual ao inexistente, antes de comparar o corpo; outro corpo → conflito.
    if (!this.visible(ctx, existing)) throw new PurchaseError('PURCHASE_ORDER_NOT_FOUND');
    if (existing.requestFingerprint !== fingerprint) throw new PurchaseError('PURCHASE_ORDER_IDEMPOTENCY_CONFLICT');
    return { order: toView(existing), replayed: true };
  }

  /* ------------------------------------------- escrita ---------------------------------------- */

  async create(ctx: PurchaseActorContext, input: PurchaseOrderInput, idempotencyKey: string): Promise<{ order: PurchaseOrder; replayed: boolean }> {
    this.assertAction(ctx, 'create');
    const key = requireKey(idempotencyKey);
    const shape = shapeOrder(input);
    const fingerprint = purchaseFingerprint({ kind: 'purchase-order-create:v1', ...shape, businessUnitId: shape.businessUnitId ?? null });
    return this.run(ctx.scope, async (tx) => {
      const existing = await this.backend.orders.findByIdempotencyKey(tx, ctx.scope, key, ctx.actorId);
      if (existing) return this.replay(ctx, existing, fingerprint);
      const prepared = await this.prepare(tx, ctx, shape);
      const result = await this.insertNew(tx, ctx, prepared, key, fingerprint, null, true);
      if (result instanceof PurchaseRepositoryConflict) {
        const winner = result.kind === 'idempotency' ? await this.backend.orders.findByIdempotencyKey(tx, ctx.scope, key, ctx.actorId) : null;
        if (!winner) throw new PurchaseError('PURCHASE_CONCURRENT_UPDATE');
        return this.replay(ctx, winner, fingerprint);
      }
      return { order: toView(result), replayed: false };
    });
  }

  /**
   * Usado pela escolha da cotação (mesma transação, com a cotação já travada): grava um pedido em rascunho ligado à
   * cotação. A chave é derivada (`cotacao:<cotação>:<fornecedor>`) e o índice único (cotação, fornecedor) garante um só.
   */
  async createWithin(tx: Tx, ctx: PurchaseActorContext, input: PurchaseOrderInput, key: string, quotationId: string): Promise<PurchaseOrder> {
    this.assertAction(ctx, 'create');
    const shape = shapeOrder(input);
    const fingerprint = purchaseFingerprint({ kind: 'purchase-order-create:v1', ...shape, businessUnitId: shape.businessUnitId ?? null, quotationId });
    const prepared = await this.prepare(tx, ctx, shape, shape.supplierPartyId);
    const result = await this.insertNew(tx, ctx, prepared, requireKey(key), fingerprint, quotationId, false);
    if (result instanceof PurchaseRepositoryConflict) throw new PurchaseError('PURCHASE_CONCURRENT_UPDATE');
    return toView(result);
  }

  async update(ctx: PurchaseActorContext, id: string, patch: PurchaseOrderPatch, expectedVersion: number): Promise<PurchaseOrder> {
    if (!patch || typeof patch !== 'object' || Object.values(patch).every((value) => value === undefined)) throw new PurchaseError('PURCHASE_ORDER_PATCH_EMPTY');
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw invalid('Versão esperada: inteiro a partir de 1 (a versão que você viu).');
    this.assertAction(ctx, 'edit');
    return this.run(ctx.scope, async (tx) => {
      const before = await this.load(tx, ctx, id, true);
      this.assertAction(ctx, 'edit', before);
      if (before.version !== expectedVersion) throw new PurchaseError('PURCHASE_ORDER_CONCURRENT_UPDATE');
      if (before.status !== 'rascunho') throw new PurchaseError('PURCHASE_ORDER_NOT_EDITABLE');
      const merged: PurchaseOrderInput = {
        supplierPartyId: patch.supplierPartyId ?? before.supplierPartyId,
        locationId: patch.locationId ?? before.locationId,
        ...(patch.businessUnitId !== undefined ? { businessUnitId: patch.businessUnitId } : {}),
        expectedOn: patch.expectedOn !== undefined ? patch.expectedOn : before.expectedOn,
        paymentTerms: patch.paymentTerms ?? before.paymentTerms,
        freightCents: patch.freightCents ?? before.freightCents,
        insuranceCents: patch.insuranceCents ?? before.insuranceCents,
        otherCents: patch.otherCents ?? before.otherCents,
        discountCents: patch.discountCents ?? before.discountCents,
        notes: patch.notes !== undefined ? patch.notes : before.notes,
        lines: patch.lines ?? before.lines.map((line) => ({
          productId: line.productId, description: line.description, qtyMilli: line.qtyMilli, purchaseUnit: line.purchaseUnit,
          conversionFactor4: line.conversionFactor4, unitPriceCents: line.unitPriceCents, discountCents: line.discountCents, ipiCents: line.ipiCents,
          icmsStCents: line.icmsStCents,
        })),
      };
      const prepared = await this.prepare(tx, ctx, shapeOrder(merged), before.supplierPartyId);
      const at = this.now().toISOString();
      const after: PurchaseOrderRecord = {
        ...before,
        supplierPartyId: prepared.supplierPartyId,
        businessUnitId: prepared.businessUnitId,
        locationId: prepared.locationId,
        expectedOn: prepared.expectedOn,
        paymentTerms: prepared.paymentTerms,
        goodsCents: prepared.goodsCents,
        freightCents: prepared.freightCents,
        insuranceCents: prepared.insuranceCents,
        otherCents: prepared.otherCents,
        discountCents: prepared.discountCents,
        totalCents: prepared.totalCents,
        notes: prepared.notes,
        lines: prepared.lines.map((line) => ({ ...line, id: this.newId() })),
        version: before.version + 1,
        updatedAt: at,
        updatedBy: ctx.actorId,
      };
      if (!await this.backend.orders.replaceDraft(tx, ctx.scope, after, before.version)) throw new PurchaseError('PURCHASE_ORDER_CONCURRENT_UPDATE');
      const changed = changedFields(before, after);
      await this.event(tx, ctx, before.id, 'alterado', 'rascunho', 'rascunho', { changed, totalBeforeCents: before.totalCents,
        totalAfterCents: after.totalCents, linesBefore: before.lines.length, linesAfter: after.lines.length }, at);
      await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.order.update', resource: 'purchase_orders', recordId: before.id,
        summary: `Pedido de compra ${before.number} alterado (${changed.join(', ') || 'sem mudança de valor'})`, before: auditState(before),
        after: auditState(after) }, this.backend.auditTransaction(tx));
      return toView(after);
    });
  }

  async submit(ctx: PurchaseActorContext, id: string): Promise<PurchaseOrder & { approvalRequired: boolean; differentApproverRequired: boolean }> {
    this.assertAction(ctx, 'edit');
    return this.run(ctx.scope, async (tx) => {
      const before = await this.load(tx, ctx, id, true);
      this.assertAction(ctx, 'edit', before);
      const status = nextPurchaseOrderStatus(before.status, 'submit');
      const rule = await this.backend.rules.find(tx, ctx.scope);
      const { differentApproverRequired } = approvalDecision(rule, before, before.createdBy);
      const at = this.now().toISOString();
      const change = { status, version: before.version + 1, updatedBy: ctx.actorId, submittedAt: at, submittedBy: ctx.actorId };
      if (!await this.backend.orders.updateStatus(tx, ctx.scope, before.id, change, before.version)) throw new PurchaseError('PURCHASE_ORDER_CONCURRENT_UPDATE');
      await this.event(tx, ctx, before.id, 'enviado', before.status, status, { totalCents: before.totalCents, differentApproverRequired }, at);
      const after = toView({ ...before, ...change, updatedAt: at });
      await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.order.submit', resource: 'purchase_orders', recordId: before.id,
        summary: `Pedido de compra ${before.number} enviado para aprovação`, before: auditState(before), after: auditState(after) }, this.backend.auditTransaction(tx));
      return { ...after, approvalRequired: true, differentApproverRequired };
    });
  }

  async approve(ctx: PurchaseActorContext, id: string, input: { previewHash: string; idempotencyKey: string }): Promise<{ order: PurchaseOrder; replayed: boolean }> {
    this.assertAction(ctx, 'approve');
    const key = requireKey(input?.idempotencyKey);
    if (typeof input.previewHash !== 'string' || !HASH_PATTERN.test(input.previewHash)) throw invalid('previewHash: use o valor de 64 caracteres da prévia.');
    return this.run(ctx.scope, async (tx) => {
      const before = await this.load(tx, ctx, id, true);
      this.assertAction(ctx, 'approve', before);
      if (before.approvalIdempotencyKey !== null && before.approvalIdempotencyKey === key) {
        if (before.approvalPreviewHash !== input.previewHash) throw new PurchaseError('PURCHASE_ORDER_IDEMPOTENCY_CONFLICT');
        return { order: toView(before), replayed: true };
      }
      const status = nextPurchaseOrderStatus(before.status, 'approve');
      if (purchaseOrderPreviewHash(toView(before)) !== input.previewHash) throw new PurchaseError('PURCHASE_ORDER_PREVIEW_STALE');
      const rule = await this.backend.rules.find(tx, ctx.scope);
      const decision = approvalDecision(rule, before, ctx.actorId);
      if (!decision.allowed) throw new PurchaseError('PURCHASE_SELF_APPROVAL_FORBIDDEN', undefined, { minTotalCents: rule?.minTotalCents ?? null });
      const at = this.now().toISOString();
      const change = { status, version: before.version + 1, updatedBy: ctx.actorId, approvedAt: at, approvedBy: ctx.actorId,
        approvalIdempotencyKey: key, approvalPreviewHash: input.previewHash };
      if (!await this.backend.orders.updateStatus(tx, ctx.scope, before.id, change, before.version)) throw new PurchaseError('PURCHASE_ORDER_CONCURRENT_UPDATE');
      await this.event(tx, ctx, before.id, 'aprovado', before.status, status, { previewHash: input.previewHash, totalCents: before.totalCents,
        differentApproverRequired: decision.differentApproverRequired, ruleVersion: rule?.version ?? null }, at);
      const after = toView({ ...before, ...change, updatedAt: at });
      await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.order.approve', resource: 'purchase_orders', recordId: before.id,
        summary: `Pedido de compra ${before.number} aprovado (total ${before.totalCents} centavos)`, before: auditState(before), after: auditState(after) },
      this.backend.auditTransaction(tx));
      return { order: after, replayed: false };
    });
  }

  async reject(ctx: PurchaseActorContext, id: string, reason: string): Promise<PurchaseOrder> {
    const text = requireReason(reason);
    this.assertAction(ctx, 'approve');
    return this.changeStatus(ctx, id, 'reject', 'recusado', 'approve', text, (base) => base);
  }

  async cancel(ctx: PurchaseActorContext, id: string, reason: string): Promise<PurchaseOrder> {
    const text = requireReason(reason);
    this.assertAction(ctx, 'delete');
    return this.changeStatus(ctx, id, 'cancel', 'cancelado', 'delete', text, (base, at) => ({ ...base, cancelledAt: at, cancelledBy: ctx.actorId, cancelReason: text }));
  }

  private async changeStatus(ctx: PurchaseActorContext, id: string, action: 'reject' | 'cancel', kind: PurchaseOrderEventKind, permission: AccessAction,
    reason: string, extend: (change: { status: PurchaseOrderStatus; version: number; updatedBy: string }, at: string) => PurchaseOrderStatusChange): Promise<PurchaseOrder> {
    return this.run(ctx.scope, async (tx) => {
      const before = await this.load(tx, ctx, id, true);
      this.assertAction(ctx, permission, before);
      // Cancelar pedido já enviado ou aprovado desfaz um compromisso com o fornecedor: exige também quem aprova.
      if (action === 'cancel' && (before.status === 'aguardando_aprovacao' || before.status === 'aprovado' || before.status === 'parcialmente_recebido')) {
        this.assertAction(ctx, 'approve', before);
      }
      const status = nextPurchaseOrderStatus(before.status, action);
      const at = this.now().toISOString();
      const change = extend({ status, version: before.version + 1, updatedBy: ctx.actorId }, at);
      if (!await this.backend.orders.updateStatus(tx, ctx.scope, before.id, change, before.version)) throw new PurchaseError('PURCHASE_ORDER_CONCURRENT_UPDATE');
      await this.event(tx, ctx, before.id, kind, before.status, status, { reason }, at);
      const after = toView({ ...before, ...change, updatedAt: at });
      await ctx.audit({ scope: scopeOf(ctx.scope), action: action === 'cancel' ? 'purchases.order.cancel' : 'purchases.order.reject', resource: 'purchase_orders',
        recordId: before.id, summary: `Pedido de compra ${before.number} ${action === 'cancel' ? 'cancelado' : 'recusado'}: ${reason}`.slice(0, 500),
        before: auditState(before), after: auditState(after) }, this.backend.auditTransaction(tx));
      return after;
    });
  }

  /* ------------------------------------------- leitura ---------------------------------------- */

  async preview(ctx: PurchaseReadContext, id: string): Promise<{ order: PurchaseOrderWithCreator; createdByName: string | null; previewHash: string;
    approvalRule: ApprovalRule | null; differentApproverRequired: boolean; canApprove: boolean }> {
    this.assertAction(ctx, 'view');
    return this.run(ctx.scope, async (tx) => {
      const record = await this.load(tx, ctx, id, false);
      const rule = await this.backend.rules.find(tx, ctx.scope);
      const decision = approvalDecision(rule, record, ctx.actorId);
      const order = toView(record);
      const canApprove = record.status === 'aguardando_aprovacao' && decision.allowed
        && decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action: 'approve', record: { ownerId: record.createdBy } }).allowed;
      // FIX-O7 (P-d): o nome de quem criou vai para o diálogo de aprovar, FORA do previewHash (o hash é do pedido que se aprova).
      // Vai no pedido (`order.createdByName`) e no topo da prévia (`createdByName`), as duas leituras do contrato do FIX-O7.
      const previewHash = purchaseOrderPreviewHash(order);
      const withName = await this.withCreatorName(tx, ctx, order);
      return { order: withName, createdByName: withName.createdByName, previewHash, approvalRule: rule, differentApproverRequired: decision.differentApproverRequired, canApprove };
    });
  }

  async get(ctx: PurchaseReadContext, id: string): Promise<PurchaseOrderWithCreator> {
    this.assertAction(ctx, 'view');
    return this.run(ctx.scope, async (tx) => this.withCreatorName(tx, ctx, toView(await this.load(tx, ctx, id, false))));
  }

  /** FIX-O7 (P-d): só o nome de quem criou (sem e-mail, telefone nem documento); membro desconhecido → null. */
  private async withCreatorName(tx: Tx, ctx: PurchaseReadContext, order: PurchaseOrder): Promise<PurchaseOrderWithCreator> {
    const names = await this.backend.references.memberNames(tx, ctx.scope, [order.createdBy]);
    return { ...order, createdByName: names.get(order.createdBy) ?? null };
  }

  async list(ctx: PurchaseReadContext, query: PurchaseOrderListQueryInput = {}): Promise<{ items: PurchaseOrder[]; total: number;
    counters: Record<PurchaseOrderStatus, number>; partial: boolean }> {
    this.assertAction(ctx, 'view');
    const ownOnly = purchaseViewIsOwnOnly(ctx);
    const limit = Number.isSafeInteger(query.limit) ? Math.min(Math.max(query.limit!, 1), 100) : DEFAULT_LIMIT;
    const offset = Number.isSafeInteger(query.offset) ? Math.max(query.offset!, 0) : 0;
    const result = await this.run(ctx.scope, (tx) => this.backend.orders.list(tx, ctx.scope, {
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.supplierPartyId !== undefined ? { supplierPartyId: query.supplierPartyId.toLowerCase() } : {}),
      ...(ownOnly ? { createdBy: ctx.actorId } : {}),
      visibleBusinessUnitIds: ctx.access.isOwner === true ? 'all' : [...ctx.businessUnitIds],
      limit,
      offset,
    }));
    return { items: result.items.map(toView), total: result.total, counters: result.counters, partial: ownOnly };
  }

  async timeline(ctx: PurchaseReadContext, id: string): Promise<PurchaseOrderEvent[]> {
    this.assertAction(ctx, 'view');
    return this.run(ctx.scope, async (tx) => {
      const record = await this.load(tx, ctx, id, false);
      return this.backend.orders.listEvents(tx, ctx.scope, record.id);
    });
  }
}

function requireKey(value: unknown, max = 128): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (key.length < 16 || key.length > max) throw invalid(`Chave de envio (idempotencyKey): de 16 a ${max} caracteres.`);
  return key;
}

function requireReason(value: unknown): string {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (reason === '' || reason.length > 500) throw invalid('Motivo: informe um texto de 1 a 500 caracteres.');
  return reason;
}

const HEADER_FIELDS = ['supplierPartyId', 'businessUnitId', 'locationId', 'expectedOn', 'freightCents', 'insuranceCents', 'otherCents', 'discountCents', 'notes'] as const;

/** Resumo da mudança para a linha do tempo: campos do cabeçalho alterados, condição e itens. */
function changedFields(before: PurchaseOrder, after: PurchaseOrder): string[] {
  const changed: string[] = HEADER_FIELDS.filter((field) => before[field] !== after[field]);
  if (purchaseFingerprint(before.paymentTerms) !== purchaseFingerprint(after.paymentTerms)) changed.push('paymentTerms');
  const linesOf = (order: PurchaseOrder) => order.lines.map(({ id: _id, receivedQtyMilli: _received, ...line }) => line);
  if (purchaseFingerprint(linesOf(before)) !== purchaseFingerprint(linesOf(after))) changed.push('lines');
  return changed;
}
