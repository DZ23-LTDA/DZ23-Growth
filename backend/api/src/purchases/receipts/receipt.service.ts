import { randomUUID } from 'node:crypto';

import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { canViewInventoryCost } from '../../inventory/ledger/index.js';
import { businessDateOf, instantWithOffset, isBusinessTimeZone } from '../../../../shared/src/business-date.js';
import { averageUnitCostDisplay } from '../../../../shared/src/inventory-math.js';
import { allocateProportionally } from '../../../../shared/src/money.js';
import { MAX_QTY_MILLI } from '../../../../shared/src/quantity.js';
import { purchaseViewIsOwnOnly } from '../purchase-access.js';
import { purchaseFingerprint } from '../purchase-fingerprint.js';
import { timeOrderedUuid } from '../purchase-ids.js';
import { PurchaseError, isConcurrencyFailure } from '../purchases.errors.js';
import { PurchaseRepositoryConflict } from '../orders/order.types.js';
import { nextPurchaseOrderStatus } from '../orders/order-state.js';
import { isNoteEnteredByXmlDbError, isOpenNotePayableDbError } from '../payables/open-manual-receipts.js';
import { hideBlindFields, purchaseBlindScope } from '../purchase-blind-count.js';
import {
  assertReceiptTotals, checkOrderReceiving, computeDivergences, estimateStockEffects, receiptPreviewHash, shapeStockEffects,
} from './receipt-math.js';
import { NO_NCMS, computeWithCredits, invoiceTaxCreditCents, receiptCreditNotice, receiptCreditRules, receiptCreditsCurrent, receiptLineBilledCents } from './receipt-credits.js';
import { PurchaseReceiptError } from './receipt.errors.js';
import { partyReach } from '../../parties/party-reach.js';

import type { NoteAmountDue } from '../../../../shared/src/acquisition-reform.js';
import type { AccessAction } from '../../access-control/access.types.js';
import type { StockMovementRequest } from '../../inventory/ledger/index.js';
import type { PurchaseOrderRecord } from '../orders/order.types.js';
import type { PurchaseActorContext, PurchaseOrderStatus, PurchaseReadContext, PurchaseScope } from '../purchases.types.js';
import type { ReceiptBackend } from './receipt.backend.js';
import type { ReceiptCreditRules } from './receipt-credits.js';
import type {
  ConfirmedMovement, ConfirmedMovementView, ConfirmedReceipt, Divergence, PurchaseReceiptStatus, Receipt, ReceiptAcquisitionCredit, ReceiptChargedAmount, ReceiptConfirmInput, ReceiptConfirmResult, ReceiptHeaderCosts, ReceiptLine, ReceiptLineInput,
  ReceiptEnteredNote, ReceiptEnteredNoteView, ReceiptInvoiceInput, ReceiptOpenNotePayable, ReceiptPayablePort, ReceiptPreview, ReceiptRecord, ReceiptStartInput, XmlReceiptDraft,
} from './receipt.types.js';
import { REFORM_CHARGE_SINCE, reformCharges } from '../../fiscal/tax-rules/index.js';

/**
 * F5-C2: serviço do recebimento de compra (parcial ou total), da conferência e da entrada no estoque com custo.
 *
 * Ações (significado da A1 em `purchases`): ver = `view`; iniciar = `create`; conferir (salvar itens) e confirmar = `edit`;
 * aceitar divergência = `approve` (no confirm); cancelar rascunho/em conferência = `delete`.
 *
 * `confirm` — uma transação, travas na ordem T1–T7 da ADR-0007 §2.9:
 *   T0 (FIX-O12C, só com a guarda do caminho inverso ligada) as notas recebidas candidatas do fornecedor `FOR UPDATE` (ordem de
 *      id), lidas a partir do recebimento SEM trava — nota antes de recebimento, a mesma ordem do vínculo, da F4 e do XML
 *      (FIX-O13A: no recebimento manual em conferência, TODAS as notas do fornecedor na janela, com ou sem entrada, antes —
 *      a nota que já entrou por XML recusa o confirm com 409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED);
 *   T1 `purchase_receipts FOR UPDATE` (o portão): reconfere versão/`previewHash`, aceite e divergências;
 *   T2–T5 UMA chamada a `StockLedgerPort.post` com um `purchase_receipt` por linha (lote novo por `newLot`, valor = custo de
 *      aquisição rateado, `effectKey = purchase-receipt:<recebimento>:<linha>`);
 *   T6 pedido de compra (cabeçalho e depois as linhas, por id): confere de novo que nada passa do pedido sem aceite (outra
 *      entrada pode ter chegado depois da conferência → 409 PURCHASE_RECEIPT_ORDER_CHANGED), soma `received_qty` e muda a
 *      situação (aprovado → parcialmente_recebido → recebido);
 *   T7 inserções: movimento de cada linha e aceites no recebimento, cabeçalho confirmado, evento `recebimento` do pedido,
 *      trilha e, por último, a porta de conta a pagar (C4; sem porta, nenhum título).
 * "Preparar fora": quantidade convertida e custo rateado são calculados e gravados na conferência (`setLines`); o confirm só
 * relê e confere. Nenhuma segunda conexão: o razão recebe a mesma `tx`.
 * Alcance: recebimento ou pedido de outra empresa, de unidade fora do alcance ou de outro dono com "só os seus" → 404 igual
 * ao inexistente, ANTES de qualquer erro de estado.
 */
const MAX_LINES = 500;
const MAX_FACTOR4 = 9_999_999_999;
const MAX_CENTS = 99_999_999_999_999;
const UNIT_PATTERN = /^[A-Z0-9]{1,6}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const LOT_PATTERN = /^[\p{L}\p{N}._/-]{1,60}$/u;
const DEFAULT_LIMIT = 50;
const ZERO_HEADER: ReceiptHeaderCosts = Object.freeze({ freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 });
/** FIX-O14A: a posição da empresa depois da entrada (o que deixaria achar o saldo em contagem cega). */
const BLIND_COMPANY_FIELDS = ['companyQtyMilli', 'companyValueCents', 'averageUnitCost'] as const;

const invalid = (message: string, details?: Record<string, unknown>) => new PurchaseReceiptError('PURCHASE_RECEIPT_INVALID', message, details);
const scopeOf = (scope: PurchaseScope): PurchaseScope => ({ tenantId: scope.tenantId, companyId: scope.companyId });

/**
 * FIX-F6-FINAL (FUSO-3, ponto 4): a emissão da nota com a hora do estabelecimento dela. É o mesmo instante; quem não vê a configuração
 * fiscal lê o dia certo no próprio texto e não fica sabendo o fuso cadastrado.
 */
function issuedAtThere(note: { issuedAt: string | null; timeZone?: string | null }): string | null {
  return note.issuedAt !== null && isBusinessTimeZone(note.timeZone) ? instantWithOffset(new Date(note.issuedAt), note.timeZone) : note.issuedAt;
}

function uuidOf(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw invalid(`${field}: identificador inválido.`);
  return value.toLowerCase();
}

function requireKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (key.length < 16 || key.length > 128) throw invalid('Chave de envio (idempotencyKey): de 16 a 128 caracteres.');
  return key;
}

function isValidDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function cents(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_CENTS) {
    throw invalid(`${field}: informe um valor em centavos inteiro, de 0 a ${MAX_CENTS}.`);
  }
  return value;
}

function chargedCentsOf(value: unknown): number {
  const amount = cents(value, 'Valor cobrado');
  if (amount === 0) throw invalid('Valor cobrado: informe um valor maior que zero, ou deixe sem informar.');
  return amount;
}

function shapeHeader(header: ReceiptHeaderCosts | undefined, fallback: ReceiptHeaderCosts): ReceiptHeaderCosts {
  if (header === undefined) return { ...fallback };
  if (!header || typeof header !== 'object') throw invalid('Despesas do cabeçalho inválidas.');
  return {
    freightCents: cents(header.freightCents, 'Frete'),
    insuranceCents: cents(header.insuranceCents, 'Seguro'),
    otherCents: cents(header.otherCents, 'Outras despesas'),
    discountCents: cents(header.discountCents, 'Desconto do recebimento'),
  };
}

type ShapedLine = Omit<ReceiptLineInput, 'lot'> & { lot: ReceiptLine['lot'] };

function shapeLine(line: ReceiptLineInput, index: number): ShapedLine {
  const label = `Item ${index + 1}`;
  if (!line || typeof line !== 'object') throw invalid(`${label}: item inválido.`);
  if (!Number.isSafeInteger(line.qtyMilli) || line.qtyMilli <= 0 || line.qtyMilli > MAX_QTY_MILLI) {
    throw invalid(`${label}: a quantidade precisa ser maior que zero (em milésimos: 1,5 = 1500).`);
  }
  const unit = typeof line.purchaseUnit === 'string' ? line.purchaseUnit.trim().toUpperCase() : '';
  if (!UNIT_PATTERN.test(unit)) throw invalid(`${label}: unidade de compra com até 6 letras ou números (ex.: CX, UN).`);
  if (!Number.isSafeInteger(line.conversionFactor4) || line.conversionFactor4 <= 0 || line.conversionFactor4 > MAX_FACTOR4) {
    throw invalid(`${label}: o fator de conversão precisa ser maior que zero (×10⁴: "CX com 12" = 120000; 1 para 1 = 10000).`);
  }
  let lot: ReceiptLine['lot'] = null;
  if (line.lot !== undefined && line.lot !== null) {
    const code = typeof line.lot.code === 'string' ? line.lot.code.trim() : '';
    if (!LOT_PATTERN.test(code)) throw invalid(`${label}: código do lote com 1 a 60 letras, números, ponto, traço ou barra.`);
    for (const [field, value] of [['validade', line.lot.expiresOn], ['fabricação', line.lot.manufacturedOn]] as const) {
      if (value !== undefined && (typeof value !== 'string' || !isValidDate(value))) throw invalid(`${label}: data de ${field} do lote no formato AAAA-MM-DD.`);
    }
    lot = { code, ...(line.lot.expiresOn ? { expiresOn: line.lot.expiresOn } : {}), ...(line.lot.manufacturedOn ? { manufacturedOn: line.lot.manufacturedOn } : {}) };
  }
  return {
    orderLineId: line.orderLineId === null || line.orderLineId === undefined ? null : uuidOf(line.orderLineId, `${label}: linha do pedido`),
    productId: uuidOf(line.productId, `${label}: produto`),
    qtyMilli: line.qtyMilli,
    purchaseUnit: unit,
    conversionFactor4: line.conversionFactor4,
    unitPriceCents: cents(line.unitPriceCents, `${label}: preço unitário`),
    discountCents: cents(line.discountCents, `${label}: desconto`),
    ipiCents: cents(line.ipiCents, `${label}: IPI`),
    icmsStCents: cents(line.icmsStCents, `${label}: ICMS-ST`),
    lot,
    ...(line.invoiceTax === undefined ? {} : { invoiceTax: shapeInvoiceTax(line.invoiceTax, label) }),
  };
}

