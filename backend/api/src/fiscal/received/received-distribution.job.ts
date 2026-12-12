/**
 * F4-F1: rotina `captura-recebidas` do worker fiscal (`worker:fiscal`).
 *
 * A cada 15 minutos, por empresa (lease e marca de frequência do runtime da F3): para cada estabelecimento ativo cuja
 * próxima consulta já é permitida (o cursor guarda; 1 hora depois de a fonte dizer "não há mais documento", NT 2015.002
 * v1.03 §3.5), captura as notas recebidas pelo cursor e guarda o XML completo que já estiver disponível. Só consulta e
 * grava: nunca manifesta (PEND-34 — ciência automática desligada), nunca emite nem cancela (regra 6). Nada de XML, nome
 * ou valor em log.
 *
 * Junção (coordenador): a linha desta rotina em `scheduler/fiscal-jobs.ts` e, em `scheduler/fiscal.main.ts`, a fonte
 * das recebidas por `useReceivedDistributionSource` (roteador da D5 + cliente `/v2/recebidos`).
 */
import { FiscalAccountingRecorder } from '../../accounting-events/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { StorageService } from '../../storage/index.js';
import { FiscalArchiveService, postgresFiscalArchiveBackend } from '../archive/index.js';
import { PostgresTaxCalculationRepository } from '../tax-engine/calculation.repository.js';
import { FiscalReceivedService } from './capture.service.js';
import { postgresFiscalReceivedBackend } from './received.repository.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { ReceivedSystemAudit } from './capture.service.js';
import type { ReceivedSource } from './received.types.js';

export const RECEIVED_DISTRIBUTION_JOB = 'captura-recebidas';
export const RECEIVED_DISTRIBUTION_EVERY_MS = 15 * 60_000;

export interface ReceivedDistributionRuntime {
  service: Pick<FiscalReceivedService<unknown>, 'captureDue'>;
  audit: ReceivedSystemAudit;
}

export function createReceivedDistributionJob(runtime: (ctx: FinanceJobContext) => Promise<ReceivedDistributionRuntime | null>): FinanceJob {
  return {
    name: RECEIVED_DISTRIBUTION_JOB,
    everyMs: RECEIVED_DISTRIBUTION_EVERY_MS,
    async run(ctx) {
      const built = await runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      return built.service.captureDue(ctx.scope, { audit: built.audit });
    },
  };
}

type SourceFactory = (ctx: FinanceJobContext) => ReceivedSource | null;
const sourceFactory: { current: SourceFactory } = { current: () => null };

/** Liga a fonte das recebidas (roteador da D5 + cliente `/v2/recebidos`) a esta rotina (`fiscal.main.ts`, antes da 1ª rodada). */
export function useReceivedDistributionSource(factory: SourceFactory): void {
  sourceFactory.current = factory;
}

/** Monta a rotina com o ambiente do processo (dz23_app, RLS da empresa da rodada; armazenamento S3/MinIO da F0). */
export async function defaultReceivedDistributionRuntime(ctx: FinanceJobContext): Promise<ReceivedDistributionRuntime | null> {
  const source = sourceFactory.current(ctx);
  if (!source) return null;
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const systemRequest = { id: `worker:${RECEIVED_DISTRIBUTION_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const audit: ReceivedSystemAudit = (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, {
    ...event, scope, actorKind: 'system', actorId: 'sistema:captura-recebidas',
  }, tx as DatabaseTransaction | undefined);
  const clock = { now: () => new Date(ctx.now.getTime()) };
  const logger = {
    error: (payload: Record<string, unknown>, message: string) => ctx.logger.error(payload, message),
    warn: (payload: Record<string, unknown>, message: string) => ctx.logger.warn(payload, message),
  };
  const backend = postgresFiscalReceivedBackend(ctx.database);
  const archive = new FiscalArchiveService({
    backend: postgresFiscalArchiveBackend(ctx.database), storage: new StorageService(config), clock, logger, received: backend.archivePort,
  });
  // F4-H3: a recebida com o XML completo guardado grava o AccountingEvent na mesma transação.
  const accounting = new FiscalAccountingRecorder({ calculations: new PostgresTaxCalculationRepository() });
  const service = new FiscalReceivedService({ backend, source, archive, clock, logger, accounting });
  return { service: service as unknown as FiscalReceivedService<unknown>, audit };
}

export const receivedDistributionFiscalJob: FinanceJob = createReceivedDistributionJob(defaultReceivedDistributionRuntime);
