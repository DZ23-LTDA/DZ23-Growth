/**
 * F7-B4 (REQ-F7-042, 046; ADR-0011 §3.6 e 3.7; R-F7-29, 30 e 40): o pedido da loja vira UMA venda.
 *
 *   sinal (aviso, leitura periódica ou pessoa) → fila → consulta autenticada → decisão → venda, cancelamento ou "precisa de atenção"
 *
 * - O sinal só diz QUAL pedido olhar. Valor, situação e itens vêm da consulta. Sinais repetidos viram uma consulta; sinal que chega durante
 *   a consulta faz consultar de novo.
 * - Uma venda por pedido, por três garantias: a linha única do pedido, travada e com a vez conferida na gravação; o id da venda, que sai da
 *   chave da loja + pedido; e o índice único. Venda, estoque, título, comissão, trilha e pedido entram na MESMA transação.
 * - A venda passa pelo `SalesService`; o que muda é só o depósito, que é o da loja.
 * - O que a loja não informou nunca vira valor (R-F7-50): sem saber quem pagou desconto, frete ou tarifa, o pedido espera uma pessoa. A resposta
 *   dela vale só para o pedido como estava; se ele mudar, pergunta de novo.
 * - Depois da venda, nada é apagado: cancelar usa o cancelamento de Vendas, e o que já tem nota, recebimento ou saiu para entrega vai para a
 *   pessoa decidir.
 * - Falha da loja nunca perde o pedido: ele continua na fila. Limite, token e queda param só ESTA loja, pelo tempo que ela pedir.
 *
 * Nenhuma chamada à loja e nenhuma leitura com conexão própria acontece com transação aberta.
 */
import { businessDateOf } from '../../../../shared/src/business-date.js';
import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { InventoryLedgerError } from '../../inventory/ledger/index.js';
import { SalesInventoryError } from '../../inventory/sales-inventory.adapter.js';
import { PartiesRepositoryError } from '../../parties/parties.types.js';
import { SalesApiError } from '../../sales/sales.service.js';
import { backoffDecision } from '../backoff.js';
import { MarketplaceOrderError } from '../item-mapping.service.js';
import { MarketplaceError } from '../marketplace.port.js';
import { acceptPayers, buyerOf, checkOrderMoney, feeNoticeOf, fingerprintOf, saleCommandOf, situationOf, snapshotOf, withInformed } from './order-mapper.js';

import type { StockLedgerPort, LedgerLocationRow } from '../../inventory/ledger/index.js';
import type { SalesInventoryLedger } from '../../inventory/sales-inventory.adapter.js';
import type { PartiesRepository } from '../../parties/parties.types.js';
import type { SalesContext, SalesService } from '../../sales/sales.service.js';
import type { ItemMappingService, MarketplaceAudit } from '../item-mapping.service.js';
import type { MarketplaceAccess, MarketplaceNotificationSignal, MarketplaceOrder, MarketplaceProvider } from '../marketplace.port.js';
import type { Attention, AttentionCode, InformedPayers, OrderValues } from './order-mapper.js';
import type {
  MarketplaceScope, OrderClaim, OrderEventKind, OrderEventRecord, OrderPatch, OrderRecord, OrdersRepository, OrderState, StoreInput, StoreRecord,
} from './orders.repository.js';

export const MARKETPLACE_ACTOR = 'sistema:lojas';

/* Limites NOSSOS (não são regra de loja). */
/** Avisos do mesmo pedido neste intervalo viram uma consulta. */
const SIGNAL_WINDOW_MS = 5_000;
/** Pedidos nunca reconhecidos pela loja que um aviso SEM assinatura pode criar. */
const UNKNOWN_LIMIT = 200;
const LEASE_MS = 5 * 60_000;
const BATCH = 10;
const SYNC_EVERY_MS = 10 * 60_000;
/** A rodada seguinte relê este tanto para trás: relógio da loja e o nosso não são iguais. */
const SYNC_OVERLAP_MS = 10 * 60_000;
const SYNC_PAGES_PER_RUN = 100;
const CREDENTIAL_PAUSE_MS = 15 * 60_000;
const OUTAGE_PAUSE_MS = 60_000;
const OUTAGE_AFTER = 3;
/** Tentativas até o pedido parado aparecer para a pessoa. Ele continua sendo tentado. */
const SHOW_AFTER_ATTEMPTS = 8;
const RETRY = { baseMs: 30_000, ceilingMs: 60 * 60_000, maxAttempts: Number.MAX_SAFE_INTEGER };

/** A credencial da loja: quem renova o token e como confere antes de repetir (`order-sync.job.ts`). */
export interface StoreConnections {
  access(scope: MarketplaceScope, store: StoreRecord): Promise<MarketplaceAccess>;
  /** `staleToken`: o que a loja recusou. Se outro processo já trocou, devolve o novo sem renovar. */
  renew(scope: MarketplaceScope, store: StoreRecord, staleToken: string): Promise<MarketplaceAccess>;
  connected(scope: MarketplaceScope, store: StoreRecord): Promise<boolean>;
}

