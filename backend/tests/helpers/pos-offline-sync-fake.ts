import { randomUUID } from 'node:crypto';

import { posSaleDayOf } from '../../api/src/pos/pos-sale-day.js';
import { OfflineSyncService } from '../../api/src/pos/offline-sync/index.js';
import { PRODUTO, fakeSaleV2Backend, shiftId, terminalId } from './pos-sale-v2-fake.js';

import type {
  NewOfflineSale,
  OfflineSaleInput,
  OfflineSaleRow,
  OfflineSyncBackend,
  OfflineSyncRepository,
  OfflineSyncServiceOptions,
  OfflineUnusualReason,
  PosDeviceRow,
} from '../../api/src/pos/offline-sync/index.js';
import type { SaleV2ActorContext, SaleV2ShiftRow } from '../../api/src/pos/sales-v2/index.js';

/*
 * F5-D6: backend de TESTE da sincronização offline (memória), em cima do backend de teste da venda v2 (D3), que REGISTRA a ordem
 * das chamadas em `log`. As travas e o SAVEPOINT de verdade estão provados no Postgres (f5-sincronizacao-offline.integration.test.ts).
 * Dados SINTETICOS.
 */
export const OPENED_AT = '2026-12-14T11:00:00.000Z';
export const NOW = '2026-12-14T13:00:00.000Z';

