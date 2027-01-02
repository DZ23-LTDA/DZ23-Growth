import { createHash, randomUUID } from 'node:crypto';

import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { isTransientDatabaseError } from '../../accounting-events/event-cursor.js';
import { PlanLicenseRequiredError } from '../../billing/usage/plan-limit.service.js';
import { expandKitComponents, isInventoryLedgerError } from '../../inventory/ledger/index.js';
import { buildPosOutboxEffectKey } from '../pos.integration-outbox.js';
import {
  unsavedPosSale,
  SaleV2Error,
  SaleV2Service,
  canonicalJson,
  checkPayments,
  computeSaleTotals,
  deriveSaleIdempotencyKey,
  normalizedClientId,
  requireCancelReason,
  saleV2Fingerprint,
} from '../sales-v2/index.js';
import {
  CLOCK_TOLERANCE_MS,
  OFFLINE_PAYMENT_METHODS,
  OFFLINE_QUEUE_MAX_AGE_MS,
  OFFLINE_QUEUE_MAX_SALES,
  OFFLINE_REFUSAL_MESSAGES,
  OFFLINE_UNUSUAL_DAYS,
  OfflineSyncError,
  isOfflineSaleWithinTolerance,
} from './offline-sync.types.js';
import { requiredApproval, waiting } from './offline-sale-approval.js';
import { offlineQueueMaxCents, unusualReasons, visibleConflicts } from './offline-sale-unusual.js';

import type { PublicBuyerRefusal } from '../../../../shared/src/public-buyer.js';
import type { RoundedToZeroComponent, StockMovementRequest } from '../../inventory/ledger/index.js';
import type { SaleTaxesOnTop } from '../../sales/sale-price.port.js';
import type { KitComposition, SaleV2ActorContext, SaleV2CatalogProduct, SaleV2Scope, SaleV2ServiceOptions, SaleV2ShiftRow, SaleV2Terminal } from '../sales-v2/index.js';
import type {
  OfflineApprovalDecision,
  OfflineApprovalState,
  OfflineConflict,
  OfflineResolvePreview,
  OfflineResolveAction,
  OfflineSaleApproval,
  OfflineSaleInput,
  OfflineSaleRow,
  OfflineSaleState,
  OfflineSaleView,
  OfflineSubmitResult,
  OfflineSyncBackend,
  PosDeviceRow,
} from './offline-sync.types.js';

/**
 * F5-D6 (ADR-0008 §2.6–§2.10): a venda offline chega pela fila do aparelho e o servidor decide (sem last-write-wins).
 *
 * "Preparar fora, conferir dentro":
 *   FORA (transação curta de leitura): a linha offline já gravada (mesmo aparelho e `clientSaleId` → a mesma resposta), a chave da
 *   empresa (`offline_sales_enabled`), o aparelho, as formas (só dinheiro e Pix; sem desconto manual), o terminal e o turno que a
 *   venda TRAZ (não o aberto agora), "só os seus", a reivindicação online com a mesma chave derivada (a venda online que deu timeout
 *   e foi para a fila NÃO duplica), totais em centavos, catálogo e kits, relógio. Recusa de negócio → linha `recusada` gravada
 *   numa transação própria, com o corpo (nunca descartada).
 *   DENTRO (uma transação da empresa, a MESMA ordem da venda v2 da D3 — ADR-0008 §2.3 / ADR-0007 T1…T7):
 *     T1 reivindicação da chave `pos-v2:<deviceId>:<clientSaleId>` + impressão digital;
 *     T2–T5 `StockLedgerPort.post` dentro de um SAVEPOINT: sem saldo → volta ao savepoint (as travas de estoque tomadas depois
 *        dele são desfeitas) e a venda segue com TODOS os itens `stock_pending` (tudo ou nada; nada negativo);
 *     T6 turno `FOR SHARE` por ÚLTIMO: aberto/fechando → normal; fechado/divergente (só por fechamento forçado) → `late_sync` e
 *        evento `venda_apos_fechamento` (o fechamento gravado não muda);
 *     T7 venda, pagamentos, dinheiro do turno, financeiro da F3, outbox, espelho em Vendas, `sold_at`, linha offline e trilha.
 */

export interface OfflineSyncServiceOptions {
  now?: () => Date;
  /** R27: o mesmo da venda com internet (`SaleV2ServiceOptions.taxes`). */
  taxes?: SaleV2ServiceOptions['taxes'];
  /** R27: o mesmo da venda com internet, no dia em que a venda aconteceu. Aqui avisa, não recusa. */
  buyerRefusal?: (scope: SaleV2Scope, partyId: string, at: Date) => Promise<PublicBuyerRefusal | null>;
}

/** Conflitos de estoque que viram pendência (a venda já aconteceu; ADR-0008 §2.8). */
const STOCK_PENDING_CODES = new Set(['INVENTORY_INSUFFICIENT_STOCK', 'INVENTORY_LOT_EXPIRED']);
/** Erros de concorrência: a resposta é HTTP 409 e o aparelho tenta de novo (nada é recusado). */
const RETRY_CODES = new Set(['POS_SALE_CONCURRENT_UPDATE', 'POS_FINALIZE_IN_PROGRESS', 'INVENTORY_CONCURRENT_UPDATE', 'POS_OFFLINE_CONCURRENT_UPDATE',
  'POS_SHIFT_CONCURRENT_UPDATE', 'POS_TEF_CONCURRENT_UPDATE']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const lower = (value: string) => value.toLowerCase();
const reais = (cents: number): number => cents / 100;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const trimmed = (value: string | undefined | null): string | null => {
  if (value === undefined || value === null) return null;
  const text = value.trim();
  return text.length === 0 ? null : text;
};

/** Recusa de negócio decidida DENTRO da transação: desfaz tudo e grava a linha `recusada` numa transação própria. */
class Refusal extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? OFFLINE_REFUSAL_MESSAGES[code] ?? 'A venda offline foi recusada pelo servidor.');
  }
}

/** Erro de negócio (4xx com código) que vira recusa guardada; 401/403 e concorrência sobem (o aparelho para ou tenta de novo). */
function businessRefusal(error: unknown): { code: string; message: string } | null {
  if (error instanceof AccessDeniedError) return null;
  const failure = error as { code?: unknown; statusCode?: unknown; message?: unknown };
  if (typeof failure.code !== 'string' || typeof failure.statusCode !== 'number') return null;
  if (failure.statusCode < 400 || failure.statusCode >= 500 || failure.statusCode === 401 || failure.statusCode === 403) return null;
  if (RETRY_CODES.has(failure.code) || failure.code.endsWith('_CONCURRENT_UPDATE')) return null;
  return { code: failure.code, message: typeof failure.message === 'string' ? failure.message : 'A venda offline foi recusada pelo servidor.' };
}

function requireAuditDecision(ctx: SaleV2ActorContext): void {
  if (ctx.audit !== null && typeof ctx.audit !== 'function') throw new Error('POS_OFFLINE_AUDIT_DECISION_REQUIRED');
}

function requireReason(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < 10 || text.length > 500) throw new OfflineSyncError('POS_OFFLINE_REASON_REQUIRED');
  return text;
}

interface CatalogLine { item: OfflineSaleInput['items'][number]; product: SaleV2CatalogProduct; missing: boolean; priceDivergenceCents: number | null }

interface Prepared {
  key: string;
  fingerprint: string;
  saleId: string;
  device: PosDeviceRow;
  terminal: SaleV2Terminal;
  shift: SaleV2ShiftRow;
  totals: ReturnType<typeof computeSaleTotals>;
  payments: ReturnType<typeof checkPayments>;
  lines: CatalogLine[];
  components: ReadonlyMap<string, NonNullable<KitComposition>>;
  physical: Array<{ productId: string; lotId: string | null; qtyMilli: number }>;
  roundedToZero: RoundedToZeroComponent[];
  missing: string[];
  conflicts: OfflineConflict[];
  /** SEG-13: abaixo da alçada de desconto (nulo = não precisa de aprovação). */
  approval: OfflineSaleApproval | null;
  /** FIX-O14C: o cliente que vale na venda (nulo = consumidor final ou cliente que não existe mais nesta empresa). */
  clientId: string | null;
  businessSoldAt: string;
  inventoryKey: string;
  financeKey: string;
}