export interface OrderIntakeDeps<Tx> {
  repository: OrdersRepository<Tx>;
  transaction<T>(scope: MarketplaceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  provider(store: Pick<StoreRecord, 'marketplace'>): MarketplaceProvider;
  connections: StoreConnections;
  /** Vendas com o estoque saindo deste depósito (`storeLocationLedger`). */
  sales(locationId: string): SalesService<Tx>;
  locationActive(tx: Tx, scope: MarketplaceScope, locationId: string): Promise<boolean>;
  parties: Pick<PartiesRepository<Tx>, 'get' | 'findByDocument' | 'create'>;
  mappings: Pick<ItemMappingService<Tx>, 'resolve'>;
  timeZone(scope: MarketplaceScope): Promise<string>;
  audit: MarketplaceAudit<Tx>;
  now?: () => Date;
  random?: () => number;
}

export interface OrderListInput { limit: number; state?: OrderState; storeId?: string; cursor?: string }

/** O razão de estoque com o depósito da loja no lugar do padrão da empresa. Depósito desativado recusa; não cai em outro. */
export function storeLocationLedger<Tx>(
  ledger: Pick<StockLedgerPort<Tx>, 'post'>, locations: { loadLocations(tx: Tx, scope: MarketplaceScope, ids: readonly string[]): Promise<Map<string, LedgerLocationRow>> }, locationId: string,
): SalesInventoryLedger<Tx> {
  return {
    post: (...input) => ledger.post(...input),
    async resolveDefaultSalesLocation(tx, scope) {
      const location = (await locations.loadLocations(tx, scope, [locationId])).get(locationId.toLowerCase());
      if (!location?.active) throw new InventoryLedgerError(location ? 'INVENTORY_LOCATION_INACTIVE' : 'INVENTORY_LOCATION_NOT_FOUND');
      return location;
    },
  };
}

/** Outro processo pegou a vez (a nossa venceu): nada desta rodada pode ser gravado. */
class TurnLostError extends Error {}

type Decision = { state: OrderState; attention?: Attention | null; event?: OrderEventKind; patch?: OrderPatch };

const attentionKey = (code: string, row: Pick<OrderRecord, 'fingerprint' | 'orderStatus' | 'paymentStatus' | 'shippingStatus'>) => [code, row.fingerprint, row.orderStatus, row.paymentStatus, row.shippingStatus].join('|');

/** Recusa de negócio → o que a pessoa vê. `null` = falha técnica: tenta de novo. */
function attentionOf(error: unknown): Attention | null {
  if (error instanceof InventoryLedgerError) {
    const detail = { motivo: error.code, ...error.details };
    if (error.code === 'INVENTORY_INSUFFICIENT_STOCK' || error.code === 'INVENTORY_LOT_EXPIRED') return { code: 'ESTOQUE_INSUFICIENTE', detail };
    if (error.code === 'INVENTORY_LOCATION_INACTIVE' || error.code === 'INVENTORY_LOCATION_NOT_FOUND') return { code: 'LOJA_SEM_DEPOSITO', detail };
    if (error.code === 'INVENTORY_CONCURRENT_UPDATE') return null;
    return { code: 'VENDA_RECUSADA', detail };
  }
  if (error instanceof SalesInventoryError) return { code: error.code === 'SALES_KIT_COMPONENTS_REQUIRED' ? 'KIT_SEM_COMPONENTES' : 'VENDA_RECUSADA', detail: { motivo: error.code } };
  if (error instanceof SalesApiError) {
    const codes: Partial<Record<string, AttentionCode>> = {
      SALES_ITEM_INACTIVE: 'PRODUTO_INATIVO', SALES_ITEM_NOT_FOUND: 'PRODUTO_REMOVIDO', SALES_PARTY_NOT_CUSTOMER: 'CLIENTE_NAO_ATIVO', SALES_PARTY_NOT_FOUND: 'CLIENTE_NAO_ATIVO',
      SALE_LOCKED_BY_FISCAL_DOCUMENT: 'CANCELADO_COM_NOTA', SALE_HAS_PAYMENTS: 'CANCELADO_COM_RECEBIMENTO',
    };
    return { code: codes[error.code] ?? 'VENDA_RECUSADA', detail: { motivo: error.code } };
  }
  const { statusCode, code, expose } = (error ?? {}) as { statusCode?: unknown; code?: unknown; expose?: unknown };
  return expose === true && typeof statusCode === 'number' && statusCode < 500 && typeof code === 'string' ? { code: 'VENDA_RECUSADA', detail: { motivo: code } } : null;
}

const errorCodeOf = (error: unknown): string => {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/u.test(code) ? code : 'MARKETPLACE_INTERNAL_ERROR';
};

/** Falha que é da conexão inteira, não de um pedido. */
const STORE_CODES = new Set(['MARKETPLACE_TOKEN_REJECTED', 'MARKETPLACE_AUTHORIZATION_REJECTED', 'MARKETPLACE_PERMISSION_DENIED', 'MARKETPLACE_CONNECTION_REQUIRED', 'MARKETPLACE_CAPABILITY_UNCONFIRMED', 'MARKETPLACE_CAPABILITY_NOT_APPLICABLE']);

export class OrderIntakeService<Tx = unknown> {
  constructor(private readonly deps: OrderIntakeDeps<Tx>) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /* --- loja --- */

