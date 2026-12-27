/**
 * F7-FILA-EXTERNA, bloco b (PEND-268): rotina `eventos-de-nota` do worker fiscal. A cada minuto, por empresa, manda o cancelamento, a carta de correção, a
 * inutilização e a manifestação que ficaram na fila: o que uma IA pediu, o que caiu no meio e o que o emissor não respondeu. Só conclui o pedido que
 * alguém já confirmou (regra 6), e nunca dá por feito sem o protocolo. Trilha com ator sistema e quem pediu em `requestedBy`.
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { FISCAL_SEND_KINDS, SENDS_LEASE_MS } from '../../outside-sends/outside-sends.js';
import { StorageService } from '../../storage/index.js';
import { FiscalAccountingRecorder } from '../../accounting-events/index.js';
import { postgresFiscalIssuanceBackend } from '../issuance/index.js';
import { postgresFiscalFinanceContract, withSettlementEffects } from '../settlement/index.js';
import { postgresFiscalManifestationBackend } from '../received/manifestation.repository.js';
import { FiscalManifestationService } from '../received/manifestation.service.js';
import { PostgresTaxCalculationRepository } from '../tax-engine/calculation.repository.js';
import { FiscalCancellationService } from './cancellation.service.js';
import { postgresCorrectionLetterBackend } from './correction-letter.repository.js';
import { FiscalCorrectionLetterService } from './correction-letter.service.js';
import { askLater, postgresFiscalEventQueue } from './event-sends.js';
import { postgresNumberVoidBackend } from './void-numbers.repository.js';
import { FiscalNumberVoidService } from './void-numbers.service.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FiscalSendKind } from '../../outside-sends/outside-sends.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { FiscalProviderResolver, FiscalScope } from '../issuance/index.js';
import type { ReceivedManifestSender } from '../received/manifestation.types.js';
import type { FiscalEventQueue, FiscalEventTurn } from './event-sends.js';

export const EVENT_SENDS_JOB = 'eventos-de-nota';
export const EVENT_SENDS_ACTOR = 'sistema:eventos-de-nota';
/** Por empresa e rodada (o resto fica para a próxima). */
export const EVENT_SENDS_BATCH = 50;

type EventAudit = (event: Pick<AuditEvent, 'action' | 'resource' | 'summary'> & { recordId: string; before?: Record<string, unknown>; after?: Record<string, unknown> }, tx: unknown) => Promise<void>;
export interface EventSendContext { tenantId: string; companyId: string; actorId: string; actorKind: 'pessoa' | 'sistema'; ownOnly: false; audit: EventAudit }
export interface EventSendsRuntime {
  queue: FiscalEventQueue<DatabaseTransaction>;
  services: Readonly<Record<FiscalSendKind, (ctx: EventSendContext, turn: FiscalEventTurn) => Promise<void>>>;
  audit: (scope: FiscalScope, ...event: Parameters<EventAudit>) => Promise<void>;
}

export function createEventSendsJob(runtime: (ctx: FinanceJobContext) => EventSendsRuntime | null): FinanceJob {
  return {
    name: EVENT_SENDS_JOB,
    everyMs: 60_000,
    leaseMs: SENDS_LEASE_MS,
    async run(ctx) {
      const built = runtime(ctx);
      const report = { processed: 0, failed: 0 };
      if (!built) return report;
      const { queue, services, audit } = built;
      while (report.processed < EVENT_SENDS_BATCH) {
        await ctx.checkpoint?.();
        const turn = await ctx.database.withTenantScope(ctx.scope, (tx) => queue.next(tx, ctx.scope, FISCAL_SEND_KINDS));
        if (!turn) break;
        report.processed += 1;
        try {
          await services[turn.kind as FiscalSendKind]({
            ...ctx.scope, actorId: turn.requestedBy, actorKind: turn.requestedBy.startsWith('sistema:') ? 'sistema' : 'pessoa', ownOnly: false,
            audit: (event, tx) => audit(ctx.scope, { ...event, after: { ...event.after, requestedBy: turn.requestedBy } }, tx),
          }, turn);
        } catch (error) {
          const code = (error as { code?: string }).code ?? 'FISCAL_PROVIDER_UNEXPECTED_ERROR';
          // Recusa e "não saiu" já foram gravados com o fim da vez. Se ela ainda é nossa, o que falhou não estava previsto: tenta mais tarde.
          if (!await ctx.database.withTenantScope(ctx.scope, (tx) => queue.finish(tx, ctx.scope, turn, askLater(turn, code)))) continue;
          report.failed += 1;
          ctx.logger.error({ event: 'fiscal.event_send_failed', sendId: turn.id, kind: turn.kind, code }, 'evento de nota não enviado nesta rodada');
        }
      }
      return report;
    },
  };
}

interface Outside { providers: FiscalProviderResolver; sender: ReceivedManifestSender }
const outside: { current: (ctx: FinanceJobContext) => Outside | null } = { current: () => null };

/** Liga o roteador de provedores (D5) a esta rotina (`fiscal.main.ts` chama antes da primeira rodada). */
export function useEventSendsProviders(factory: (ctx: FinanceJobContext) => Outside | null): void {
  outside.current = factory;
}

/** Monta a rotina com o ambiente do processo (dz23_app, RLS da empresa da rodada). Sem roteador de provedores: não roda. O XML fica para as rotinas do arquivo. */
export function defaultEventSendsRuntime(ctx: FinanceJobContext): EventSendsRuntime | null {
  const connected = outside.current(ctx);
  if (!connected) return null;
  const { providers, sender } = connected;
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const request: Partial<FastifyRequest> = { id: `worker:${EVENT_SENDS_JOB}`, authenticated: false };
  const systemRequest = request as FastifyRequest;
  const queue = postgresFiscalEventQueue(config.get('JWT_SECRET'));
  const clock = { now: () => new Date() };
  const logger = { error: (payload: Record<string, unknown>, message: string) => ctx.logger.error(payload, message) };
  // Os mesmos efeitos da reconsulta: o lançamento contábil e as retenções são estornados na transação do cancelamento.
  const calculations = new PostgresTaxCalculationRepository();
  const contract = postgresFiscalFinanceContract({ calculations, audit: (event, tx, actor) => recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, actorKind: 'system', actorId: actor.actorId }, tx) });
  const accounting = withSettlementEffects(new FiscalAccountingRecorder({ calculations }), contract.settlement);
  const cancellation = new FiscalCancellationService({ backend: postgresFiscalIssuanceBackend(ctx.database), providers, clock, logger, queue, accounting });
  const letters = new FiscalCorrectionLetterService({ backend: postgresCorrectionLetterBackend(ctx.database), providers, clock, logger, queue });
  const voids = new FiscalNumberVoidService({ backend: postgresNumberVoidBackend(ctx.database), providers, clock, logger, queue });
  const manifestation = new FiscalManifestationService({ backend: postgresFiscalManifestationBackend(ctx.database), sender, clock, logger, queue, storage: new StorageService(config) });
  return {
    queue,
    services: {
      nota_cancelar: (event, turn) => cancellation.sendQueued(event, turn), nota_corrigir: (event, turn) => letters.sendQueued(event, turn),
      nota_inutilizar: (event, turn) => voids.sendQueued(event, turn), nota_manifestar: (event, turn) => manifestation.sendQueued(event, turn),
    },
    audit: (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, scope, actorKind: 'system', actorId: EVENT_SENDS_ACTOR }, tx as DatabaseTransaction | undefined),
  };
}

export const eventSendsFiscalJob: FinanceJob = createEventSendsJob(defaultEventSendsRuntime);