interface Envelope {
  deviceId: string;
  clientSaleId: string;
  fingerprint: string;
  soldAt: string;
  payload: Record<string, unknown>;
  /** SEG-13: aviso para o dono (vazio = venda dentro do costume). */
  unusual: OfflineConflict[];
}

export class OfflineSyncService<Tx = unknown> {
  private readonly now: () => Date;
  private readonly sales: SaleV2Service<Tx>;

  constructor(private readonly backend: OfflineSyncBackend<Tx>, private readonly options: OfflineSyncServiceOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.sales = new SaleV2Service<Tx>(backend.sales, { now: this.now });
  }

  /* ------------------------------------------------------------------------------------------
   * Aparelho
   * ---------------------------------------------------------------------------------------- */

  /** `POST /api/pos/v2/devices` (pos.create): só com a venda offline ligada; trocar de terminal só com a fila vazia. */
  async registerDevice(ctx: SaleV2ActorContext, input: { deviceId: string; terminalId: string }): Promise<{ device: PosDeviceRow; replayed: boolean }> {
    requireAuditDecision(ctx);
    if (!isUuid(input.deviceId) || !isUuid(input.terminalId)) throw new OfflineSyncError('POS_OFFLINE_INVALID', 'Aparelho e terminal: use ids no formato UUID.');
    return this.run(ctx.scope, async (tx) => {
      const { offlineSalesEnabled } = await this.backend.repository.settings(tx, ctx.scope);
      if (!offlineSalesEnabled) throw new OfflineSyncError('POS_OFFLINE_DISABLED');
      const terminal = await this.backend.sales.repository.terminal(tx, ctx.scope, input.terminalId);
      if (!terminal) throw new OfflineSyncError('POS_TERMINAL_NOT_FOUND');
      if (!terminal.active) throw new OfflineSyncError('POS_TERMINAL_INACTIVE');
      let existing = await this.backend.repository.device(tx, ctx.scope, input.deviceId, 'update');
      if (!existing) {
        const device = await this.backend.repository.insertDevice(tx, ctx.scope, { deviceId: input.deviceId, terminalId: terminal.id, actorId: ctx.actorId });
        if (device) {
          await this.audit(ctx, tx, { action: 'pos.device.registered', resource: 'pos_devices', recordId: device.id,
            summary: 'Aparelho registrado para a venda offline do caixa', after: { deviceId: device.deviceId, terminalId: device.terminalId } });
          return { device, replayed: false };
        }
        // FIX-F6-RISCO: outra aba registrou este aparelho no meio. Ele é relido travado e segue a regra de aparelho já registrado (antes a
        // resposta era sucesso com o terminal da OUTRA aba, e a trilha ganhava um registro repetido).
        existing = await this.backend.repository.device(tx, ctx.scope, input.deviceId, 'update');
        if (!existing) throw new OfflineSyncError('POS_DEVICE_NOT_REGISTERED');
      }
      if (!existing.active) throw new OfflineSyncError('POS_DEVICE_DEACTIVATED');
      if (existing.terminalId === lower(terminal.id)) return { device: existing, replayed: true };
      if (existing.pendingCount > 0 || existing.oldestSoldAt !== null) {
        throw new OfflineSyncError('POS_DEVICE_QUEUE_NOT_EMPTY', undefined, { pendingCount: existing.pendingCount, oldestSoldAt: existing.oldestSoldAt });
      }
      const moved = await this.backend.repository.updateDevice(tx, ctx.scope, input.deviceId, { terminalId: terminal.id, actorId: ctx.actorId });
      if (!moved) throw new OfflineSyncError('POS_DEVICE_NOT_REGISTERED');
      await this.audit(ctx, tx, { action: 'pos.device.registered', resource: 'pos_devices', recordId: moved.id,
        summary: 'Aparelho do caixa ligado a outro terminal (fila vazia)', before: { terminalId: existing.terminalId }, after: { terminalId: moved.terminalId } });
      return { device: moved, replayed: false };
    });
  }

  /** Desativar (pos.approve, empresa inteira): a venda offline do aparelho passa a ser recusada (guardada). */
  async deactivateDevice(ctx: SaleV2ActorContext, deviceId: string, input: { reason: string }): Promise<PosDeviceRow> {
    requireAuditDecision(ctx);
    const reason = requireReason(input.reason);
    return this.run(ctx.scope, async (tx) => {
      const device = isUuid(deviceId) ? await this.backend.repository.device(tx, ctx.scope, deviceId, 'update') : null;
      if (!device) throw new OfflineSyncError('POS_DEVICE_NOT_REGISTERED');
      if (!device.active) return device;
      const updated = await this.backend.repository.updateDevice(tx, ctx.scope, deviceId, {
        active: false, deactivatedAt: this.now().toISOString(), deactivatedBy: ctx.actorId, actorId: ctx.actorId,
      });
      if (!updated) throw new OfflineSyncError('POS_DEVICE_NOT_REGISTERED');
      await this.audit(ctx, tx, { action: 'pos.device.deactivated', resource: 'pos_devices', recordId: updated.id,
        summary: `Aparelho do caixa desativado. Motivo: ${reason}`, before: { active: true, pendingCount: device.pendingCount, lastHeartbeatAt: device.lastHeartbeatAt },
        after: { active: false, motivo: reason } });
      return updated;
    });
  }

  /** Heartbeat (pos.create): a cada 60 s, ao reconectar e ao fim da rodada. Telemetria: sem trilha. */
  async heartbeat(ctx: SaleV2ActorContext, deviceId: string, input: { terminalId: string; pendingCount: number; oldestSoldAt: string | null }): Promise<{
    device: PosDeviceRow; offlineSalesEnabled: boolean; serverTime: string; queueMaxCents: number;
  }> {
    if (!Number.isSafeInteger(input.pendingCount) || input.pendingCount < 0 || input.pendingCount > 100_000) {
      throw new OfflineSyncError('POS_OFFLINE_INVALID', 'Pendências do aparelho: use um número inteiro de 0 a 100000.');
    }
    if (input.oldestSoldAt !== null && Number.isNaN(Date.parse(input.oldestSoldAt))) throw new OfflineSyncError('POS_OFFLINE_INVALID', 'Venda mais antiga da fila: use data e hora ISO.');
    if (!isUuid(input.terminalId)) throw new OfflineSyncError('POS_OFFLINE_INVALID', 'Terminal: use o id no formato UUID.');
    const at = this.now().toISOString();
    return this.run(ctx.scope, async (tx) => {
      // FIX-F6-RISCO: travado antes de conferir. Sem a trava, a troca de terminal no meio deixava a fila gravada no terminal novo, e o
      // fechamento do antigo (que lê a fila por terminal) não a via.
      const device = isUuid(deviceId) ? await this.backend.repository.device(tx, ctx.scope, deviceId, 'update') : null;
      if (!device) throw new OfflineSyncError('POS_DEVICE_NOT_REGISTERED');
      if (!device.active) throw new OfflineSyncError('POS_DEVICE_DEACTIVATED');
      if (device.terminalId !== lower(input.terminalId)) throw new OfflineSyncError('POS_DEVICE_TERMINAL_MISMATCH');
      const updated = await this.backend.repository.heartbeat(tx, ctx.scope, deviceId, {
        at, pendingCount: input.pendingCount, oldestSoldAt: input.oldestSoldAt === null ? null : new Date(input.oldestSoldAt).toISOString(), actorId: ctx.actorId,
      });
      if (!updated) throw new OfflineSyncError('POS_DEVICE_NOT_REGISTERED');
      const { offlineSalesEnabled } = await this.backend.repository.settings(tx, ctx.scope);
      const habits = await this.backend.repository.habits(tx, ctx.scope, deviceId, new Date(Date.parse(at) - OFFLINE_QUEUE_MAX_AGE_MS).toISOString());
      return { device: updated, offlineSalesEnabled, serverTime: at, queueMaxCents: offlineQueueMaxCents(habits) };
    });
  }

  /** Aparelhos (pos.view), para a tela de pendências e o gerente; ordem estável. */
  async listDevices(ctx: SaleV2ActorContext, terminalId: string): Promise<PosDeviceRow[]> {
    if (!isUuid(terminalId)) throw new OfflineSyncError('POS_OFFLINE_INVALID', 'Terminal: use o id no formato UUID.');
    return this.run(ctx.scope, (tx) => this.backend.repository.devicesOfTerminal(tx, ctx.scope, terminalId));
  }

