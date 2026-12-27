/**
 * F7-FILA-EXTERNA (PEND-268): rotinas da fila `outside_sends` no worker do financeiro.
 *
 *   envios-para-fora           a cada minuto: manda ao provedor o que ficou na fila (o que uma IA pediu, o que caiu no meio e o cancelamento sem resposta).
 *   envios-para-fora-limpeza   uma vez por dia: pedido aberto há mais de 7 dias vira pendência e perde o conteúdo; terminado há mais de 90 dias é apagado.
 *
 * Dados pelo papel dz23_app (RLS da empresa da rodada); nenhum privilégio novo para dz23_scheduler. Sem provedor ligado, só a limpeza roda.
 */
import { DrizzleOutsideSendsRepository, SENDS_LEASE_MS } from '../../outside-sends/outside-sends.js';
import { PAYMENT_WEBHOOK_SYSTEM_ACTOR } from '../webhooks/payment-webhook.service.js';
import { workerCharges } from './charges-worker.js';

import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { WorkerCharges } from './charges-worker.js';

export const OUTSIDE_SENDS_JOB = 'envios-para-fora';
export const OUTSIDE_SENDS_CLEANUP_JOB = 'envios-para-fora-limpeza';
/** Por empresa e rodada (o resto fica para a próxima). */
export const OUTSIDE_SENDS_BATCH = 50;
export const OUTSIDE_SENDS_KEEP_DAYS = 90;

export function createOutsideSendsJob(build: (ctx: FinanceJobContext) => { charges: Pick<WorkerCharges['charges'], 'sendDue'>; audit: WorkerCharges['audit'] } | null): FinanceJob {
  return {
    name: OUTSIDE_SENDS_JOB,
    everyMs: 60_000,
    leaseMs: SENDS_LEASE_MS,
    async run(ctx) {
      let worker: ReturnType<typeof build>;
      try {
        worker = build(ctx);
      } catch (error) {
        // Configuração perigosa (simulador em produção): falha a rotina com o código.
        throw Object.assign(new Error('OUTSIDE_SENDS_CONFIG_INVALID'), { code: error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : 'OUTSIDE_SENDS_CONFIG_INVALID' });
      }
      if (!worker) return { processed: 0, failed: 0 };
      const { charges, audit } = worker;
      const { processed, failed, errors } = await charges.sendDue(ctx.scope, { limit: OUTSIDE_SENDS_BATCH, checkpoint: ctx.checkpoint,
        audit: (event, tx) => audit(ctx.scope, { ...event, actorKind: 'system', actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR }, tx) });
      if (processed > 0 || failed > 0) ctx.logger.info({ job: OUTSIDE_SENDS_JOB, sent: processed, failed, codes: [...new Set(errors)] }, 'fila de envio');
      return { processed, failed };
    },
  };
}

export const outsideSendsFinanceJob: FinanceJob = createOutsideSendsJob((ctx) => workerCharges(ctx, OUTSIDE_SENDS_JOB));

export const outsideSendsCleanupFinanceJob: FinanceJob = {
  name: OUTSIDE_SENDS_CLEANUP_JOB,
  everyMs: 60 * 60 * 1000,
  oncePerBusinessDay: true,
  async run(ctx) {
    const sends = new DrizzleOutsideSendsRepository();
    return { processed: await ctx.database.withTenantScope(ctx.scope, (tx) => sends.purge(tx, ctx.scope, OUTSIDE_SENDS_KEEP_DAYS, 5000)), failed: 0 };
  },
};
