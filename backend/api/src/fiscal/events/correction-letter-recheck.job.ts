/**
 * FIX-DS-B (item 4, PEND-75): rotina `carta-correcao-pendente` do worker fiscal (`worker:fiscal`). A cada 10 min, por empresa
 * (lease e marca de frequência do runtime da F3): as cartas de correção `pendente` paradas há mais de 2 min são reconsultadas no
 * provedor e ambiente que emitiram a nota (`FiscalCorrectionLetterService.reconcilePending`) — "registrada" só com a prova do
 * evento (tpEvento 110110, cStat 135/136, protocolo do modelo); reenvio do MESMO pedido só quando o emissor diz que não tem o
 * XML da carta. Nunca pede carta nova (regra 6); trilha `fiscal.cce.result` com ator sistema. O XML do evento registrado fica
 * para a rotina `arquivo-fiscal-pendente` (que já repesca o evento `cce` sem XML).
 *
 * Junção (coordenador):
 *   `scheduler/fiscal-jobs.ts`: import { correctionLetterRecheckFiscalJob } from '../fiscal/events/correction-letter-recheck.job.js';
 *                               … FISCAL_JOBS = [..., correctionLetterRecheckFiscalJob];
 *   `scheduler/fiscal.main.ts`: useCorrectionLetterRecheckProviders(() => fiscalProviders.router);
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { postgresCorrectionLetterBackend } from './correction-letter.repository.js';
import { FiscalCorrectionLetterService } from './correction-letter.service.js';
import { postgresFiscalEventQueue } from './event-sends.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { FiscalProviderResolver } from '../issuance/fiscal-document.types.js';
import type { CorrectionLetterBackend } from './correction-letter.repository.js';
import type { FiscalEventQueue } from './event-sends.js';
import type { CorrectionLetterSystemAudit } from './correction-letter.service.js';

export const CORRECTION_LETTER_RECHECK_JOB = 'carta-correcao-pendente';
export const CORRECTION_LETTER_RECHECK_EVERY_MS = 10 * 60_000;

export interface CorrectionLetterRecheckRuntime {
  service: Pick<FiscalCorrectionLetterService<unknown>, 'reconcilePending'>;
  audit: CorrectionLetterSystemAudit;
}

export function createCorrectionLetterRecheckJob(runtime: (ctx: FinanceJobContext) => Promise<CorrectionLetterRecheckRuntime | null>): FinanceJob {
  return {
    name: CORRECTION_LETTER_RECHECK_JOB,
    everyMs: CORRECTION_LETTER_RECHECK_EVERY_MS,
    async run(ctx) {
      const built = await runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      const report = await built.service.reconcilePending(ctx.scope, { audit: built.audit });
      return { processed: report.processed, failed: report.failed };
    },
  };
}

type ProvidersFactory = (ctx: FinanceJobContext) => FiscalProviderResolver | null;
const providerFactory: { current: ProvidersFactory } = { current: () => null };

/** Liga o roteador de provedores (D5) a esta rotina (`fiscal.main.ts` chama antes da primeira rodada). */
export function useCorrectionLetterRecheckProviders(factory: ProvidersFactory): void {
  providerFactory.current = factory;
}

/** Monta a rotina com o ambiente do processo (dz23_app, RLS da empresa da rodada). Sem roteador de provedores: não roda. */
export async function defaultCorrectionLetterRecheckRuntime(ctx: FinanceJobContext): Promise<CorrectionLetterRecheckRuntime | null> {
  const providers = providerFactory.current(ctx);
  if (!providers) return null;
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const systemRequest = { id: `worker:${CORRECTION_LETTER_RECHECK_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const audit: CorrectionLetterSystemAudit = (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, {
    ...event, scope, actorKind: 'system', actorId: 'sistema:carta-correcao-pendente',
  }, tx as DatabaseTransaction | undefined);
  const service = new FiscalCorrectionLetterService({
    backend: postgresCorrectionLetterBackend(ctx.database) as CorrectionLetterBackend<unknown>,
    providers,
    queue: postgresFiscalEventQueue(config.get('JWT_SECRET')) as FiscalEventQueue<unknown>,
    clock: { now: () => new Date(ctx.now.getTime()) },
    logger: { error: (payload, message) => ctx.logger.error(payload, message) },
  });
  return { service, audit };
}

export const correctionLetterRecheckFiscalJob: FinanceJob = createCorrectionLetterRecheckJob(defaultCorrectionLetterRecheckRuntime);