  /* ------------------------------------------------------------------------------------------
   * Sincronização de uma venda
   * ---------------------------------------------------------------------------------------- */

  /** `accessLostAt`: a empresa está sem assinatura desde então; só entra o que já estava na fila do aparelho. */
  async submit(ctx: SaleV2ActorContext, deviceId: string, input: OfflineSaleInput, options: { accessLostAt?: string | undefined } = {}): Promise<OfflineSubmitResult> {
    requireAuditDecision(ctx);
    if (!isUuid(deviceId) || !isUuid(input.deviceId) || lower(deviceId) !== lower(input.deviceId)) {
      throw new OfflineSyncError('POS_OFFLINE_INVALID', 'O aparelho do corpo (deviceId) tem de ser o mesmo do endereço. Atualize o caixa e tente de novo.');
    }
    if (!isUuid(input.clientSaleId)) throw new OfflineSyncError('POS_OFFLINE_INVALID', 'Venda: use o clientSaleId no formato UUID.');
    const soldAtMs = Date.parse(input.offline?.soldAt ?? '');
    if (Number.isNaN(soldAtMs)) throw new OfflineSyncError('POS_OFFLINE_INVALID', 'Data da venda offline (soldAt): use data e hora ISO com fuso.');
    const rawEnvelope: Envelope = {
      deviceId: lower(deviceId), clientSaleId: lower(input.clientSaleId), fingerprint: saleV2Fingerprint(input), soldAt: new Date(soldAtMs).toISOString(),
      payload: storedPayload(input), unusual: [],
    };
    const key = deriveSaleIdempotencyKey(input.deviceId, input.clientSaleId);
    const { repository: offline } = this.backend;
    const { repository } = this.backend.sales;

    const read = await this.run(ctx.scope, async (tx) => {
      const existing = await offline.offlineSale(tx, ctx.scope, rawEnvelope.deviceId, rawEnvelope.clientSaleId);
      if (existing) return { existing };
      const settings = await offline.settings(tx, ctx.scope);
      const device = await offline.device(tx, ctx.scope, rawEnvelope.deviceId, 'none');
      if (options.accessLostAt) await this.requireOldQueue(tx, ctx.scope, device, rawEnvelope, options.accessLostAt);
      const terminal = isUuid(input.terminalId) ? await repository.terminal(tx, ctx.scope, input.terminalId) : null;
      const shift = isUuid(input.shiftId) ? await repository.shift(tx, ctx.scope, input.shiftId, 'none') : null;
      const window = shift ? await offline.shiftWindow(tx, ctx.scope, shift.id) : null;
      const day = shift && window ? await offline.saleDay(tx, ctx.scope, { shiftId: shift.id, soldOfflineAt: new Date(rawEnvelope.soldAt), now: this.options.now?.() }) : null;
      const prior = shift ? await repository.findClaim(tx, ctx.scope, shift.businessUnitId, key) : null;
      const catalog = await this.readCatalog(tx, ctx.scope, input.items);
      const maxDiscountBp = await repository.maxDiscountBp(tx, ctx.scope);
      // FIX-O13C (H-01): o cliente é o id de uma pessoa desta empresa (sem cliente = consumidor final).
      const client = normalizedClientId(input.clientId);
      const party = isUuid(client) ? await repository.findParty(tx, ctx.scope, client) : null;
      const clientKnown = client === null || (party !== null && ctx.reachesParty?.(party) !== false);
      const habits = await offline.habits(tx, ctx.scope, rawEnvelope.deviceId, new Date(this.now().getTime() - OFFLINE_QUEUE_MAX_AGE_MS).toISOString());
      return { existing: null, settings, device, terminal, shift, window, day, prior, catalog, maxDiscountBp, clientKnown, habits };
    });

    // Repetição do mesmo aparelho e venda: a mesma resposta (mesmo conteúdo) ou a recusa da segunda versão (a primeira vale).
    if (read.existing) return this.replayOf(read.existing, rawEnvelope.fingerprint);
    const { settings, device, terminal, shift, window, day, prior, catalog, maxDiscountBp, clientKnown, habits } = read;
    // FIX-O15C (R4-B-03, LGPD): em QUALQUER desfecho (aceita, recusada, vínculo com a venda online) o corpo guardado só leva o id de uma
    // pessoa DESTA empresa (minúsculo) ou nulo; o texto digitado (nome, CPF, id de outra empresa) nunca chega ao banco nem às listas.
    const declaredClient = normalizedClientId(input.clientId);
    const clientDropped = declaredClient !== null && !clientKnown;
    const reasons = unusualReasons({ sale: input, soldAt: rawEnvelope.soldAt, now: this.now(), device, window, habits, withoutLicense: options.accessLostAt !== undefined,
      // A venda que já tinha entrado com internet tem a chegada dela como prova.
      movedByTurn: !prior?.saleId && day?.movedFrom !== undefined });
    const envelope: Envelope = { ...rawEnvelope, unusual: reasons.length > 0 ? [{ kind: 'fora_do_normal', reasons }] : [], payload: { ...rawEnvelope.payload, clientId: declaredClient !== null && clientKnown ? declaredClient : null,
      ...(ctx.isOwner === true && shift?.createdBy === ctx.actorId ? { vendidaPeloDono: true } : {}) } };
    const unitOf = device?.businessUnitId ?? null;
    const refuse = (code: string, message?: string, where: { terminalId?: string | null; shift?: SaleV2ShiftRow | null } = {}) =>
      this.refuse(ctx, envelope, code, message ?? OFFLINE_REFUSAL_MESSAGES[code] ?? 'A venda offline foi recusada pelo servidor.', {
        terminalId: where.terminalId ?? null, shiftId: where.shift?.id ?? null, businessUnitId: where.shift ? where.shift.businessUnitId : unitOf,
        shiftOwnerId: where.shift?.createdBy ?? null,
      });

    if (!settings.offlineSalesEnabled) return refuse('POS_OFFLINE_DISABLED');
    if (!device || !device.active) return refuse('POS_DEVICE_NOT_REGISTERED');
    const methods = input.payments.map((payment) => payment.method);
    if (methods.some((method) => method === 'debito' || method === 'credito')) return refuse('POS_OFFLINE_CARD_NOT_ALLOWED');
    if (methods.some((method) => !OFFLINE_PAYMENT_METHODS.has(method))) return refuse('POS_OFFLINE_PAYMENT_METHOD_NOT_ALLOWED');
    if (input.discountCents > 0 || input.items.some((item) => item.discountCents > 0)) return refuse('POS_OFFLINE_DISCOUNT_NOT_ALLOWED');
    const sameTerminal = terminal !== null && lower(terminal.id) === device.terminalId && lower(input.terminalId) === device.terminalId;
    if (!sameTerminal || !shift || shift.terminalId === null || lower(shift.terminalId) !== device.terminalId || !window) {
      return refuse('POS_OFFLINE_SHIFT_UNKNOWN', undefined, { terminalId: sameTerminal ? terminal.id : null });
    }
    // "Só os seus": a venda do turno de outra pessoa não é desta sessão — 403 para a rodada (outra pessoa com permissão envia).
    this.requireOwner(ctx, shift.createdBy);
    const where = { terminalId: terminal.id, shift };
    if (prior?.saleId) {
      if (prior.fingerprint !== null && prior.fingerprint !== envelope.fingerprint) return refuse('POS_IDEMPOTENCY_CONFLICT', undefined, where);
      return this.linkExisting(ctx, envelope, prior.saleId, { terminalId: terminal.id, shift });
    }
    // FIX-O14C (R3-B-04): a venda offline já foi paga no aparelho; cliente que não existe mais (excluído, mesclado, de outra empresa
    // ou texto livre) NÃO derruba a venda: entra sem cliente, com o aviso `cliente_removido`. O texto digitado nunca é gravado (nem em
    // pos_sales.client_id, nem no corpo guardado, nem no aviso). A venda ONLINE continua 422 (o caixa limpa o cliente).
    let totals: ReturnType<typeof computeSaleTotals>;
    let payments: ReturnType<typeof checkPayments>;
    try {
      totals = computeSaleTotals(input.items, input.discountCents);
      payments = checkPayments(input.payments, input.changeCents, totals.totalCents);
    } catch (error) {
      const refusal = businessRefusal(error);
      if (refusal) return refuse(refusal.code, refusal.message, where);
      throw error;
    }
    if (catalog.kitError) return refuse(catalog.kitError.code, catalog.kitError.message, where);

    const conflicts: OfflineConflict[] = [];
    for (const line of catalog.lines) {
      if (line.missing || line.priceDivergenceCents === null) continue;
      conflicts.push({ kind: 'preco', productId: line.product.id, catalogCents: line.product.priceCents, chargedCents: line.item.unitPriceCents, divergenceCents: line.priceDivergenceCents });
    }
    const businessSoldAt = this.businessSoldAt(envelope.soldAt, window);
    if (businessSoldAt !== envelope.soldAt) conflicts.push({ kind: 'relogio_divergente', declaredSoldAt: envelope.soldAt, businessSoldAt });
    if (clientDropped) conflicts.push({ kind: 'cliente_removido' });
    conflicts.push(...envelope.unusual);
    // Quem pode aprovar e vendeu no próprio turno não espera, como na venda com internet. Quem só envia a fila de outra pessoa não a dispensa.
    const ownShift = shift.createdBy === ctx.actorId;
    const belowLimit = ctx.canApproveDiscount === true && ownShift ? null : requiredApproval(catalog.lines, maxDiscountBp);
    // SEG-13: a venda fora do normal entra e fica a conferir, mesmo no preço certo. O dono que vendeu no próprio turno já é quem confere.
    const approval = belowLimit ?? (reasons.length > 0 && !(ctx.isOwner === true && ownShift) ? waiting(0) : null);
    // A venda já foi paga: se esta pergunta falhar, ela entra do mesmo jeito, e a nota confere de novo.
    const refusedBuyer = clientDropped || !declaredClient ? null : await this.options.buyerRefusal?.(ctx.scope, declaredClient, new Date(businessSoldAt)).catch(() => null);
    if (refusedBuyer) conflicts.push({ kind: 'comprador_publico', code: refusedBuyer.code, message: refusedBuyer.message, nextStep: refusedBuyer.nextStep });
    const saleId = randomUUID();
    const unit = shift.businessUnitId ?? undefined;
    const prepared: Prepared = {
      key, fingerprint: envelope.fingerprint, saleId, device, terminal, shift, totals, payments, lines: catalog.lines, components: catalog.components, physical: catalog.physical,
      roundedToZero: catalog.roundedToZero(saleId), missing: catalog.missing, conflicts, approval, businessSoldAt, clientId: clientDropped ? null : declaredClient,
      inventoryKey: buildPosOutboxEffectKey({ ...ctx.scope, ...(unit ? { businessUnitId: unit } : {}), saleId, integration: 'inventory' }),
      financeKey: buildPosOutboxEffectKey({ ...ctx.scope, ...(unit ? { businessUnitId: unit } : {}), saleId, integration: 'finance' }),
    };
    // R27: vale o dia em que a venda aconteceu, não o dia em que ela chegou.
    const taxes = catalog.missing.length > 0 ? null
      : await this.options.taxes?.(ctx, unsavedPosSale(prepared, { clientId: prepared.clientId, vendor: input.vendor, createdAt: businessSoldAt, soldOfflineAt: businessSoldAt })) ?? null;
    try {
      return await this.run(ctx.scope, (tx) => this.writeSale(tx, ctx, input, envelope, prepared, taxes));
    } catch (error) {
      if (error instanceof Refusal) return refuse(error.code, error.message, where);
      const refusal = businessRefusal(error);
      if (refusal) return refuse(refusal.code, refusal.message, where);
      throw error;
    }
  }

