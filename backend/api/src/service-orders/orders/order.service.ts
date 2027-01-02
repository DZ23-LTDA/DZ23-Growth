/**
 * F5-E1: serviço da ordem de serviço — abrir (numerada, idempotente), ler, listar, editar (versão otimista), mudar de
 * estado, cancelar, linha do tempo e regra da empresa (exige aceite para concluir).
 *
 * Regras de acesso (o perfil já foi conferido na rota, ANTES do corpo): "só os seus" = OS em que a pessoa é o técnico OU
 * o vendedor; unidade de negócio da sessão; OS alheia, de outra empresa ou inexistente → o MESMO 404, sempre ANTES de
 * qualquer erro de estado, versão ou idempotência. Travas (ADR-0007 §2.9): a OS é T1 (`FOR UPDATE`) e nada mais é travado
 * aqui. Trilha `service_orders.*` na mesma transação, sem dado pessoal (nome, documento, nome de arquivo).
 */
import { hkdfSync, randomUUID } from 'node:crypto';

import { canonicalServiceOrderJson } from '../acceptance/content-hash.js';
import { SERVICE_ORDER_ITEM_KINDS, SERVICE_ORDER_STATUSES, MAX_ITEMS_PER_ORDER } from '../service-order.types.js';
import { postgresErrorOf, serviceOrderErrorFromDatabase, ServiceOrderError } from '../service-order.errors.js';
import { assertServiceOrderTransition, isEditableStatus, transitionNeedsReason } from './order-state.js';
import { itemTotalCents, orderTotalCents } from './order-totals.js';

import type {
  AcceptanceRow,
  EventRow,
  ItemRow,
  OrderRow,
  OrderVisibility,
  RequestOperation,
  RequestRow,
  ServiceOrderBackend,
} from './order.repository.js';
import type {
  Acceptance,
  ChecklistAnswer,
  ChecklistItemType,
  ServiceOrder,
  ServiceOrderClock,
  ServiceOrderContent,
  ServiceOrderContext,
  ServiceOrderDetail,
  ServiceOrderEvent,
  ServiceOrderEventKind,
  ServiceOrderInput,
  ServiceOrderItem,
  ServiceOrderItemInput,
  ServiceOrderList,
  ServiceOrderListQuery,
  ServiceOrderLogger,
  ServiceOrderPatch,
  ServiceOrderPhoto,
  ServiceOrderResult,
  ServiceOrderScope,
  ServiceOrderSettings,
  ServiceOrderStatus,
  ServiceOrderStorage,
  ServiceOrderTechnician,
  ServiceOrderTransitionInput,
} from '../service-order.types.js';

/** FIX-O7 (P-b): rótulo do membro sem nome cadastrado na lista de técnicos (nunca o id, nunca o e-mail). */
const UNNAMED_MEMBER = 'Pessoa sem nome cadastrado';

const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Identificador da pessoa (técnico, vendedor): até 200 caracteres visíveis, sem espaço nem caractere de controle. */
const MEMBER_PATTERN = /^[\p{L}\p{N}\p{P}\p{S}]{1,200}$/u;

/** Impressão estável (HKDF-SHA256, 32 bytes) de chave e de pedido; não é hash de senha (CodeQL js/insufficient-password-hash). */
export const fingerprintText = (value: string) => Buffer.from(hkdfSync('sha256', Buffer.from(value, 'utf8'), 'dz23:ordem-servico:v1', '', 32)).toString('hex');

export interface ServiceOrderDependencies<Tx> {
  backend: ServiceOrderBackend<Tx>;
  storage: ServiceOrderStorage;
  clock: ServiceOrderClock;
  logger?: ServiceOrderLogger;
}

/** O item depois da validação (sem id: o serviço gera). */
type PreparedItem = Omit<ServiceOrderItem, 'id'> & { id: string | null };

/* ------------------------------------------------------------------------------------------------
 * Núcleo compartilhado pelos serviços da OS (pedidos, checklist, anexos, aceite)
 * ---------------------------------------------------------------------------------------------- */

export class ServiceOrderCore<Tx> {
  constructor(readonly deps: ServiceOrderDependencies<Tx>) {}

  get repository() {
    return this.deps.backend.repository;
  }

  now(): string {
    return this.deps.clock.now().toISOString();
  }