  async stores(scope: MarketplaceScope): Promise<StoreRecord[]> {
    return this.deps.transaction(scope, (tx) => this.deps.repository.stores(tx, scope));
  }

  /** A mesma loja (marketplace + identificador dela) é sempre a mesma linha: conectar de novo não traz os pedidos como novos. */
  async configureStore(scope: MarketplaceScope, input: StoreInput, actorId: string): Promise<StoreRecord> {
    return this.deps.transaction(scope, async (tx) => {
      const store = await this.deps.repository.saveStore(tx, scope, input, actorId, this.now());
      await this.auditStore(tx, scope, store, actorId, 'marketplace.store.configure', 'configurada');
      return store;
    });
  }

  /** Sem depósito ativo a loja não liga (R-F7-40). A data de início fica da primeira vez. */
  async activateStore(scope: MarketplaceScope, storeId: string, actorId: string): Promise<StoreRecord> {
    const seen = await this.store(scope, storeId);
    const connected = await this.deps.connections.connected(scope, seen);
    return this.deps.transaction(scope, async (tx) => {
      const { repository } = this.deps;
      const store = await repository.storeById(tx, scope, storeId, true);
      if (!store) throw new MarketplaceOrderError('MARKETPLACE_STORE_NOT_FOUND');
      if (!store.locationId || !await this.deps.locationActive(tx, scope, store.locationId)) throw new MarketplaceOrderError('MARKETPLACE_LOCATION_REQUIRED');
      if (!connected) throw new MarketplaceOrderError('MARKETPLACE_CONNECTION_REQUIRED');
      await repository.updateStore(tx, scope, storeId, { status: 'ativa', importFrom: store.importFrom ?? this.now(), pausedUntil: null }, actorId);
      await this.auditStore(tx, scope, store, actorId, 'marketplace.store.activate', 'ligada');
      return (await repository.storeById(tx, scope, storeId))!;
    });
  }

  /** Os avisos continuam entrando na fila; nada é importado até ligar de novo. */
  async pauseStore(scope: MarketplaceScope, storeId: string, actorId: string): Promise<StoreRecord> {
    return this.deps.transaction(scope, async (tx) => {
      const store = await this.deps.repository.storeById(tx, scope, storeId, true);
      if (!store) throw new MarketplaceOrderError('MARKETPLACE_STORE_NOT_FOUND');
      if (store.status === 'ativa') await this.deps.repository.updateStore(tx, scope, storeId, { status: 'pausada' }, actorId);
      await this.auditStore(tx, scope, store, actorId, 'marketplace.store.pause', 'pausada');
      return (await this.deps.repository.storeById(tx, scope, storeId))!;
    });
  }

  private auditStore(tx: Tx, scope: MarketplaceScope, store: StoreRecord, actorId: string, action: string, verb: string): Promise<void> {
    return this.deps.audit({
      action, resource: 'marketplace_stores', recordId: store.id, summary: `Loja ${store.displayName} ${verb}`,
      after: { marketplace: store.marketplace, locationId: store.locationId, payoutTermDays: store.payoutTermDays, salespersonId: store.salespersonId }, actorId, scope,
    }, tx);
  }

  private async store(scope: MarketplaceScope, storeId: string): Promise<StoreRecord> {
    const store = await this.deps.transaction(scope, (tx) => this.deps.repository.storeById(tx, scope, storeId));
    if (!store) throw new MarketplaceOrderError('MARKETPLACE_STORE_NOT_FOUND');
    return store;
  }

  /* --- sinal --- */

  async receive(scope: MarketplaceScope, storeId: string, signal: MarketplaceNotificationSignal): Promise<{ recorded: boolean }> {
    if (signal.resource !== 'pedido') return { recorded: false };
    const now = this.now();
    return {
      recorded: await this.deps.transaction(scope, (tx) => this.deps.repository.signal(tx, scope, storeId, {
        externalId: signal.externalId, deliveryId: signal.deliveryId, now, dueAt: new Date(now.getTime() + SIGNAL_WINDOW_MS), unknownLimit: signal.authenticity === 'nenhuma' ? UNKNOWN_LIMIT : null,
      })),
    };
  }

