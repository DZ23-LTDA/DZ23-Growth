/**
 * F3-D3: rotina `open-finance-sync` do worker do financeiro (`worker:financeiro`).
 *
 * Roda a cada 5 minutos por empresa (marca de frequência do runtime), mas só sincroniza a CONEXÃO que
 * está vencida (última atualização há 6 horas ou mais), que nunca sincronizou ou que o aviso do
 * provedor pediu (`sync_requested_at`). Também guarda o aviso de consentimento perto de vencer (7 dias).
 * Conexão expirada ou revogada não é tentada (a tela pede "Reconecte o banco").
 *
 * Dados pelo papel dz23_app (DATABASE_URL, RLS da empresa da rodada): nenhum privilégio novo para
 * dz23_scheduler. Auditoria como sistema (`sistema:open-finance`) na transação de cada mudança.
 * Sem provedor configurado (OPEN_FINANCE_PROVIDER=none ou sem credencial): não faz nada.
 *
 * Junção (`scheduler/finance-jobs.ts`):
 *   import { openFinanceSyncFinanceJob } from '../banking/connections/open-finance-sync.job.js';
 *   export const FINANCE_JOBS: readonly FinanceJob[] = [openFinanceSyncFinanceJob];
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { BankingProviderError, createBankingProvider } from '../open-finance/index.js';
import { DrizzleStatementsRepository, StatementImportService } from '../statements/index.js';
import { connectStateKey } from './connect-state.js';
import { DrizzleBankConnectionsRepository } from './connections.repository.js';
import { BankConnectionsService, OPEN_FINANCE_SYSTEM_ACTOR } from './connections.service.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { OpenFinanceEnv } from '../open-finance/index.js';
import type { BankConnectionsActor } from './connections.service.js';

export const OPEN_FINANCE_SYNC_JOB = 'open-finance-sync';
export const OPEN_FINANCE_SYNC_EVERY_MS = 5 * 60 * 1000;

export type OpenFinanceSyncRuntime<Tx = DatabaseTransaction> = { service: Pick<BankConnectionsService<Tx>, 'runDue'>; actor: BankConnectionsActor<Tx> } | null;

/** Monta o serviço com o ambiente do processo; `null` quando o Open Finance não está configurado. */
export function defaultOpenFinanceSyncRuntime(ctx: FinanceJobContext): OpenFinanceSyncRuntime {
  const config = ConfigService.fromEnv();
  const env: OpenFinanceEnv = {};
  for (const key of ['NODE_ENV', 'OPEN_FINANCE_PROVIDER', 'OPEN_FINANCE_API_BASE_URL', 'OPEN_FINANCE_CLIENT_ID', 'OPEN_FINANCE_CLIENT_SECRET', 'OPEN_FINANCE_WEBHOOK_SECRET', 'OPEN_FINANCE_REDIRECT_URL'] as const) {
    const value = (config.env as unknown as Record<string, unknown>)[key];
    if (typeof value === 'string') env[key] = value;
  }
  const provider = createBankingProvider(env);
  if (!provider) return null;
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  // A trilha pede uma requisição: o worker usa uma sintética, sem sessão (actorKind: system).
  const systemRequest = { id: `worker:${OPEN_FINANCE_SYNC_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const service = new BankConnectionsService<DatabaseTransaction>({
    repository: new DrizzleBankConnectionsRepository(ctx.database),
    statements: new StatementImportService(new DrizzleStatementsRepository(ctx.database)),
    provider: () => provider,
    stateKey: connectStateKey(config.env.JWT_SECRET),
    redirectUrl: null,
    now: () => ctx.now,
  });
  const actor: BankConnectionsActor<DatabaseTransaction> = {
    actorId: OPEN_FINANCE_SYSTEM_ACTOR,
    audit: (event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, actorKind: 'system', actorId: OPEN_FINANCE_SYSTEM_ACTOR }, tx),
  };
  return { service, actor };
}

export function createOpenFinanceSyncJob<Tx = DatabaseTransaction>(build: (ctx: FinanceJobContext) => OpenFinanceSyncRuntime<Tx>): FinanceJob {
  return {
    name: OPEN_FINANCE_SYNC_JOB,
    everyMs: OPEN_FINANCE_SYNC_EVERY_MS,
    async run(ctx) {
      let runtime: OpenFinanceSyncRuntime<Tx>;
      try {
        runtime = build(ctx);
      } catch (error) {
        // Configuração perigosa (simulador em produção, Polp sem https): falha a rotina com o código.
        throw Object.assign(new Error('OPEN_FINANCE_SYNC_CONFIG_INVALID'), { code: error instanceof BankingProviderError ? error.code : 'OPEN_FINANCE_SYNC_CONFIG_INVALID' });
      }
      if (!runtime) return { processed: 0, failed: 0 };
      return runtime.service.runDue(ctx.scope, runtime.actor, ctx.checkpoint);
    },
  };
}

export const openFinanceSyncFinanceJob: FinanceJob = createOpenFinanceSyncJob(defaultOpenFinanceSyncRuntime);