export function fakeOfflineSync(options: {
  enabled?: boolean; stockError?: Error; shiftUnderLock?: Partial<SaleV2ShiftRow>; shiftOwner?: string; now?: string; openedAt?: string; closedAt?: string | null; maxDiscountBp?: number; buyerRefusal?: NonNullable<OfflineSyncServiceOptions['buyerRefusal']>;
} = {}) {
  const saleOptions: { stockError?: Error; shiftUnderLock?: Partial<SaleV2ShiftRow>; shiftOwner?: string; maxDiscountBp?: number } = {
    ...(options.maxDiscountBp === undefined ? {} : { maxDiscountBp: options.maxDiscountBp }),
    ...(options.stockError ? { stockError: options.stockError } : {}),
    ...(options.shiftUnderLock ? { shiftUnderLock: options.shiftUnderLock } : {}),
    ...(options.shiftOwner ? { shiftOwner: options.shiftOwner } : {}),
  };
  const env = fakeSaleV2Backend(saleOptions);
  const { log } = env;
  const settings = { offlineSalesEnabled: options.enabled ?? true };
  const devices = new Map<string, PosDeviceRow>();
  const offline = new Map<string, OfflineSaleRow>();
  const soldAt = new Map<string, string>();
  const events: Array<{ registerId: string; saleId: string; payload: Record<string, unknown> }> = [];
  const stocked: string[] = [];
  /** O costume da empresa nas vendas de antes de hoje. */
  const usual = { recentSales: 0, averageCents: 0 };
  const clock = () => new Date(options.now ?? NOW);
  const window = { openedAt: options.openedAt ?? OPENED_AT, closedAt: options.closedAt ?? null };

  const repository: OfflineSyncRepository<unknown> = {
    settings: async () => ({ ...settings }),
    device: async (_tx, _scope, deviceId) => {
      const row = devices.get(deviceId.toLowerCase());
      return row ? { ...row } : null;
    },
    insertDevice: async (_tx, _scope, input) => {
      const row: PosDeviceRow = {
        id: randomUUID(), deviceId: input.deviceId.toLowerCase(), terminalId: input.terminalId.toLowerCase(), businessUnitId: null, active: true,
        lastHeartbeatAt: null, pendingCount: 0, oldestSoldAt: null, createdAt: NOW, createdBy: input.actorId, deactivatedAt: null, deactivatedBy: null,
      };
      devices.set(row.deviceId, row);
      log.push('insertDevice');
      return { ...row };
    },
    updateDevice: async (_tx, _scope, deviceId, patch) => {
      const row = devices.get(deviceId.toLowerCase());
      if (!row) return null;
      const next = { ...row, ...patch };
      devices.set(row.deviceId, next);
      return { ...next };
    },
    heartbeat: async (_tx, _scope, deviceId, input) => {
      const row = devices.get(deviceId.toLowerCase());
      if (!row) return null;
      const next = { ...row, lastHeartbeatAt: input.at, pendingCount: input.pendingCount, oldestSoldAt: input.oldestSoldAt };
      devices.set(row.deviceId, next);
      log.push(`heartbeat:${input.pendingCount}`);
      return { ...next };
    },
    devicesOfTerminal: async (_tx, _scope, terminal) => [...devices.values()].filter((row) => row.terminalId === terminal.toLowerCase()).map((row) => ({ ...row })),
    offlineSale: async (_tx, _scope, deviceId, clientSaleId) => {
      for (const row of offline.values()) if (row.deviceId === deviceId.toLowerCase() && row.clientSaleId === clientSaleId.toLowerCase()) return { ...row };
      return null;
    },
    offlineSaleById: async (_tx, _scope, id, lock) => {
      log.push(`offlineSale:${lock}`);
      const row = offline.get(id);
      return row ? { ...row } : null;
    },
    insertOfflineSale: async (_tx, _scope, input: NewOfflineSale) => {
      for (const row of offline.values()) {
        if (row.deviceId === input.deviceId.toLowerCase() && row.clientSaleId === input.clientSaleId.toLowerCase()) return { inserted: false, row: { ...row } };
      }
      const row: OfflineSaleRow = {
        id: randomUUID(), deviceId: input.deviceId.toLowerCase(), clientSaleId: input.clientSaleId.toLowerCase(), terminalId: input.terminalId, shiftId: input.shiftId,
        saleId: input.saleId, fingerprint: input.fingerprint, soldAt: input.soldAt, receivedAt: NOW, state: input.state, reasonCode: input.reasonCode,
        reasonMessage: input.reasonMessage, conflicts: input.conflicts, lateSync: input.lateSync, payload: input.payload, resolvedAt: null, resolvedBy: null,
        resolution: null, approval: input.approval, operatorName: 'Caixa 1', createdBy: input.actorId, shiftOwnerId: input.shiftOwnerId,
      };
      offline.set(row.id, row);
      log.push(`insertOffline:${row.state}`);
      return { inserted: true, row: { ...row } };
    },
    resolveOfflineSale: async (_tx, _scope, id, input) => {
      const row = offline.get(id);
      if (!row || row.resolvedAt !== null) return false;
      offline.set(id, { ...row, state: input.state, resolution: input.resolution, resolvedAt: NOW, resolvedBy: input.actorId });
      log.push(`resolve:${input.resolution}`);
      return true;
    },
    decideApproval: async (_tx, _scope, id, input) => {
      const row = offline.get(id);
      if (row?.approval?.state !== 'pendente') return false;
      offline.set(id, { ...row, approval: { ...row.approval, state: input.state, reason: input.reason, decidedAt: NOW, decidedBy: input.actorId } });
      return true;
    },
    holdUnusualDay: async (_tx, _scope, deviceId, since) => {
      const day = [...offline.values()].filter((row) => row.deviceId === deviceId.toLowerCase() && row.receivedAt > since);
      if (!day.some((row) => row.conflicts.some((item) => item.kind === 'fora_do_normal' && item.reasons.some((reason) => reason === 'soma_do_dia' || reason === 'muitas_vendas')))) return [];
      const held = day.filter((row) => row.saleId !== null && row.approval === null && row.payload.vendidaPeloDono !== true);
      for (const row of held) offline.set(row.id, { ...row, approval: { state: 'pendente', diffCents: 0, decidedAt: null, decidedBy: null, reason: null } });
      return held.map((row) => row.id);
    },
    listOfflineSales: async (_tx, _scope, query) => [...offline.values()]
      .filter((row) => (query.approval ? row.approval?.state === query.approval : true) && (query.unusualSince ? row.receivedAt >= query.unusualSince && row.conflicts.some((item) => item.kind === 'fora_do_normal') : true) && (query.state ? row.state === query.state : true) && (query.ownerId === null || row.shiftOwnerId === query.ownerId)
        && (!query.cursor || row.receivedAt < query.cursor.receivedAt || (row.receivedAt === query.cursor.receivedAt && row.id < query.cursor.id)))
      .sort((left, right) => (left.receivedAt === right.receivedAt ? (left.id < right.id ? 1 : -1) : left.receivedAt < right.receivedAt ? 1 : -1))
      .slice(0, query.limit),
    shiftWindow: async () => ({ ...window }),
    saleDay: async (_tx, _scope, { soldOfflineAt }) => posSaleDayOf({ soldOfflineAt, recordedAt: clock(), shiftOpenedAt: new Date(window.openedAt), shiftClosedAt: window.closedAt === null ? null : new Date(window.closedAt), timeZone: 'America/Sao_Paulo' }),
    countReceivedSince: async (_tx, _scope, deviceId, since) => [...offline.values()].filter((row) => row.deviceId === deviceId.toLowerCase() && row.receivedAt > since).length,
    habits: async (_tx, _scope, deviceId, since) => {
      const own = [...offline.values()].filter((row) => row.deviceId === deviceId.toLowerCase() && row.receivedAt > since);
      const warned = (reason: OfflineUnusualReason) => own.some((row) => row.conflicts.some((item) => item.kind === 'fora_do_normal' && item.reasons.includes(reason)));
      const cents = own.reduce((sum, row) => sum + (row.payload.payments as Array<{ amountCents: number }>).reduce((paid, payment) => paid + payment.amountCents, 0) - (row.payload.changeCents as number), 0);
      return {
        receivedToday: own.length, warnedToday: warned('muitas_vendas'), receivedTodayCents: cents, warnedTotalToday: warned('soma_do_dia'),
        ...usual,
      };
    },
    setSoldAt: async (_tx, _scope, saleId, at) => { soldAt.set(saleId, at); log.push('setSoldAt'); },
    insertLateSyncEvent: async (_tx, _scope, input) => { events.push(input); log.push('event:venda_apos_fechamento'); },
    markItemsStocked: async (_tx, _scope, saleId) => { stocked.push(saleId); log.push('markItemsStocked'); },
  };

  // Um segundo terminal ativo da mesma empresa (trocar o aparelho de terminal), sem mexer no backend de teste da D3.
  const otherTerminalId = randomUUID();
  const sales = {
    ...env.backend,
    repository: {
      ...env.backend.repository,
      terminal: async (tx: unknown, scope: Parameters<typeof env.backend.repository.terminal>[1], id: string) => (id === otherTerminalId
        ? { id: otherTerminalId, businessUnitId: null, defaultLocationId: null, active: true }
        : env.backend.repository.terminal(tx, scope, id)),
    },
  };
  const backend: OfflineSyncBackend<unknown> = {
    sales,
    repository,
    transaction: (scope, work) => env.backend.transaction(scope, work),
    savepoint: async (tx, work) => {
      log.push('savepoint');
      try {
        return await work(tx);
      } catch (error) {
        log.push('rollback-to-savepoint');
        throw error;
      }
    },
    auditTransaction: () => undefined,
  };
  const audits: string[] = [];
  const service = new OfflineSyncService(backend, { now: clock, ...(options.buyerRefusal ? { buyerRefusal: options.buyerRefusal } : {}) });
  const ctx = (extra: Partial<SaleV2ActorContext> = {}): SaleV2ActorContext => ({
    scope: { tenantId: 'tenant_1', companyId: 'company-1', businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found',
    audit: async (event) => { audits.push(event.action); }, ...extra,
  });
  const deviceId = randomUUID();
  const register = async () => service.registerDevice(ctx(), { deviceId, terminalId });
  const sale = (extra: Partial<OfflineSaleInput> = {}): OfflineSaleInput => ({
    deviceId, clientSaleId: randomUUID(), terminalId, shiftId,
    items: [{ productId: PRODUTO, qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0, name: 'Caneta SINTETICO' }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: 6000 }], changeCents: 1000, offline: { soldAt: '2026-12-14T12:30:00.000Z' }, ...extra,
  });
  return { ...env, settings, devices, offline, soldAt, events, stocked, window, saleOptions, usual, backend, service, ctx, deviceId, register, sale, audits, otherTerminalId };
}