  /** Transação da empresa; erro de gatilho/SQLSTATE do banco vira o código do domínio. */
  async transaction<T>(scope: ServiceOrderScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.deps.backend.transaction({ tenantId: scope.tenantId, companyId: scope.companyId }, work);
    } catch (error) {
      throw serviceOrderErrorFromDatabase(error) ?? error;
    }
  }

  visibility(ctx: ServiceOrderContext): OrderVisibility {
    return { ownerId: ctx.ownOnly ? ctx.actorId : null, unitIds: ctx.unitIds };
  }

  /** A OS visível para quem age (travada em T1 quando `lock`), ou o 404 único (alheia = de outra empresa = inexistente). */
  async loadVisible(tx: Tx, ctx: ServiceOrderContext, id: string, lock: boolean): Promise<OrderRow> {
    const row = UUID.test(id) ? await this.repository.findOrder(tx, ctx, id, this.visibility(ctx), lock) : null;
    if (!row) throw new ServiceOrderError('SERVICE_ORDER_NOT_FOUND');
    return row;
  }

  keyHash(key: string): string {
    if (typeof key !== 'string' || !IDEMPOTENCY_PATTERN.test(key)) throw new ServiceOrderError('SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID');
    return fingerprintText(key);
  }

  /**
   * Replay de uma requisição já gravada: mesma operação, mesma OS, mesma pessoa e mesmo corpo → `true`; qualquer
   * diferença → 409 SERVICE_ORDER_IDEMPOTENCY_CONFLICT (sem dizer de quem nem de qual OS é a chave).
   */
  matchesRequest(existing: RequestRow, expected: { operation: RequestOperation; orderId?: string; actorId: string; fingerprint: string }): true {
    if (existing.operation !== expected.operation || existing.actorId !== expected.actorId || existing.fingerprint !== expected.fingerprint
      || (expected.orderId !== undefined && existing.orderId !== expected.orderId)) {
      throw new ServiceOrderError('SERVICE_ORDER_IDEMPOTENCY_CONFLICT');
    }
    return true;
  }

  /** A chave de requisição repetida estourou o índice único (duas iguais ao mesmo tempo): refazer cai no replay. */
  isRequestConflict(error: unknown): boolean {
    const pg = postgresErrorOf(error);
    return pg.code === '23505' && pg.constraint === 'service_order_requests_key_key';
  }

  async recordEvent(tx: Tx, scope: ServiceOrderScope, orderId: string, actorId: string, event: { kind: ServiceOrderEventKind; from?: ServiceOrderStatus | null; to?: ServiceOrderStatus | null; reason?: string | null; at: string }): Promise<void> {
    const seq = await this.repository.nextEventSeq(tx, scope, orderId);
    const row: EventRow = {
      orderId, seq, kind: event.kind, fromStatus: event.from ?? null, toStatus: event.to ?? null, reason: event.reason ?? null, actorId, occurredAt: event.at,
    };
    await this.repository.insertEvent(tx, scope, row);
  }

  /** Muda o conteúdo da OS: versão + 1 (a trava T1 já foi pega por quem chama). */
  async bumpVersion(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, changes: Partial<OrderRow> = {}): Promise<OrderRow> {
    const next: OrderRow = { ...row, ...changes, version: row.version + 1, updatedAt: this.now(), updatedBy: ctx.actorId };
    if (!(await this.repository.updateOrder(tx, ctx, next, row.version))) throw new ServiceOrderError('SERVICE_ORDER_CONCURRENT_UPDATE');
    return next;
  }

  async toOrders(tx: Tx, scope: ServiceOrderScope, rows: readonly OrderRow[]): Promise<ServiceOrder[]> {
    const ids = rows.map((row) => row.id);
    const items = await this.repository.listItems(tx, scope, ids);
    const acceptances = await this.repository.listAcceptances(tx, scope, ids);
    return rows.map((row) => orderView(row, items.filter((item) => item.orderId === row.id), acceptances.find((acceptance) => acceptance.orderId === row.id) ?? null));
  }

  async toOrder(tx: Tx, scope: ServiceOrderScope, row: OrderRow): Promise<ServiceOrder> {
    return (await this.toOrders(tx, scope, [row]))[0]!;
  }

  async toDetail(tx: Tx, scope: ServiceOrderScope, row: OrderRow): Promise<ServiceOrderDetail> {
    const order = await this.toOrder(tx, scope, row);
    const answers = await this.repository.listAnswers(tx, scope, row.id);
    const photos = await this.repository.listLiveAttachments(tx, scope, row.id, 'foto');
    // FIX-O7 (P-b): o nome do técnico (só o nome) para o detalhe mostrar no lugar do id.
    const technicianName = row.technicianMemberId === null ? null
      : (await this.repository.memberNames(tx, scope, [row.technicianMemberId])).get(row.technicianMemberId) ?? null;
    return {
      ...order,
      checklist: answers.map((answer): ChecklistAnswer => ({
        templateId: answer.templateId, itemKey: answer.itemKey, label: answer.label, type: answer.type, value: answer.value,
        answeredBy: answer.answeredBy, answeredAt: answer.answeredAt,
      })),
      photos: photos.map(photoView),
      technicianName,
    };
  }

  /** Conteúdo canônico do aceite, lido na transação de quem chama (dentro dela, para conferir). */
  async content(tx: Tx, scope: ServiceOrderScope, row: OrderRow): Promise<ServiceOrderContent> {
    const items = await this.repository.listItems(tx, scope, [row.id]);
    const answers = await this.repository.listAnswers(tx, scope, row.id);
    const photos = await this.repository.listLiveAttachments(tx, scope, row.id, 'foto');
    return {
      orderId: row.id,
      number: row.number,
      customerPartyId: row.customerPartyId,
      reportedIssue: row.reportedIssue,
      equipment: row.equipmentDescription === null ? null : { description: row.equipmentDescription, serial: row.equipmentSerial },
      diagnosis: row.diagnosis,
      items: items.map((item) => ({
        id: item.id, kind: item.kind, productId: item.productId, description: item.description, qtyMilli: item.qtyMilli,
        unitPriceCents: item.unitPriceCents, discountCents: item.discountCents, totalCents: item.totalCents, locationId: item.locationId,
      })),
      totalCents: row.totalCents,
      checklist: answers.map((answer) => ({ templateId: answer.templateId, itemKey: answer.itemKey, type: answer.type, value: answer.value })),
      photoIds: photos.map((photo) => photo.id),
    };
  }

  async audit(tx: Tx, ctx: ServiceOrderContext, action: string, recordId: string, summary: string, after: Record<string, unknown>): Promise<void> {
    await ctx.audit({ action, resource: 'service_orders', recordId, summary, after }, tx);
  }

  /** Apaga um objeto depois do COMMIT (ou depois de uma gravação que falhou). Falha só vai para o log, sem conteúdo. */
  async discardObject(objectKey: string, refs: Record<string, string>): Promise<void> {
    try {
      await this.deps.storage.deleteObject(objectKey);
    } catch (error) {
      this.deps.logger?.warn({ event: 'service_orders.storage_delete_failed', ...refs, code: (error as { code?: unknown })?.code ?? null },
        'o armazenamento não apagou o objeto da ordem de serviço');
    }
  }
}

