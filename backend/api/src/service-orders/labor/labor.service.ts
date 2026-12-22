/**
 * F5-E3: apontamento de mão de obra da OS — cronômetro (`start`/`stop`, relógio do SERVIDOR) ou lançamento manual
 * (início/fim). Total = minutos × valor hora ÷ 60 (NBR 5891); o valor hora vem da tabela de preço (lista do cliente, senão o
 * preço do serviço no catálogo) e fica gravado no apontamento. O total entra como item `mao_de_obra` da OS (gerado: não se
 * edita à mão; corrigir = cancelar o apontamento, o que exige `service_orders.approve` quando já foi lançado).
 *
 * Travas: a OS é T1 (`FOR UPDATE`), depois o apontamento; nada de estoque. O banco recusa sobreposição do mesmo técnico
 * (exclusão `service_order_labor_entries_no_overlap`: o cronômetro correndo ocupa [início, ∞)) → 409, e só aceita
 * apontamento novo com a OS em execução. Idempotência pela mesma chave de repetição da OS (`service_order_requests`).
 */
import { createHash, randomUUID } from 'node:crypto';

import { formatBRL } from '../../../../shared/src/money.js';
import { businessToday } from '../../../../shared/src/business-date.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { fingerprintText } from '../orders/order.service.js';
import { canonicalServiceOrderJson } from '../acceptance/content-hash.js';
import { ServiceOrderError } from '../service-order.errors.js';
import { laborMinutes, laborTotalCents, MAX_LABOR_MINUTES } from './labor-math.js';
import { scopeOf } from '../execution/execution.types.js';

import type { ItemRow, OrderRow, RequestOperation } from '../orders/order.repository.js';
import type { ServiceOrderCore } from '../orders/order.service.js';
import type { ServiceOrderContext } from '../service-order.types.js';
import type { ExecutionRepository, LaborEntryRow } from '../execution/execution.types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MEMBER_PATTERN = /^[\p{L}\p{N}\p{P}\p{S}]{1,200}$/u;
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u;

export interface LaborEntry {
  id: string;
  technicianMemberId: string;
  serviceProductId: string;
  source: LaborEntryRow['source'];
  status: LaborEntryRow['status'];
  startedAt: string;
  endedAt: string | null;
  minutes: number | null;
  hourlyRateCents: number;
  totalCents: number | null;
  itemId: string | null;
  cancelReason: string | null;
  approvedBy: string | null;
  version: number;
}

export interface LaborResult {
  entry: LaborEntry;
  replayed: boolean;
}

export const laborView = (row: LaborEntryRow): LaborEntry => ({
  id: row.id, technicianMemberId: row.technicianMemberId, serviceProductId: row.serviceProductId, source: row.source, status: row.status,
  startedAt: row.startedAt, endedAt: row.endedAt, minutes: row.minutes, hourlyRateCents: row.hourlyRateCents, totalCents: row.totalCents,
  itemId: row.itemId, cancelReason: row.cancelReason, approvedBy: row.approvedBy, version: row.version,
});