  /**
   * A data da venda vem do aparelho. Sem assinatura, ela sozinha não basta: a fila de antes acaba quando o aparelho avisa que está
   * vazia (depois da tolerância) ou quando já chegou o tanto que cabe nela. Recusa sem gravar: a venda fica na fila, e entra se a
   * empresa regularizar.
   */
  private async requireOldQueue(tx: Tx, scope: SaleV2Scope, device: PosDeviceRow | null, envelope: Envelope, accessLostAt: string): Promise<void> {
    const toleranceEndsAt = Date.parse(accessLostAt) + OFFLINE_QUEUE_MAX_AGE_MS;
    const emptied = device !== null && device.pendingCount === 0 && device.lastHeartbeatAt !== null && Date.parse(device.lastHeartbeatAt) > toleranceEndsAt;
    if (!isOfflineSaleWithinTolerance(envelope.soldAt, accessLostAt) || emptied
      || await this.backend.repository.countReceivedSince(tx, scope, envelope.deviceId, accessLostAt) >= OFFLINE_QUEUE_MAX_SALES) {
      throw new PlanLicenseRequiredError();
    }
  }

  private async writeSale(tx: Tx, ctx: SaleV2ActorContext, input: OfflineSaleInput, envelope: Envelope, prepared: Prepared,
    taxes: SaleTaxesOnTop | null): Promise<OfflineSubmitResult> {
    const { repository, effects } = this.backend.sales;
    const scope = ctx.scope;
    // T1 — reivindicação da chave (a mesma da venda online).
    const claim = await repository.claim(tx, scope, { businessUnitId: prepared.shift.businessUnitId, key: prepared.key, fingerprint: prepared.fingerprint, actorId: ctx.actorId });
    if (claim.kind !== 'claimed') {
      if (claim.kind === 'existing' && claim.fingerprint !== null && claim.fingerprint !== prepared.fingerprint) throw new Refusal('POS_IDEMPOTENCY_CONFLICT');
      if (claim.kind === 'existing' && claim.saleId) return this.linkIn(tx, ctx, envelope, claim.saleId, { terminalId: prepared.terminal.id, shift: prepared.shift });
      throw new SaleV2Error('POS_FINALIZE_IN_PROGRESS');
    }
    // T2–T5 — razão de estoque dentro de um SAVEPOINT (uma chamada, um efeito: tudo ou nada).
    let pending = prepared.missing.length > 0;
    const conflicts = [...prepared.conflicts];
    let posted: Awaited<ReturnType<typeof effects.postStock>> = [];
    if (!pending && (prepared.physical.length > 0 || prepared.roundedToZero.length > 0)) {
      const location = prepared.terminal.defaultLocationId
        ?? (await effects.defaultLocation(tx, scope, ctx.actorId, prepared.shift.businessUnitId)).id;
      const requests = this.stockRequests(prepared.physical, location, prepared.saleId, prepared.inventoryKey);
      try {
        posted = await this.backend.savepoint(tx, (savepoint) => effects.postStock(savepoint, scope, ctx.actorId, requests, {
          roundedToZero: prepared.roundedToZero, audit: effects.stockAudit({ scope, actorId: ctx.actorId }),
        }));
      } catch (error) {
        if (!isInventoryLedgerError(error) || !STOCK_PENDING_CODES.has(error.code)) throw error;
        pending = true;
        const detail = (error.details as { productId?: unknown } | undefined)?.productId;
        conflicts.push({ kind: 'estoque', productIds: typeof detail === 'string' ? [lower(detail)] : [...new Set(prepared.physical.map((line) => line.productId))] });
      }
    }
    if (prepared.missing.length > 0) conflicts.push({ kind: 'catalogo_ausente', productIds: prepared.missing });
    // T6 — o turno da VENDA, por ÚLTIMO, com FOR SHARE.
    const shift = await repository.shift(tx, scope, prepared.shift.id, 'share');
    if (!shift || shift.terminalId === null || lower(shift.terminalId) !== prepared.device.terminalId) throw new Refusal('POS_OFFLINE_SHIFT_UNKNOWN');
    this.requireOwner(ctx, shift.createdBy);
    const lateSync = shift.status === 'fechado' || shift.status === 'divergente';
    // T7 — só inserções (e a data real na venda recém-gravada).
    const lotOf = new Map<string, Set<string | null>>();
    for (const movement of posted) {
      const set = lotOf.get(lower(movement.productId)) ?? new Set<string | null>();
      set.add(movement.lotId);
      lotOf.set(lower(movement.productId), set);
    }
    const saleUnit = shift.businessUnitId;
    const vendor = trimmed(input.vendor);
    await repository.insertSale(tx, scope, {
      id: prepared.saleId, shiftId: shift.id, terminalId: prepared.terminal.id, businessUnitId: saleUnit,
      clientId: prepared.clientId, vendor, observations: trimmed(input.observations),
      subtotalCents: prepared.totals.subtotalCents, discountCents: prepared.totals.discountCents, totalCents: prepared.totals.totalCents,
      changeCents: prepared.payments.changeCents,
      items: prepared.lines.map(({ item, product, priceDivergenceCents }) => {
        const lots = lotOf.get(lower(item.productId));
        const single = !pending && product.type === 'produto' && lots && lots.size === 1 ? [...lots][0]! : null;
        return {
          productId: lower(item.productId), name: product.name, qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, discountCents: item.discountCents,
          lotId: single, priceDivergenceCents, stockPending: pending, kitComponents: prepared.components.get(product.id) ?? null,
        };
      }),
      payments: prepared.payments.payments.map((payment) => ({ method: payment.method, amountCents: payment.amountCents, installments: payment.installments })),
      actorId: ctx.actorId,
    });
    const netCash = prepared.payments.cashDeliveredCents - prepared.payments.changeCents;
    if (netCash > 0) {
      await repository.insertCashSale(tx, scope, { shiftId: shift.id, businessUnitId: saleUnit, saleId: prepared.saleId, amountCents: netCash, operator: vendor ?? shift.operator, actorId: ctx.actorId });
    }
    await effects.recordFinance(tx, {
      scope, businessUnitId: saleUnit, saleId: prepared.saleId, effectKey: prepared.financeKey,
      payments: prepared.payments.net.map((payment) => ({ method: payment.method, amount: reais(payment.amountCents) })),
      total: reais(prepared.totals.totalCents), actorId: ctx.actorId, clientId: prepared.clientId, taxes,
    });
    await repository.insertOutbox(tx, scope, [
      {
        businessUnitId: saleUnit, saleId: prepared.saleId, integration: 'inventory', effectKey: prepared.inventoryKey,
        payload: {
          reason: 'Venda PDV (offline)', origem: 'pdv-v2-offline', pendenciaEstoque: pending,
          items: prepared.lines.map(({ item, product }) => ({ productId: lower(item.productId), name: product.name, unitPrice: reais(item.unitPriceCents), quantity: item.qtyMilli / 1000 })),
          movimentos: posted.map((movement) => movement.id),
          lowStockProductIds: [...new Set(posted.filter((movement) => movement.lowStock).map((movement) => movement.productId))],
        },
      },
      { businessUnitId: saleUnit, saleId: prepared.saleId, integration: 'finance', effectKey: prepared.financeKey, payload: { origin: 'pdv', totalCents: prepared.totals.totalCents, clientId: prepared.clientId } },
    ]);
    await repository.registerSalesSync(tx, scope, { saleId: prepared.saleId, action: 'espelhar', actorId: ctx.actorId, businessUnitId: saleUnit });
    await repository.finishClaim(tx, scope, claim.claimId, prepared.saleId);
    await this.backend.repository.setSoldAt(tx, scope, prepared.saleId, prepared.businessSoldAt);
    const state: OfflineSaleState = pending ? 'pendencia_estoque' : 'aceita';
    const { row } = await this.backend.repository.insertOfflineSale(tx, scope, {
      deviceId: envelope.deviceId, clientSaleId: envelope.clientSaleId, terminalId: prepared.terminal.id, shiftId: shift.id, businessUnitId: saleUnit,
      saleId: prepared.saleId, fingerprint: envelope.fingerprint, soldAt: envelope.soldAt, state, reasonCode: null, reasonMessage: null, conflicts,
      lateSync, payload: envelope.payload, approval: prepared.approval, actorId: ctx.actorId, shiftOwnerId: shift.createdBy,
    });
    if (row.saleId !== prepared.saleId) throw new SaleV2Error('POS_FINALIZE_IN_PROGRESS');
    if (lateSync) {
      await this.backend.repository.insertLateSyncEvent(tx, scope, {
        registerId: shift.id, saleId: prepared.saleId, actorId: ctx.actorId,
        payload: {
          totalCents: prepared.totals.totalCents, vendidaEm: prepared.businessSoldAt, aparelho: envelope.deviceId,
          formas: prepared.payments.net.filter((payment) => payment.amountCents > 0).map((payment) => ({ forma: payment.method, valorCents: payment.amountCents })),
        },
      });
    }
    await this.audit(ctx, tx, {
      action: 'pos.sale.created', resource: 'pos_sales', recordId: prepared.saleId,
      summary: `Venda do caixa gravada (feita sem internet): total ${prepared.totals.totalCents} centavos, ${prepared.lines.length} item(ns), troco ${prepared.payments.changeCents} centavos`,
      after: { shiftId: shift.id, terminalId: prepared.terminal.id, totalCents: prepared.totals.totalCents, changeCents: prepared.payments.changeCents, offline: true },
    });
    await this.audit(ctx, tx, {
      action: pending ? 'pos.offline_sale.pending' : 'pos.offline_sale.accepted', resource: 'pos_offline_sales', recordId: row.id,
      summary: pending
        ? 'Venda offline aceita com pendência de estoque (nada baixado, nada negativo)'
        : `Venda offline aceita${lateSync ? ' depois do fechamento forçado do turno (late_sync)' : ''}`,
      after: { saleId: prepared.saleId, aparelho: envelope.deviceId, operadorDoTurno: shift.createdBy, vendidaEm: envelope.soldAt, conflitos: conflicts.map((conflict) => conflict.kind), lateSync },
    });
    if (prepared.approval) {
      await this.audit(ctx, tx, {
        action: 'pos.offline_sale.approval_requested', resource: 'pos_offline_sales', recordId: row.id,
        summary: prepared.approval.diffCents > 0
          ? `Venda sem internet abaixo da alçada de desconto: precisa de aprovação do gerente (${prepared.approval.diffCents} centavos abaixo do catálogo)`
          : 'Venda sem internet a conferir: a venda entrou e espera a decisão de outra pessoa com a permissão',
        after: { saleId: prepared.saleId, diferencaCents: prepared.approval.diffCents, operador: shift.operator, operadorDoTurno: shift.createdBy, aparelho: envelope.deviceId },
      });
    }
    await this.auditUnusual(ctx, tx, row, envelope);
    const held = await this.holdUnusualDay(ctx, tx, row);
    return { offlineSaleId: row.id, state, saleId: prepared.saleId, replayed: false, lateSync, conflicts: visibleConflicts(conflicts, false), approval: prepared.approval ?? (held ? waiting(0) : null) };
  }