export function photoView(row: { id: string; kind: ServiceOrderPhoto['kind']; mimeType: ServiceOrderPhoto['mimeType']; sha256: string; sizeBytes: number; createdBy: string; createdAt: string; removedAt: string | null }): ServiceOrderPhoto {
  return {
    id: row.id, kind: row.kind, mimeType: row.mimeType, sha256: row.sha256, sizeBytes: row.sizeBytes, retentionClass: 'ordem_servico',
    createdBy: row.createdBy, createdAt: row.createdAt, removedAt: row.removedAt,
  };
}

function acceptanceView(row: AcceptanceRow | null): Acceptance | null {
  if (!row) return null;
  return {
    id: row.id, kind: row.kind, signerName: row.signerName, signerDocument: row.signerDocument, signedAt: row.signedAt,
    contentSha256: row.contentSha256, signatureDocumentId: row.signatureAttachmentId, anonymized: row.anonymizedAt !== null,
  };
}

function orderView(row: OrderRow, items: readonly ItemRow[], acceptance: AcceptanceRow | null): ServiceOrder {
  return {
    id: row.id, number: row.number, customerPartyId: row.customerPartyId, technicianMemberId: row.technicianMemberId,
    vendorMemberId: row.vendorMemberId, businessUnitId: row.businessUnitId, status: row.status,
    equipment: row.equipmentDescription === null ? null : { description: row.equipmentDescription, serial: row.equipmentSerial },
    reportedIssue: row.reportedIssue, diagnosis: row.diagnosis,
    items: items.map((item) => ({
      id: item.id, kind: item.kind, productId: item.productId, description: item.description, qtyMilli: item.qtyMilli,
      unitPriceCents: item.unitPriceCents, discountCents: item.discountCents, totalCents: item.totalCents, locationId: item.locationId,
    })),
    totalCents: row.totalCents, version: row.version, acceptanceRequired: row.acceptanceRequired, acceptance: acceptanceView(acceptance),
    cancelReason: row.cancelReason, createdAt: row.createdAt, updatedAt: row.updatedAt, createdBy: row.createdBy,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Validação (fora da transação)
 * ---------------------------------------------------------------------------------------------- */

function text(value: unknown, min: number, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length >= min && trimmed.length <= max ? trimmed : null;
}

function requiredText(value: unknown, min: number, max: number, field: string): string {
  const result = text(value, min, max);
  if (result === null) throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { field }, `Campo ${field} fora das regras: use de ${min} a ${max} caracteres.`);
  return result;
}

function optionalText(value: unknown, max: number, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return requiredText(value, 1, max, field);
}

function memberOrNull(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !MEMBER_PATTERN.test(value)) {
    throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { field }, `Campo ${field} fora das regras: use o identificador da pessoa (até 200 caracteres, sem espaços).`);
  }
  return value;
}

function uuidOrNull(value: unknown, code: 'SERVICE_ORDER_ITEM_INVALID' | 'SERVICE_ORDER_CUSTOMER_NOT_FOUND' | 'SERVICE_ORDER_BUSINESS_UNIT_NOT_FOUND', field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw new ServiceOrderError(code, { field });
  return value.toLowerCase();
}

function prepareItems(items: readonly ServiceOrderItemInput[] | undefined): PreparedItem[] {
  if (items === undefined) return [];
  if (!Array.isArray(items) || items.length > MAX_ITEMS_PER_ORDER) {
    throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { field: 'itens', max: MAX_ITEMS_PER_ORDER });
  }
  return items.map((item, index): PreparedItem => {
    if (!item || typeof item !== 'object' || !(SERVICE_ORDER_ITEM_KINDS as readonly string[]).includes(item.kind)) {
      throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { index, field: 'tipo' });
    }
    const productId = uuidOrNull(item.productId, 'SERVICE_ORDER_ITEM_INVALID', 'produto');
    const locationId = uuidOrNull(item.locationId, 'SERVICE_ORDER_ITEM_INVALID', 'depósito');
    if (item.kind === 'peca' && productId === null) {
      throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { index, field: 'produto' }, 'A peça precisa de um produto do catálogo. Escolha o produto e tente de novo.');
    }
    if (item.kind !== 'peca' && locationId !== null) {
      throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { index, field: 'depósito' }, 'Só peça tem depósito. Tire o depósito do serviço ou da mão de obra.');
    }
    const discountCents = item.discountCents ?? 0;
    const totalCents = itemTotalCents({ qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, discountCents });
    return {
      id: item.id === undefined ? null : uuidOrNull(item.id, 'SERVICE_ORDER_ITEM_INVALID', 'id do item'),
      kind: item.kind, productId, description: requiredText(item.description, 1, 500, 'descrição do item'), qtyMilli: item.qtyMilli,
      unitPriceCents: item.unitPriceCents, discountCents, totalCents, locationId,
    };
  });
}