/** Id estável do apontamento criado por uma chave de repetição (a repetição acha o mesmo). */
function entryIdFor(orderId: string, keyHash: string): string {
  const hex = createHash('sha256').update(`os-apontamento:${orderId}:${keyHash}`, 'utf8').digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function parseInstant(value: unknown, field: string): number {
  if (typeof value !== 'string' || !INSTANT_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw new ServiceOrderError('SERVICE_ORDER_LABOR_INVALID', { field });
  }
  return Date.parse(value);
}

export class ServiceOrderLaborService<Tx> {
  constructor(private readonly core: ServiceOrderCore<Tx>, private readonly repository: ExecutionRepository<Tx>) {}

  private now(): Date {
    return this.core.deps.clock.now();
  }

  /** O dia de negócio da empresa (FUSO-EMPRESA): a vigência da tabela de preço da hora. */
  private async todayOf(tx: Tx, ctx: ServiceOrderContext): Promise<string> {
    return businessToday(this.now(), await businessTimeZoneOf(this.core.repository, tx, scopeOf(ctx)));
  }

  private technicianOf(ctx: ServiceOrderContext, requested: unknown): string {
    if (requested === undefined || requested === null) return ctx.actorId;
    if (typeof requested !== 'string' || !MEMBER_PATTERN.test(requested)) throw new ServiceOrderError('SERVICE_ORDER_MEMBER_NOT_FOUND', { field: 'técnico' });
    // "Só os seus": o técnico aponta só a própria mão de obra.
    if (ctx.ownOnly && requested !== ctx.actorId) throw new ServiceOrderError('ACCESS_OWN_ONLY');
    return requested;
  }

  private async replay(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, keyHash: string | null, operation: RequestOperation, fingerprint: string, entryId: string | null): Promise<LaborResult | null> {
    if (keyHash === null) return null;
    const existing = await this.core.repository.findRequest(tx, ctx, keyHash);
    if (!existing) return null;
    this.core.matchesRequest(existing, { operation, orderId: row.id, actorId: ctx.actorId, fingerprint });
    const entry = entryId === null ? null : await this.repository.findLabor(tx, scopeOf(ctx), row.id, entryId);
    if (!entry) throw new ServiceOrderError('SERVICE_ORDER_IDEMPOTENCY_CONFLICT');
    return { entry: laborView(entry), replayed: true };
  }

  private async record(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, keyHash: string | null, operation: RequestOperation, fingerprint: string): Promise<void> {
    if (keyHash !== null) await this.core.repository.insertRequest(tx, ctx, { keyHash, operation, fingerprint, orderId: row.id, actorId: ctx.actorId, createdAt: this.now().toISOString() });
  }

  /** Transação da OS com uma nova tentativa quando a mesma chave chega duas vezes ao mesmo tempo. */
  private async run<T>(ctx: ServiceOrderContext, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.core.transaction(ctx, work);
    } catch (error) {
      if (this.core.isRequestConflict(error)) return this.core.transaction(ctx, work);
      throw error;
    }
  }

  private async rateOf(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, serviceProductId: string) {
    const rate = await this.repository.laborRate(tx, scopeOf(ctx), { serviceProductId, customerPartyId: row.customerPartyId, on: await this.todayOf(tx, ctx) });
    if (!rate) throw new ServiceOrderError('SERVICE_ORDER_LABOR_SERVICE_INVALID', { serviceProductId });
    return rate;
  }

  private assertInExecution(row: OrderRow): void {
    if (row.status !== 'em_execucao') throw new ServiceOrderError('SERVICE_ORDER_LABOR_NOT_IN_EXECUTION', { status: row.status });
  }

  private async assertTechnician(tx: Tx, ctx: ServiceOrderContext, technician: string): Promise<void> {
    if (technician !== ctx.actorId && (await this.core.repository.missingMembers(tx, ctx, [technician])).length > 0) {
      throw new ServiceOrderError('SERVICE_ORDER_MEMBER_NOT_FOUND', { field: 'técnico' });
    }
  }

  /** Lança o item `mao_de_obra` do apontamento e soma ao total da OS (versão + 1). */
  private async postItem(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, entry: LaborEntryRow, serviceName: string): Promise<{ order: OrderRow; item: ItemRow }> {
    const items = await this.core.repository.listItems(tx, ctx, [row.id]);
    const position = items.reduce((max, item) => Math.max(max, item.position), -1) + 1;
    if (position > 999) throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { field: 'itens' });
    const total = entry.totalCents!;
    const item: ItemRow = {
      id: randomUUID(), orderId: row.id, position, kind: 'mao_de_obra', productId: entry.serviceProductId,
      description: `Mão de obra (${serviceName}): ${entry.minutes} min a ${formatBRL(entry.hourlyRateCents)}/h`.slice(0, 500),
      qtyMilli: 1000, unitPriceCents: total, discountCents: 0, totalCents: total, locationId: null,
    };
    const at = this.now().toISOString();
    await this.core.repository.insertItems(tx, ctx, [item], ctx.actorId, at);
    const order = await this.core.bumpVersion(tx, ctx, row, { totalCents: row.totalCents + total });
    return { order, item };
  }

  /** Liga o cronômetro do técnico (OS em execução). */
  async start(ctx: ServiceOrderContext, orderId: string, input: { technicianMemberId?: string | null | undefined; serviceProductId: string; idempotencyKey: string }): Promise<LaborResult> {
    const keyHash = this.core.keyHash(input.idempotencyKey);
    const technician = this.technicianOf(ctx, input.technicianMemberId);
    if (typeof input.serviceProductId !== 'string' || !UUID.test(input.serviceProductId)) throw new ServiceOrderError('SERVICE_ORDER_LABOR_SERVICE_INVALID');
    const serviceProductId = input.serviceProductId.toLowerCase();
    const fingerprint = fingerprintText(canonicalServiceOrderJson({ technician, serviceProductId }));
    return this.run(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, orderId, true);
      const entryId = entryIdFor(row.id, keyHash);
      const replayed = await this.replay(tx, ctx, row, keyHash, 'labor_start', fingerprint, entryId);
      if (replayed) return replayed;
      this.assertInExecution(row);
      await this.assertTechnician(tx, ctx, technician);
      const rate = await this.rateOf(tx, ctx, row, serviceProductId);
      const at = this.now().toISOString();
      const entry: LaborEntryRow = {
        id: entryId, orderId: row.id, technicianMemberId: technician, serviceProductId, priceSource: rate.source, source: 'cronometro', status: 'em_andamento',
        startedAt: at, endedAt: null, minutes: null, hourlyRateCents: rate.hourlyRateCents, totalCents: null, itemId: null, cancelReason: null, approvedBy: null,
        approvedAt: null, version: 1, createdAt: at, createdBy: ctx.actorId, updatedAt: at, updatedBy: ctx.actorId,
      };
      await this.repository.insertLabor(tx, scopeOf(ctx), entry);
      await this.record(tx, ctx, row, keyHash, 'labor_start', fingerprint);
      await this.core.audit(tx, ctx, 'service_orders.labor_started', row.id, `Cronômetro de mão de obra ligado na OS ${row.number}.`, {
        entryId, technicianMemberId: technician, serviceProductId, hourlyRateCents: rate.hourlyRateCents, priceSource: rate.source, startedAt: at,
      });
      return { entry: laborView(entry), replayed: false };
    });
  }

  /** Para o cronômetro: minutos pelo relógio do servidor, total e o item gerado. */
  async stop(ctx: ServiceOrderContext, orderId: string, entryId: string, input: { idempotencyKey?: string | undefined } = {}): Promise<LaborResult> {
    const keyHash = input.idempotencyKey === undefined ? null : this.core.keyHash(input.idempotencyKey);
    const fingerprint = fingerprintText(canonicalServiceOrderJson({ entryId: entryId.toLowerCase(), action: 'stop' }));
    return this.run(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, orderId, true);
      const replayed = await this.replay(tx, ctx, row, keyHash, 'labor_stop', fingerprint, UUID.test(entryId) ? entryId.toLowerCase() : null);
      if (replayed) return replayed;
      const entry = await this.ownEntry(tx, ctx, row, entryId);
      if (entry.status !== 'em_andamento') throw new ServiceOrderError('SERVICE_ORDER_LABOR_NOT_RUNNING', { status: entry.status });
      this.assertInExecution(row);
      const endedMs = this.now().getTime();
      const startedMs = Date.parse(entry.startedAt);
      if (endedMs <= startedMs || laborMinutes(startedMs, endedMs) < 1) throw new ServiceOrderError('SERVICE_ORDER_LABOR_TOO_SHORT');
      const minutes = laborMinutes(startedMs, endedMs);
      if (minutes > MAX_LABOR_MINUTES) throw new ServiceOrderError('SERVICE_ORDER_LABOR_INVALID', { field: 'fim', maxMinutes: MAX_LABOR_MINUTES });
      // O valor hora já está gravado no apontamento: a leitura do catálogo aqui é só o nome. Serviço desativado (ou apagado)
      // depois do início não impede parar o cronômetro (E-04).
      const rate = await this.repository.laborRate(tx, scopeOf(ctx), { serviceProductId: entry.serviceProductId, customerPartyId: row.customerPartyId, on: await this.todayOf(tx, ctx) });
      const closing: LaborEntryRow = { ...entry, endedAt: new Date(endedMs).toISOString(), minutes, totalCents: laborTotalCents(minutes, entry.hourlyRateCents) };
      const { order, item } = await this.postItem(tx, ctx, row, closing, rate?.serviceName ?? 'Serviço');
      const next = await this.save(tx, ctx, entry, { ...closing, status: 'lancado', itemId: item.id });
      await this.record(tx, ctx, order, keyHash, 'labor_stop', fingerprint);
      await this.core.recordEvent(tx, ctx, row.id, ctx.actorId, { kind: 'atualizada', at: next.updatedAt });
      await this.core.audit(tx, ctx, 'service_orders.labor_posted', row.id, `Mão de obra lançada na OS ${row.number}: ${minutes} min.`, {
        entryId: entry.id, itemId: item.id, minutes, hourlyRateCents: entry.hourlyRateCents, totalCents: closing.totalCents, version: order.version,
      });
      return { entry: laborView(next), replayed: false };
    });
  }

  /** Lançamento manual (início e fim com fuso; até 24 h; não no futuro). */
  async manual(ctx: ServiceOrderContext, orderId: string, input: { technicianMemberId?: string | null | undefined; serviceProductId: string; startedAt: string; endedAt: string; idempotencyKey: string }): Promise<LaborResult> {
    const keyHash = this.core.keyHash(input.idempotencyKey);
    const technician = this.technicianOf(ctx, input.technicianMemberId);
    if (typeof input.serviceProductId !== 'string' || !UUID.test(input.serviceProductId)) throw new ServiceOrderError('SERVICE_ORDER_LABOR_SERVICE_INVALID');
    const serviceProductId = input.serviceProductId.toLowerCase();
    const startedMs = parseInstant(input.startedAt, 'início');
    const endedMs = parseInstant(input.endedAt, 'fim');
    if (endedMs <= startedMs || endedMs - startedMs > MAX_LABOR_MINUTES * 60_000) throw new ServiceOrderError('SERVICE_ORDER_LABOR_INVALID', { field: 'período' });
    const minutes = laborMinutes(startedMs, endedMs);
    if (minutes < 1) throw new ServiceOrderError('SERVICE_ORDER_LABOR_TOO_SHORT');
    const startedAt = new Date(startedMs).toISOString();
    const endedAt = new Date(endedMs).toISOString();
    const fingerprint = fingerprintText(canonicalServiceOrderJson({ technician, serviceProductId, startedAt, endedAt }));
    return this.run(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, orderId, true);
      const entryId = entryIdFor(row.id, keyHash);
      const replayed = await this.replay(tx, ctx, row, keyHash, 'labor_manual', fingerprint, entryId);
      if (replayed) return replayed;
      if (endedMs > this.now().getTime()) throw new ServiceOrderError('SERVICE_ORDER_LABOR_INVALID', { field: 'fim' });
      this.assertInExecution(row);
      await this.assertTechnician(tx, ctx, technician);
      const rate = await this.rateOf(tx, ctx, row, serviceProductId);
      const at = this.now().toISOString();
      const draft: LaborEntryRow = {
        id: entryId, orderId: row.id, technicianMemberId: technician, serviceProductId, priceSource: rate.source, source: 'manual', status: 'lancado',
        startedAt, endedAt, minutes, hourlyRateCents: rate.hourlyRateCents, totalCents: laborTotalCents(minutes, rate.hourlyRateCents), itemId: null,
        cancelReason: null, approvedBy: null, approvedAt: null, version: 1, createdAt: at, createdBy: ctx.actorId, updatedAt: at, updatedBy: ctx.actorId,
      };
      const { order, item } = await this.postItem(tx, ctx, row, draft, rate.serviceName);
      const entry = { ...draft, itemId: item.id };
      await this.repository.insertLabor(tx, scopeOf(ctx), entry);
      await this.record(tx, ctx, order, keyHash, 'labor_manual', fingerprint);
      await this.core.recordEvent(tx, ctx, row.id, ctx.actorId, { kind: 'atualizada', at });
      await this.core.audit(tx, ctx, 'service_orders.labor_posted', row.id, `Mão de obra lançada na OS ${row.number}: ${minutes} min.`, {
        entryId, itemId: item.id, minutes, hourlyRateCents: rate.hourlyRateCents, totalCents: entry.totalCents, technicianMemberId: technician, source: 'manual', version: order.version,
      });
      return { entry: laborView(entry), replayed: false };
    });
  }

  /**
   * Cancela o apontamento com motivo. O cronômetro correndo: quem edita a OS. O já lançado (tira o item gerado e o valor da
   * OS em edição): exige `service_orders.approve` (`canApprove`), e quem aprovou fica gravado.
   */
  async cancel(ctx: ServiceOrderContext, orderId: string, entryId: string, input: { reason: string; idempotencyKey?: string | undefined }, canApprove: boolean): Promise<LaborResult> {
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < 3 || reason.length > 500) throw new ServiceOrderError('SERVICE_ORDER_REASON_REQUIRED');
    const keyHash = input.idempotencyKey === undefined ? null : this.core.keyHash(input.idempotencyKey);
    const fingerprint = fingerprintText(canonicalServiceOrderJson({ entryId: entryId.toLowerCase(), action: 'cancel', reason }));
    return this.run(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, orderId, true);
      const replayed = await this.replay(tx, ctx, row, keyHash, 'labor_cancel', fingerprint, UUID.test(entryId) ? entryId.toLowerCase() : null);
      if (replayed) return replayed;
      const entry = await this.ownEntry(tx, ctx, row, entryId);
      if (entry.status === 'cancelado') throw new ServiceOrderError('SERVICE_ORDER_LABOR_NOT_RUNNING', { status: entry.status });
      const at = this.now().toISOString();
      let order = row;
      let next: LaborEntryRow;
      if (entry.status === 'lancado') {
        if (!canApprove) throw new ServiceOrderError('SERVICE_ORDER_LABOR_APPROVAL_REQUIRED');
        if (!['aberta', 'agendada', 'em_execucao'].includes(row.status)) throw new ServiceOrderError('SERVICE_ORDER_NOT_EDITABLE', { status: row.status });
        const itemId = entry.itemId!;
        // O apontamento larga o item (FK) e o item sai da OS em edição; o total da OS desce pelo valor do item.
        next = await this.save(tx, ctx, entry, { ...entry, status: 'cancelado', itemId: null, cancelReason: reason, approvedBy: ctx.actorId, approvedAt: at });
        const item = (await this.core.repository.listItems(tx, ctx, [row.id])).find((candidate) => candidate.id === itemId);
        await this.core.repository.deleteItems(tx, ctx, row.id, [itemId]);
        order = await this.core.bumpVersion(tx, ctx, row, { totalCents: row.totalCents - (item?.totalCents ?? 0) });
        // A OS mudou (item e total): a linha do tempo mostra, como no lançar (E-11).
        await this.core.recordEvent(tx, ctx, row.id, ctx.actorId, { kind: 'atualizada', at });
      } else {
        next = await this.save(tx, ctx, entry, { ...entry, status: 'cancelado', cancelReason: reason });
      }
      await this.record(tx, ctx, order, keyHash, 'labor_cancel', fingerprint);
      await this.core.audit(tx, ctx, 'service_orders.labor_cancelled', row.id, `Apontamento de mão de obra cancelado na OS ${row.number}.`, {
        entryId: entry.id, previousStatus: entry.status, removedItemId: entry.itemId, approvedBy: next.approvedBy, version: order.version,
      });
      return { entry: laborView(next), replayed: false };
    });
  }

  async list(ctx: ServiceOrderContext, orderId: string): Promise<LaborEntry[]> {
    return this.core.transaction(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, orderId, false);
      return (await this.repository.listLabor(tx, scopeOf(ctx), row.id)).map(laborView);
    });
  }

  /** O apontamento da OS ("só os seus": só o do próprio técnico); de outra OS ou inexistente → o mesmo 404. */
  private async ownEntry(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, entryId: string): Promise<LaborEntryRow> {
    const entry = UUID.test(entryId) ? await this.repository.findLabor(tx, scopeOf(ctx), row.id, entryId.toLowerCase()) : null;
    if (!entry || (ctx.ownOnly && entry.technicianMemberId !== ctx.actorId && row.technicianMemberId !== ctx.actorId)) throw new ServiceOrderError('SERVICE_ORDER_LABOR_NOT_FOUND');
    return entry;
  }

  private async save(tx: Tx, ctx: ServiceOrderContext, current: LaborEntryRow, next: LaborEntryRow): Promise<LaborEntryRow> {
    const row: LaborEntryRow = { ...next, version: current.version + 1, updatedAt: this.now().toISOString(), updatedBy: ctx.actorId };
    if (!(await this.repository.updateLabor(tx, scopeOf(ctx), row, current.version))) throw new ServiceOrderError('SERVICE_ORDER_CONCURRENT_UPDATE');
    return row;
  }
}