  /**
   * Leitura periódica: acha o pedido cujo aviso se perdeu. Guarda a página a cada passo; depois de uma queda continua dela. Só põe na fila o
   * que é novo ou mudou de versão.
   */
  async syncOrders(scope: MarketplaceScope, storeId: string, options: { pageSize?: number } = {}): Promise<{ complete: boolean; failed: boolean; signals: number }> {
    const { repository } = this.deps;
    const start = this.now();
    const store = await this.store(scope, storeId);
    if (!this.running(store, start)) return { complete: true, failed: false, signals: 0 };
    const saved = await this.deps.transaction(scope, (tx) => repository.cursor(tx, scope, storeId)) ?? { cursor: null, since: store.importFrom, roundStartedAt: null, nextRunAt: start, attempts: 0 };
    if (saved.nextRunAt > start) return { complete: true, failed: false, signals: 0 };
    const roundStartedAt = saved.roundStartedAt ?? start;
    let { cursor } = saved;
    let signals = 0;
    try {
      const session = await this.open(scope, store);
      for (let page = 0; page < SYNC_PAGES_PER_RUN; page += 1) {
        const current: string | null = cursor;
        const result = await session.call((provider, access) => provider.listOrders(access, { cursor: current, ...(options.pageSize ? { limit: options.pageSize } : {}), ...(saved.since ? { updatedSince: saved.since } : {}) }));
        const now = this.now();
        signals += await this.deps.transaction(scope, async (tx) => {
          const known = await repository.knownVersions(tx, scope, storeId, result.items.map((order) => order.externalId));
          const changed = result.items.filter((order) => known.get(order.externalId)?.updatedAt?.getTime() !== order.updatedAt.getTime());
          for (const order of changed) await repository.signal(tx, scope, storeId, { externalId: order.externalId, deliveryId: null, now, dueAt: now, unknownLimit: null });
          await repository.saveCursor(tx, scope, storeId, result.nextCursor !== null
            ? { ...saved, cursor: result.nextCursor, roundStartedAt, attempts: 0 }
            : { cursor: null, since: new Date(roundStartedAt.getTime() - SYNC_OVERLAP_MS), roundStartedAt: null, nextRunAt: new Date(now.getTime() + SYNC_EVERY_MS), attempts: 0 }, now);
          return changed.length;
        });
        cursor = result.nextCursor;
        if (cursor === null) {
          if (store.lastErrorCode !== null) await this.deps.transaction(scope, (tx) => repository.updateStore(tx, scope, storeId, { lastErrorCode: null }));
          return { complete: true, failed: false, signals };
        }
      }
      return { complete: false, failed: false, signals };
    } catch (error) {
      if (!(error instanceof MarketplaceError)) throw error;
      await this.storeFailed(scope, store, error);
      // Página recusada (cursor vencido): recomeça a rodada do início dela. Nada se perde, porque o que não mudou não volta à fila.
      if (error.kind === 'rejected' && !STORE_CODES.has(error.code)) cursor = null;
      const attempts = saved.attempts + 1;
      const now = this.now();
      await this.deps.transaction(scope, (tx) => repository.saveCursor(tx, scope, storeId, { cursor, since: saved.since, roundStartedAt: cursor === null ? null : roundStartedAt, attempts, nextRunAt: this.retryAt(error, attempts, now) }, now));
      return { complete: false, failed: true, signals };
    }
  }

  private running(store: StoreRecord, now: Date): boolean {
    return store.status === 'ativa' && (store.pausedUntil === null || store.pausedUntil <= now);
  }

  private retryAt(error: unknown, attempt: number, now: Date): Date {
    const decision = backoffDecision({ error: error instanceof MarketplaceError && error.retryable ? error : new MarketplaceError('uncertain', 'MARKETPLACE_UNAVAILABLE'), attempt, operation: 'leitura', policy: RETRY, ...(this.deps.random ? { random: this.deps.random } : {}) });
    return new Date(now.getTime() + (decision.delayMs ?? RETRY.ceilingMs));
  }

  /* --- fila --- */

  async processPending(scope: MarketplaceScope, storeId: string, limit: number): Promise<{ processed: number; failed: number }> {
    const store = await this.store(scope, storeId);
    let processed = 0;
    let failed = 0;
    if (!this.running(store, this.now())) return { processed, failed };
    let session: Awaited<ReturnType<typeof this.open>> | null = null;
    let outages = 0;
    while (processed + failed < limit) {
      const claims = await this.deps.transaction(scope, (tx) => this.deps.repository.claim(tx, scope, storeId, { now: this.now(), leaseMs: LEASE_MS, limit: Math.min(BATCH, limit - processed - failed) }));
      if (claims.length === 0) break;
      for (const [index, claim] of claims.entries()) {
        try {
          session ??= await this.open(scope, store);
          const order = await session.call((provider, access) => provider.getOrder(access, claim.order.externalId, { buyer: 'fiscal' }));
          await this.settle(scope, claim, order, await this.decide(scope, store, claim, order));
          processed += 1;
          outages = 0;
        } catch (error) {
          if (error instanceof TurnLostError) continue;
          failed += 1;
          outages += error instanceof MarketplaceError ? 1 : 0;
          const paused = error instanceof MarketplaceError ? await this.storeFailed(scope, store, error, { order: true, repeated: outages >= OUTAGE_AFTER }) : null;
          if (!paused || outages >= OUTAGE_AFTER) await this.orderFailed(scope, claim, error);
          if (paused) {
            // A conexão parou: os que sobraram voltam à fila sem gastar tentativa.
            const rest = claims.slice(outages >= OUTAGE_AFTER ? index + 1 : index);
            await this.deps.transaction(scope, (tx) => this.deps.repository.release(tx, scope, rest, paused));
            return { processed, failed };
          }
        }
      }
    }
    if (processed > 0 && failed === 0 && store.lastErrorCode !== null) await this.deps.transaction(scope, (tx) => this.deps.repository.updateStore(tx, scope, storeId, { lastErrorCode: null }));
    return { processed, failed };
  }

