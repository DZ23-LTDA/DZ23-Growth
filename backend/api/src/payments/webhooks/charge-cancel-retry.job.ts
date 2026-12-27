/**
 * F3-E5: rotina `cobranca-cancelamento-pendente` do worker do financeiro (pendência da B5, decisão do
 * coordenador na onda 4).
 *
 * Reprogramar, cancelar ou renegociar a parcela cancela a cobrança viva dela DEPOIS do commit (o provedor
 * fica fora da transação, B5); se o provedor falhar, a cobrança continua viva no provedor e o cliente
 * ainda pode pagar. Esta rotina acha essas cobranças pelo ESTADO (nada depende de marca gravada pela B5):
 * cobrança 'ativa' cuja parcela foi cancelada, renegociada ou paga por outro meio, ou reprogramada para
 * depois do vencimento da cobrança (boleto/Pix), ou com o débito do Pix Automático de outro valor, e tenta o cancelamento de novo pelo serviço da E1
 * (`ChargesService.cancelForInstallment`: cancela no provedor, depois grava 'cancelada' com motivo e
 * trilha `charge.cancel` como `sistema:cobranca`). Falha de uma não para as outras; volta na próxima
 * rodada (a cada 15 min). Se o cliente pagar antes, o webhook leva o dinheiro para "pagamento sem título"
 * (nunca se perde).
 *
 * Dados pelo papel dz23_app (DATABASE_URL, RLS da empresa da rodada); nenhum privilégio novo para
 * dz23_scheduler. Sem nenhum provedor de cobrança ligado: não faz nada.
 *
 * Junção (`scheduler/finance-jobs.ts`):
 *   import { chargeCancelRetryFinanceJob } from '../payments/webhooks/charge-cancel-retry.job.js';
 *   … acrescentar `chargeCancelRetryFinanceJob` em FINANCE_JOBS.
 */
import { workerCharges } from '../charges/charges-worker.js';
import { DrizzlePaymentWebhookRepository } from './unapplied-payments.repository.js';
import { PAYMENT_WEBHOOK_SYSTEM_ACTOR } from './payment-webhook.service.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { ChargeContext } from '../charges/index.js';
import type { CancelPendingCharge, PaymentWebhookRepository } from './unapplied-payments.repository.js';

export const CHARGE_CANCEL_RETRY_JOB = 'cobranca-cancelamento-pendente';
export const CHARGE_CANCEL_RETRY_EVERY_MS = 15 * 60 * 1000;
/** Por empresa e rodada (o resto fica para a próxima). */
export const CHARGE_CANCEL_RETRY_BATCH = 50;

const REASONS: Record<CancelPendingCharge['reason'], string> = {
  parcela_cancelada: 'Parcela cancelada: cobrança cancelada pela rotina de retentativa.',
  parcela_renegociada: 'Parcela renegociada: cobrança cancelada pela rotina de retentativa.',
  parcela_paga: 'Parcela paga por outro meio: cobrança cancelada pela rotina de retentativa.',
  parcela_reprogramada: 'Parcela reprogramada: cobrança antiga cancelada pela rotina de retentativa.',
  parcela_valor_mudou: 'O valor da parcela mudou: débito antigo cancelado pela rotina de retentativa.',
};

export interface ChargeCancelRetryRuntime<Tx = unknown> {
  repository: Pick<PaymentWebhookRepository<Tx>, 'listCancelPending'>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  charges: { cancelForInstallment(context: ChargeContext, scope: FinanceScope, input: { installmentId: string; reason: string }): Promise<unknown> };
  /** Trilha como sistema, na transação da mudança. */
  audit(scope: FinanceScope, event: Omit<AuditEvent, 'scope'>, tx: unknown): Promise<void>;
}

/** Uma rodada para uma empresa: tenta cancelar cada cobrança pendente; falha de uma não para as outras. */
export async function runChargeCancelRetry<Tx>(runtime: ChargeCancelRetryRuntime<Tx>, scope: FinanceScope, checkpoint: () => Promise<void>,
  limit = CHARGE_CANCEL_RETRY_BATCH): Promise<{ processed: number; failed: number; errors: string[] }> {
  const pending = await runtime.transaction(scope, (tx) => runtime.repository.listCancelPending(tx, scope, limit));
  const context: ChargeContext = {
    actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR,
    audit: (event, tx) => runtime.audit(scope, { ...event, actorKind: 'system', actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR }, tx),
    // Sem pessoa: a decisão de cancelar já foi tomada (parcela cancelada/renegociada/paga/reprogramada).
    authorize: () => undefined,
  };
  let processed = 0;
  let failed = 0;
  const errors: string[] = [];
  for (const item of pending) {
    await checkpoint();
    try {
      await runtime.charges.cancelForInstallment(context, scope, { installmentId: item.installmentId, reason: REASONS[item.reason] });
      processed += 1;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      // Já paga no provedor: não há o que cancelar. O dinheiro está na conferência, com a pessoa.
      if (code === 'CHARGE_PAID_IN_REVIEW') continue;
      failed += 1;
      errors.push(typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'CHARGE_CANCEL_FAILED');
    }
  }
  return { processed, failed, errors };
}

/** Monta a rotina com o ambiente do processo; `null` quando nenhum provedor de cobrança está ligado. */
export function defaultChargeCancelRetryRuntime(ctx: FinanceJobContext): ChargeCancelRetryRuntime<DatabaseTransaction> | null {
  const worker = workerCharges(ctx, CHARGE_CANCEL_RETRY_JOB);
  if (!worker) return null;
  const repository = new DrizzlePaymentWebhookRepository();
  return {
    repository,
    transaction: (scope, work) => ctx.database.withTenantScope(scope, work),
    ...worker,
  };
}

export function createChargeCancelRetryJob<Tx>(build: (ctx: FinanceJobContext) => ChargeCancelRetryRuntime<Tx> | null): FinanceJob {
  return {
    name: CHARGE_CANCEL_RETRY_JOB,
    everyMs: CHARGE_CANCEL_RETRY_EVERY_MS,
    async run(ctx) {
      let runtime: ChargeCancelRetryRuntime<Tx> | null;
      try {
        runtime = build(ctx);
      } catch (error) {
        // Configuração perigosa (simulador em produção): falha a rotina com o código.
        throw Object.assign(new Error('CHARGE_CANCEL_RETRY_CONFIG_INVALID'), {
          code: error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : 'CHARGE_CANCEL_RETRY_CONFIG_INVALID',
        });
      }
      if (!runtime) return { processed: 0, failed: 0 };
      const report = await runChargeCancelRetry(runtime, ctx.scope, ctx.checkpoint);
      if (report.processed > 0 || report.failed > 0) {
        ctx.logger.info({ job: CHARGE_CANCEL_RETRY_JOB, cancelled: report.processed, failed: report.failed, codes: [...new Set(report.errors)] }, 'cancelamento pendente de cobrança');
      }
      return { processed: report.processed, failed: report.failed };
    },
  };
}

export const chargeCancelRetryFinanceJob: FinanceJob = createChargeCancelRetryJob(defaultChargeCancelRetryRuntime);
