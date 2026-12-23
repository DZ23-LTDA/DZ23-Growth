/**
 * F7-B3 (R-F7-24): rotina `limpeza-oauth` do worker de operações, uma vez por dia por empresa. Apaga o código vencido há mais de
 * 1 dia e o token vencido ou revogado há mais de 90 dias. Aplicativo, autorização e trilha ficam.
 *
 * Os prazos estão na função do banco (`dz23_private.oauth_purge_expired`), que é a única que apaga: a aplicação não tem DELETE e
 * não consegue pedir um prazo menor.
 */
import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../database/index.js';
import type { OperationsJob } from '../scheduler/operations-worker.runtime.js';
import type { OAuthScope } from './types.js';

export interface OAuthPurgeCounts {
  codes: number;
  tokens: number;
}

const BATCH = 1000;
/** Teto por rodada; o que sobrar sai no dia seguinte. */
const MAX_BATCHES = 50;

export async function purgeExpiredOAuth(database: Pick<DatabaseService, 'withTenantScope'>, scope: OAuthScope, limit: number): Promise<OAuthPurgeCounts> {
  return database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, async (tx) => {
    const { rows } = await tx.execute(sql`SELECT codes, tokens FROM dz23_private.oauth_purge_expired(${scope.tenantId}, ${scope.companyId}, ${limit}::integer)`);
    const row = rows[0] as { codes?: unknown; tokens?: unknown } | undefined;
    return { codes: Number(row?.codes ?? 0), tokens: Number(row?.tokens ?? 0) };
  });
}

export function createOAuthCleanupJob(purge: typeof purgeExpiredOAuth = purgeExpiredOAuth): OperationsJob {
  return {
    name: 'limpeza-oauth',
    everyMs: 24 * 60 * 60_000,
    oncePerBusinessDay: true,
    notBeforeHour: 3,
    async run({ database, scope, checkpoint }) {
      let processed = 0;
      for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
        await checkpoint();
        const { codes, tokens } = await purge(database, scope, BATCH);
        processed += codes + tokens;
        if (codes < BATCH && tokens < BATCH) break;
      }
      return { processed, failed: 0 };
    },
  };
}

export const oauthCleanupOperationsJob: OperationsJob = createOAuthCleanupJob();