  /** A loja com acesso válido. Token recusado: renova uma vez e repete a leitura; recusado de novo é problema da conexão. */
  private async open(scope: MarketplaceScope, store: StoreRecord) {
    const provider = this.deps.provider(store);
    let access = await this.deps.connections.access(scope, store);
    return {
      call: async <T>(work: (provider: MarketplaceProvider, access: MarketplaceAccess) => Promise<T>): Promise<T> => {
        try {
          return await work(provider, access);
        } catch (error) {
          if (!(error instanceof MarketplaceError) || error.code !== 'MARKETPLACE_TOKEN_REJECTED') throw error;
          access = await this.deps.connections.renew(scope, store, access.accessToken);
          return work(provider, access);
        }
      },
    };
  }

  /**
   * Falha da conexão inteira → até quando ESTA loja espera; `null` = o problema é só daquele pedido. A loja pode negar (403) um pedido só:
   * na leitura de um pedido isso só para a conexão quando se repete; senão, um pedido negado seguraria a fila da loja toda.
   */
  private async storeFailed(scope: MarketplaceScope, store: StoreRecord, error: MarketplaceError, read: { order: boolean; repeated: boolean } = { order: false, repeated: false }): Promise<Date | null> {
    const onlyThisOrder = read.order && !read.repeated && error.code === 'MARKETPLACE_PERMISSION_DENIED';
    const now = this.now();
    let pausedUntil: Date | null = null;
    if (error.kind === 'rate_limited') pausedUntil = new Date(now.getTime() + Math.max(error.retryAfterMs ?? OUTAGE_PAUSE_MS, 1_000));
    else if (STORE_CODES.has(error.code) && !onlyThisOrder) pausedUntil = new Date(now.getTime() + CREDENTIAL_PAUSE_MS);
    else if (error.code === TOKEN_PENDING_CODE || read.repeated) pausedUntil = new Date(now.getTime() + OUTAGE_PAUSE_MS);
    await this.deps.transaction(scope, (tx) => this.deps.repository.updateStore(tx, scope, store.id, { lastErrorCode: error.code, ...(pausedUntil ? { pausedUntil } : {}) }));
    return pausedUntil;
  }

  private async orderFailed(scope: MarketplaceScope, claim: OrderClaim, error: unknown): Promise<void> {
    const now = this.now();
    const attempts = claim.order.attempts + 1;
    const code = errorCodeOf(error);
    const show = attempts >= SHOW_AFTER_ATTEMPTS && claim.order.attentionCode === null;
    const attention: Attention = error instanceof MarketplaceError ? { code: 'LOJA_SEM_RESPOSTA', detail: { motivo: code } } : { code: 'VENDA_RECUSADA', detail: { motivo: code } };
    await this.deps.transaction(scope, async (tx) => {
      const row = await this.deps.repository.lockOrder(tx, scope, claim.order.id);
      if (row?.leaseToken !== claim.leaseToken) return;
      await this.deps.repository.updateOrder(tx, scope, row.id, {
        attempts, lastErrorCode: code, nextAttemptAt: this.retryAt(error, attempts, now), leaseToken: null, leaseExpiresAt: null,
        ...(show ? { state: 'precisa_atencao' as const, attentionCode: attention.code, attentionDetail: attention.detail } : {}),
      }, now);
      if (show) await this.deps.repository.addEvent(tx, scope, row, this.event('atencao', row.state, 'precisa_atencao', attention.code));
    });
  }

  /* --- decisão --- */

  private async decide(scope: MarketplaceScope, store: StoreRecord, claim: OrderClaim, order: MarketplaceOrder | null): Promise<Decision | 'gravado'> {
    const row = claim.order;
    if (!order) return row.salesDocumentId ? attend('PEDIDO_SUMIU') : { state: 'descartado', patch: { attentionCode: 'INEXISTENTE', attentionDetail: null } };
    // A loja devolveu uma versão mais velha que a já lida (réplica atrasada): não decide por ela.
    if (row.externalUpdatedAt && order.updatedAt < row.externalUpdatedAt) throw new MarketplaceError('uncertain', 'MARKETPLACE_RESPONSE_INVALID');
    const situation = situationOf(order);
    if (!row.salesDocumentId) {
      switch (situation) {
        case 'pago': return this.import(scope, store, claim, order);
        case 'cancelado': return { state: 'cancelado', event: 'cancelamento' };
        case 'contestado': return attend('PAGAMENTO_CONTESTADO');
        case 'estorno_parcial': return attend('ESTORNO_PARCIAL');
        case 'desconhecido': return attend('SITUACAO_DESCONHECIDA');
        default: return { state: 'aguardando_pagamento' };
      }
    }
    const sales = this.deps.sales(store.locationId ?? '');
    const sale = await sales.get(scope, row.salesDocumentId);
    const cancelledHere = sale?.status === 'cancelada';
    switch (situation) {
      case 'pago':
        if (cancelledHere) return attend('VENDA_CANCELADA_AQUI');
        return fingerprintOf(withInformed(order, row.informedPayers?.values ?? null)) === row.importedFingerprint ? { state: 'importado' } : attend('PEDIDO_MUDOU_DEPOIS_DA_VENDA', { vendaCents: sale?.totals.totalCents ?? null, pedidoCents: order.totalCents });
      case 'cancelado': return cancelledHere ? { state: 'cancelado' } : this.cancel(scope, sales, row, order);
      case 'contestado': return attend('PAGAMENTO_CONTESTADO');
      case 'estorno_parcial': return attend('ESTORNO_PARCIAL');
      default: return attend('SITUACAO_DESCONHECIDA');
    }
  }

