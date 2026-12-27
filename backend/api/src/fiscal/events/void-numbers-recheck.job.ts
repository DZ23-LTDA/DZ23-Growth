/**
 * FIX-DS-B (B-02): rotina `inutilizacao-pendente` do worker fiscal (`worker:fiscal`). A cada 10 min, por empresa (lease e marca
 * de frequência do runtime da F3): as inutilizações `pendente` paradas há mais de 2 min são reconsultadas no emissor que
 * recebeu o pedido (`FiscalNumberVoidService.reconcilePending`) — "homologada" só com o protocolo de 15 dígitos (cStat 102);
 * reenvio do MESMO pedido só depois de a consulta dizer que a autoridade não tem a faixa (ou no emissor idempotente pela
 * faixa). Nunca pede inutilização nova (regra 6); trilha `fiscal.void.result` com ator sistema.
 *
 * Junção (coordenador):
 *   `scheduler/fiscal-jobs.ts`: import { numberVoidRecheckFiscalJob } from '../fiscal/events/void-numbers-recheck.job.js';
 *                               … FISCAL_JOBS = [..., numberVoidRecheckFiscalJob];
 *   `scheduler/fiscal.main.ts`: useNumberVoidRecheckProviders(() => fiscalProviders.router);
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { postgresFiscalEventQueue } from './event-sends.js';
import { postgresNumberVoidBackend } from './void-numbers.repository.js';
import { FiscalNumberVoidService } from './void-numbers.service.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { FiscalProviderResolver } from '../issuance/fiscal-document.types.js';
import type { FiscalEventQueue } from './event-sends.js';
import type { NumberVoidArchivePort, NumberVoidBackend, NumberVoidSystemAudit } from './void-numbers.index.js';

export const NUMBER_VOID_RECHECK_JOB = 'inutilizacao-pendente';
export const NUMBER_VOID_RECHECK_EVERY_MS = 10 * 60_000;

export interface NumberVoidRecheckRuntime {
  service: Pick<FiscalNumberVoidService<unknown>, 'reconcilePending'>;
  audit: NumberVoidSystemAudit;
}

export function createNumberVoidRecheckJob(runtime: (ctx: FinanceJobContext) => Promise<NumberVoidRecheckRuntime | null>): FinanceJob {
  return {
    name: NUMBER_VOID_RECHECK_JOB,
    everyMs: NUMBER_VOID_RECHECK_EVERY_MS,
    async run(ctx) {
      const built = await runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      const report = await built.service.reconcilePending(ctx.scope, { audit: built.audit });
      return { processed: report.processed, failed: report.failed };
    },
  };
}

type ProvidersFactory = (ctx: FinanceJobContext) => FiscalProviderResolver | null;
type ArchiveFactory = (ctx: FinanceJobContext) => NumberVoidArchivePort | null;
const factories: { providers: ProvidersFactory; archive: ArchiveFactory } = { providers: () => null, archive: () => null };

/**
 * Liga o roteador de provedores (D5) a esta rotina (`fiscal.main.ts` chama antes da primeira rodada). O arquivo fiscal é
 * opcional: sem ele, o XML da inutilização homologada fica para a rotina `arquivo-fiscal-pendente`.
 */
export function useNumberVoidRecheckProviders(providers: ProvidersFactory, archive?: ArchiveFactory): void {
  factories.providers = providers;
  factories.archive = archive ?? (() => null);
}

/** Monta a rotina com o ambiente do processo (dz23_app, RLS da empresa da rodada). Sem roteador de provedores: não roda. */
export async function defaultNumberVoidRecheckRuntime(ctx: FinanceJobContext): Promise<NumberVoidRecheckRuntime | null> {
  const providers = factories.providers(ctx);
  if (!providers) return null;
  const archive = factories.archive(ctx);
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const systemRequest = { id: `worker:${NUMBER_VOID_RECHECK_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const audit: NumberVoidSystemAudit = (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, {
    ...event, scope, actorKind: 'system', actorId: 'sistema:inutilizacao-pendente',
  }, tx as DatabaseTransaction | undefined);
  const service = new FiscalNumberVoidService({
    backend: postgresNumberVoidBackend(ctx.database) as NumberVoidBackend<unknown>,
    providers,
    queue: postgresFiscalEventQueue(config.get('JWT_SECRET')) as FiscalEventQueue<unknown>,
    clock: { now: () => new Date(ctx.now.getTime()) },
    logger: { error: (payload, message) => ctx.logger.error(payload, message) },
    ...(archive ? { archive } : {}),
  });
  return { service, audit };
}

export const numberVoidRecheckFiscalJob: FinanceJob = createNumberVoidRecheckJob(defaultNumberVoidRecheckRuntime);
