import { sql } from 'drizzle-orm';

import type { FastifyBaseLogger } from 'fastify';
import type { DatabaseService } from '../../database/index.js';

/** Em que ponto está um banco restaurado de uma cópia (docs/disaster-recovery-runbook.md). Só `reaplicar` leva a `liberado`. */
export type RecoveryState = 'restaurado' | 'conferindo' | 'liberado';

/** null: não deu para consultar. Quem usa isto só avisa: um banco em uso nunca é fechado por causa do estado. */
export async function databaseRecovery(database: Pick<DatabaseService, 'getClient'>): Promise<RecoveryState | null> {
  try {
    const { rows } = await database.getClient().execute<{ state?: RecoveryState }>(sql`SELECT dz23_private.privacy_recovery_state() AS state`);
    return rows[0]?.state ?? null;
  } catch {
    return null;
  }
}

/** Repete no registro da API, a cada 10 minutos, enquanto o banco não estiver liberado. */
export async function warnUntilReleased(logger: Pick<FastifyBaseLogger, 'error'>, database: Pick<DatabaseService, 'getClient'>): Promise<void> {
  const state = await databaseRecovery(database);
  if (state !== 'liberado') logger.error({ event: 'database_recovery_open', state }, 'banco restaurado e não liberado, ou estado não consultado: siga docs/disaster-recovery-runbook.md');
  setTimeout(() => { void warnUntilReleased(logger, database); }, 600_000).unref();
}