  /** SEG-13: no dia que fugiu do costume, todas as vendas do aparelho ficam a conferir, as de antes e as de depois do aviso. Diz se esta ficou. */
  private async holdUnusualDay(ctx: SaleV2ActorContext, tx: Tx, row: OfflineSaleRow): Promise<boolean> {
    const since = new Date(this.now().getTime() - OFFLINE_QUEUE_MAX_AGE_MS).toISOString();
    const held = await this.backend.repository.holdUnusualDay(tx, ctx.scope, row.deviceId, since, ctx.actorId);
    if (held.length > 0) {
      await this.audit(ctx, tx, {
        action: 'pos.offline_sale.approval_requested', resource: 'pos_offline_sales', recordId: row.id,
        summary: `Dia fora do normal neste aparelho: ${held.length} venda(s) sem internet a conferir; as vendas não mudaram`,
        after: { vendas: held, aparelho: row.deviceId },
      });
    }
    return held.includes(row.id);
  }

  /** SEG-13: a venda fora do normal fica na trilha, sem dado de cliente. */
  private async auditUnusual(ctx: SaleV2ActorContext, tx: Tx, row: OfflineSaleRow, envelope: Envelope): Promise<void> {
    const [notice] = envelope.unusual;
    if (notice?.kind !== 'fora_do_normal') return;
    await this.audit(ctx, tx, {
      action: 'pos.offline_sale.unusual', resource: 'pos_offline_sales', recordId: row.id,
      summary: 'Venda sem internet marcada como fora do normal, para o dono conferir; a venda não mudou',
      after: { motivos: notice.reasons, situacao: row.state, saleId: row.saleId, aparelho: envelope.deviceId, operadorDoTurno: row.shiftOwnerId, vendidaEm: envelope.soldAt },
    });
  }