function shapeInvoiceTax(tax: NonNullable<ReceiptLineInput['invoiceTax']>, label: string): NonNullable<ReceiptLineInput['invoiceTax']> {
  if (!tax || typeof tax !== 'object' || typeof tax.pisCofinsTaxed !== 'boolean') throw invalid(`${label}: diga se o item tem PIS e Cofins comuns na nota.`);
  if (typeof tax.ownUse !== 'boolean') throw invalid(`${label}: diga se a compra é para revender ou produzir, ou para uso da empresa.`);
  return { icmsCents: cents(tax.icmsCents, `${label}: ICMS da nota`), pisCofinsTaxed: tax.pisCofinsTaxed, ownUse: tax.ownUse };
}

const INVOICE_SUPPLIERS: ReadonlySet<string> = new Set(['normal', 'simples', 'mei']);

/** Os dados da nota de papel: ou a nota inteira (data, tipo do fornecedor e o imposto de cada item) ou nada. */
function shapeInvoice(invoice: ReceiptInvoiceInput | undefined, lines: readonly ShapedLine[], today: string): ReceiptInvoiceInput | null {
  if (invoice === undefined) {
    if (lines.some((line) => line.invoiceTax)) throw invalid('Para calcular o crédito, informe a data da nota e o tipo do fornecedor.');
    return null;
  }
  if (!invoice || typeof invoice.issuedOn !== 'string' || !isValidDate(invoice.issuedOn)) throw invalid('Data da nota: use o formato AAAA-MM-DD.');
  if (invoice.issuedOn > today) throw invalid('Data da nota: ela está no futuro. Confira o campo "Data da emissão" da nota.');
  if (!INVOICE_SUPPLIERS.has(invoice.supplierRegime)) throw invalid('Tipo do fornecedor: regime normal, Simples Nacional ou MEI.');
  const missing = lines.findIndex((line) => !line.invoiceTax);
  if (missing >= 0) throw invalid(`Item ${missing + 1}: informe o ICMS da nota (zero, se não houver).`);
  return { issuedOn: invoice.issuedOn, supplierRegime: invoice.supplierRegime };
}

function toView(record: ReceiptRecord): Receipt {
  const { idempotencyKey: _key, requestFingerprint: _fingerprint, confirmIdempotencyKey: _confirmKey, confirmFingerprint: _confirmFingerprint, ...receipt } = record;
  return receipt;
}

function auditState(receipt: Receipt): Record<string, unknown> {
  return { status: receipt.status, version: receipt.version, purchaseOrderId: receipt.purchaseOrderId, locationId: receipt.locationId, lines: receipt.lines.length,
    goodsCents: receipt.goodsCents, totalCostCents: receipt.totalCostCents, divergences: receipt.divergences.length };
}

const RECEIVABLE: ReadonlySet<PurchaseOrderStatus> = new Set(['aprovado', 'parcialmente_recebido']);

export type ReceiptListQueryInput = { status?: PurchaseReceiptStatus; purchaseOrderId?: string; withoutNote?: boolean; limit?: number; offset?: number };
/** FIX-F6-RISCO b: o recebimento da lista "sem nota" diz se o valor cobrado foi informado. */
export type ReceiptListItem = Receipt & { chargedAmount?: ReceiptChargedAmount };

/** FIX-F6-RISCO b: a parte de cada linha no valor cobrado, pelo peso do custo (a soma é o valor cobrado, ao centavo); sem imposto nem crédito. */
type Charged = { cents: number; issuedOn: string; fromNote: boolean };
const NO_TAX = Object.freeze({ treatment: 'soma_ao_custo', cbsCents: 0, ibsCents: 0, monoCbsCents: 0, monoIbsCents: 0, selectiveCents: 0, addedToCostCents: 0,
  cbsCreditCents: 0, ibsCreditCents: 0, creditStatus: 'sem_credito', amountDueSource: 'informado' } as const);
const CHARGED_WARNING = 'A CBS e o IBS já são cobrados por fora do preço. Informe o valor cobrado pelo fornecedor (boleto ou fatura). Sem ele, a conta sai pelo custo digitado, e ligar a nota depois não muda a conta.';

/** Recebimento feito à mão, sem nota e com valor: o único em que o valor cobrado pode faltar. */
const mayLackCharged = (record: Pick<Receipt, 'source' | 'receivedFiscalDocumentId' | 'totalCostCents'>) =>
  record.source === 'manual' && record.receivedFiscalDocumentId === null && record.totalCostCents > 0;

function informedShares(record: Pick<Receipt, 'lines'>): number | null {
  const shares = record.lines.flatMap((line) => (line.reform?.amountDueSource === 'informado' ? [line.reform.payableCents] : []));
  return shares.length === 0 ? null : shares.reduce((sum, value) => sum + value, 0);
}

export class PurchaseReceiptService<Tx = unknown> {
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly payable: ReceiptPayablePort<Tx> | undefined;

  constructor(private readonly deps: { backend: ReceiptBackend<Tx>; now?: () => Date; newId?: () => string; payable?: ReceiptPayablePort<Tx> }) {
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
    this.payable = deps.payable;
  }

  get backend(): ReceiptBackend<Tx> {
    return this.deps.backend;
  }

  /* ------------------------------------------- acesso ----------------------------------------- */

  private unitAllowed(ctx: PurchaseReadContext, unitId: string | null): boolean {
    return unitId === null || ctx.access.isOwner === true || ctx.businessUnitIds.includes(unitId);
  }