  private async cancel(scope: MarketplaceScope, sales: SalesService<Tx>, row: OrderRecord, order: MarketplaceOrder): Promise<Decision> {
    // O envio já visto antes também conta: há loja que volta a situação ao cancelar. Envio desconhecido não prova que a mercadoria está aqui.
    if ([row.shippingStatus, order.shippingStatus].some((status) => status === 'enviado' || status === 'entregue' || status === 'desconhecido')) return attend('CANCELADO_DEPOIS_DO_ENVIO', { envio: order.shippingStatus });
    try {
      // Idempotente: queda entre o cancelamento e a gravação do pedido só faz conferir de novo.
      await sales.cancel(this.salesContext(scope), row.salesDocumentId!, { reason: `Pedido ${row.externalId} ${order.status === 'cancelado' ? 'cancelado' : 'estornado'} na loja` });
      return { state: 'cancelado', event: 'cancelamento' };
    } catch (error) {
      const attention = attentionOf(error);
      if (!attention) throw error;
      return { state: 'precisa_atencao', attention };
    }
  }

  private async import(scope: MarketplaceScope, store: StoreRecord, claim: OrderClaim, order: MarketplaceOrder): Promise<Decision | 'gravado'> {
    const { informedPayers } = claim.order;
    const known = withInformed(order, informedPayers?.fingerprint === fingerprintOf(order) ? informedPayers.values : null);
    const paidAt = order.paidAt ?? order.updatedAt;
    if (store.importFrom && paidAt < store.importFrom) return { state: 'descartado', patch: { attentionCode: 'ANTERIOR_A_LIGACAO', attentionDetail: null } };
    const money = checkOrderMoney(known);
    if (!money.ok) return { state: 'precisa_atencao', attention: money.attention };
    const { links, attention } = await this.deps.mappings.resolve(scope, store.id, order.items);
    if (attention) return { state: 'precisa_atencao', attention };
    if (!store.locationId) return attend('LOJA_SEM_DEPOSITO');
    try {
      const buyer = buyerOf(order, store.displayName);
      const partyId = await this.partyFor(scope, store, order, buyer);
      const sales = this.deps.sales(store.locationId);
      const context = this.salesContext(scope);
      const prepared = await sales.prepareConfirmedSale(context, saleCommandOf({
        order, money, links, partyId, issueDate: businessDateOf(paidAt, await this.deps.timeZone(scope)), payoutTermDays: store.payoutTermDays, salespersonId: store.salespersonId, storeId: store.id, storeName: store.displayName,
      }));
      if (prepared.totalCents !== money.totalCents) return attend('VALOR_NAO_FECHA', { onde: 'venda', calculadoCents: prepared.totalCents, informadoCents: money.totalCents });
      await this.deps.transaction(scope, async (tx) => {
        const row = await this.lockTurn(tx, scope, claim);
        const sale = await sales.confirmPreparedSaleInTransaction(tx, context, prepared);
        const now = this.now();
        await this.deps.repository.updateOrder(tx, scope, row.id, {
          ...this.seen(order), ...this.done(claim), state: 'importado', attentionCode: null, attentionDetail: null, notices: [...buyer.notices, ...feeNoticeOf(order)], partyId, salesDocumentId: sale.id, importedAt: now, importedFingerprint: fingerprintOf(known),
        }, now);
        await this.deps.repository.addEvent(tx, scope, row, this.event('venda', row.state, 'importado', null));
      });
      return 'gravado';
    } catch (error) {
      if (error instanceof TurnLostError) throw error;
      const refused = attentionOf(error);
      if (!refused) throw error;
      return { state: 'precisa_atencao', attention: refused };
    }
  }