  /** A venda já existe (online que deu timeout, ou a outra aba gravou primeiro): só a linha offline, apontando para ela. */
  private async linkExisting(ctx: SaleV2ActorContext, envelope: Envelope, saleId: string, where: { terminalId: string; shift: SaleV2ShiftRow }): Promise<OfflineSubmitResult> {
    return this.run(ctx.scope, (tx) => this.linkIn(tx, ctx, envelope, saleId, where));
  }

  private async linkIn(tx: Tx, ctx: SaleV2ActorContext, envelope: Envelope, saleId: string, where: { terminalId: string; shift: SaleV2ShiftRow }): Promise<OfflineSubmitResult> {
    const { inserted, row } = await this.backend.repository.insertOfflineSale(tx, ctx.scope, {
      deviceId: envelope.deviceId, clientSaleId: envelope.clientSaleId, terminalId: where.terminalId, shiftId: where.shift.id, businessUnitId: where.shift.businessUnitId,
      saleId, fingerprint: envelope.fingerprint, soldAt: envelope.soldAt, state: 'aceita', reasonCode: null, reasonMessage: null, conflicts: [], lateSync: false,
      payload: envelope.payload, approval: null, actorId: ctx.actorId, shiftOwnerId: where.shift.createdBy,
    });
    if (inserted) {
      await this.audit(ctx, tx, { action: 'pos.offline_sale.accepted', resource: 'pos_offline_sales', recordId: row.id,
        summary: 'Venda offline já gravada online (mesma chave): nenhuma venda nova', after: { saleId, aparelho: envelope.deviceId, repetida: true } });
    }
    return { ...this.resultOf(row), replayed: true };
  }

  private async refuse(ctx: SaleV2ActorContext, envelope: Envelope, code: string, message: string, where: {
    terminalId: string | null; shiftId: string | null; businessUnitId: string | null; shiftOwnerId: string | null;
  }): Promise<OfflineSubmitResult> {
    return this.run(ctx.scope, async (tx) => {
      const { inserted, row } = await this.backend.repository.insertOfflineSale(tx, ctx.scope, {
        deviceId: envelope.deviceId, clientSaleId: envelope.clientSaleId, terminalId: where.terminalId, shiftId: where.shiftId, businessUnitId: where.businessUnitId,
        saleId: null, fingerprint: envelope.fingerprint, soldAt: envelope.soldAt, state: 'recusada', reasonCode: code, reasonMessage: message.slice(0, 500),
        conflicts: envelope.unusual, lateSync: false, payload: envelope.payload, approval: null, actorId: ctx.actorId, shiftOwnerId: where.shiftOwnerId,
      });
      if (!inserted) return this.replayOf(row, envelope.fingerprint);
      await this.audit(ctx, tx, { action: 'pos.offline_sale.rejected', resource: 'pos_offline_sales', recordId: row.id,
        summary: `Venda offline recusada e guardada no servidor (${code})`, after: { aparelho: envelope.deviceId, venda: envelope.clientSaleId, motivo: code, vendidaEm: envelope.soldAt } });
      await this.auditUnusual(ctx, tx, row, envelope);
      await this.holdUnusualDay(ctx, tx, row);
      return this.resultOf(row);
    });
  }

  private replayOf(row: OfflineSaleRow, fingerprint: string): OfflineSubmitResult {
    if (row.fingerprint !== fingerprint) {
      return {
        offlineSaleId: row.id, state: 'recusada', saleId: null, replayed: false, lateSync: false, conflicts: [], approval: null,
        reason: { code: 'POS_IDEMPOTENCY_CONFLICT', message: OFFLINE_REFUSAL_MESSAGES.POS_IDEMPOTENCY_CONFLICT! },
      };
    }
    return { ...this.resultOf(row), replayed: true };
  }

  private resultOf(row: OfflineSaleRow): OfflineSubmitResult {
    return {
      offlineSaleId: row.id, state: row.state, saleId: row.saleId, replayed: false, lateSync: row.lateSync, conflicts: visibleConflicts(row.conflicts, false), approval: row.approval,
      ...(row.reasonCode ? { reason: { code: row.reasonCode, message: row.reasonMessage ?? OFFLINE_REFUSAL_MESSAGES[row.reasonCode] ?? 'Venda offline recusada.' } } : {}),
    };
  }

  /** Data de negócio: o `soldAt` declarado; antes da abertura do turno (±5 min) → a abertura; depois do fechamento dele, ou de agora → agora, quando chegou. */
  private businessSoldAt(soldAt: string, window: { openedAt: string; closedAt: string | null }): string {
    const at = Date.parse(soldAt);
    const opened = Date.parse(window.openedAt);
    const closed = window.closedAt === null ? this.now().getTime() : Date.parse(window.closedAt);
    if (at >= opened - CLOCK_TOLERANCE_MS && at <= closed + CLOCK_TOLERANCE_MS) return soldAt;
    return new Date(at < opened ? opened : this.now().getTime()).toISOString();
  }

  /* ------------------------------------------------------------------------------------------
   * Pendências do caixa
   * ---------------------------------------------------------------------------------------- */

  async listOfflineSales(ctx: SaleV2ActorContext, query: { state?: OfflineSaleState; approval?: OfflineApprovalState; unusual?: boolean; limit?: number; cursor?: string }): Promise<{ items: OfflineSaleView[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);
    const cursor = decodeCursor(query.cursor);
    // SEG-13: a lista própria do aviso é só de quem o recebe.
    if (query.unusual && ctx.canApproveCompanySales !== true) throw new AccessDeniedError('ACCESS_ACTION_DENIED', accessDeniedMessage('ACCESS_ACTION_DENIED', { resource: 'sales', action: 'approve' }));
    const unusualSince = query.unusual ? new Date(this.now().getTime() - OFFLINE_UNUSUAL_DAYS * 24 * 60 * 60_000).toISOString() : null;
    // SEG-13: a fila de aprovação é da empresa para quem aprova as vendas dela, mesmo que no caixa a pessoa só veja os próprios turnos.
    const ownerOnly = ctx.ownerOnly && !((query.approval !== undefined || query.unusual) && ctx.canApproveCompanySales === true);
    const rows = await this.run(ctx.scope, (tx) => this.backend.repository.listOfflineSales(tx, ctx.scope, {
      ownerId: ownerOnly ? ctx.actorId : null, ...(query.state ? { state: query.state } : {}), ...(query.approval ? { approval: query.approval } : {}), ...(unusualSince ? { unusualSince } : {}), limit: limit + 1, cursor,
    }));
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { items: page.map((row) => viewOf(row, ctx)), nextCursor: rows.length > limit && last ? encodeCursor(last.receivedAt, last.id) : null };
  }

  async resolvePreview(ctx: SaleV2ActorContext, offlineSaleId: string): Promise<OfflineResolvePreview> {
    const row = await this.run(ctx.scope, (tx) => this.readOwned(tx, ctx, offlineSaleId, 'none'));
    const open = row.state === 'pendencia_estoque' && row.resolvedAt === null && row.saleId !== null;
    const cancelPreview = open ? await this.sales.cancelPreview(ctx, row.saleId!) : null;
    return { offlineSale: viewOf(row, ctx), stockNowPreviewHash: open ? stockNowHash(row) : null, cancelPreview };
  }