  /** O pedido é visível? (mesma regra da C1: unidade e "só os seus" pelo criador do pedido) */
  private orderVisible(ctx: PurchaseReadContext, order: Pick<PurchaseOrderRecord, 'businessUnitId' | 'createdBy'>): boolean {
    if (!this.unitAllowed(ctx, order.businessUnitId)) return false;
    return decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action: 'view', record: { ownerId: order.createdBy } }).allowed;
  }

  private visible(ctx: PurchaseReadContext, receipt: Pick<Receipt, 'businessUnitId' | 'createdBy'>): boolean {
    if (!this.unitAllowed(ctx, receipt.businessUnitId)) return false;
    return decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action: 'view', record: { ownerId: receipt.createdBy } }).allowed;
  }

  private assertAction(ctx: PurchaseReadContext, action: AccessAction, receipt?: Pick<Receipt, 'createdBy'>): void {
    const decision = decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action, ...(receipt ? { record: { ownerId: receipt.createdBy } } : {}) });
    if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'purchases', action }));
  }

  private canAccept(ctx: PurchaseReadContext, receipt: Pick<Receipt, 'createdBy'>): boolean {
    return decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action: 'approve', record: { ownerId: receipt.createdBy } }).allowed;
  }

  private async load(tx: Tx, ctx: PurchaseReadContext, id: string, lock: boolean): Promise<ReceiptRecord> {
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_NOT_FOUND');
    const record = await this.backend.receipts.find(tx, ctx.scope, id.toLowerCase(), { lock });
    if (!record || !this.visible(ctx, record)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_NOT_FOUND');
    return record;
  }

  /** Pedido citado pelo recebimento: fora do alcance → 404 PURCHASE_ORDER_NOT_FOUND (igual ao inexistente), antes do estado. */
  private async loadOrder(tx: Tx, ctx: PurchaseReadContext, id: string): Promise<PurchaseOrderRecord> {
    const order = await this.backend.purchases.orders.find(tx, ctx.scope, id);
    if (!order || !this.orderVisible(ctx, order)) throw new PurchaseError('PURCHASE_ORDER_NOT_FOUND');
    return order;
  }

  /**
   * FIX-O14A (R3-B-05, R3-B-01): as notas que entraram por XML como a pessoa pode ver — a nota (chave de acesso, emissão) sempre;
   * o recebimento de origem xml e o pedido da entrada SÓ quando ela os alcança (mesma regra do `get` e do pedido: unidade e "só os
   * seus"); os demais vêm sem esses campos e são contados em `hidden` (como `manualReceiptsInReview` da prévia do XML).
   */
  private async enteredNotesView(tx: Tx, ctx: PurchaseReadContext, notes: readonly ReceiptEnteredNote[]): Promise<{ notes: ReceiptEnteredNoteView[]; hidden: number }> {
    const receiptIds = notes.flatMap((note) => (note.receiptId ? [note.receiptId] : []));
    const reachable = receiptIds.length > 0 ? await this.visibleByIds(tx, ctx, receiptIds) : new Set<string>();
    const orders = new Map<string, boolean>();
    for (const orderId of [...new Set(notes.flatMap((note) => (note.purchaseOrderId ? [note.purchaseOrderId] : [])))].sort()) {
      const order = await this.backend.purchases.orders.find(tx, ctx.scope, orderId);
      orders.set(orderId, order !== null && order !== undefined && this.orderVisible(ctx, order));
    }
    const costVisible = canViewInventoryCost(ctx.access);
    let hidden = 0;
    const shown = notes.map((note): ReceiptEnteredNoteView => {
      const receiptVisible = note.receiptId !== null && reachable.has(note.receiptId);
      const orderVisible = note.purchaseOrderId !== null && orders.get(note.purchaseOrderId) === true;
      if ((note.receiptId !== null && !receiptVisible) || (note.purchaseOrderId !== null && !orderVisible)) hidden += 1;
      return {
        id: note.id, accessKey: note.accessKey, issuedAt: issuedAtThere(note), enteredBy: 'entrada_xml',
        // null continua null (não há o que esconder); o id fora do alcance some (e conta em `hidden`).
        ...(note.receiptId === null || receiptVisible ? { receiptId: note.receiptId } : {}),
        ...(note.purchaseOrderId === null || orderVisible ? { purchaseOrderId: note.purchaseOrderId } : {}),
        ...(costVisible && note.totalCents !== null ? { totalCents: note.totalCents } : {}),
      };
    });
    return { notes: shown, hidden };
  }

  private async run<T>(scope: PurchaseScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      if (isConcurrencyFailure(error)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');
      // FIX-O11A: a recusa do gatilho do banco (20261213001600) — corrida que escapou da conferência do app.
      if (isOpenNotePayableDbError(error)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE');
      // FIX-O13A: a recusa do gatilho do banco (20261213001900) — nota do fornecedor que já entrou por XML.
      if (isNoteEnteredByXmlDbError(error)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED');
      throw error;
    }
  }

  /* ------------------------------------------- escrita ---------------------------------------- */

  async start(ctx: PurchaseActorContext, input: ReceiptStartInput, idempotencyKey: string): Promise<{ receipt: Receipt; replayed: boolean }> {
    this.assertAction(ctx, 'create');
    const key = requireKey(idempotencyKey);
    if (!input || typeof input !== 'object') throw invalid('Corpo do recebimento inválido.');
    const shape = {
      purchaseOrderId: input.purchaseOrderId === null || input.purchaseOrderId === undefined ? null : uuidOf(input.purchaseOrderId, 'Pedido de compra'),
      supplierPartyId: uuidOf(input.supplierPartyId, 'Fornecedor'),
      locationId: uuidOf(input.locationId, 'Depósito'),
    };
    const fingerprint = purchaseFingerprint({ kind: 'purchase-receipt-start:v1', ...shape });
    return this.run(ctx.scope, async (tx) => {
      const existing = await this.backend.receipts.findByIdempotencyKey(tx, ctx.scope, key, ctx.actorId);
      if (existing) return this.replayStart(ctx, existing, fingerprint);
      let header: ReceiptHeaderCosts = { ...ZERO_HEADER };
      if (shape.purchaseOrderId !== null) {
        const order = await this.loadOrder(tx, ctx, shape.purchaseOrderId);
        if (!RECEIVABLE.has(order.status)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE', undefined, { status: order.status });
        if (order.supplierPartyId !== shape.supplierPartyId) throw new PurchaseReceiptError('PURCHASE_RECEIPT_SUPPLIER_MISMATCH');
        const taken = await this.backend.receipts.confirmedHeaderTotals(tx, ctx.scope, order.id);
        header = {
          freightCents: Math.max(0, order.freightCents - taken.freightCents),
          insuranceCents: Math.max(0, order.insuranceCents - taken.insuranceCents),
          otherCents: Math.max(0, order.otherCents - taken.otherCents),
          discountCents: Math.max(0, order.discountCents - taken.discountCents),
        };
      }
      const supplier = (await this.backend.purchases.references.suppliers(tx, ctx.scope, [shape.supplierPartyId])).get(shape.supplierPartyId);
      // Com pedido, o fornecedor já foi escolhido nele; sem pedido, segue o alcance de quem recebe.
      if (!supplier || !supplier.isSupplier || !supplier.active
        || (shape.purchaseOrderId === null && !partyReach(ctx.actorId, ctx.access, ctx.scope)(supplier))) throw new PurchaseReceiptError('PURCHASE_RECEIPT_SUPPLIER_INVALID');
      const location = await this.backend.purchases.references.location(tx, ctx.scope, shape.locationId);
      if (!location || !location.active || !this.unitAllowed(ctx, location.businessUnitId)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_LOCATION_INVALID');
      const at = this.now().toISOString();
      const record: ReceiptRecord = {
        id: this.newId(), purchaseOrderId: shape.purchaseOrderId, supplierPartyId: shape.supplierPartyId, locationId: shape.locationId, businessUnitId: location.businessUnitId,
        status: 'rascunho', source: 'manual', header, goodsCents: 0, totalCostCents: 0, lines: [], divergences: [], receivedFiscalDocumentId: null, payableDocumentId: null,
        version: 1, createdBy: ctx.actorId, createdAt: at, updatedAt: at, updatedBy: ctx.actorId, confirmedAt: null, confirmedBy: null, cancelledAt: null, cancelledBy: null,
        cancelReason: null, idempotencyKey: key, requestFingerprint: fingerprint, confirmIdempotencyKey: null, confirmFingerprint: null,
      };
      try {
        await this.backend.purchases.savepoint(tx, (inner) => this.backend.receipts.insert(inner, ctx.scope, record));
      } catch (error) {
        if (!(error instanceof PurchaseRepositoryConflict)) throw error;
        const winner = await this.backend.receipts.findByIdempotencyKey(tx, ctx.scope, key, ctx.actorId);
        if (!winner) throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');
        return this.replayStart(ctx, winner, fingerprint);
      }
      await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.receipt.create', resource: 'purchase_receipts', recordId: record.id,
        summary: `Recebimento de compra iniciado${shape.purchaseOrderId ? ' a partir do pedido' : ' sem pedido'}`, after: auditState(record) }, this.backend.purchases.auditTransaction(tx));
      return { receipt: toView(record), replayed: false };
    });
  }

  private replayStart(ctx: PurchaseReadContext, existing: ReceiptRecord, fingerprint: string): { receipt: Receipt; replayed: true } {
    if (!this.visible(ctx, existing)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_NOT_FOUND');
    if (existing.requestFingerprint !== fingerprint) throw new PurchaseReceiptError('PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT');
    return { receipt: toView(existing), replayed: true };
  }

  /** Conferência: grava itens (quantidade convertida e custo rateado), as despesas do cabeçalho e as divergências. */
  async setLines(ctx: PurchaseActorContext, id: string, lines: ReceiptLineInput[], expectedVersion: number, header?: ReceiptHeaderCosts, invoiceInput?: ReceiptInvoiceInput): Promise<Receipt> {
    this.assertAction(ctx, 'edit');
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw invalid('Versão esperada: inteiro a partir de 1 (a versão que você viu).');
    if (!Array.isArray(lines) || lines.length === 0 || lines.length > MAX_LINES) throw invalid(`Informe de 1 a ${MAX_LINES} itens recebidos.`);
    const shaped = lines.map(shapeLine);
    return this.run(ctx.scope, async (tx) => {
      const before = await this.load(tx, ctx, id, true);
      this.assertAction(ctx, 'edit', before);
      if (before.version !== expectedVersion) throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');
      if (before.status !== 'rascunho' && before.status !== 'em_conferencia') throw new PurchaseReceiptError('PURCHASE_RECEIPT_STATUS_INVALID', undefined, { status: before.status });
      const order = before.purchaseOrderId ? await this.loadOrder(tx, ctx, before.purchaseOrderId) : null;
      if (order && !RECEIVABLE.has(order.status)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE', undefined, { status: order.status });
      const productIds = [...new Set(shaped.map((line) => line.productId))].sort();
      const products = await this.backend.purchases.references.products(tx, ctx.scope, productIds);
      for (const productId of productIds) {
        const product = products.get(productId);
        if (!product || product.type !== 'produto' || !product.active) throw new PurchaseReceiptError('PURCHASE_RECEIPT_PRODUCT_INVALID', undefined, { productId });
      }
      const rules = await this.backend.catalog.lotRules(tx, ctx.scope, productIds);
      shaped.forEach((line, index) => {
        const rule = rules.get(line.productId) ?? { tracksLots: false, tracksExpiry: false };
        if (rule.tracksLots && !line.lot) throw new PurchaseReceiptError('PURCHASE_RECEIPT_LOT_REQUIRED', undefined, { productId: line.productId, line: index + 1 });
        if (!rule.tracksLots && line.lot) throw new PurchaseReceiptError('PURCHASE_RECEIPT_LOT_NOT_TRACKED', undefined, { productId: line.productId, line: index + 1 });
        if (rule.tracksExpiry && line.lot && !line.lot.expiresOn) throw new PurchaseReceiptError('PURCHASE_RECEIPT_LOT_EXPIRY_REQUIRED', undefined, { productId: line.productId, line: index + 1 });
        if (line.orderLineId === null) return;
        const orderLine = order?.lines.find((candidate) => candidate.id === line.orderLineId);
        if (!orderLine || orderLine.productId !== line.productId || orderLine.purchaseUnit !== line.purchaseUnit || orderLine.conversionFactor4 !== line.conversionFactor4) {
          throw new PurchaseReceiptError('PURCHASE_RECEIPT_LINE_INVALID', undefined, { line: index + 1 });
        }
      });
      const costs = shapeHeader(header, before.header);
      const withIds = shaped.map((line) => ({ ...line, id: this.newId() }));
      const invoice = shapeInvoice(invoiceInput, shaped, businessDateOf(this.now(), await this.timeZone(tx, ctx.scope)));
      const creditRules = invoice ? (await this.creditRulesOn(tx, ctx.scope, invoice.issuedOn)).rules : null;
      const { taxes, computed } = computeWithCredits(withIds, costs, invoice, creditRules, creditRules ? await this.backend.catalog.ncms(tx, ctx.scope, productIds) : NO_NCMS);
      const receiptLines: ReceiptLine[] = withIds.map((line, index) => ({
        id: line.id, lineNo: index + 1, orderLineId: line.orderLineId, productId: line.productId, qtyMilli: line.qtyMilli, purchaseUnit: line.purchaseUnit,
        conversionFactor4: line.conversionFactor4, stockQtyMilli: computed[index]!.stockQtyMilli, unitPriceCents: line.unitPriceCents, discountCents: line.discountCents,
        ipiCents: line.ipiCents, icmsStCents: line.icmsStCents, productCents: computed[index]!.productCents, costCents: computed[index]!.costCents, lot: line.lot,
        stockMovementId: null, lotId: null, ...(taxes ? { invoiceTax: taxes[index]! } : {}),
      }));
      const divergences = computeDivergences(before.id, receiptLines, order ? order.lines.map((line) => ({
        id: line.id, productId: line.productId, qtyMilli: line.qtyMilli, receivedQtyMilli: line.receivedQtyMilli, unitPriceCents: line.unitPriceCents,
      })) : null);
      const at = this.now().toISOString();
      const after: ReceiptRecord = {
        ...before, status: 'em_conferencia', header: costs, lines: receiptLines, divergences, version: before.version + 1, updatedAt: at, updatedBy: ctx.actorId,
        goodsCents: receiptLines.reduce((sum, line) => sum + line.productCents, 0), totalCostCents: receiptLines.reduce((sum, line) => sum + line.costCents, 0),
      };
      if (!await this.backend.receipts.replaceLines(tx, ctx.scope, after, before.version)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');
      await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.receipt.lines', resource: 'purchase_receipts', recordId: before.id,
        summary: `Conferência do recebimento registrada: ${receiptLines.length} item(ns), custo ${after.totalCostCents} centavos, ${divergences.length} divergência(s)`,
        before: auditState(before), after: { ...auditState(after), divergenceKinds: divergences.map((item) => item.kind) } }, this.backend.purchases.auditTransaction(tx));
      return toView(after);
    });
  }

  async confirm(ctx: PurchaseActorContext, id: string, input: ReceiptConfirmInput): Promise<ReceiptConfirmResult> {
    this.assertAction(ctx, 'edit');
    // Formato conferido ANTES da transação (nenhuma conexão para um corpo inválido); `confirmWithin` confere de novo.
    requireKey(input?.idempotencyKey);
    if (typeof input.previewHash !== 'string' || !HASH_PATTERN.test(input.previewHash)) throw invalid('previewHash: use o valor de 64 caracteres da prévia.');
    if (!Array.isArray(input.acceptedDivergenceIds) || input.acceptedDivergenceIds.length > MAX_LINES * 4) throw invalid('acceptedDivergenceIds: lista de ids das divergências aceitas.');
    if (input.chargedCents !== undefined) chargedCentsOf(input.chargedCents);
    return this.run(ctx.scope, (tx) => this.confirmWithin(tx, ctx, id, input));
  }

  /**
   * O confirm na transação de quem chama (FIX-O11A: o vínculo "confirmar e ligar à nota" da C4 usa este caminho com a nota já
   * travada). `linkNote`: a nota a que o recebimento vai ser ligado NA MESMA transação — com conta (a da F4), o recebimento usa a
   * conta da nota (nenhuma conta nova) e o caminho inverso não recusa; sem conta, a conta nasce como no confirm normal e só as
   * OUTRAS notas com conta seguram.
   *
   * FIX-O12C (T-O11-02) — ordem das travas: NOTAS antes do RECEBIMENTO, a mesma do vínculo (nota → recebimento), da F4 e da
   * entrada por XML. Quando a guarda do caminho inverso pode rodar (porta com `openNotePayables`, conta nova possível), o
   * recebimento é lido SEM trava, as notas candidatas do fornecedor são travadas (`FOR UPDATE`, ordem de id) e só então o
   * recebimento é travado (T1) e reconferido: situação, fornecedor e total. Antes era recebimento → notas, e o confirm de R em
   * corrida com o vínculo R × N (nota → recebimento) dava impasse (40P01 → 409 CONCURRENT_UPDATE).
   */
  async confirmWithin(tx: Tx, ctx: PurchaseActorContext, id: string, input: ReceiptConfirmInput,
    options: { linkNote?: { id: string; payableDocumentId: string | null; due?: { cents: number; issuedOn: string | null } } } = {}): Promise<ReceiptConfirmResult> {
    this.assertAction(ctx, 'edit');
    const key = requireKey(input?.idempotencyKey);
    if (typeof input.previewHash !== 'string' || !HASH_PATTERN.test(input.previewHash)) throw invalid('previewHash: use o valor de 64 caracteres da prévia.');
    if (!Array.isArray(input.acceptedDivergenceIds) || input.acceptedDivergenceIds.length > MAX_LINES * 4) throw invalid('acceptedDivergenceIds: lista de ids das divergências aceitas.');
    const accepted = [...new Set(input.acceptedDivergenceIds.map((value) => uuidOf(value, 'Divergência aceita')))].sort();
    // O valor cobrado só entra na impressão digital quando informado: as chaves já gravadas continuam repetindo.
    const chargedCents = input.chargedCents === undefined ? null : chargedCentsOf(input.chargedCents);
    const confirmFingerprint = purchaseFingerprint({ kind: 'purchase-receipt-confirm-request:v1', previewHash: input.previewHash, accepted, ...(chargedCents === null ? {} : { chargedCents }) });
    const linkNote = options.linkNote ?? null;
    const openNotePayables = this.payable?.openNotePayables?.bind(this.payable);
    // FIX-O11A (caminho inverso do M-03): a conta nova do recebimento seria a segunda da compra se o fornecedor já tem nota com
    // conta da F4 sem recebimento ligado. Só quando uma conta NOVA nasceria (ligando a uma nota com conta, nada nasce; total
    // zero — bonificação — não gera conta; só o recebimento em conferência chega ao estoque).
    const guarded = (record: ReceiptRecord) => openNotePayables !== undefined && record.status === 'em_conferencia' && record.totalCostCents > 0
      && !(linkNote && linkNote.payableDocumentId !== null);
    // FIX-O13A (R2-M-01, o caminho que sobrou do M-03): a nota do fornecedor que JÁ entrou por XML (estoque + conta da nota)
    // depois de este recebimento manual ser aberto (rascunho/em conferência, invisível para a guarda da entrada por XML) —
    // confirmar daria a segunda entrada e a segunda conta. Vale também com total zero (o estoque dobraria do mesmo jeito) e no
    // "confirmar e ligar" (a nota do vínculo ainda não entrou; a que entrou por XML é outra).
    const enteredNotes = this.payable?.enteredNotes?.bind(this.payable);
    const watchesEntered = (record: ReceiptRecord) => enteredNotes !== undefined && record.source === 'manual' && record.status === 'em_conferencia'
      && record.receivedFiscalDocumentId === null;
    const at = this.now().toISOString();

    /* T0 (FIX-O12C) — as notas candidatas do fornecedor, travadas ANTES do recebimento */
    let preLocked: { supplierPartyId: string; open: ReceiptOpenNotePayable[] } | null = null;
    let enteredLocked: { supplierPartyId: string; purchaseOrderId: string | null; entered: ReceiptEnteredNote[] } | null = null;
    const peek = await this.load(tx, ctx, id, false);
    // FIX-O13A (T-O12-02): o 403 vem logo depois de carregar, ANTES de travar qualquer nota (FIX-F5-O3: quem não pode editar
    // este recebimento ou aceitar divergência não segura trava nenhuma). As conferências depois da trava (T1) continuam.
    this.assertAction(ctx, 'edit', peek);
    if (accepted.length > 0) this.assertAction(ctx, 'approve', peek);
    // FIX-O13A: primeiro TODAS as notas do fornecedor na janela (ordem de id; trava o superconjunto das de `openNotePayables`).
    if (enteredNotes && watchesEntered(peek)) {
      enteredLocked = { supplierPartyId: peek.supplierPartyId, purchaseOrderId: peek.purchaseOrderId,
        entered: await enteredNotes(tx, scopeOf(ctx.scope), { receiptId: peek.id, supplierPartyId: peek.supplierPartyId, purchaseOrderId: peek.purchaseOrderId,
          openedAt: peek.createdAt, at }) };
    }
    if (openNotePayables && guarded(peek)) {
      preLocked = { supplierPartyId: peek.supplierPartyId, open: await openNotePayables(tx, scopeOf(ctx.scope), { receiptId: peek.id, supplierPartyId: peek.supplierPartyId, at }) };
    }

    /* T1 — o recebimento (portão) */
    const before = await this.load(tx, ctx, id, true);
    this.assertAction(ctx, 'edit', before);
    // FIX-F5-O3 (B1): aceitar divergência exige purchases.approve — o 403 vem LOGO depois de carregar, antes de qualquer erro
    // de estado ou de prévia (quem não pode aprovar não fica sabendo do estado do documento pelo aceite).
    if (accepted.length > 0) this.assertAction(ctx, 'approve', before);
    if (before.status === 'confirmado') {
      if (before.confirmIdempotencyKey !== key) throw new PurchaseReceiptError('PURCHASE_RECEIPT_STATUS_INVALID', undefined, { status: before.status });
      if (before.confirmFingerprint !== confirmFingerprint) throw new PurchaseReceiptError('PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT');
      return this.replayConfirm(tx, ctx, before);
    }
    if (before.status !== 'em_conferencia') {
      if (before.status === 'rascunho') throw new PurchaseReceiptError('PURCHASE_RECEIPT_EMPTY');
      throw new PurchaseReceiptError('PURCHASE_RECEIPT_STATUS_INVALID', undefined, { status: before.status });
    }
    if (before.lines.length === 0) throw new PurchaseReceiptError('PURCHASE_RECEIPT_EMPTY');
    if (receiptPreviewHash(toView(before)) !== input.previewHash) throw new PurchaseReceiptError('PURCHASE_RECEIPT_PREVIEW_STALE');
    // O crédito da nota de papel é o da regra de agora: se o regime ou o NCM do produto foi corrigido depois da conferência, a pessoa salva de novo e confere o custo.
    const invoicedOn = before.lines[0]!.invoiceTax?.issuedOn;
    if (invoicedOn !== undefined && !receiptCreditsCurrent(before, (await this.creditRulesOn(tx, ctx.scope, invoicedOn)).rules, await this.ncmsOf(tx, ctx.scope, before))) {
      throw new PurchaseReceiptError('PURCHASE_RECEIPT_PREVIEW_STALE', 'O regime tributário da empresa ou o NCM de um produto mudou depois da conferência. Salve a conferência de novo para recalcular o crédito e o custo.');
    }
    const byId = new Map(before.divergences.map((item) => [item.id, item]));
    for (const divergenceId of accepted) {
      const divergence = byId.get(divergenceId);
      if (!divergence || !divergence.blocking) throw new PurchaseReceiptError('PURCHASE_RECEIPT_DIVERGENCE_INVALID', undefined, { divergenceId });
    }
    const missing = before.divergences.filter((item) => item.blocking && !accepted.includes(item.id));
    if (missing.length > 0) throw new PurchaseReceiptError('PURCHASE_DIVERGENCE_NOT_ACCEPTED', undefined, { divergences: missing.map(publicDivergence) });
    if (guarded(before)) {
      // Reconferência depois da trava: a leitura sem trava (T0) precisa valer para o recebimento travado. Se a situação, o
      // fornecedor ou o total mudaram no meio (outra conferência gravou), as notas travadas podem não ser as certas — 409 e a
      // pessoa repete (travar notas agora, com o recebimento já travado, reabriria a ordem invertida).
      if (!preLocked || preLocked.supplierPartyId !== before.supplierPartyId) throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');
      // As notas travadas no T0 não mudam de conta nem de entrada sem a trava delas (F4, XML, vínculo e "outra compra" travam a
      // nota antes): a leitura do T0 continua valendo.
      const open = preLocked.open.filter((note) => note.id !== linkNote?.id);
      if (open.length > 0) {
        const costVisible = canViewInventoryCost(ctx.access);
        throw new PurchaseReceiptError('PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE', undefined, {
          receiptId: before.id,
          openNotes: open.map((note) => ({ id: note.id, accessKey: note.accessKey, issuedAt: issuedAtThere(note), payableDocumentId: note.payableDocumentId,
            ...(costVisible && note.totalCents !== null ? { totalCents: note.totalCents } : {}) })),
          linkPath: '/api/purchases/receipt-note-links', dismissPath: '/api/purchases/receipt-note-dismissals',
        });
      }
    }
    if (watchesEntered(before)) {
      // FIX-O13A: a mesma reconferência depois da trava do recebimento (fornecedor e pedido lidos no T0 precisam valer).
      if (!enteredLocked || enteredLocked.supplierPartyId !== before.supplierPartyId || enteredLocked.purchaseOrderId !== before.purchaseOrderId) {
        throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');
      }
      // A entrada por XML é só inserção e trava a nota antes: com as notas travadas no T0, a leitura continua valendo.
      if (enteredLocked.entered.length > 0) {
        // FIX-O14A (R3-B-05): o recebimento e o pedido da entrada só para quem os alcança; os demais só contam (a nota segue listada).
        const view = await this.enteredNotesView(tx, ctx, enteredLocked.entered);
        throw new PurchaseReceiptError('PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', undefined, {
          receiptId: before.id,
          enteredNotes: view.notes,
          hiddenEnteredNoteRefs: view.hidden,
          cancelPath: `/api/purchases/receipts/${before.id}/cancel`, dismissPath: '/api/purchases/receipt-note-dismissals',
        });
      }
    }
    const today = businessDateOf(this.now(), await this.timeZone(tx, ctx.scope));
    let charged: Charged | 'nao_informado' | null = null;
    if (chargedCents !== null) {
      if (linkNote || !mayLackCharged(before) || !reformCharges(today)) {
        throw invalid('O valor cobrado só é informado no recebimento feito à mão, com valor e sem nota, depois que a CBS e o IBS passam a ser cobrados.');
      }
      charged = { cents: chargedCents, issuedOn: today, fromNote: false };
    } else if (linkNote?.due && linkNote.due.cents > 0 && mayLackCharged(before)) {
      const issuedOn = linkNote.due.issuedOn ?? today;
      charged = { cents: linkNote.due.cents, issuedOn: reformCharges(issuedOn) ? issuedOn : REFORM_CHARGE_SINCE, fromNote: true };
    } else if (!linkNote && mayLackCharged(before) && reformCharges(today)) charged = 'nao_informado';
    return this.finishConfirm(tx, ctx, before, accepted, key, confirmFingerprint, linkNote?.payableDocumentId ?? null, undefined, charged);
  }

  /**
   * T2–T7 do confirm (F5-C3: extraído do `confirm` da C2 sem mudar a regra, para o modo XML usar o MESMO caminho): o razão,
   * o pedido (T6), as inserções e a conta a pagar. `before` já está travado (T1) e conferido pelo chamador.
   * `notePayableDocumentId` (modo XML): conta a pagar que a nota recebida já tem — o recebimento só liga (decisão 7);
   * sem ela, a porta da C4 (se ligada) decide.
   */
  private async finishConfirm(tx: Tx, ctx: PurchaseActorContext, before: ReceiptRecord, accepted: string[], key: string, confirmFingerprint: string,
    notePayableDocumentId: string | null, noteAmountDue?: NoteAmountDue, charged: Charged | 'nao_informado' | null = null): Promise<ReceiptConfirmResult> {
    /* T2–T5 — o razão (uma chamada; lote novo e saldos travados pelo próprio post) */
    const requests: StockMovementRequest[] = before.lines.map((line) => ({
      kind: 'purchase_receipt', productId: line.productId, locationId: before.locationId, lotId: null,
      ...(line.lot ? { newLot: { code: line.lot.code, ...(line.lot.expiresOn ? { expiresOn: line.lot.expiresOn } : {}),
        ...(line.lot.manufacturedOn ? { manufacturedOn: line.lot.manufacturedOn } : {}), supplierPartyId: before.supplierPartyId } } : {}),
      qtyMilli: line.stockQtyMilli, valueCents: line.costCents, origin: { kind: 'purchase_receipt', id: before.id, lineId: line.id },
      effectKey: `purchase-receipt:${before.id}:${line.id}`, reason: 'Recebimento de compra',
    }));
    const posted = await this.backend.ledger.post(tx, scopeOf(ctx.scope), ctx.actorId, requests);
    if (posted.length !== before.lines.length || posted.some((movement) => movement.replayed)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');

    /* T6 — o pedido (cabeçalho, depois linhas por id) */
    const at = this.now().toISOString();
    const acceptedNow: Divergence[] = before.divergences.map((item) => (accepted.includes(item.id) ? { ...item, acceptedAt: at, acceptedBy: ctx.actorId } : item));
    let orderStatus: PurchaseOrderStatus | null = null;
    let order: PurchaseOrderRecord | null = null;
    if (before.purchaseOrderId !== null) {
      order = await this.backend.purchases.orders.lockForReceiving(tx, ctx.scope, before.purchaseOrderId);
      if (!order || !RECEIVABLE.has(order.status)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE', undefined, { status: order?.status ?? null });
      const check = checkOrderReceiving(before.lines, acceptedNow, order.lines.map((line) => ({
        id: line.id, productId: line.productId, qtyMilli: line.qtyMilli, receivedQtyMilli: line.receivedQtyMilli, unitPriceCents: line.unitPriceCents,
      })));
      if (!check.ok) {
        throw new PurchaseReceiptError('PURCHASE_RECEIPT_ORDER_CHANGED', undefined, { orderLineId: check.orderLineId, remaining: check.remaining, receiving: check.receiving });
      }
      await this.backend.purchases.orders.addReceivedQty(tx, ctx.scope, order.id, check.increments, ctx.actorId);
      orderStatus = nextPurchaseOrderStatus(order.status, check.allReceived ? 'receive_total' : 'receive_partial');
      const change = { status: orderStatus, version: order.version + 1, updatedBy: ctx.actorId };
      if (!await this.backend.purchases.orders.updateStatus(tx, ctx.scope, order.id, change, order.version)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');
    }

    /* T7 — inserções e o fechamento do recebimento */
    await this.backend.receipts.markLinesPosted(tx, ctx.scope, before.id,
      before.lines.map((line, index) => ({ lineId: line.id, movementId: posted[index]!.id, lotId: posted[index]!.lotId })), ctx.actorId);
    await this.backend.receipts.acceptDivergences(tx, ctx.scope, before.id, accepted, at, ctx.actorId);
    // A conta e a devolução usam o valor cobrado. Com crédito de imposto o custo do estoque é menor que ele: a parte de cada linha fica guardada.
    const billed = receiptLineBilledCents(before);
    const typed = before.lines.some((line) => invoiceTaxCreditCents(line.invoiceTax) > 0);
    const known = charged && charged !== 'nao_informado' ? charged : null;
    const shares = known ? allocateProportionally(known.cents, billed) : typed ? billed : null;
    const reformOf = (index: number) => (shares ? { reform: { ...NO_TAX, payableCents: shares[index]!,
      ...(known ? { issuedOn: known.issuedOn } : { issuedOn: before.lines[index]!.invoiceTax!.issuedOn, amountDueSource: 'digitado' as const }) } } : {});
    if (shares) {
      await this.backend.receipts.insertChargedShares(tx, ctx.scope, before.id, before.lines.map((line, index) => ({ lineId: line.id, reform: reformOf(index).reform! })), ctx.actorId);
    }
    const version = before.version + 1;
    if (!await this.backend.receipts.confirm(tx, ctx.scope, before.id, { version, key, fingerprint: confirmFingerprint, at, by: ctx.actorId }, before.version)) {
      throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');
    }
    let confirmed: ReceiptRecord = {
      ...before, status: 'confirmado', version, confirmIdempotencyKey: key, confirmFingerprint, confirmedAt: at, confirmedBy: ctx.actorId, updatedAt: at,
      updatedBy: ctx.actorId, divergences: acceptedNow,
      lines: before.lines.map((line, index) => ({ ...line, ...reformOf(index), stockMovementId: posted[index]!.id, lotId: posted[index]!.lotId })),
    };
    if (order) {
      await this.backend.purchases.orders.insertEvent(tx, ctx.scope, {
        id: timeOrderedUuid(new Date(at)), orderId: order.id, kind: 'recebimento', fromStatus: order.status, toStatus: orderStatus, occurredAt: at, createdBy: ctx.actorId,
        details: { receiptId: before.id, totalCostCents: before.totalCostCents, lines: before.lines.map((line) => ({ orderLineId: line.orderLineId, qtyMilli: line.qtyMilli })) },
      });
    }
    const auditTx = this.backend.purchases.auditTransaction(tx);
    if (accepted.length > 0) {
      await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.receipt.divergence.accept', resource: 'purchase_receipts', recordId: before.id,
        summary: `Divergência(s) da conferência aceita(s): ${acceptedNow.filter((item) => accepted.includes(item.id)).map((item) => item.kind).join(', ')}`,
        after: { accepted: acceptedNow.filter((item) => accepted.includes(item.id)).map(publicDivergence) } }, auditTx);
    }
    await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.receipt.confirm', resource: 'purchase_receipts', recordId: before.id,
      summary: `Recebimento confirmado: ${before.lines.length} item(ns) entraram no estoque por ${before.totalCostCents} centavos${orderStatus ? `; pedido ${orderStatus}` : ''}${charged === 'nao_informado' ? '; valor cobrado não informado' : charged ? `; valor cobrado ${charged.cents} centavos` : ''}`,
      before: auditState(before), after: { ...auditState(confirmed), ...(charged ? { chargedCents: charged === 'nao_informado' ? null : charged.cents } : {}), orderStatus, movements: posted.map((movement) => movement.id) } }, auditTx);
    const confirmedFor = (): ConfirmedReceipt => ({
      ...toView(confirmed), purchaseOrderNumber: order?.number ?? null,
      paymentTerms: order ? order.paymentTerms.installments.map((item) => ({ days: item.days, percentPpm: item.percentPpm })) : null,
      ...(noteAmountDue ? { noteAmountDue } : {}),
      ...(charged ? { charged: charged === 'nao_informado' ? charged : { cents: charged.cents, fromNote: charged.fromNote } } : {}),
    });
    if (notePayableDocumentId !== null) {
      // F5-C3 (decisão 7): a nota recebida já virou conta (tela da F4) — o recebimento reaproveita a conta; nada é criado.
      if (!await this.backend.receipts.setPayable(tx, ctx.scope, before.id, notePayableDocumentId, version + 1, version, ctx.actorId)) {
        throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');
      }
      confirmed = { ...confirmed, payableDocumentId: notePayableDocumentId, version: version + 1 };
    } else if (this.payable) {
      const payable = await this.payable.ensurePayable(tx, ctx, confirmedFor());
      // F5-C4: `null` = nenhuma conta (recebimento de total zero).
      if (payable.payableDocumentId !== null) {
        if (!await this.backend.receipts.setPayable(tx, ctx.scope, before.id, payable.payableDocumentId, version + 1, version, ctx.actorId)) {
          throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');
        }
        confirmed = { ...confirmed, payableDocumentId: payable.payableDocumentId, version: version + 1 };
      }
    }
    // F5-C4: depois da conta, o último custo de compra (todo recebimento confirmado, com ou sem conta nova).
    if (this.payable?.afterConfirm) await this.payable.afterConfirm(tx, ctx, confirmedFor());
    // FIX-O14A (vizinho do R3-M-02): a posição da EMPRESA depois da entrada (quantidade, valor e custo médio) dá o saldo de antes
    // (Q = depois − entrada). Produto em contagem cega em qualquer depósito, para quem não aprova inventário: sem esses campos.
    const blind = await purchaseBlindScope(tx, ctx, this.backend.blindCounts);
    return {
      receipt: toView(confirmed),
      orderStatus,
      replayed: false,
      ...(charged === null || (charged !== 'nao_informado' && charged.fromNote) ? {} : { chargedAmount: this.chargedView(ctx, charged === 'nao_informado' ? null : charged.cents) }),
      movements: shapeConfirmedMovements(posted.map((movement, index): ConfirmedMovement => ({
        lineId: before.lines[index]!.id, movementId: movement.id, productId: movement.productId, lotId: movement.lotId, qtyMilli: movement.qtyMilli,
        valueCents: movement.valueCents, companyQtyMilli: movement.resulting.companyQtyMilli, companyValueCents: movement.resulting.companyValueCents,
        averageUnitCost: averageUnitCostDisplay({ qtyMilli: movement.resulting.companyQtyMilli, valueCents: movement.resulting.companyValueCents }),
      })), canViewInventoryCost(ctx.access)).map((movement) => hideBlindFields(movement, blind.hidesCompany(movement.productId), BLIND_COMPANY_FIELDS)),
    };
  }

  /**
   * F5-C3 — recebimento em MODO XML, na transação de quem chama (a entrada por XML, que já travou a nota recebida e conferiu
   * que ela ainda não entrou): linhas e custo travados do XML; confere depósito (unidade ao alcance), fornecedor, pedido
   * (alcance, situação, fornecedor), produtos, lote e as linhas do pedido; calcula as divergências com o pedido (regras da
   * C2: a mais, preço e item não pedido pedem aceite de `purchases.approve`); grava o recebimento (T1: nasce nesta
   * transação, origem `xml`, com a nota) e a conferência; e confirma pelo MESMO caminho do `confirm` (razão T2–T5, pedido
   * T6, inserções T7). Criar = `purchases.create` (A1: "create … entrada por XML").
   */
  async enterFromXml(tx: Tx, ctx: PurchaseActorContext, draft: XmlReceiptDraft): Promise<ReceiptConfirmResult> {
    this.assertAction(ctx, 'create');
    const accepted = [...new Set(draft.acceptedDivergenceIds.map((value) => uuidOf(value, 'Divergência aceita')))].sort();
    if (accepted.length > 0) this.assertAction(ctx, 'approve');
    if (draft.lines.length === 0 || draft.lines.length > MAX_LINES) throw invalid(`A nota precisa ter de 1 a ${MAX_LINES} itens para entrar no estoque.`);
    const key = requireKey(draft.idempotencyKey);
    const refs = this.backend.purchases.references;
    const location = await refs.location(tx, ctx.scope, draft.locationId);
    if (!location || !location.active || !this.unitAllowed(ctx, location.businessUnitId)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_LOCATION_INVALID');
    const supplier = (await refs.suppliers(tx, ctx.scope, [draft.supplierPartyId])).get(draft.supplierPartyId);
    if (!supplier || !supplier.isSupplier || !supplier.active) throw new PurchaseReceiptError('PURCHASE_RECEIPT_SUPPLIER_INVALID');
    const order = draft.purchaseOrderId ? await this.loadOrder(tx, ctx, draft.purchaseOrderId) : null;
    if (order) {
      if (!RECEIVABLE.has(order.status)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE', undefined, { status: order.status });
      if (order.supplierPartyId !== draft.supplierPartyId) throw new PurchaseReceiptError('PURCHASE_RECEIPT_SUPPLIER_MISMATCH');
    }
    const productIds = [...new Set(draft.lines.map((line) => line.productId))].sort();
    const products = await refs.products(tx, ctx.scope, productIds);
    for (const productId of productIds) {
      const product = products.get(productId);
      if (!product || product.type !== 'produto' || !product.active) throw new PurchaseReceiptError('PURCHASE_RECEIPT_PRODUCT_INVALID', undefined, { productId });
    }
    const rules = await this.backend.catalog.lotRules(tx, ctx.scope, productIds);
    draft.lines.forEach((line, index) => {
      const rule = rules.get(line.productId) ?? { tracksLots: false, tracksExpiry: false };
      if (rule.tracksLots && !line.lot) throw new PurchaseReceiptError('PURCHASE_RECEIPT_LOT_REQUIRED', undefined, { productId: line.productId, xmlItem: line.xmlItemNumber, line: index + 1 });
      if (!rule.tracksLots && line.lot) throw new PurchaseReceiptError('PURCHASE_RECEIPT_LOT_NOT_TRACKED', undefined, { productId: line.productId, xmlItem: line.xmlItemNumber, line: index + 1 });
      if (rule.tracksExpiry && line.lot && !line.lot.expiresOn) {
        throw new PurchaseReceiptError('PURCHASE_RECEIPT_LOT_EXPIRY_REQUIRED', undefined, { productId: line.productId, xmlItem: line.xmlItemNumber, line: index + 1 });
      }
      if (line.orderLineId === null) return;
      const orderLine = order?.lines.find((candidate) => candidate.id === line.orderLineId);
      if (!orderLine || orderLine.productId !== line.productId || orderLine.purchaseUnit !== line.purchaseUnit || orderLine.conversionFactor4 !== line.conversionFactor4) {
        throw new PurchaseReceiptError('PURCHASE_RECEIPT_LINE_INVALID', undefined, { xmlItem: line.xmlItemNumber, line: index + 1 });
      }
    });
    const receiptLines: ReceiptLine[] = draft.lines.map((line, index) => ({ ...line, lineNo: index + 1, stockMovementId: null, lotId: null }));
    assertReceiptTotals(receiptLines);
    // Divergência é com o PEDIDO vinculado (regras da C2). Sem pedido, a nota fiscal é o documento da entrada: não há "item
    // não pedido" para aceitar (diferente do recebimento manual sem pedido, em que cada linha pede aceite).
    const divergences = order ? computeDivergences(draft.receiptId, receiptLines, order.lines.map((line) => ({
      id: line.id, productId: line.productId, qtyMilli: line.qtyMilli, receivedQtyMilli: line.receivedQtyMilli, unitPriceCents: line.unitPriceCents,
    }))) : [];
    const byId = new Map(divergences.map((item) => [item.id, item]));
    for (const divergenceId of accepted) {
      const divergence = byId.get(divergenceId);
      if (!divergence || !divergence.blocking) throw new PurchaseReceiptError('PURCHASE_RECEIPT_DIVERGENCE_INVALID', undefined, { divergenceId });
    }
    const missing = divergences.filter((item) => item.blocking && !accepted.includes(item.id));
    if (missing.length > 0) throw new PurchaseReceiptError('PURCHASE_DIVERGENCE_NOT_ACCEPTED', undefined, { divergences: missing.map(publicDivergence) });

    /* T1 — o recebimento nasce nesta transação (rascunho, origem xml, com a nota) e recebe a conferência do XML */
    const at = this.now().toISOString();
    const record: ReceiptRecord = {
      id: draft.receiptId, purchaseOrderId: draft.purchaseOrderId, supplierPartyId: draft.supplierPartyId, locationId: draft.locationId, businessUnitId: location.businessUnitId,
      status: 'rascunho', source: 'xml', header: { ...draft.header }, goodsCents: 0, totalCostCents: 0, lines: [], divergences: [],
      receivedFiscalDocumentId: draft.receivedFiscalDocumentId, payableDocumentId: null, version: 1, createdBy: ctx.actorId, createdAt: at, updatedAt: at,
      updatedBy: ctx.actorId, confirmedAt: null, confirmedBy: null, cancelledAt: null, cancelledBy: null, cancelReason: null, idempotencyKey: key,
      requestFingerprint: draft.requestFingerprint, confirmIdempotencyKey: null, confirmFingerprint: null,
    };
    try {
      await this.backend.receipts.insert(tx, ctx.scope, record);
    } catch (error) {
      if (error instanceof PurchaseRepositoryConflict) throw new PurchaseReceiptError('PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT');
      throw error;
    }
    const conferred: ReceiptRecord = {
      ...record, status: 'em_conferencia', lines: receiptLines, divergences, version: 2, updatedAt: at, updatedBy: ctx.actorId,
      goodsCents: receiptLines.reduce((sum, line) => sum + line.productCents, 0), totalCostCents: receiptLines.reduce((sum, line) => sum + line.costCents, 0),
    };
    if (!await this.backend.receipts.replaceLines(tx, ctx.scope, conferred, 1)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');
    const auditTx = this.backend.purchases.auditTransaction(tx);
    await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.receipt.create', resource: 'purchase_receipts', recordId: record.id,
      summary: `Recebimento de compra iniciado pela entrada por XML da nota recebida${draft.purchaseOrderId ? ', a partir do pedido' : ', sem pedido'}`,
      after: { ...auditState(conferred), source: 'xml', receivedFiscalDocumentId: draft.receivedFiscalDocumentId } }, auditTx);
    return this.finishConfirm(tx, ctx, conferred, accepted, key, draft.confirmFingerprint, draft.notePayableDocumentId, draft.noteAmountDue);
  }

  /**
   * F5-C3: o resultado gravado de um recebimento CONFIRMADO (repetição da entrada por XML com a mesma chave), na transação
   * de quem chama. Fora do alcance (unidade, "só os seus") → 404 igual ao inexistente.
   */
  async confirmedResult(tx: Tx, ctx: PurchaseReadContext, receiptId: string): Promise<ReceiptConfirmResult> {
    const record = await this.load(tx, ctx, receiptId, false);
    if (record.status !== 'confirmado') throw new PurchaseReceiptError('PURCHASE_RECEIPT_STATUS_INVALID', undefined, { status: record.status });
    return this.replayConfirm(tx, ctx, record);
  }

  /** O recebimento é visível para quem pede? (a entrada por XML não revela o id de um recebimento fora do alcance) */
  isVisible(ctx: PurchaseReadContext, receipt: Pick<Receipt, 'businessUnitId' | 'createdBy'>): boolean {
    return this.visible(ctx, receipt);
  }

  /** JUNCAO-O11 (triagem O10, T5): dos ids pedidos, os recebimentos que a pessoa alcança (mesma regra do `get`), numa leitura só. */
  async visibleByIds(tx: Tx, ctx: PurchaseReadContext, ids: readonly string[]): Promise<Set<string>> {
    const rows = await this.backend.receipts.visibilityOf(tx, ctx.scope, [...new Set(ids)]);
    return new Set(rows.filter((row) => this.visible(ctx, row)).map((row) => row.id));
  }

  /** F5-C3 (prévia da entrada por XML): o pedido com a MESMA regra de alcance do recebimento (fora → 404 igual ao inexistente). */
  async visibleOrder(tx: Tx, ctx: PurchaseReadContext, orderId: string): Promise<PurchaseOrderRecord> {
    return this.loadOrder(tx, ctx, uuidOf(orderId, 'Pedido de compra'));
  }

  /** F5-C3 (prévia da entrada por XML): o depósito de entrada com a MESMA regra do recebimento (inexistente, desativado ou de unidade fora do alcance → 422). */
  async usableLocation(tx: Tx, ctx: PurchaseReadContext, locationId: string): Promise<{ id: string; businessUnitId: string | null }> {
    const location = await this.backend.purchases.references.location(tx, ctx.scope, uuidOf(locationId, 'Depósito'));
    if (!location || !location.active || !this.unitAllowed(ctx, location.businessUnitId)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_LOCATION_INVALID');
    return { id: location.id, businessUnitId: location.businessUnitId };
  }

  /** Repetição do confirm (mesma chave e mesmo corpo): devolve o gravado, sem tocar estoque nem pedido. */
  private async replayConfirm(tx: Tx, ctx: PurchaseReadContext, record: ReceiptRecord): Promise<ReceiptConfirmResult> {
    const order = record.purchaseOrderId ? await this.backend.purchases.orders.find(tx, ctx.scope, record.purchaseOrderId) : null;
    const chargedAmount = this.chargedOf(ctx, record, await this.timeZone(tx, ctx.scope));
    return {
      receipt: toView(record),
      ...(chargedAmount ? { chargedAmount } : {}),
      orderStatus: order?.status ?? null,
      replayed: true,
      movements: shapeConfirmedMovements(record.lines.map((line) => ({
        lineId: line.id, movementId: line.stockMovementId ?? '', productId: line.productId, lotId: line.lotId, qtyMilli: line.stockQtyMilli, valueCents: line.costCents,
        companyQtyMilli: null, companyValueCents: null, averageUnitCost: null,
      })), canViewInventoryCost(ctx.access)),
    };
  }

  async cancel(ctx: PurchaseActorContext, id: string, reason: string): Promise<Receipt> {
    const text = typeof reason === 'string' ? reason.trim() : '';
    if (text === '' || text.length > 500) throw invalid('Motivo: informe um texto de 1 a 500 caracteres.');
    this.assertAction(ctx, 'delete');
    return this.run(ctx.scope, async (tx) => {
      const before = await this.load(tx, ctx, id, true);
      this.assertAction(ctx, 'delete', before);
      if (before.status !== 'rascunho' && before.status !== 'em_conferencia') throw new PurchaseReceiptError('PURCHASE_RECEIPT_STATUS_INVALID', undefined, { status: before.status });
      const at = this.now().toISOString();
      const change = { version: before.version + 1, reason: text, at, by: ctx.actorId };
      if (!await this.backend.receipts.cancel(tx, ctx.scope, before.id, change, before.version)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE');
      const after: ReceiptRecord = { ...before, status: 'cancelado', version: change.version, cancelReason: text, cancelledAt: at, cancelledBy: ctx.actorId, updatedAt: at, updatedBy: ctx.actorId };
      await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.receipt.cancel', resource: 'purchase_receipts', recordId: before.id,
        summary: `Recebimento cancelado: ${text}`.slice(0, 500), before: auditState(before), after: auditState(after) }, this.backend.purchases.auditTransaction(tx));
      return toView(after);
    });
  }

  /* ------------------------------------------- leitura ---------------------------------------- */

  async get(ctx: PurchaseReadContext, id: string): Promise<Receipt> {
    this.assertAction(ctx, 'view');
    return this.run(ctx.scope, async (tx) => toView(await this.load(tx, ctx, id, false)));
  }

  /**
   * Prévia do confirm: o efeito no estoque (quantidade convertida e custo informado, que entram no hash) e o custo médio
   * ESTIMADO na posição de agora (fora do hash; recalculado no confirm, que devolve o real). Custo só para quem pode ver.
   */
  async preview(ctx: PurchaseReadContext, id: string): Promise<ReceiptPreview> {
    this.assertAction(ctx, 'view');
    return this.run(ctx.scope, async (tx) => {
      const record = await this.load(tx, ctx, id, false);
      const receipt = toView(record);
      const positions = new Map<string, { qtyMilli: number; valueCents: number }>();
      for (const productId of [...new Set(receipt.lines.map((line) => line.productId))].sort()) {
        const position = await this.backend.ledger.position(tx, scopeOf(ctx.scope), productId);
        positions.set(productId, { qtyMilli: position.qtyMilli, valueCents: position.valueCents });
      }
      const costVisible = canViewInventoryCost(ctx.access);
      // FIX-O14A (R3-M-02): o custo médio ESTIMADO é (V + c) / (Q + q) sobre a posição da empresa — com o custo médio atual (ou
      // duas linhas do mesmo produto) dá para achar Q. Produto em contagem cega em qualquer depósito, para quem não aprova
      // inventário: a linha sai sem o estimado (`blindCount: true`). O previewHash não muda (o estimado já está fora dele).
      const blind = await purchaseBlindScope(tx, ctx, this.backend.blindCounts);
      const shaped = shapeStockEffects(estimateStockEffects(receipt.lines, positions), costVisible);
      const effects = shaped.map((effect) => hideBlindFields(effect, blind.hidesCompany(effect.productId), ['estimatedAverageCost'])) as ReceiptPreview['stockEffects'];
      const blindCountActive = receipt.lines.some((line) => blind.hidesCompany(line.productId));
      const warning = await this.enteredNotesBefore(tx, ctx, record);
      const acquisitionCredit = costVisible ? await this.creditNotice(tx, ctx, record) : null;
      const asksCharged = (record.status === 'rascunho' || record.status === 'em_conferencia') && mayLackCharged(record)
        && reformCharges(businessDateOf(this.now(), await this.timeZone(tx, ctx.scope)));
      return {
        receipt, stockEffects: effects, previewHash: receiptPreviewHash(receipt), costVisible,
        pendingDivergenceIds: receipt.divergences.filter((item) => item.blocking && item.acceptedAt === null).map((item) => item.id),
        canAcceptDivergences: this.canAccept(ctx, receipt),
        ...(asksCharged ? { chargedAmount: { status: 'nao_informado' as const, message: CHARGED_WARNING } } : {}),
        ...(acquisitionCredit ? { acquisitionCredit } : {}),
        ...(blindCountActive ? { blindCountActive: true as const } : {}),
        ...(warning ? { enteredNotesBefore: warning.notes, hiddenEnteredNotesBefore: warning.hidden } : {}),
      };
    });
  }

  /**
   * FIX-O14A (R3-B-01, só aviso): a ordem que sobrou do M-03 — a nota do fornecedor entrou por XML ANTES de este recebimento
   * manual ser aberto (o confirm não segura: "aberto depois é outra compra", decisão da FIX-O13A). A prévia do recebimento
   * manual aberto (rascunho/em conferência, sem nota) lista essas notas (mesma regra de `enteredNotesFor` sem a condição da
   * abertura: mesmo fornecedor, 90 dias, par não marcado como "outra compra", pedido nos dois não segura), só com o que a pessoa
   * alcança; fora do hash, não bloqueia. `null` = não se aplica (sem porta, outra origem ou situação).
   */
  private async enteredNotesBefore(tx: Tx, ctx: PurchaseReadContext, record: ReceiptRecord): Promise<{ notes: ReceiptEnteredNoteView[]; hidden: number } | null> {
    const read = this.payable?.enteredNotesBefore?.bind(this.payable);
    if (!read || record.source !== 'manual' || record.receivedFiscalDocumentId !== null) return null;
    if (record.status !== 'rascunho' && record.status !== 'em_conferencia') return null;
    const notes = await read(tx, scopeOf(ctx.scope), { receiptId: record.id, supplierPartyId: record.supplierPartyId, purchaseOrderId: record.purchaseOrderId,
      openedAt: record.createdAt, at: this.now().toISOString() });
    return this.enteredNotesView(tx, ctx, notes);
  }

  private timeZone(tx: Tx, scope: PurchaseScope): Promise<string> {
    return businessTimeZoneOf(this.backend, tx, scopeOf(scope));
  }

  /** As regras de crédito dos estabelecimentos da empresa no dia da nota. */
  private async creditRulesOn(tx: Tx, scope: PurchaseScope, issuedOn: string): Promise<ReceiptCreditRules> {
    return receiptCreditRules(await this.backend.acquisitionPolicies?.(tx, scopeOf(scope), issuedOn) ?? [], issuedOn);
  }

  /** O aviso do crédito: só no recebimento feito à mão, em aberto e com valor. */
  private async creditNotice(tx: Tx, ctx: PurchaseReadContext, record: ReceiptRecord): Promise<ReceiptAcquisitionCredit | null> {
    if (record.source !== 'manual' || (record.status !== 'rascunho' && record.status !== 'em_conferencia') || record.totalCostCents === 0) return null;
    const onDate = record.lines[0]?.invoiceTax?.issuedOn ?? businessDateOf(this.now(), await this.timeZone(tx, ctx.scope));
    return receiptCreditNotice(record, await this.creditRulesOn(tx, ctx.scope, onDate), await this.ncmsOf(tx, ctx.scope, record));
  }

  /** O NCM de cada produto do recebimento: é o produto que diz se a lei dá crédito de PIS e Cofins. */
  private ncmsOf(tx: Tx, scope: PurchaseScope, record: ReceiptRecord): Promise<ReadonlyMap<string, string | null>> {
    return this.backend.catalog.ncms(tx, scopeOf(scope), [...new Set(record.lines.map((line) => line.productId))].sort());
  }

  private chargedView(ctx: PurchaseReadContext, cents: number | null): ReceiptChargedAmount {
    if (cents === null) return { status: 'nao_informado' };
    return { status: 'informado', ...(canViewInventoryCost(ctx.access) ? { chargedCents: cents } : {}) };
  }

  /** O valor cobrado de um recebimento já confirmado; o dia que decide é o da confirmação, no fuso da empresa. `null` = não se aplica. */
  private chargedOf(ctx: PurchaseReadContext, record: ReceiptRecord, timeZone: string): ReceiptChargedAmount | null {
    if (record.status !== 'confirmado' || record.confirmedAt === null || !mayLackCharged(record)) return null;
    const informed = informedShares(record);
    if (informed !== null) return this.chargedView(ctx, informed);
    return reformCharges(businessDateOf(new Date(record.confirmedAt), timeZone)) ? { status: 'nao_informado' } : null;
  }

  /**
   * `withoutNote` (FIX-F6-RISCO b): os recebimentos feitos à mão e confirmados que nunca receberam a nota, com o que se sabe do valor
   * cobrado. Mesmo alcance da lista (unidade e "só os seus").
   */
  async list(ctx: PurchaseReadContext, query: ReceiptListQueryInput = {}): Promise<{ items: ReceiptListItem[]; total: number; partial: boolean }> {
    this.assertAction(ctx, 'view');
    const ownOnly = purchaseViewIsOwnOnly(ctx);
    const limit = Number.isSafeInteger(query.limit) ? Math.min(Math.max(query.limit!, 1), 100) : DEFAULT_LIMIT;
    const offset = Number.isSafeInteger(query.offset) ? Math.max(query.offset!, 0) : 0;
    const { result, timeZone } = await this.run(ctx.scope, async (tx) => ({ timeZone: query.withoutNote ? await this.timeZone(tx, ctx.scope) : null, result: await this.backend.receipts.list(tx, ctx.scope, {
      ...(query.withoutNote ? { withoutNote: true } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.purchaseOrderId !== undefined ? { purchaseOrderId: uuidOf(query.purchaseOrderId, 'Pedido de compra') } : {}),
      ...(ownOnly ? { createdBy: ctx.actorId } : {}),
      visibleBusinessUnitIds: ctx.access.isOwner === true ? 'all' : [...ctx.businessUnitIds],
      limit,
      offset,
    }) }));
    const items = result.items.map((record): ReceiptListItem => {
      const chargedAmount = timeZone === null ? null : this.chargedOf(ctx, record, timeZone);
      return { ...toView(record), ...(chargedAmount ? { chargedAmount } : {}) };
    });
    return { items, total: result.total, partial: ownOnly };
  }
}

/**
 * FIX-F5-O3 (B1, R-F5-08): os movimentos do confirm sem os campos de valor (valor do movimento, valor e custo médio da
 * empresa) para quem não pode ver custo. Hoje quem confirma já vê custo (precisa de purchases.view); a regra fica explícita.
 */
export function shapeConfirmedMovements(movements: readonly ConfirmedMovement[], costVisible: boolean): ConfirmedMovementView[] {
  if (costVisible) return [...movements];
  return movements.map(({ valueCents: _value, companyValueCents: _companyValue, averageUnitCost: _average, ...rest }) => rest);
}

/** Divergência como a API devolve na recusa (sem o aceite). */
function publicDivergence(item: Divergence): Record<string, unknown> {
  return { id: item.id, kind: item.kind, lineId: item.lineId, expected: item.expected, received: item.received };
}