  /**
   * Só o documento igual casa com um cadastro que já existe, e ele não é mudado. Cadastro novo tem id tirado do comprador na loja: repetir não
   * duplica. Cadastro anonimizado (LGPD) não é reaproveitado.
   */
  private async partyFor(scope: MarketplaceScope, store: StoreRecord, order: MarketplaceOrder, buyer: ReturnType<typeof buyerOf>): Promise<string> {
    const { parties } = this.deps;
    const known = buyer.document ? await parties.findByDocument(scope, buyer.document) : null;
    if (known) return known.id;
    for (const identity of [buyer.identity, `pedido:${order.externalId}`]) {
      const id = deterministicUuid('dz23:f7:comprador-de-loja:v1', [scope.tenantId, scope.companyId, store.id, identity, buyer.document?.value ?? '']);
      const existing = await parties.get(scope, id);
      if (existing?.anonymizedAt) continue;
      // Mesmo comprador na loja, mas o cadastro ganhou outro documento depois: é outra pessoa para nós.
      if (existing && (existing.document?.value ?? '') !== (buyer.document?.value ?? '')) continue;
      if (existing) return existing.id;
      try {
        return await this.deps.transaction(scope, async (tx) => {
          const created = await parties.create(tx, scope, { id, ...buyer.input, legacySource: 'marketplace' }, MARKETPLACE_ACTOR);
          await this.deps.audit({
            action: 'party.create', resource: 'parties', recordId: created.id, summary: `Cadastro criado (cliente) a partir de um pedido da loja ${store.displayName}`,
            after: { roles: created.roles, kind: created.kind }, actorId: MARKETPLACE_ACTOR, actorKind: 'system', scope,
          }, tx);
          return created.id;
        });
      } catch (error) {
        if (!(error instanceof PartiesRepositoryError)) throw error;
        // Outro pedido do mesmo comprador chegou primeiro.
        if (error.code === 'PARTY_DOCUMENT_DUPLICATE' && error.existingId) return error.existingId;
        if (error.code !== 'PARTY_ID_CONFLICT') throw error;
        const winner = await parties.get(scope, id);
        if (winner && !winner.anonymizedAt) return winner.id;
      }
    }
    throw new SalesApiError(422, 'SALES_PARTY_NOT_FOUND', 'O cadastro do comprador não pôde ser usado.');
  }

  /* --- gravação --- */

  private async lockTurn(tx: Tx, scope: MarketplaceScope, claim: OrderClaim): Promise<OrderRecord> {
    const row = await this.deps.repository.lockOrder(tx, scope, claim.order.id);
    if (row?.leaseToken !== claim.leaseToken) throw new TurnLostError();
    return row;
  }

  private seen(order: MarketplaceOrder): OrderPatch {
    return {
      orderStatus: order.status, paymentStatus: order.paymentStatus, shippingStatus: order.shippingStatus, currency: order.currency, totalCents: order.totalCents, snapshot: snapshotOf(order), fingerprint: fingerprintOf(order),
      externalCreatedAt: order.createdAt, externalUpdatedAt: order.updatedAt, paidAt: order.paidAt, buyerExternalId: order.buyer?.externalId ?? null,
    };
  }

  private done(claim: OrderClaim): OrderPatch {
    return { processedSeq: claim.claimedSeq, attempts: 0, leaseToken: null, leaseExpiresAt: null, lastErrorCode: null };
  }

  private async settle(scope: MarketplaceScope, claim: OrderClaim, order: MarketplaceOrder | null, decision: Decision | 'gravado'): Promise<void> {
    if (decision === 'gravado') return;
    await this.deps.transaction(scope, async (tx) => {
      const row = await this.lockTurn(tx, scope, claim);
      const seen = order ? this.seen(order) : {};
      const merged = { ...row, ...seen } as OrderRecord;
      let { state } = decision;
      let attention = decision.attention ?? null;
      // A pessoa já decidiu sobre exatamente isto: só volta se o pedido mudar.
      if (attention && row.resolvedKey === attentionKey(attention.code, merged)) {
        state = row.salesDocumentId ? 'importado' : 'descartado';
        attention = null;
      }
      const code = attention?.code ?? decision.patch?.attentionCode ?? (state === 'descartado' ? 'DISPENSADO' : null);
      const now = this.now();
      await this.deps.repository.updateOrder(tx, scope, row.id, { ...seen, ...this.done(claim), state, attentionCode: code, attentionDetail: attention?.detail ?? null }, now);
      if (state !== row.state || code !== row.attentionCode) await this.deps.repository.addEvent(tx, scope, row, this.event(attention ? 'atencao' : decision.event ?? 'consulta', row.state, state, code));
    });
  }

  private event(kind: OrderEventKind, fromState: string, toState: string, code: string | null, actorId = MARKETPLACE_ACTOR): OrderEventRecord {
    return { kind, fromState, toState, code, actorId, occurredAt: this.now() };
  }

  /** A venda é do sistema (ou do vendedor escolhido para a loja). O preço e o desconto já foram fechados na loja: não há alçada a pedir. */
  private salesContext(scope: MarketplaceScope): SalesContext {
    return {
      scope, actorId: MARKETPLACE_ACTOR, canApprove: true, authorize: () => undefined,
      audit: (event, tx) => this.deps.audit({ ...event, actorId: MARKETPLACE_ACTOR, actorKind: 'system', scope }, tx as Tx),
    };
  }

  /* --- tela --- */

  async list(scope: MarketplaceScope, input: OrderListInput): Promise<{ items: OrderRecord[]; nextCursor: string | null }> {
    const cursor = input.cursor ? decodeCursor(input.cursor) : undefined;
    const result = await this.deps.transaction(scope, (tx) => this.deps.repository.list(tx, scope, {
      limit: input.limit, ...(input.state ? { state: input.state } : {}), ...(input.storeId ? { storeId: input.storeId } : {}), ...(cursor ? { cursor } : {}),
    }));
    return { items: result.items, nextCursor: result.next ? Buffer.from(JSON.stringify([result.next.createdAt.toISOString(), result.next.id])).toString('base64url') : null };
  }

  async detail(scope: MarketplaceScope, orderId: string): Promise<{ order: OrderRecord; events: OrderEventRecord[] } | null> {
    return this.deps.transaction(scope, async (tx) => {
      const order = await this.deps.repository.orderById(tx, scope, orderId);
      return order ? { order, events: await this.deps.repository.events(tx, scope, orderId) } : null;
    });
  }

