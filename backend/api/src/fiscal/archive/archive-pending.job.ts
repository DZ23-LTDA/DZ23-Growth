/**
 * F4-G1: rotina `arquivo-fiscal-pendente` do worker fiscal (`worker:fiscal`).
 *
 * A cada 5 minutos, por empresa (lease e marca de frequência do runtime da F3): nota autorizada/cancelada sem o XML
 * guardado, e evento de cancelamento registrado sem o XML do evento, → baixa do provedor que EMITIU (roteador da D5) e
 * guarda pelo `FiscalArchiveService` (conferência, sha256, só-inserção). Tenta de novo a cada rodada até conseguir; depois
 * de 24 h sem o arquivo, alerta no log (`fiscal.archive.missing_after_24h`, só o id da nota). Nunca emite, cancela nem
 * manifesta (regra 6); nada de XML em log.
 *
 * Junção (coordenador): a linha desta rotina em `scheduler/fiscal-jobs.ts` e, em `scheduler/fiscal.main.ts`, o roteador
 * da D5 por `useFiscalArchiveProviders` (o mesmo que já vai para `useFiscalRecheckProviders`).
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { StorageService } from '../../storage/index.js';
import { postgresFiscalArchiveBackend } from './archive.repository.js';
import { FiscalArchiveService } from './archive.service.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { FiscalProviderResolver } from '../issuance/fiscal-document.types.js';
import type { FiscalArchiveSystemAudit } from './archive.service.js';

export const FISCAL_ARCHIVE_PENDING_JOB = 'arquivo-fiscal-pendente';
export const FISCAL_ARCHIVE_PENDING_EVERY_MS = 5 * 60_000;

export interface FiscalArchivePendingRuntime {
  service: Pick<FiscalArchiveService<unknown>, 'archivePending'>;
  audit: FiscalArchiveSystemAudit;
}

export function createFiscalArchivePendingJob(runtime: (ctx: FinanceJobContext) => Promise<FiscalArchivePendingRuntime | null>): FinanceJob {
  return {
    name: FISCAL_ARCHIVE_PENDING_JOB,
    everyMs: FISCAL_ARCHIVE_PENDING_EVERY_MS,
    async run(ctx) {
      const built = await runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      const report = await built.service.archivePending(ctx.scope, { audit: built.audit });
      return { processed: report.processed, failed: report.failed };
    },
  };
}

type ProvidersFactory = (ctx: FinanceJobContext) => FiscalProviderResolver | null;
const providerFactory: { current: ProvidersFactory } = { current: () => null };

/** Liga o roteador de provedores (D5) a esta rotina (`fiscal.main.ts` chama antes da primeira rodada). */
export function useFiscalArchiveProviders(factory: ProvidersFactory): void {
  providerFactory.current = factory;
}

/** Monta a rotina com o ambiente do processo (dz23_app, RLS da empresa da rodada; armazenamento S3/MinIO da F0). */
export async function defaultFiscalArchivePendingRuntime(ctx: FinanceJobContext): Promise<FiscalArchivePendingRuntime | null> {
  const providers = providerFactory.current(ctx);
  if (!providers) return null;
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const systemRequest = { id: `worker:${FISCAL_ARCHIVE_PENDING_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const audit: FiscalArchiveSystemAudit = (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, {
    ...event, scope, actorKind: 'system', actorId: 'sistema:arquivo-fiscal',
  }, tx as DatabaseTransaction | undefined);
  const service = new FiscalArchiveService({
    backend: postgresFiscalArchiveBackend(ctx.database),
    storage: new StorageService(config),
    providers,
    clock: { now: () => new Date(ctx.now.getTime()) },
    logger: {
      error: (payload, message) => ctx.logger.error(payload, message),
      warn: (payload, message) => ctx.logger.warn(payload, message),
    },
  });
  return { service: service as unknown as FiscalArchiveService<unknown>, audit };
}

export const fiscalArchivePendingJob: FinanceJob = createFiscalArchivePendingJob(defaultFiscalArchivePendingRuntime);
