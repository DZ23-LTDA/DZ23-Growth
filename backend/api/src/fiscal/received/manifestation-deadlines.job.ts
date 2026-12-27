/**
 * F4-F2: rotina `prazos-manifestacao` do worker fiscal (`worker:fiscal`).
 *
 * A cada hora, por empresa (lease e marca de frequência do runtime da F3):
 *   1. ciência automática — SÓ nos estabelecimentos em que a dona ligou (PEND-34; padrão desligada) e SÓ ciência: nenhuma
 *      rotina confirma, desconhece ou recusa nota (regra 6; o banco também recusa conclusiva por "sistema");
 *   2. alerta do sino "NF-e pendente de manifestação" a 7, 3 e 1 dia do prazo, uma vez cada (prazo da regra com fonte,
 *      dia civil no fuso do estabelecimento);
 *   3. XML do evento de manifestação que ficou para trás → arquivo fiscal (G1).
 * Nada de XML, justificativa ou valor em log (só ids, códigos e contagens).
 *
 * Junção (coordenador): a linha desta rotina em `scheduler/fiscal-jobs.ts` e, em `scheduler/fiscal.main.ts`, o emissor
 * da manifestação por `useManifestationSender` (roteador da D5).
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { StorageService } from '../../storage/index.js';
import { postgresFiscalEventQueue } from '../events/event-sends.js';
import { MANIFESTATION_SYSTEM_ACTOR, FiscalManifestationService } from './manifestation.service.js';
import { postgresFiscalManifestationBackend } from './manifestation.repository.js';
import { notConnectedManifestSender } from './manifestation-sender.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { ManifestationSystemAudit } from './manifestation.service.js';
import type { ReceivedManifestSender } from './manifestation.types.js';

export const MANIFESTATION_DEADLINES_JOB = 'prazos-manifestacao';
export const MANIFESTATION_DEADLINES_EVERY_MS = 60 * 60_000;

export interface ManifestationDeadlinesRuntime {
  service: Pick<FiscalManifestationService<unknown>, 'runDeadlines'>;
  audit: ManifestationSystemAudit;
}

export function createManifestationDeadlinesJob(runtime: (ctx: FinanceJobContext) => Promise<ManifestationDeadlinesRuntime | null>): FinanceJob {
  return {
    name: MANIFESTATION_DEADLINES_JOB,
    everyMs: MANIFESTATION_DEADLINES_EVERY_MS,
    async run(ctx) {
      const built = await runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      return built.service.runDeadlines(ctx.scope, { audit: built.audit });
    },
  };
}

type SenderFactory = (ctx: FinanceJobContext) => ReceivedManifestSender | null;
const senderFactory: { current: SenderFactory } = { current: () => null };

/** Liga o emissor da manifestação (roteador da D5) a esta rotina (`fiscal.main.ts`, antes da 1ª rodada). */
export function useManifestationSender(factory: SenderFactory): void {
  senderFactory.current = factory;
}

/** Monta a rotina com o ambiente do processo (dz23_app, RLS da empresa da rodada; armazenamento S3/MinIO da F0). */
export async function defaultManifestationDeadlinesRuntime(ctx: FinanceJobContext): Promise<ManifestationDeadlinesRuntime> {
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const systemRequest = { id: `worker:${MANIFESTATION_DEADLINES_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const audit: ManifestationSystemAudit = (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, {
    ...event, scope, actorKind: 'system', actorId: MANIFESTATION_SYSTEM_ACTOR,
  }, tx as DatabaseTransaction | undefined);
  const logger = {
    error: (payload: Record<string, unknown>, message: string) => ctx.logger.error(payload, message),
    warn: (payload: Record<string, unknown>, message: string) => ctx.logger.warn(payload, message),
  };
  const service = new FiscalManifestationService({
    backend: postgresFiscalManifestationBackend(ctx.database),
    sender: senderFactory.current(ctx) ?? notConnectedManifestSender,
    queue: postgresFiscalEventQueue(config.get('JWT_SECRET')),
    clock: { now: () => new Date(ctx.now.getTime()) },
    storage: new StorageService(config),
    logger,
  });
  return { service: service as unknown as FiscalManifestationService<unknown>, audit };
}

export const manifestationDeadlinesFiscalJob: FinanceJob = createManifestationDeadlinesJob(defaultManifestationDeadlinesRuntime);
