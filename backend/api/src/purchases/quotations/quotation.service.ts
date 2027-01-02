import { randomUUID } from 'node:crypto';

import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { MAX_MONEY_CENTS, assertSafeCents } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { purchaseViewIsOwnOnly } from '../purchase-access.js';
import { purchaseFingerprint } from '../purchase-fingerprint.js';
import { PurchaseError, isConcurrencyFailure } from '../purchases.errors.js';
import { PurchaseRepositoryConflict } from '../orders/order.types.js';
import { partyReach } from '../../parties/party-reach.js';

import type { AccessAction } from '../../access-control/access.types.js';
import type { PurchaseOrderService } from '../orders/order.service.js';
import type { PurchaseBackend } from '../purchases.backend.js';
import type {
  PurchaseActorContext, PurchaseOrder, PurchaseQuotationStatus, PurchaseReadContext, PurchaseScope, Quotation, QuotationComparison, QuotationInput,
  QuotationProposalLine,
} from '../purchases.types.js';
import type { QuotationRecord } from './quotation.repository.js';

/**
 * F5-C1: cotação de compra — pede preço de vários fornecedores (convidados) para uma lista de produtos, registra a
 * proposta de cada um (preço por item, prazo e condições), compara (menor preço por item; empate: menor prazo) e, na
 * escolha, gera UM pedido em rascunho por fornecedor escolhido e conclui a cotação.
 *
 * - Uma operação = uma transação da empresa; a cotação é travada (`FOR UPDATE`) na proposta, na escolha e no
 *   cancelamento. A escolha cria os pedidos na MESMA transação (`PurchaseOrderService.createWithin`): se um falhar
 *   (depósito inválido, produto desativado), nada fica — nem pedido, nem a cotação concluída.
 * - Idempotência: criar e escolher aceitam `idempotencyKey`; a chave da criação é DE QUEM ENVIA (único por empresa, autor
 *   e chave — FIX-F5-O1: a de outra pessoa nunca revela a cotação dela); mesma chave e mesmo corpo → o mesmo resultado
 *   (`replayed`; a impressão digital não depende da ordem dos itens nem dos fornecedores); outro corpo → 409. A escolha
 *   repetida com a mesma chave e a mesma escolha devolve os mesmos pedidos — só os que quem repete pode ver; a mesma chave
 *   com outra escolha → 409 PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT; outra chave depois de concluída → 409
 *   PURCHASE_QUOTATION_ALREADY_CHOSEN. O banco garante um pedido por (cotação, fornecedor).
 * - Escolher conclui a cotação: exige `purchases.create` E `purchases.edit` NA cotação (FIX-F5-O1, como proposta e
 *   cancelamento conferem a ação no registro): "editar só os seus" não escolhe a cotação de outra pessoa (403).
 * - Visibilidade: outra empresa (RLS) ou cotação de outra pessoa com "só os seus" → 404.
 * - Dinheiro: total da oferta e soma por fornecedor em centavos inteiros, com o teto de `MAX_MONEY_CENTS` (422 acima dele).
 */
export type QuotationProposalInput = Array<{ productId: string; unitPriceCents: number; leadTimeDays: number | null }>;
export type QuotationChoiceInput = { choice: Array<{ productId: string; supplierPartyId: string }>; locationId: string };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const MAX_ITEMS = 200;
const MAX_SUPPLIERS = 20;
const DEFAULT_LIMIT = 50;

const invalid = (message: string) => new PurchaseError('PURCHASE_QUOTATION_INVALID', message);
const scopeOf = (scope: PurchaseScope): PurchaseScope => ({ tenantId: scope.tenantId, companyId: scope.companyId });
const cmp = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

function uuidOf(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw invalid(`${field}: identificador inválido.`);
  return value.toLowerCase();
}

function isValidDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function requireKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (key.length < 16 || key.length > 128) throw invalid('Chave de envio (idempotencyKey): de 16 a 128 caracteres.');
  return key;
}

function toView(record: QuotationRecord): Quotation {
  const { idempotencyKey: _key, requestFingerprint: _fingerprint, choiceIdempotencyKey: _choiceKey, choiceFingerprint: _choiceFingerprint, ...quotation } = record;
  return quotation;
}

