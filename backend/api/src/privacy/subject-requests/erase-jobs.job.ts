/**
 * SEG-13: rotina `apagamento-titular` do worker de operações, a cada 5 min. Pega os apagamentos que ficaram incompletos (memória da
 * Sofia ou arquivo que não confirmou) e já venceram a espera, tenta de novo e conclui o pedido do titular quando não falta mais nada.
 * Sobrou falha → a saúde das rotinas degrada; o detalhe técnico fica só no registro do servidor.
 */
import { sql } from 'drizzle-orm';

import { createQdrantMemoryService } from '../../ai/memory/index.js';
import { AssetService, DrizzleAssetRepository } from '../../assets/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { BillingRepositoryFactory, BillingService, InMemoryBillingRepository, createBillingPlansFromEnv, planStorageQuota } from '../../billing/index.js';
import { conversationErasePorts } from '../../composition/sofia/sofia-forget.executor.js';
import { ConfigService } from '../../config/config.service.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { workerAuditRequest } from '../../scheduler/operations-worker.runtime.js';
import { StorageService } from '../../storage/index.js';
import { PRIVACY_ERASE_SYSTEM_ACTOR, PrivacyEraseJobs } from './erase-jobs.js';

import type { DatabaseService } from '../../database/index.js';
import type { EraseJobsOptions } from './erase-jobs.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';

export const PRIVACY_ERASE_JOB = 'apagamento-titular';
export const PRIVACY_ERASE_EVERY_MS = 5 * 60_000;

/** Os arquivos com a cota do plano, montados com o ambiente do processo. */
export function privacyEraseAssets(database: DatabaseService, config: ConfigService): AssetService {
  const assets = new AssetService(new DrizzleAssetRepository(database), new StorageService(config));
  assets.storageQuota = planStorageQuota(new BillingService(new BillingRepositoryFactory(config, database, {
    fallbackRepository: new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) }),
  })).limits);
  return assets;
}

/** A trilha do que roda sem uma pessoa na sessão. */
export function defaultPrivacyEraseAudit(database: DatabaseService, config: ConfigService, actorId: string): NonNullable<EraseJobsOptions['audit']> {
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const systemRequest = workerAuditRequest(`worker:${PRIVACY_ERASE_JOB}`);
  return (event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, actorKind: 'system', actorId }, tx);
}

export function defaultPrivacyEraseJobs(ctx: Pick<FinanceJobContext, 'database' | 'scope'> & { logger: Pick<FinanceJobContext['logger'], 'error'> }, config: ConfigService = ConfigService.fromEnv()): PrivacyEraseJobs {
  return new PrivacyEraseJobs(ctx.database, conversationErasePorts({ aiMemory: createQdrantMemoryService(config), assets: privacyEraseAssets(ctx.database, config) }), {
    audit: defaultPrivacyEraseAudit(ctx.database, config, PRIVACY_ERASE_SYSTEM_ACTOR),
    onError: (failure) => ctx.logger.error({ ...failure, job: PRIVACY_ERASE_JOB, companyId: ctx.scope.companyId }, 'privacy_erase_unavailable'),
  });
}

export function createPrivacyEraseJob(build: (ctx: FinanceJobContext) => Pick<PrivacyEraseJobs, 'runDue'>): FinanceJob {
  return {
    name: PRIVACY_ERASE_JOB,
    everyMs: PRIVACY_ERASE_EVERY_MS,
    async run(ctx) {
      const { done, failed } = await build(ctx).runDue({ tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId }, { now: ctx.now, checkpoint: () => ctx.checkpoint() });
      if (failed > 0) throw new FinanceJobDegradedError('PRIVACY_ERASE_PENDING', `${failed} apagamento(s) de dados de titular ainda incompleto(s): falta a memória da Sofia ou um arquivo. A rotina tenta de novo sozinha.`);
      return { processed: done, failed: 0 };
    },
  };
}

const eraseJob = createPrivacyEraseJob((ctx) => defaultPrivacyEraseJobs(ctx));
export const privacyEraseOperationsJob: FinanceJob = {
  ...eraseJob,
  async run(ctx) {
    // Vencido o prazo para desfazer uma troca de número, o endereço de antes não tem mais uso.
    const scope = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId };
    await ctx.database.withTenantScope(scope, (tx) => tx.execute(sql`UPDATE public.inbox_number_changes SET restore = NULL
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND undone_at IS NULL AND restore IS NOT NULL AND undo_until < ${ctx.now}`));
    return eraseJob.run(ctx);
  },
};