function prepareEquipment(value: ServiceOrderInput['equipment']): { description: string | null; serial: string | null } {
  if (value === undefined || value === null) return { description: null, serial: null };
  return { description: requiredText(value.description, 1, 200, 'equipamento'), serial: optionalText(value.serial, 100, 'número de série') };
}

function prepareReason(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return '';
  const reason = text(value, 3, 500);
  if (reason === null) throw new ServiceOrderError('SERVICE_ORDER_REASON_REQUIRED');
  return reason;
}

/* ------------------------------------------------------------------------------------------------
 * Serviço da OS
 * ---------------------------------------------------------------------------------------------- */

export class ServiceOrderService<Tx> {
  constructor(private readonly core: ServiceOrderCore<Tx>) {}

  private get repository() {
    return this.core.repository;
  }

  private async reachesCustomer(tx: Tx, ctx: ServiceOrderContext, partyId: string): Promise<boolean> {
    const party = await this.repository.findCustomer(tx, ctx, partyId);
    return party !== null && ctx.reachesParty?.(party) !== false;
  }

  /** Abre a OS (service_orders: criar). Mesma chave + mesmo corpo = a mesma OS (`replayed`). */
  async open(ctx: ServiceOrderContext, input: ServiceOrderInput, idempotencyKey: string): Promise<ServiceOrderResult> {
    const keyHash = this.core.keyHash(idempotencyKey);
    const customerPartyId = uuidOrNull(input?.customerPartyId, 'SERVICE_ORDER_CUSTOMER_NOT_FOUND', 'cliente');
    if (customerPartyId === null) throw new ServiceOrderError('SERVICE_ORDER_CUSTOMER_NOT_FOUND');
    let technicianMemberId = memberOrNull(input.technicianMemberId, 'técnico');
    let vendorMemberId = memberOrNull(input.vendorMemberId, 'vendedor');
    if (ctx.ownOnly && technicianMemberId !== ctx.actorId && vendorMemberId !== ctx.actorId) {
      // "Só os seus": a OS nasce sua (vendedor = quem abre), a menos que já seja o técnico.
      if (vendorMemberId !== null) throw new ServiceOrderError('ACCESS_OWN_ONLY');
      vendorMemberId = ctx.actorId;
    }
    technicianMemberId = technicianMemberId ?? null;
    const requestedUnit = uuidOrNull(input.businessUnitId, 'SERVICE_ORDER_BUSINESS_UNIT_NOT_FOUND', 'unidade');
    const businessUnitId = this.resolveUnit(ctx, requestedUnit);
    const equipment = prepareEquipment(input.equipment);
    const reportedIssue = requiredText(input.reportedIssue, 1, 2000, 'defeito relatado');
    const diagnosis = optionalText(input.diagnosis, 4000, 'diagnóstico');
    const items = prepareItems(input.items);
    if (items.some((item) => item.id !== null)) throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { field: 'id do item' });
    const totalCents = orderTotalCents(items);
    const fingerprint = fingerprintText(canonicalServiceOrderJson({
      customerPartyId, technicianMemberId, vendorMemberId, businessUnitId, equipment, reportedIssue, diagnosis,
      items: items.map(({ id: _id, ...item }) => item),
    }));