  /**
   * Resolver a pendência (exige conexão): "baixar agora" (pos.edit) baixa pelo custo médio do MOMENTO (o razão calcula); "estornar"
   * (pos.delete) cancela a venda pela D3 (prévia + hash do cancelamento) e marca a resolução. Nenhuma rotina resolve sozinha.
   */
  async resolvePending(ctx: SaleV2ActorContext, offlineSaleId: string, action: OfflineResolveAction, previewHash: string): Promise<OfflineSaleView> {
    requireAuditDecision(ctx);
    if (action.kind === 'estornar') return this.reverse(ctx, offlineSaleId, action.reason, previewHash);
    return this.run(ctx.scope, async (tx) => {
      const { repository, effects } = this.backend.sales;
      // T1 — a linha offline e a venda (documento de origem).
      const row = await this.readOwned(tx, ctx, offlineSaleId, 'update');
      if (row.state !== 'pendencia_estoque' || row.resolvedAt !== null || row.saleId === null) throw new OfflineSyncError('POS_OFFLINE_SALE_NOT_PENDING');
      if (typeof previewHash !== 'string' || previewHash !== stockNowHash(row)) throw new OfflineSyncError('POS_OFFLINE_PREVIEW_STALE');
      const sale = await repository.sale(tx, ctx.scope, row.saleId, 'update');
      if (!sale) throw new OfflineSyncError('POS_OFFLINE_SALE_NOT_FOUND');
      if (sale.status !== 'concluida') throw new OfflineSyncError('POS_OFFLINE_SALE_NOT_PENDING');
      const catalog = await this.readCatalog(tx, ctx.scope, sale.items.map((item) => ({ productId: item.productId, qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, discountCents: item.discountCents })));
      if (catalog.missing.length > 0) throw new OfflineSyncError('POS_OFFLINE_PRODUCT_STILL_MISSING', undefined, { productIds: catalog.missing });
      if (catalog.kitError) throw new OfflineSyncError('POS_OFFLINE_PRODUCT_STILL_MISSING', catalog.kitError.message);
      // T2–T5 — o razão calcula o valor pelo custo médio de AGORA (nada de valueCents); sem saldo → 409 INVENTORY_INSUFFICIENT_STOCK.
      const unit = sale.businessUnitId ?? undefined;
      const inventoryKey = buildPosOutboxEffectKey({ ...ctx.scope, ...(unit ? { businessUnitId: unit } : {}), saleId: sale.id, integration: 'inventory' });
      const terminal = sale.terminalId ? await repository.terminal(tx, ctx.scope, sale.terminalId) : null;
      const location = terminal?.defaultLocationId ?? (await effects.defaultLocation(tx, ctx.scope, ctx.actorId, sale.businessUnitId)).id;
      const roundedToZero = catalog.roundedToZero(sale.id);
      if (catalog.physical.length > 0 || roundedToZero.length > 0) {
        await effects.postStock(tx, ctx.scope, ctx.actorId, this.stockRequests(catalog.physical, location, sale.id, inventoryKey), {
          roundedToZero, audit: effects.stockAudit({ scope: ctx.scope, actorId: ctx.actorId }),
        });
      }
      // T7.
      await this.backend.repository.markItemsStocked(tx, ctx.scope, sale.id, catalog.components);
      if (!(await this.backend.repository.resolveOfflineSale(tx, ctx.scope, row.id, { state: 'aceita', resolution: 'baixada', actorId: ctx.actorId }))) {
        throw new OfflineSyncError('POS_OFFLINE_CONCURRENT_UPDATE');
      }
      await this.audit(ctx, tx, { action: 'pos.offline_sale.resolved', resource: 'pos_offline_sales', recordId: row.id,
        summary: 'Pendência de estoque da venda offline resolvida: baixa feita pelo custo médio do momento', before: { state: row.state },
        after: { state: 'aceita', resolucao: 'baixada', saleId: sale.id } });
      const updated = await this.backend.repository.offlineSaleById(tx, ctx.scope, row.id, 'none');
      return viewOf(updated ?? row, ctx);
    });
  }

  /**
   * SEG-13: aprovar ou contestar a venda que ficou abaixo da alçada. Vale para quem pode aprovar vendas e não é quem vendeu nem quem
   * enviou a venda; uma vez só. A venda continua como está: contestar deixa o registro (quem, quando e por quê) para o acerto.
   */
  async decideApproval(ctx: SaleV2ActorContext, offlineSaleId: string, decision: OfflineApprovalDecision): Promise<OfflineSaleView> {
    requireAuditDecision(ctx);
    // A rota já confere; o serviço também, para quem o chamar por outro caminho.
    if (ctx.canApproveCompanySales !== true) throw new AccessDeniedError('ACCESS_ACTION_DENIED', accessDeniedMessage('ACCESS_ACTION_DENIED', { resource: 'sales', action: 'approve' }));
    const reason = decision.kind === 'contestar' ? requireReason(decision.reason) : null;
    return this.run(ctx.scope, async (tx) => {
      const row = await this.readOwned(tx, ctx, offlineSaleId, 'update');
      if (row.approval?.state !== 'pendente') throw new OfflineSyncError('POS_OFFLINE_APPROVAL_NOT_PENDING');
      if (ctx.actorId === row.createdBy || ctx.actorId === row.shiftOwnerId) throw new OfflineSyncError('POS_OFFLINE_APPROVAL_OTHER_PERSON');
      const state = decision.kind === 'aprovar' ? 'aprovada' : 'contestada';
      if (!(await this.backend.repository.decideApproval(tx, ctx.scope, row.id, { state, reason, actorId: ctx.actorId }))) {
        throw new OfflineSyncError('POS_OFFLINE_APPROVAL_NOT_PENDING');
      }
      await this.audit(ctx, tx, {
        action: decision.kind === 'aprovar' ? 'pos.offline_sale.approval_approved' : 'pos.offline_sale.approval_contested', resource: 'pos_offline_sales', recordId: row.id,
        summary: decision.kind === 'aprovar' ? 'Venda sem internet conferida e aprovada' : 'Venda sem internet conferida e contestada; o motivo está na venda',
        before: { aprovacao: 'pendente' },
        after: { aprovacao: state, diferencaCents: row.approval.diffCents, operador: row.operatorName, operadorDoTurno: row.shiftOwnerId, aparelho: row.deviceId, saleId: row.saleId },
      });
      return viewOf(await this.backend.repository.offlineSaleById(tx, ctx.scope, row.id, 'none') ?? row, ctx);
    });
  }

  private async reverse(ctx: SaleV2ActorContext, offlineSaleId: string, reasonInput: string, previewHash: string): Promise<OfflineSaleView> {
    const reason = requireCancelReason(reasonInput);
    const row = await this.run(ctx.scope, (tx) => this.readOwned(tx, ctx, offlineSaleId, 'none'));
    if (row.state !== 'pendencia_estoque' || row.resolvedAt !== null || row.saleId === null) throw new OfflineSyncError('POS_OFFLINE_SALE_NOT_PENDING');
    // O cancelamento da D3 (própria transação, mesma ordem de travas): prévia velha → 409 POS_SALE_PREVIEW_STALE; repetição devolve a cancelada.
    await this.sales.cancel(ctx, row.saleId, { reason, previewHash, idempotencyKey: `pos-offline-estorno:${row.id}` });
    return this.run(ctx.scope, async (tx) => {
      const locked = await this.readOwned(tx, ctx, offlineSaleId, 'update');
      if (locked.resolvedAt === null) {
        if (!(await this.backend.repository.resolveOfflineSale(tx, ctx.scope, locked.id, { state: locked.state, resolution: 'estornada', actorId: ctx.actorId }))) {
          throw new OfflineSyncError('POS_OFFLINE_CONCURRENT_UPDATE');
        }
        await this.audit(ctx, tx, { action: 'pos.offline_sale.resolved', resource: 'pos_offline_sales', recordId: locked.id,
          summary: `Pendência de estoque da venda offline resolvida: venda estornada. Motivo: ${reason}`, before: { state: locked.state },
          after: { resolucao: 'estornada', saleId: locked.saleId } });
      }
      const updated = await this.backend.repository.offlineSaleById(tx, ctx.scope, locked.id, 'none');
      return viewOf(updated ?? locked, ctx);
    });
  }

  private async readOwned(tx: Tx, ctx: SaleV2ActorContext, offlineSaleId: string, lock: 'none' | 'update'): Promise<OfflineSaleRow> {
    const row = isUuid(offlineSaleId) ? await this.backend.repository.offlineSaleById(tx, ctx.scope, offlineSaleId, lock) : null;
    // "Só os seus": a venda offline de turno alheio (ou de turno desconhecido) é igual à inexistente.
    if (!row || (ctx.ownerOnly && row.shiftOwnerId !== ctx.actorId)) throw new OfflineSyncError('POS_OFFLINE_SALE_NOT_FOUND');
    return row;
  }

  /* ------------------------------------------------------------------------------------------
   * Apoio
   * ---------------------------------------------------------------------------------------- */

