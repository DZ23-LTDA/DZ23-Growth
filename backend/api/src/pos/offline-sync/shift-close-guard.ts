import { PostgresTefRepository } from '../tef/tef.repository.js';
import { PostgresOfflineSyncRepository } from './offline-sync.repository.js';
import { GUARD_STALE_MS } from './offline-sync.types.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { ShiftCloseGuard } from '../shifts/shift.service.js';
import type { OpenCardCharges, ShiftGuardReport, ShiftRow, ShiftScope } from '../shifts/shift.types.js';
import type { ShiftCardSummary } from '../tef/tef.types.js';
import type { OfflineSyncRepository, PosDeviceRow } from './offline-sync.types.js';

/**
 * F5-D6 (ADR-0008 §2.9): a guarda REAL do fechamento do turno, ligada pela porta `ShiftCloseGuard` que a D2 entregou.
 *
 * Com a venda offline ligada na empresa, o turno NÃO fecha (409 POS_SHIFT_HAS_PENDING_SYNC) se algum aparelho ATIVO ligado ao
 * terminal do turno tiver (a) `pending_count > 0` no último heartbeat, ou (b) último heartbeat há MAIS de 5 minutos (ou nunca
 * mandou) — aparelho sem notícia conta como "talvez com venda pendente". Offline desligado → libera (não há fila). A lista do
 * relatório vem em ordem de `deviceId` (o `previewHash` de forçar fechamento inclui `pending_count` e `last_heartbeat_at`).
 *
 * Roda na transação do fechamento (depois da trava do turno, T6): só leitura de `pos_settings` e `pos_devices`.
 */
export function decideShiftGuard(input: { offlineSalesEnabled: boolean; devices: readonly PosDeviceRow[]; now: Date }): ShiftGuardReport {
  if (!input.offlineSalesEnabled) return { allowed: true, devices: [] };
  const limit = input.now.getTime() - GUARD_STALE_MS;
  const blocking = input.devices
    .filter((device) => device.active)
    .filter((device) => device.pendingCount > 0 || device.lastHeartbeatAt === null || Date.parse(device.lastHeartbeatAt) < limit)
    .map((device) => ({ deviceId: device.deviceId, pendingCount: device.pendingCount, lastHeartbeatAt: device.lastHeartbeatAt, oldestSoldAt: device.oldestSoldAt }))
    .sort((left, right) => (left.deviceId < right.deviceId ? -1 : left.deviceId > right.deviceId ? 1 : 0));
  return { allowed: blocking.length === 0, devices: blocking };
}

type GuardReader<Tx> = Pick<OfflineSyncRepository<Tx>, 'settings' | 'devicesOfTerminal'>;

/** FIX-O10B (1B-B-02): o resumo das cobranças de cartão do turno (o mesmo da tela de TEF), lido na transação do fechamento. */
export interface CardChargeReader<Tx> {
  shiftSummary(tx: Tx, scope: { tenantId: string; companyId: string }, shiftId: string): Promise<ShiftCardSummary>;
  /** JUNCAO-O11 (triagem O10, T8 a): os ids das cobranças que seguram o fechamento (as mesmas que o resumo conta em aberto). */
  openChargeIds(tx: Tx, scope: { tenantId: string; companyId: string }, shiftId: string): Promise<string[]>;
}

/** Aprovada sem venda, pendente ou incerta seguram o fechamento; `desfazendo` (cancelamento em curso) não. */
export function openCardCharges(summary: ShiftCardSummary, ids: readonly string[] = []): OpenCardCharges | null {
  const open = { approvedWithoutSale: summary.approvedWithoutSale, pendente: summary.open.pendente, incerta: summary.open.incerta, ids: [...ids].sort() };
  return open.approvedWithoutSale + open.pendente + open.incerta > 0 ? open : null;
}

export function createShiftCloseGuard<Tx>(reader: GuardReader<Tx>, now: () => Date = () => new Date(), cards?: CardChargeReader<Tx>): ShiftCloseGuard<Tx> {
  return {
    check: async (tx: Tx, scope: ShiftScope, shift: ShiftRow): Promise<ShiftGuardReport> => {
      const { offlineSalesEnabled } = await reader.settings(tx, scope);
      const offline = !offlineSalesEnabled || !shift.terminalId
        ? { allowed: true, devices: [] }
        : decideShiftGuard({ offlineSalesEnabled, devices: await reader.devicesOfTerminal(tx, scope, shift.terminalId), now: now() });
      const cardScope = { tenantId: scope.tenantId, companyId: scope.companyId };
      const open = cards ? openCardCharges(await cards.shiftSummary(tx, cardScope, shift.id), await cards.openChargeIds(tx, cardScope, shift.id)) : null;
      return open ? { allowed: false, devices: offline.devices, cards: open } : offline;
    },
  };
}

/** A guarda do Postgres (ligada em `postgresShiftBackend`): lê na transação do fechamento (aparelhos offline e cobranças de cartão). */
export const postgresShiftCloseGuard: ShiftCloseGuard<DatabaseTransaction> = createShiftCloseGuard<DatabaseTransaction>(new PostgresOfflineSyncRepository(), undefined,
  new PostgresTefRepository());