    const attempt = () => this.core.transaction(ctx, async (tx) => {
      const existing = await this.repository.findRequest(tx, ctx, keyHash);
      if (existing) {
        this.core.matchesRequest(existing, { operation: 'open', actorId: ctx.actorId, fingerprint });
        const row = await this.repository.findOrder(tx, ctx, existing.orderId, this.core.visibility(ctx), false);
        if (!row) throw new ServiceOrderError('SERVICE_ORDER_IDEMPOTENCY_CONFLICT');
        return { order: await this.core.toOrder(tx, ctx, row), replayed: true };
      }
      if (!(await this.reachesCustomer(tx, ctx, customerPartyId))) throw new ServiceOrderError('SERVICE_ORDER_CUSTOMER_NOT_FOUND');
      if (businessUnitId !== null && !(await this.repository.businessUnitExists(tx, ctx, businessUnitId))) throw new ServiceOrderError('SERVICE_ORDER_BUSINESS_UNIT_NOT_FOUND');
      await this.assertMembers(tx, ctx, [technicianMemberId, vendorMemberId]);
      await this.assertProducts(tx, ctx, items);
      const settings = await this.repository.getSettings(tx, ctx);
      const sequenceNumber = await this.repository.claimNumber(tx, ctx);
      const at = this.core.now();
      const row: OrderRow = {
        id: randomUUID(), number: `OS-${String(sequenceNumber).padStart(6, '0')}`, sequenceNumber, customerPartyId, technicianMemberId, vendorMemberId,
        businessUnitId, status: 'aberta', equipmentDescription: equipment.description, equipmentSerial: equipment.serial, reportedIssue, diagnosis,
        totalCents, acceptanceRequired: settings.acceptanceRequired, version: 1, cancelReason: null, createdAt: at, updatedAt: at, createdBy: ctx.actorId,
        updatedBy: ctx.actorId,
      };
      await this.repository.insertOrder(tx, ctx, row);
      await this.repository.insertItems(tx, ctx, items.map((item, position) => ({ ...item, id: randomUUID(), orderId: row.id, position })), ctx.actorId, at);
      await this.repository.insertRequest(tx, ctx, { keyHash, operation: 'open', fingerprint, orderId: row.id, actorId: ctx.actorId, createdAt: at });
      await this.core.recordEvent(tx, ctx, row.id, ctx.actorId, { kind: 'aberta', to: 'aberta', at });
      await this.core.audit(tx, ctx, 'service_orders.opened', row.id, `Ordem de serviço ${row.number} aberta.`, {
        number: row.number, status: row.status, totalCents, itemCount: items.length, technicianMemberId, vendorMemberId, businessUnitId,
      });
      return { order: await this.core.toOrder(tx, ctx, row), replayed: false };
    });
    try {
      return await attempt();
    } catch (error) {
      if (this.core.isRequestConflict(error)) return attempt();
      throw error;
    }
  }

  async get(ctx: ServiceOrderContext, id: string): Promise<ServiceOrderDetail> {
    return this.core.transaction(ctx, async (tx) => this.core.toDetail(tx, ctx, await this.core.loadVisible(tx, ctx, id, false)));
  }

  async list(ctx: ServiceOrderContext, query: ServiceOrderListQuery): Promise<ServiceOrderList> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);
    const offset = Math.max(Math.trunc(query.offset ?? 0), 0);
    const status = query.status?.filter((value) => (SERVICE_ORDER_STATUSES as readonly string[]).includes(value));
    return this.core.transaction(ctx, async (tx) => {
      const result = await this.repository.listOrders(tx, ctx, { ...query, ...(status ? { status } : {}), limit, offset }, this.core.visibility(ctx));
      return { orders: await this.core.toOrders(tx, ctx, result.rows), total: result.total, counts: result.counts };
    });
  }

  /** Edita (service_orders: editar) só até a execução; `expectedVersion` diferente → 409 SERVICE_ORDER_CONCURRENT_UPDATE. */
  async update(ctx: ServiceOrderContext, id: string, patch: ServiceOrderPatch, expectedVersion: number): Promise<ServiceOrderDetail> {
    const changes = this.preparePatch(patch);
    return this.core.transaction(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, id, true);
      if (row.version !== expectedVersion) throw new ServiceOrderError('SERVICE_ORDER_CONCURRENT_UPDATE', { currentVersion: row.version });
      if (!isEditableStatus(row.status)) throw new ServiceOrderError('SERVICE_ORDER_NOT_EDITABLE', { status: row.status });
      if (ctx.ownOnly && ((changes.technicianMemberId !== undefined && changes.technicianMemberId !== row.technicianMemberId)
        || (changes.vendorMemberId !== undefined && changes.vendorMemberId !== row.vendorMemberId))) {
        throw new ServiceOrderError('ACCESS_OWN_ONLY');
      }
      await this.assertMembers(tx, ctx, [
        changes.technicianMemberId !== row.technicianMemberId ? changes.technicianMemberId : null,
        changes.vendorMemberId !== row.vendorMemberId ? changes.vendorMemberId : null,
      ]);
      if (changes.customerPartyId !== undefined && changes.customerPartyId !== row.customerPartyId
        && !(await this.reachesCustomer(tx, ctx, changes.customerPartyId))) {
        throw new ServiceOrderError('SERVICE_ORDER_CUSTOMER_NOT_FOUND');
      }
      // R-SEG-19: as fotos da ordem seguem o cliente dela; com processo aberto, a troca as deixaria sem guarda.
      if (changes.customerPartyId !== undefined && changes.customerPartyId !== row.customerPartyId) {
        await this.core.deps.backend.assertNoLegalHold?.(tx, { tenantId: ctx.tenantId, companyId: ctx.companyId }, { partyIds: [row.customerPartyId] });
      }
      if (changes.businessUnitId !== undefined && changes.businessUnitId !== row.businessUnitId) {
        if (changes.businessUnitId !== null && ctx.unitIds !== null && !ctx.unitIds.includes(changes.businessUnitId)) throw new ServiceOrderError('SERVICE_ORDER_BUSINESS_UNIT_DENIED');
        if (changes.businessUnitId === null && ctx.unitIds !== null) throw new ServiceOrderError('SERVICE_ORDER_BUSINESS_UNIT_REQUIRED');
        if (changes.businessUnitId !== null && !(await this.repository.businessUnitExists(tx, ctx, changes.businessUnitId))) throw new ServiceOrderError('SERVICE_ORDER_BUSINESS_UNIT_NOT_FOUND');
      }
      const at = this.core.now();
      let totalCents = row.totalCents;
      let nextItems: ItemRow[] | null = null;
      if (changes.items !== undefined) {
        const current = await this.repository.listItems(tx, ctx, [row.id]);
        const currentIds = new Set(current.map((item) => item.id));
        if (changes.items.some((item) => item.id !== null && !currentIds.has(item.id))) throw new ServiceOrderError('SERVICE_ORDER_ITEM_NOT_FOUND');
        const keptIds = new Set(changes.items.map((item) => item.id).filter((value): value is string => value !== null));
        if (keptIds.size !== changes.items.filter((item) => item.id !== null).length) throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { field: 'id do item repetido' });
        await this.assertProducts(tx, ctx, changes.items);
        const next = changes.items.map((item, position): ItemRow => ({ ...item, id: item.id ?? randomUUID(), orderId: row.id, position }));
        // F5-E3: o item de mão de obra gerado pelo apontamento não se edita à mão (recusa antes de gravar).
        await this.core.deps.backend.execution?.beforeItemsChanged(tx, ctx, row, current, next, this.repository);
        nextItems = next;
        await this.repository.deleteItems(tx, ctx, row.id, current.filter((item) => !keptIds.has(item.id)).map((item) => item.id));
        await this.repository.updateItems(tx, ctx, next.filter((item) => currentIds.has(item.id)), ctx.actorId, at);
        await this.repository.insertItems(tx, ctx, next.filter((item) => !currentIds.has(item.id)), ctx.actorId, at);
        totalCents = orderTotalCents(next);
      }
      const { items: _items, equipment, ...header } = changes;
      const updated = await this.core.bumpVersion(tx, ctx, row, {
        ...header,
        ...(equipment !== undefined ? { equipmentDescription: equipment.description, equipmentSerial: equipment.serial } : {}),
        totalCents,
      });
      // F5-E3: OS em execução — reserva a peça nova e libera a que saiu ou mudou (T2–T5 depois da OS, T1).
      if (nextItems !== null) await this.core.deps.backend.execution?.afterItemsChanged(tx, ctx, updated, nextItems, this.repository);
      await this.core.recordEvent(tx, ctx, row.id, ctx.actorId, { kind: 'atualizada', at });
      await this.core.audit(tx, ctx, 'service_orders.updated', row.id, `Ordem de serviço ${row.number} alterada.`, {
        version: updated.version, totalCents, fields: Object.keys(patch).filter((field) => (patch as Record<string, unknown>)[field] !== undefined).sort(),
      });
      return this.core.toDetail(tx, ctx, updated);
    });
  }

  /** Muda de estado (service_orders: editar). Faturar é da E4 (409 SERVICE_ORDER_BILLING_REQUIRED). */
  async transition(ctx: ServiceOrderContext, id: string, to: ServiceOrderStatus, input: ServiceOrderTransitionInput = {}): Promise<ServiceOrderResult> {
    if (!(SERVICE_ORDER_STATUSES as readonly string[]).includes(to)) throw new ServiceOrderError('SERVICE_ORDER_INVALID_TRANSITION', { to });
    const reason = prepareReason(input.reason);
    const keyHash = input.idempotencyKey === undefined ? null : this.core.keyHash(input.idempotencyKey);
    const operation: RequestOperation = to === 'cancelada' ? 'cancel' : 'transition';
    const fingerprint = fingerprintText(canonicalServiceOrderJson({ to, reason: reason ?? null, expectedVersion: input.expectedVersion ?? null }));
    const attempt = () => this.core.transaction(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, id, true);
      if (keyHash !== null) {
        const existing = await this.repository.findRequest(tx, ctx, keyHash);
        if (existing && this.core.matchesRequest(existing, { operation, orderId: row.id, actorId: ctx.actorId, fingerprint })) {
          return { order: await this.core.toOrder(tx, ctx, row), replayed: true };
        }
      }
      if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
        throw new ServiceOrderError('SERVICE_ORDER_CONCURRENT_UPDATE', { currentVersion: row.version });
      }
      const updated = await this.transitionInTransaction(tx, ctx, row, to, { reason });
      if (keyHash !== null) await this.repository.insertRequest(tx, ctx, { keyHash, operation, fingerprint, orderId: row.id, actorId: ctx.actorId, createdAt: this.core.now() });
      return { order: await this.core.toOrder(tx, ctx, updated), replayed: false };
    });
    try {
      return await attempt();
    } catch (error) {
      if (this.core.isRequestConflict(error)) return attempt();
      throw error;
    }
  }

  /** Cancela (service_orders: excluir), com motivo. */
  async cancel(ctx: ServiceOrderContext, id: string, input: ServiceOrderTransitionInput & { reason: string }): Promise<ServiceOrderResult> {
    return this.transition(ctx, id, 'cancelada', input);
  }

  /**
   * Porta para E3/E4: a mudança de estado na transação de quem chama, com a OS JÁ travada (T1) e visível. Confere a
   * tabela de transições, o motivo, o aceite exigido e grava versão + 1, evento e trilha. `allowBilling` só pela E4.
   */
  async transitionInTransaction(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, to: ServiceOrderStatus, options: { reason?: string | null; allowBilling?: boolean; hasAcceptance?: boolean; auditAfter?: Record<string, unknown> } = {}): Promise<OrderRow> {
    if (to === 'faturada' && options.allowBilling !== true) throw new ServiceOrderError('SERVICE_ORDER_BILLING_REQUIRED');
    assertServiceOrderTransition(row.status, to);
    const reason = options.reason ?? null;
    if (transitionNeedsReason(row.status, to) && (reason === null || reason.trim().length < 3)) throw new ServiceOrderError('SERVICE_ORDER_REASON_REQUIRED');
    if (to === 'aguardando_aceite' || to === 'concluida') await this.assertRequiredChecklistAnswered(tx, ctx, row);
    if (to === 'concluida' && row.acceptanceRequired && options.hasAcceptance !== true) {
      const [acceptance] = await this.repository.listAcceptances(tx, ctx, [row.id]);
      if (!acceptance) throw new ServiceOrderError('SERVICE_ORDER_ACCEPTANCE_REQUIRED');
    }
    const execution = this.core.deps.backend.execution;
    // F5-E3: recusas da execução (cronômetro correndo) antes de gravar.
    await execution?.beforeTransition(tx, ctx, row, to, this.repository);
    const at = this.core.now();
    const updated = await this.core.bumpVersion(tx, ctx, row, { status: to, ...(to === 'cancelada' ? { cancelReason: reason } : {}) });
    // F5-E3: peças no estoque (reserva na execução, consumo na conclusão, liberação/estorno no cancelamento), apontamentos e
    // agendamento — depois da OS (T1) e antes das inserções de evento e trilha.
    await execution?.afterTransition(tx, ctx, row, updated, this.repository);
    await this.core.recordEvent(tx, ctx, row.id, ctx.actorId, { kind: options.hasAcceptance ? 'aceite' : 'transicao', from: row.status, to, reason: reason || null, at });
    await this.core.audit(tx, ctx, options.hasAcceptance ? 'service_orders.accepted' : 'service_orders.status_changed', row.id,
      `Ordem de serviço ${row.number}: ${row.status} → ${to}.`, { from: row.status, to, version: updated.version, ...options.auditAfter });
    return updated;
  }

  /**
   * JUNCAO-O11 (REQ-F5-081, Ruling R-JO11-2): item OBRIGATÓRIO do checklist em branco impede sair da execução (→ aguardando_aceite)
   * e concluir (→ concluida, também pelo aceite). Vale para cada modelo ATIVO que a OS começou a responder (a OS não guarda modelo
   * na abertura: o modelo "em uso" é o que tem resposta nela) — o caso real é o modelo que ganhou um obrigatório depois das
   * respostas (salvar o checklist já exige os obrigatórios, FIX-O11C). Modelo desativado não trava (não recebe resposta nova).
   * Recusa 409 SERVICE_ORDER_CHECKLIST_REQUIRED_PENDING (pt-BR, com os itens) antes de gravar.
   */
  private async assertRequiredChecklistAnswered(tx: Tx, ctx: ServiceOrderContext, row: OrderRow): Promise<void> {
    const answers = await this.repository.listAnswers(tx, ctx, row.id);
    if (answers.length === 0) return;
    // FIX-O12D (T-O11-04): a resposta guarda o TIPO do momento; se o modelo trocou o tipo do item, ela não cobre o obrigatório de hoje.
    const answeredByTemplate = new Map<string, Map<string, ChecklistItemType>>();
    for (const answer of answers) answeredByTemplate.set(answer.templateId, (answeredByTemplate.get(answer.templateId) ?? new Map()).set(answer.itemKey, answer.type));
    const pending: Array<{ templateId: string; templateName: string; itemKey: string; label: string }> = [];
    for (const templateId of [...answeredByTemplate.keys()].sort()) {
      const template = await this.repository.findTemplate(tx, ctx, templateId);
      if (!template || !template.active) continue;
      const answered = answeredByTemplate.get(templateId)!;
      for (const item of template.items) {
        if (item.required && answered.get(item.key) !== item.type) pending.push({ templateId, templateName: template.name, itemKey: item.key, label: item.label });
      }
    }
    if (pending.length === 0) return;
    const labels = pending.slice(0, 5).map((item) => `"${item.label}"`).join(', ');
    throw new ServiceOrderError('SERVICE_ORDER_CHECKLIST_REQUIRED_PENDING', { pending: pending.slice(0, 20), pendingCount: pending.length },
      `Responda no checklist ${pending.length === 1 ? 'o item obrigatório' : 'os itens obrigatórios'} ${labels}${pending.length > 5 ? ' e outros' : ''} antes de concluir a ordem de serviço.`);
  }

  /** Porta para E3/E4: trava a OS visível (T1) na transação de quem chama. */
  async lockForUpdate(tx: Tx, ctx: ServiceOrderContext, id: string): Promise<OrderRow> {
    return this.core.loadVisible(tx, ctx, id, true);
  }

  async events(ctx: ServiceOrderContext, id: string): Promise<ServiceOrderEvent[]> {
    return this.core.transaction(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, id, false);
      return (await this.repository.listEvents(tx, ctx, row.id)).map(({ orderId: _orderId, ...event }) => event);
    });
  }

  async settings(ctx: ServiceOrderContext): Promise<ServiceOrderSettings> {
    return this.core.transaction(ctx, (tx) => this.repository.getSettings(tx, ctx));
  }

  /**
   * FIX-O7 (P-b): técnicos para o formulário da OS — os membros ativos da empresa (os mesmos que `assertMembers` aceita), só id e
   * nome, por nome (ordem do português) e id. Cadastro de trabalho: sem filtro de "só os seus" nem de unidade (não há valor nem
   * dado de outra pessoa além do nome). Sem nome cadastrado: "Pessoa sem nome cadastrado".
   */
  async technicians(ctx: ServiceOrderContext): Promise<ServiceOrderTechnician[]> {
    const members = await this.core.transaction(ctx, (tx) => this.repository.listMembers(tx, ctx));
    const collator = new Intl.Collator('pt-BR', { sensitivity: 'base' });
    return members.map((member) => ({ id: member.id, name: member.name ?? UNNAMED_MEMBER }))
      .sort((left, right) => collator.compare(left.name, right.name) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  }

  /** Regra da empresa (vale para as OS abertas depois dela). */
  async updateSettings(ctx: ServiceOrderContext, settings: ServiceOrderSettings): Promise<ServiceOrderSettings> {
    if (typeof settings?.acceptanceRequired !== 'boolean') throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { field: 'acceptanceRequired' }, 'Informe se a empresa exige o aceite do cliente (sim ou não).');
    return this.core.transaction(ctx, async (tx) => {
      const before = await this.repository.getSettings(tx, ctx);
      await this.repository.saveSettings(tx, ctx, { acceptanceRequired: settings.acceptanceRequired }, ctx.actorId, this.core.now());
      await ctx.audit({
        action: 'service_orders.settings_updated', resource: 'service_orders', summary: 'Regra de aceite das ordens de serviço alterada.',
        before: { acceptanceRequired: before.acceptanceRequired }, after: { acceptanceRequired: settings.acceptanceRequired },
      }, tx);
      return { acceptanceRequired: settings.acceptanceRequired };
    });
  }

  /**
   * Unidade da OS nova. `null` (empresa inteira) = a pedida; com unidades, a pedida precisa ser uma delas e, sem pedido,
   * vale a única (mais de uma → escolha obrigatória). FIX-F5-O1: sem nenhuma unidade (`[]`), a OS nasce sem unidade e
   * pedir uma unidade é recusado (antes, `[]` recusava tudo e a rota trocava `[]` por "empresa inteira").
   */
  private resolveUnit(ctx: ServiceOrderContext, requested: string | null): string | null {
    if (ctx.unitIds === null) return requested;
    if (requested !== null) {
      if (!ctx.unitIds.includes(requested)) throw new ServiceOrderError('SERVICE_ORDER_BUSINESS_UNIT_DENIED');
      return requested;
    }
    if (ctx.unitIds.length === 0) return null;
    if (ctx.unitIds.length === 1) return ctx.unitIds[0]!;
    throw new ServiceOrderError('SERVICE_ORDER_BUSINESS_UNIT_REQUIRED');
  }

  /** FIX-F5-O1: técnico e vendedor são membros ativos da empresa. Quem age já é (a sessão foi resolvida nesta empresa). */
  private async assertMembers(tx: Tx, ctx: ServiceOrderContext, memberIds: ReadonlyArray<string | null | undefined>): Promise<void> {
    const ids = memberIds.filter((id): id is string => typeof id === 'string' && id !== ctx.actorId);
    if (ids.length > 0 && (await this.repository.missingMembers(tx, ctx, ids)).length > 0) throw new ServiceOrderError('SERVICE_ORDER_MEMBER_NOT_FOUND');
  }

  private async assertProducts(tx: Tx, scope: ServiceOrderScope, items: readonly PreparedItem[]): Promise<void> {
    const productIds = items.map((item) => item.productId).filter((value): value is string => value !== null);
    if ((await this.repository.missingProducts(tx, scope, productIds)).length > 0) throw new ServiceOrderError('SERVICE_ORDER_PRODUCT_NOT_FOUND');
  }

  private preparePatch(patch: ServiceOrderPatch): {
    customerPartyId?: string; technicianMemberId?: string | null; vendorMemberId?: string | null; businessUnitId?: string | null;
    equipment?: { description: string | null; serial: string | null }; reportedIssue?: string; diagnosis?: string | null; items?: PreparedItem[];
  } {
    if (!patch || typeof patch !== 'object') throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { field: 'corpo' });
    const result: ReturnType<ServiceOrderService<Tx>['preparePatch']> = {};
    if (patch.customerPartyId !== undefined) {
      const customer = uuidOrNull(patch.customerPartyId, 'SERVICE_ORDER_CUSTOMER_NOT_FOUND', 'cliente');
      if (customer === null) throw new ServiceOrderError('SERVICE_ORDER_CUSTOMER_NOT_FOUND');
      result.customerPartyId = customer;
    }
    if (patch.technicianMemberId !== undefined) result.technicianMemberId = memberOrNull(patch.technicianMemberId, 'técnico');
    if (patch.vendorMemberId !== undefined) result.vendorMemberId = memberOrNull(patch.vendorMemberId, 'vendedor');
    if (patch.businessUnitId !== undefined) result.businessUnitId = uuidOrNull(patch.businessUnitId, 'SERVICE_ORDER_BUSINESS_UNIT_NOT_FOUND', 'unidade');
    if (patch.equipment !== undefined) result.equipment = prepareEquipment(patch.equipment);
    if (patch.reportedIssue !== undefined) result.reportedIssue = requiredText(patch.reportedIssue, 1, 2000, 'defeito relatado');
    if (patch.diagnosis !== undefined) result.diagnosis = optionalText(patch.diagnosis, 4000, 'diagnóstico');
    if (patch.items !== undefined) result.items = prepareItems(patch.items);
    return result;
  }
}
