import { PostgresOfflineSyncRepository } from './offline-sync.repository.js';
import { GUARD_STALE_MS } from './offline-sync.types.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { ShiftCloseGuard } from '../shifts/shift.service.js';
import type { ShiftGuardReport, ShiftRow, ShiftScope } from '../shifts/shift.types.js';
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

export function createShiftCloseGuard<Tx>(reader: GuardReader<Tx>, now: () => Date = () => new Date()): ShiftCloseGuard<Tx> {
  return {
    check: async (tx: Tx, scope: ShiftScope, shift: ShiftRow): Promise<ShiftGuardReport> => {
      const { offlineSalesEnabled } = await reader.settings(tx, scope);
      if (!offlineSalesEnabled || !shift.terminalId) return { allowed: true, devices: [] };
      const devices = await reader.devicesOfTerminal(tx, scope, shift.terminalId);
      return decideShiftGuard({ offlineSalesEnabled, devices, now: now() });
    },
  };
}

/** A guarda do Postgres (ligada em `postgresShiftBackend`): lê na transação do fechamento. */
export const postgresShiftCloseGuard: ShiftCloseGuard<DatabaseTransaction> = createShiftCloseGuard<DatabaseTransaction>(new PostgresOfflineSyncRepository());