const MONEY_CEILING = BigInt(MAX_MONEY_CENTS);
const overCeiling = (what: string) => invalid(`${what} passa do limite de R$ 999.999.999.999,99. Confira o preço e a quantidade.`);

/** Total da oferta = quantidade × preço, meio-par (NBR 5891), em centavos; acima do teto → 422 (nunca número inseguro). */
function offerTotal(qtyMilli: number, unitPriceCents: number, what = 'O total da oferta'): number {
  const total = divideRoundHalfEven(BigInt(qtyMilli) * BigInt(unitPriceCents), 1000n);
  if (total > MONEY_CEILING) throw overCeiling(what);
  return assertSafeCents(Number(total));
}

/** Soma exata de centavos com o mesmo teto. */
function sumOffers(values: readonly number[], what: string): number {
  const total = values.reduce((sum, value) => sum + BigInt(assertSafeCents(value)), 0n);
  if (total > MONEY_CEILING) throw overCeiling(what);
  return Number(total);
}

export class PurchaseQuotationService<Tx = unknown> {
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(private readonly deps: { backend: PurchaseBackend<Tx>; orders: PurchaseOrderService<Tx>; now?: () => Date; newId?: () => string }) {
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  get backend(): PurchaseBackend<Tx> {
    return this.deps.backend;
  }

  /* ------------------------------------------- acesso ----------------------------------------- */

  private visible(ctx: PurchaseReadContext, quotation: Pick<Quotation, 'createdBy'>): boolean {
    return decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action: 'view', record: { ownerId: quotation.createdBy } }).allowed;
  }

  private assertAction(ctx: PurchaseReadContext, action: AccessAction, quotation?: Pick<Quotation, 'createdBy'>): void {
    const decision = decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action, ...(quotation ? { record: { ownerId: quotation.createdBy } } : {}) });
    if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'purchases', action }));
  }

  private async load(tx: Tx, ctx: PurchaseReadContext, id: string, lock: boolean): Promise<QuotationRecord> {
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) throw new PurchaseError('PURCHASE_QUOTATION_NOT_FOUND');
    const record = await this.backend.quotations.find(tx, ctx.scope, id.toLowerCase(), { lock });
    if (!record || !this.visible(ctx, record)) throw new PurchaseError('PURCHASE_QUOTATION_NOT_FOUND');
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

  /* ------------------------------------------- escrita ---------------------------------------- */

  async create(ctx: PurchaseActorContext, input: QuotationInput, idempotencyKey: string): Promise<{ quotation: Quotation; replayed: boolean }> {
    this.assertAction(ctx, 'create');
    const key = requireKey(idempotencyKey);
    if (!input || !Array.isArray(input.items) || input.items.length === 0 || input.items.length > MAX_ITEMS) throw invalid(`Informe de 1 a ${MAX_ITEMS} itens.`);
    const items = input.items.map((item, index) => {
      if (!Number.isSafeInteger(item?.qtyMilli) || item.qtyMilli <= 0) throw invalid(`Item ${index + 1}: a quantidade precisa ser maior que zero (em milésimos).`);
      return { lineNo: index + 1, productId: uuidOf(item.productId, `Item ${index + 1}: produto`), qtyMilli: item.qtyMilli };
    });
    if (new Set(items.map((item) => item.productId)).size !== items.length) throw invalid('Cada produto aparece uma vez só na cotação; some as quantidades.');
    if (!Array.isArray(input.supplierPartyIds) || input.supplierPartyIds.length === 0 || input.supplierPartyIds.length > MAX_SUPPLIERS) {
      throw invalid(`Convide de 1 a ${MAX_SUPPLIERS} fornecedores.`);
    }
    const supplierIds = input.supplierPartyIds.map((id) => uuidOf(id, 'Fornecedor'));
    if (new Set(supplierIds).size !== supplierIds.length) throw invalid('Cada fornecedor é convidado uma vez só.');
    const dueOn = typeof input.dueOn === 'string' ? input.dueOn : '';
    if (!isValidDate(dueOn)) throw invalid('Prazo de resposta: use uma data válida no formato AAAA-MM-DD.');
    const notes = input.notes === undefined || input.notes === null ? null : String(input.notes).trim() || null;
    if (notes !== null && notes.length > 2000) throw invalid('Observação: até 2000 caracteres.');
    // Impressão digital em ordem determinística: a mesma cotação com itens ou fornecedores em outra ordem é a mesma.
    const fingerprint = purchaseFingerprint({ kind: 'purchase-quotation-create:v2',
      items: items.map((item) => ({ productId: item.productId, qtyMilli: item.qtyMilli })).sort((left, right) => cmp(left.productId, right.productId)),
      supplierIds: [...supplierIds].sort(cmp), dueOn, notes });
    return this.run(ctx.scope, async (tx) => {
      const existing = await this.backend.quotations.findByIdempotencyKey(tx, ctx.scope, key, ctx.actorId);
      if (existing) return this.replay(ctx, existing, fingerprint);
      const reaches = partyReach(ctx.actorId, ctx.access, ctx.scope);
      const suppliers = await this.backend.references.suppliers(tx, ctx.scope, supplierIds);
      if (supplierIds.some((id) => { const supplier = suppliers.get(id); return !supplier || !supplier.isSupplier || !supplier.active || !reaches(supplier); })) {
        throw new PurchaseError('PURCHASE_SUPPLIER_INVALID');
      }
      const products = await this.backend.references.products(tx, ctx.scope, items.map((item) => item.productId));
      for (const item of items) {
        const product = products.get(item.productId);
        if (!product || product.type !== 'produto' || !product.active) throw new PurchaseError('PURCHASE_PRODUCT_INVALID', undefined, { productId: item.productId });
      }
      const at = this.now().toISOString();
      const record: QuotationRecord = {
        id: this.newId(), status: 'aberta', dueOn, notes, items,
        suppliers: [...supplierIds].sort(cmp).map((id) => ({ supplierPartyId: id, terms: null, respondedAt: null, respondedBy: null })),
        proposals: [], version: 1, createdBy: ctx.actorId, createdAt: at, closedAt: null, closedBy: null, cancelReason: null,
        idempotencyKey: key, requestFingerprint: fingerprint, choiceIdempotencyKey: null, choiceFingerprint: null,
      };
      try {
        await this.backend.savepoint(tx, (inner) => this.backend.quotations.insert(inner, ctx.scope, record));
      } catch (error) {
        if (!(error instanceof PurchaseRepositoryConflict)) throw error;
        const winner = await this.backend.quotations.findByIdempotencyKey(tx, ctx.scope, key, ctx.actorId);
        if (!winner) throw new PurchaseError('PURCHASE_CONCURRENT_UPDATE');
        return this.replay(ctx, winner, fingerprint);
      }
      await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.quotation.create', resource: 'purchase_quotations', recordId: record.id,
        summary: `Cotação criada: ${items.length} item(ns), ${supplierIds.length} fornecedor(es), resposta até ${dueOn}`,
        after: { status: record.status, items: items.length, suppliers: supplierIds.length, dueOn } }, this.backend.auditTransaction(tx));
      return { quotation: toView(record), replayed: false };
    });
  }

  private replay(ctx: PurchaseReadContext, existing: QuotationRecord, fingerprint: string): { quotation: Quotation; replayed: true } {
    // A chave é de quem envia (a busca já filtra pelo autor): a cotação existe e é da pessoa; outro corpo → conflito.
    if (!this.visible(ctx, existing)) throw new PurchaseError('PURCHASE_QUOTATION_NOT_FOUND');
    if (existing.requestFingerprint !== fingerprint) throw new PurchaseError('PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT');
    return { quotation: toView(existing), replayed: true };
  }

  async recordProposal(ctx: PurchaseActorContext, quotationId: string, supplierPartyId: string, lines: QuotationProposalInput, terms: string | null): Promise<Quotation> {
    this.assertAction(ctx, 'edit');
    const supplier = uuidOf(supplierPartyId, 'Fornecedor');
    if (!Array.isArray(lines) || lines.length === 0 || lines.length > MAX_ITEMS) throw invalid(`A proposta tem de 1 a ${MAX_ITEMS} itens.`);
    const proposal: QuotationProposalLine[] = lines.map((line, index) => {
      if (!Number.isSafeInteger(line?.unitPriceCents) || line.unitPriceCents < 0) throw invalid(`Item ${index + 1}: preço unitário em centavos, maior ou igual a zero.`);
      if (line.leadTimeDays !== null && (!Number.isSafeInteger(line.leadTimeDays) || line.leadTimeDays < 0 || line.leadTimeDays > 3650)) {
        throw invalid(`Item ${index + 1}: prazo de entrega em dias, de 0 a 3650 (ou vazio).`);
      }
      return { supplierPartyId: supplier, productId: uuidOf(line.productId, `Item ${index + 1}: produto`), unitPriceCents: line.unitPriceCents, leadTimeDays: line.leadTimeDays };
    });
    if (new Set(proposal.map((line) => line.productId)).size !== proposal.length) throw invalid('Cada produto aparece uma vez só na proposta.');
    const text = terms === null || terms === undefined ? null : String(terms).trim() || null;
    if (text !== null && text.length > 2000) throw invalid('Condições: até 2000 caracteres.');
    return this.run(ctx.scope, async (tx) => {
      const before = await this.load(tx, ctx, quotationId, true);
      this.assertAction(ctx, 'edit', before);
      if (before.status !== 'aberta') throw new PurchaseError('PURCHASE_QUOTATION_CLOSED');
      if (!before.suppliers.some((item) => item.supplierPartyId === supplier)) throw new PurchaseError('PURCHASE_QUOTATION_SUPPLIER_NOT_INVITED');
      const requested = new Set(before.items.map((item) => item.productId));
      if (proposal.some((line) => !requested.has(line.productId))) throw new PurchaseError('PURCHASE_QUOTATION_SUPPLIER_NOT_INVITED');
      // Cada oferta (quantidade × preço) cabe no teto de centavos; acima dele → 422 e nada é gravado.
      const qtyOf = new Map(before.items.map((item) => [item.productId, item.qtyMilli]));
      for (const line of proposal) offerTotal(qtyOf.get(line.productId)!, line.unitPriceCents, `O total da oferta do produto ${line.productId}`);
      const sorted = [...proposal].sort((left, right) => cmp(left.productId, right.productId));
      const saved = await this.backend.quotations.replaceProposal(tx, ctx.scope, { quotationId: before.id, supplierPartyId: supplier, lines: sorted, terms: text,
        respondedAt: this.now().toISOString(), actorId: ctx.actorId, version: before.version + 1, previousVersion: before.version });
      if (!saved) throw new PurchaseError('PURCHASE_CONCURRENT_UPDATE');
      await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.quotation.proposal', resource: 'purchase_quotations', recordId: before.id,
        summary: `Proposta registrada na cotação: ${sorted.length} item(ns) do fornecedor ${supplier}`,
        after: { supplierPartyId: supplier, lines: sorted.map((line) => ({ productId: line.productId, unitPriceCents: line.unitPriceCents, leadTimeDays: line.leadTimeDays })) } },
      this.backend.auditTransaction(tx));
      return toView((await this.backend.quotations.find(tx, ctx.scope, before.id))!);
    });
  }

  async choose(ctx: PurchaseActorContext, quotationId: string, input: QuotationChoiceInput, idempotencyKey: string): Promise<{ orders: PurchaseOrder[]; replayed: boolean }> {
    this.assertAction(ctx, 'create');
    this.assertAction(ctx, 'edit');
    const key = requireKey(idempotencyKey);
    if (!input || !Array.isArray(input.choice) || input.choice.length === 0 || input.choice.length > MAX_ITEMS) throw new PurchaseError('PURCHASE_QUOTATION_CHOICE_INVALID');
    const locationId = uuidOf(input.locationId, 'Depósito');
    const choice = input.choice.map((item) => ({ productId: uuidOf(item?.productId, 'Produto'), supplierPartyId: uuidOf(item?.supplierPartyId, 'Fornecedor') }))
      .sort((left, right) => cmp(left.productId, right.productId));
    const fingerprint = purchaseFingerprint({ kind: 'purchase-quotation-choose:v1', choice, locationId });
    return this.run(ctx.scope, async (tx) => {
      const quotation = await this.load(tx, ctx, quotationId, true);
      // Concluir a cotação é editá-la: a mesma conferência de ação/dono da proposta e do cancelamento (FIX-F5-O1, M3).
      this.assertAction(ctx, 'edit', quotation);
      if (quotation.status === 'concluida') {
        if (quotation.choiceIdempotencyKey !== key) throw new PurchaseError('PURCHASE_QUOTATION_ALREADY_CHOSEN');
        if (quotation.choiceFingerprint !== fingerprint) throw new PurchaseError('PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT');
        // Replay: só os pedidos que quem repete pode ver (unidade fora do alcance ou "só os seus" de outra pessoa ficam de fora).
        const orders = (await this.backend.orders.listByQuotation(tx, ctx.scope, quotation.id)).filter((order) => this.deps.orders.visible(ctx, order));
        return { orders: orders.map(({ idempotencyKey: _k, requestFingerprint: _f, approvalIdempotencyKey: _a, approvalPreviewHash: _h, ...order }) => order), replayed: true };
      }
      if (quotation.status !== 'aberta') throw new PurchaseError('PURCHASE_QUOTATION_CLOSED');
      // Cada item da cotação com exatamente um fornecedor, e o escolhido fez proposta para ele.
      const byProduct = new Map(choice.map((item) => [item.productId, item.supplierPartyId]));
      if (byProduct.size !== choice.length || byProduct.size !== quotation.items.length || quotation.items.some((item) => !byProduct.has(item.productId))) {
        throw new PurchaseError('PURCHASE_QUOTATION_CHOICE_INVALID');
      }
      const proposals = new Map(quotation.proposals.map((line) => [`${line.supplierPartyId}:${line.productId}`, line]));
      const groups = new Map<string, Array<{ productId: string; qtyMilli: number; unitPriceCents: number }>>();
      for (const item of [...quotation.items].sort((left, right) => left.lineNo - right.lineNo)) {
        const supplier = byProduct.get(item.productId)!;
        const offer = proposals.get(`${supplier}:${item.productId}`);
        if (!offer) throw new PurchaseError('PURCHASE_QUOTATION_CHOICE_INVALID', undefined, { productId: item.productId, supplierPartyId: supplier });
        groups.set(supplier, [...(groups.get(supplier) ?? []), { productId: item.productId, qtyMilli: item.qtyMilli, unitPriceCents: offer.unitPriceCents }]);
      }
      const orders: PurchaseOrder[] = [];
      for (const supplier of [...groups.keys()].sort(cmp)) {
        orders.push(await this.deps.orders.createWithin(tx, ctx, { supplierPartyId: supplier, locationId, lines: groups.get(supplier)! },
          `cotacao:${quotation.id}:${supplier}`, quotation.id));
      }
      const at = this.now().toISOString();
      const closed = await this.backend.quotations.close(tx, ctx.scope, quotation.id, { status: 'concluida', version: quotation.version + 1, closedAt: at,
        closedBy: ctx.actorId, choiceIdempotencyKey: key, choiceFingerprint: fingerprint }, quotation.version);
      if (!closed) throw new PurchaseError('PURCHASE_CONCURRENT_UPDATE');
      await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.quotation.choose', resource: 'purchase_quotations', recordId: quotation.id,
        summary: `Cotação concluída: ${orders.length} pedido(s) gerado(s) (${orders.map((order) => order.number).join(', ')})`,
        after: { status: 'concluida', orders: orders.map((order) => ({ id: order.id, number: order.number, supplierPartyId: order.supplierPartyId, totalCents: order.totalCents })) } },
      this.backend.auditTransaction(tx));
      return { orders, replayed: false };
    });
  }

  async cancel(ctx: PurchaseActorContext, quotationId: string, reason: string): Promise<Quotation> {
    this.assertAction(ctx, 'delete');
    const text = typeof reason === 'string' ? reason.trim() : '';
    if (text === '' || text.length > 500) throw invalid('Motivo: informe um texto de 1 a 500 caracteres.');
    return this.run(ctx.scope, async (tx) => {
      const before = await this.load(tx, ctx, quotationId, true);
      this.assertAction(ctx, 'delete', before);
      if (before.status !== 'aberta') throw new PurchaseError('PURCHASE_QUOTATION_CLOSED');
      const at = this.now().toISOString();
      const closed = await this.backend.quotations.close(tx, ctx.scope, before.id, { status: 'cancelada', version: before.version + 1, closedAt: at,
        closedBy: ctx.actorId, cancelReason: text }, before.version);
      if (!closed) throw new PurchaseError('PURCHASE_CONCURRENT_UPDATE');
      await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.quotation.cancel', resource: 'purchase_quotations', recordId: before.id,
        summary: `Cotação cancelada: ${text}`.slice(0, 500), before: { status: before.status }, after: { status: 'cancelada', reason: text } }, this.backend.auditTransaction(tx));
      return toView((await this.backend.quotations.find(tx, ctx.scope, before.id))!);
    });
  }

  /* ------------------------------------------- leitura ---------------------------------------- */

  async compare(ctx: PurchaseReadContext, quotationId: string): Promise<QuotationComparison> {
    this.assertAction(ctx, 'view');
    const quotation = await this.run(ctx.scope, (tx) => this.load(tx, ctx, quotationId, false));
    const items = [...quotation.items].sort((left, right) => left.lineNo - right.lineNo).map((item) => {
      const offers = quotation.proposals
        .filter((line) => line.productId === item.productId)
        .sort((left, right) => cmp(left.supplierPartyId, right.supplierPartyId))
        .map((line) => ({ supplierPartyId: line.supplierPartyId, unitPriceCents: line.unitPriceCents, totalCents: offerTotal(item.qtyMilli, line.unitPriceCents),
          leadTimeDays: line.leadTimeDays }));
      const best = [...offers].sort((left, right) => (left.unitPriceCents - right.unitPriceCents)
        || ((left.leadTimeDays ?? Number.MAX_SAFE_INTEGER) - (right.leadTimeDays ?? Number.MAX_SAFE_INTEGER))
        || cmp(left.supplierPartyId, right.supplierPartyId))[0];
      return { productId: item.productId, qtyMilli: item.qtyMilli, offers, bestSupplierPartyId: best?.supplierPartyId ?? null };
    });
    const suppliers = [...quotation.suppliers].sort((left, right) => cmp(left.supplierPartyId, right.supplierPartyId)).map((supplier) => {
      const offers = items.flatMap((item) => item.offers.filter((offer) => offer.supplierPartyId === supplier.supplierPartyId));
      const leads = offers.map((offer) => offer.leadTimeDays).filter((value): value is number => value !== null);
      return {
        supplierPartyId: supplier.supplierPartyId,
        quotedItems: offers.length,
        totalCents: sumOffers(offers.map((offer) => offer.totalCents), `A soma das ofertas do fornecedor ${supplier.supplierPartyId}`),
        maxLeadTimeDays: leads.length > 0 ? Math.max(...leads) : null,
        terms: supplier.terms,
      };
    });
    return { quotationId: quotation.id, items, suppliers };
  }

  async get(ctx: PurchaseReadContext, quotationId: string): Promise<Quotation> {
    this.assertAction(ctx, 'view');
    return toView(await this.run(ctx.scope, (tx) => this.load(tx, ctx, quotationId, false)));
  }

  async list(ctx: PurchaseReadContext, query: { status?: PurchaseQuotationStatus; limit?: number; offset?: number } = {}): Promise<{ items: Quotation[]; total: number; partial: boolean }> {
    this.assertAction(ctx, 'view');
    const ownOnly = purchaseViewIsOwnOnly(ctx);
    const limit = Number.isSafeInteger(query.limit) ? Math.min(Math.max(query.limit!, 1), 100) : DEFAULT_LIMIT;
    const offset = Number.isSafeInteger(query.offset) ? Math.max(query.offset!, 0) : 0;
    const result = await this.run(ctx.scope, (tx) => this.backend.quotations.list(tx, ctx.scope, {
      ...(query.status !== undefined ? { status: query.status } : {}), ...(ownOnly ? { createdBy: ctx.actorId } : {}), limit, offset,
    }));
    return { items: result.items.map(toView), total: result.total, partial: ownOnly };
  }
}