  private stockRequests(physical: Prepared['physical'], location: string, saleId: string, inventoryKey: string): StockMovementRequest[] {
    // A MESMA origem e a MESMA chave de efeito da venda online (D3): o cancelamento acha estas saídas e estorna pelo valor exato.
    return physical.map((line) => ({
      kind: 'pos_sale', productId: line.productId, locationId: location, lotId: line.lotId, qtyMilli: line.qtyMilli,
      origin: { kind: 'pdv_venda', id: saleId, lineId: line.lotId ? `${line.productId}:${line.lotId}` : line.productId },
      effectKey: line.lotId ? `${inventoryKey}:${line.productId}:${line.lotId}` : `${inventoryKey}:${line.productId}`,
      reason: 'Venda PDV (offline)',
    }));
  }

  /**
   * Catálogo do servidor: preço do catálogo × cobrado (vale o cobrado; a divergência fica gravada), item fora do catálogo (nome e
   * preço do aparelho, sem baixa) e kits expandidos em milésimos (NBR 5891). Lote nunca é escolhido offline (o razão aplica FEFO).
   */
  private async readCatalog(tx: Tx, scope: SaleV2Scope, items: ReadonlyArray<OfflineSaleInput['items'][number]>) {
    const repository = this.backend.sales.repository;
    const ids = items.map((item) => item.productId).filter(isUuid);
    const catalog = await repository.catalog(tx, scope, ids);
    const missing: string[] = [];
    const lines: CatalogLine[] = items.map((item) => {
      const product = isUuid(item.productId) ? catalog.get(lower(item.productId)) : undefined;
      if (!product) {
        if (!missing.includes(lower(item.productId))) missing.push(lower(item.productId));
        const name = typeof item.name === 'string' && item.name.trim().length > 0 ? item.name.trim().slice(0, 300) : 'Item fora do catálogo';
        return { item, product: { id: lower(item.productId), type: 'produto' as const, name, priceCents: item.unitPriceCents }, missing: true, priceDivergenceCents: null };
      }
      const divergence = product.priceCents - item.unitPriceCents;
      return { item, product, missing: false, priceDivergenceCents: divergence !== 0 ? divergence : null };
    });
    const kitIds = lines.filter((line) => !line.missing && line.product.type === 'kit').map((line) => line.product.id);
    const components = kitIds.length > 0 ? await repository.kitComponents(tx, scope, kitIds) : new Map<string, Array<{ productId: string; factor4: number }>>();
    const absent = [...new Set([...components.values()].flat().map((part) => lower(part.productId)))].filter((id) => !catalog.has(id));
    if (absent.length > 0) for (const [id, row] of await repository.catalog(tx, scope, absent)) catalog.set(id, row);
    const physical = new Map<string, { productId: string; lotId: string | null; qtyMilli: number }>();
    const zero: Array<Omit<RoundedToZeroComponent, 'origin'>> = [];
    let kitError: { code: string; message: string } | null = null;
    const add = (productId: string, qtyMilli: number) => {
      const current = physical.get(productId);
      physical.set(productId, current ? { ...current, qtyMilli: current.qtyMilli + qtyMilli } : { productId, lotId: null, qtyMilli });
    };
    for (const { item, product, missing: gone } of lines) {
      if (gone || product.type === 'servico') continue;
      if (product.type === 'produto') { add(product.id, item.qtyMilli); continue; }
      const parts = components.get(product.id) ?? [];
      const broken = parts.length === 0 || parts.some((part) => catalog.get(lower(part.productId))?.type !== 'produto');
      if (broken) {
        kitError ??= { code: 'POS_KIT_COMPONENTS_REQUIRED', message: `O kit ${product.name} está sem componentes válidos. Corrija os componentes do kit no catálogo.` };
        continue;
      }
      const expanded = expandKitComponents({ kitProductId: product.id, qtyMilli: item.qtyMilli, components: parts.map((part) => ({ productId: lower(part.productId), factor4: part.factor4 })), origin: { kind: 'pdv_venda', id: 'preparo' } });
      for (const component of expanded.components) add(component.productId, component.qtyMilli);
      for (const rounded of expanded.roundedToZero) zero.push({ kitProductId: rounded.kitProductId, componentProductId: rounded.componentProductId, qtyMilli: rounded.qtyMilli, factor4: rounded.factor4, exactQuantity: rounded.exactQuantity });
    }
    return {
      lines, missing, kitError, components, physical: [...physical.values()],
      roundedToZero: (saleId: string): RoundedToZeroComponent[] => zero.map((rounded) => ({ ...rounded, origin: { kind: 'pdv_venda', id: saleId } })),
    };
  }

  private requireOwner(ctx: SaleV2ActorContext, ownerId: string | null): void {
    if (!ctx.ownerOnly || (ownerId !== null && ownerId === ctx.actorId)) return;
    throw new AccessDeniedError('ACCESS_OWN_ONLY', accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'pos', action: 'create' }));
  }

  private async audit(ctx: SaleV2ActorContext, tx: Tx, event: { action: string; resource: string; recordId: string; summary: string; before?: Record<string, unknown>; after?: Record<string, unknown> }): Promise<void> {
    if (!ctx.audit) return;
    await ctx.audit({ ...event, scope: { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId } }, this.backend.auditTransaction(tx));
  }

  private async run<T>(scope: SaleV2Scope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      // Trava, conexão ou banco ocupado: nada foi recusado. O aparelho manda de novo, e a mesma venda não entra duas vezes.
      if (isTransientDatabaseError(error)) throw new SaleV2Error('POS_SALE_CONCURRENT_UPDATE');
      throw error;
    }
  }
}

/** O corpo recebido, guardado como está (o esquema da rota já recusa qualquer campo de cartão). */
function storedPayload(input: OfflineSaleInput): Record<string, unknown> {
  return {
    deviceId: lower(input.deviceId), clientSaleId: lower(input.clientSaleId), terminalId: input.terminalId, shiftId: input.shiftId,
    clientId: input.clientId ?? null, vendor: input.vendor ?? null, observations: input.observations ?? null,
    items: input.items.map((item) => ({ productId: item.productId, name: item.name ?? null, qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, discountCents: item.discountCents })),
    discountCents: input.discountCents, changeCents: input.changeCents,
    payments: input.payments.map((payment) => ({ method: payment.method, amountCents: payment.amountCents, ...(payment.installments ? { installments: payment.installments } : {}) })),
    offline: { soldAt: input.offline.soldAt },
  };
}

function viewOf(row: OfflineSaleRow, ctx: SaleV2ActorContext): OfflineSaleView {
  const { shiftOwnerId: _owner, ...visible } = row;
  const items = Array.isArray(row.payload.items) ? (row.payload.items as Array<{ productId?: unknown }>) : [];
  // FIX-O15C (R4-B-03): linha antiga (gravada antes da correção) pode ter o texto digitado no cliente: a lista só devolve id (UUID).
  const rawClient = row.payload.clientId;
  const client = typeof rawClient === 'string' && isUuid(rawClient.trim()) ? rawClient.trim().toLowerCase() : null;
  const payload = 'clientId' in row.payload ? { ...row.payload, clientId: client } : row.payload;
  return { ...visible, conflicts: visibleConflicts(row.conflicts, ctx.canApproveCompanySales === true), payload, productIds: [...new Set(items.map((item) => (typeof item.productId === 'string' ? lower(item.productId) : '')).filter((id) => id.length > 0))] };
}

/** Prévia de "baixar agora": o que a pessoa decide (a linha, o estado, a venda e as quantidades); o custo fica fora (estimado). */
function stockNowHash(row: OfflineSaleRow): string {
  const items = Array.isArray(row.payload.items) ? (row.payload.items as Array<{ productId?: unknown; qtyMilli?: unknown }>) : [];
  return sha256(`pos-offline-baixar:${canonicalJson({
    id: row.id, state: row.state, saleId: row.saleId, resolvedAt: row.resolvedAt,
    items: items.map((item) => ({ productId: typeof item.productId === 'string' ? lower(item.productId) : null, qtyMilli: item.qtyMilli ?? null })),
  })}`);
}

function encodeCursor(receivedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ at: receivedAt, id }), 'utf8').toString('base64url');
}

function decodeCursor(value: string | undefined): { receivedAt: string; id: string } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { at?: unknown; id?: unknown };
    if (typeof parsed.at === 'string' && !Number.isNaN(Date.parse(parsed.at)) && isUuid(parsed.id)) return { receivedAt: parsed.at, id: parsed.id };
  } catch {
    // cai no erro abaixo
  }
  throw new OfflineSyncError('POS_OFFLINE_INVALID', 'Cursor da lista fora do formato. Recomece a lista do início.');
}