  /** Volta à fila: consulta a loja de novo e decide outra vez. */
  async retry(scope: MarketplaceScope, orderId: string, actorId: string): Promise<void> {
    await this.deps.transaction(scope, async (tx) => {
      const order = await this.deps.repository.lockOrder(tx, scope, orderId);
      if (!order) throw new MarketplaceOrderError('MARKETPLACE_ORDER_NOT_FOUND');
      await this.deps.repository.requeue(tx, scope, orderId, this.now());
      await this.deps.repository.addEvent(tx, scope, order, this.event('pessoa', order.state, order.state, 'TENTAR_DE_NOVO', actorId));
    });
  }

  /**
   * A pessoa diz quem pagou o que a loja não informou, e o pedido volta à fila. A conta é conferida aqui contra o que a loja mandou e de novo na
   * importação, contra a consulta nova.
   */
  async informPayers(scope: MarketplaceScope, orderId: string, answer: InformedPayers, actorId: string): Promise<void> {
    await this.deps.transaction(scope, async (tx) => {
      const { repository } = this.deps;
      const order = await repository.lockOrder(tx, scope, orderId);
      if (!order) throw new MarketplaceOrderError('MARKETPLACE_ORDER_NOT_FOUND');
      if (order.state !== 'precisa_atencao' || order.attentionCode !== 'QUEM_PAGOU_NAO_INFORMADO' || !order.snapshot || !order.fingerprint) throw new MarketplaceOrderError('MARKETPLACE_ORDER_NOT_WAITING');
      const previous = order.informedPayers?.fingerprint === order.fingerprint ? order.informedPayers.values : {};
      const values = acceptPayers({ ...order.snapshot as OrderValues & Record<string, unknown>, currency: order.currency ?? '' }, previous, answer);
      if (!values) throw new MarketplaceOrderError('MARKETPLACE_PAYERS_INVALID');
      const now = this.now();
      await repository.updateOrder(tx, scope, orderId, { state: 'recebido', attentionCode: null, attentionDetail: null, informedPayers: { fingerprint: order.fingerprint, values, by: actorId, at: now.toISOString() } }, now);
      await repository.requeue(tx, scope, orderId, now);
      await repository.addEvent(tx, scope, order, this.event('pessoa', order.state, 'recebido', 'QUEM_PAGOU_INFORMADO', actorId));
      await this.deps.audit({
        action: 'marketplace.order.payers', resource: 'marketplace_orders', recordId: orderId, summary: `Pedido ${order.externalId} da loja: uma pessoa informou quem pagou desconto, frete ou tarifa`,
        before: { informedPayers: order.informedPayers?.values ?? null }, after: { informedPayers: values }, actorId, scope,
      }, tx);
    });
  }

  /** A pessoa cuidou por fora (ou não quer importar): sai da atenção e só volta se o pedido mudar. Não mexe em venda nem estoque. */
  async resolve(scope: MarketplaceScope, orderId: string, input: { note: string }, actorId: string): Promise<void> {
    await this.deps.transaction(scope, async (tx) => {
      const { repository } = this.deps;
      const order = await repository.lockOrder(tx, scope, orderId);
      if (!order) throw new MarketplaceOrderError('MARKETPLACE_ORDER_NOT_FOUND');
      if (order.state !== 'precisa_atencao' || !order.attentionCode) throw new MarketplaceOrderError('MARKETPLACE_ORDER_NOT_WAITING');
      const now = this.now();
      const state = order.salesDocumentId ? 'importado' as const : 'descartado' as const;
      await repository.updateOrder(tx, scope, orderId, {
        state, attentionCode: order.salesDocumentId ? null : 'DISPENSADO', attentionDetail: null, resolvedKey: attentionKey(order.attentionCode, order), resolutionNote: input.note, resolvedBy: actorId, resolvedAt: now,
      }, now);
      await repository.addEvent(tx, scope, order, this.event('pessoa', order.state, state, order.attentionCode, actorId));
      await this.deps.audit({
        action: 'marketplace.order.resolve', resource: 'marketplace_orders', recordId: orderId, summary: `Pedido ${order.externalId} da loja: atenção resolvida por uma pessoa`,
        before: { state: order.state, attentionCode: order.attentionCode }, after: { state, note: input.note }, actorId, scope,
      }, tx);
    });
  }
}

/** Renovação em andamento noutro processo, ou de resultado ainda não conferido. */
export const TOKEN_PENDING_CODE = 'MARKETPLACE_UNREACHABLE';

function attend(code: AttentionCode, detail: Record<string, unknown> = {}): Decision {
  return { state: 'precisa_atencao', attention: { code, detail } };
}

function decodeCursor(value: string): { createdAt: Date; id: string } | undefined {
  try {
    const [createdAt, id] = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as [string, string];
    const at = new Date(createdAt);
    return Number.isNaN(at.getTime()) || !/^[0-9a-f-]{36}$/iu.test(id) ? undefined : { createdAt: at, id };
  } catch {
    return undefined;
  }
}
