/**
 * F4-G2: rotinas do worker fiscal (`worker:fiscal`).
 *
 *   `envio-fiscal`            a cada 5 min, por empresa: manda ao cliente e ao contador, SÓ de estabelecimento cujo dono ligou o envio
 *                             automático (padrão desligado), as notas em produção autorizadas depois de ligar (uma vez cada).
 *   `exportacao-fiscal-lote`  a cada 2 min, por empresa: gera as exportações por competência pendentes (ZIP + manifesto.csv).
 *
 * Junção (coordenador): as duas linhas em `scheduler/fiscal-jobs.ts`
 *   import { fiscalBatchExportJob, fiscalDeliveryJob } from '../fiscal/delivery/delivery.job.js';
 *   export const FISCAL_JOBS = [..., fiscalDeliveryJob, fiscalBatchExportJob];
 * Nada de e-mail, XML ou chave em log.
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { readDunningChannelsEnv } from '../../dunning/channels/channel.port.js';
import { createDunningChannelResolver } from '../../dunning/dunning.job.js';
import {
  DrizzleIntegrationAuditRecorder,
  DrizzleIntegrationConnectionRepository,
  EmailIntegrationConsumer,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
} from '../../integration-connections/index.js';
import { StorageService } from '../../storage/index.js';
import { userDisplayNameResolver } from '../../routes/audit-trail/audit-trail.handlers.js';
import { DrizzleUserPersistenceClient } from '../../users/repositories/user.database-client.js';
import { DrizzleUserRepository } from '../../users/repositories/user.persistence.js';
import { FiscalBatchExportService } from './batch-export.service.js';
import { postgresMarkedSales } from './marked-sales.js';
import { postgresFiscalDeliveryBackend } from './delivery.repository.js';
import { FiscalDeliveryService } from './delivery.service.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { FiscalDeliveryStorage, FiscalDeliverySystemAudit } from './delivery.types.js';

export const FISCAL_DELIVERY_JOB = 'envio-fiscal';
export const FISCAL_DELIVERY_EVERY_MS = 5 * 60_000;
export const FISCAL_EXPORT_JOB = 'exportacao-fiscal-lote';
export const FISCAL_EXPORT_EVERY_MS = 2 * 60_000;

export interface FiscalDeliveryJobRuntime {
  delivery: Pick<FiscalDeliveryService<unknown>, 'autoSend'>;
  audit: FiscalDeliverySystemAudit;
}
export interface FiscalExportJobRuntime {
  exporter: Pick<FiscalBatchExportService<unknown>, 'runPending'>;
  audit: FiscalDeliverySystemAudit;
}

export function createFiscalDeliveryJob(runtime: (ctx: FinanceJobContext) => FiscalDeliveryJobRuntime | null): FinanceJob {
  return {
    name: FISCAL_DELIVERY_JOB,
    everyMs: FISCAL_DELIVERY_EVERY_MS,
    async run(ctx) {
      const built = runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      const report = await built.delivery.autoSend(ctx.scope, { audit: built.audit });
      return { processed: report.processed, failed: report.failed };
    },
  };
}

export function createFiscalBatchExportJob(runtime: (ctx: FinanceJobContext) => FiscalExportJobRuntime | null): FinanceJob {
  return {
    name: FISCAL_EXPORT_JOB,
    everyMs: FISCAL_EXPORT_EVERY_MS,
    async run(ctx) {
      const built = runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      const report = await built.exporter.runPending(ctx.scope, { audit: built.audit });
      return { processed: report.processed, failed: report.failed };
    },
  };
}

function systemAudit(ctx: FinanceJobContext, job: string, actorId: string): { audit: FiscalDeliverySystemAudit } {
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const systemRequest = { id: `worker:${job}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  return {
    audit: (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, scope, actorKind: 'system', actorId }, tx as DatabaseTransaction | undefined),
  };
}

const logger = (ctx: FinanceJobContext) => ({
  error: (payload: Record<string, unknown>, message: string) => ctx.logger.error(payload, message),
  warn: (payload: Record<string, unknown>, message: string) => ctx.logger.warn(payload, message),
});

/** Monta o envio com o ambiente do processo (dz23_app, RLS da empresa da rodada; e-mail pela conexão da empresa, como a régua). */
export function defaultFiscalDeliveryRuntime(ctx: FinanceJobContext): FiscalDeliveryJobRuntime {
  const config = ConfigService.fromEnv();
  const connections = new IntegrationConnectionService({
    repository: new DrizzleIntegrationConnectionRepository(ctx.database),
    audit: new DrizzleIntegrationAuditRecorder(ctx.database),
    crypto: new IntegrationCredentialCrypto({ secret: config.get('JWT_SECRET'), keyId: 'integration-v1' }),
    providers: new IntegrationProviderRegistry(),
  });
  const storage = new StorageService(config) as unknown as FiscalDeliveryStorage;
  const delivery = new FiscalDeliveryService({
    backend: postgresFiscalDeliveryBackend(ctx.database),
    channels: createDunningChannelResolver({ env: readDunningChannelsEnv(config.env as unknown as Readonly<Record<string, string | undefined>>), connections, emailConsumer: new EmailIntegrationConsumer({ connections }) }),
    storage, linkSecret: config.get('JWT_SECRET'), publicBaseUrl: config.get('API_PUBLIC_URL'), clock: { now: () => new Date(ctx.now.getTime()) }, logger: logger(ctx),
  });
  return { delivery: delivery as unknown as FiscalDeliveryService<unknown>, ...systemAudit(ctx, FISCAL_DELIVERY_JOB, 'sistema:envio-fiscal') };
}

export function defaultFiscalExportRuntime(ctx: FinanceJobContext): FiscalExportJobRuntime {
  const config = ConfigService.fromEnv();
  const users = new DrizzleUserRepository(new DrizzleUserPersistenceClient(ctx.database));
  const exporter = new FiscalBatchExportService({
    backend: postgresFiscalDeliveryBackend(ctx.database), storage: new StorageService(config) as unknown as FiscalDeliveryStorage,
    clock: { now: () => new Date(ctx.now.getTime()) }, logger: logger(ctx), markedSales: postgresMarkedSales(ctx.database, userDisplayNameResolver({ getUserById: (userId) => users.getUserById({ userId }) })),
  });
  return { exporter: exporter as unknown as FiscalBatchExportService<unknown>, ...systemAudit(ctx, FISCAL_EXPORT_JOB, 'sistema:exportacao-fiscal') };
}

export const fiscalDeliveryJob: FinanceJob = createFiscalDeliveryJob(defaultFiscalDeliveryRuntime);
export const fiscalBatchExportJob: FinanceJob = createFiscalBatchExportJob(defaultFiscalExportRuntime);
