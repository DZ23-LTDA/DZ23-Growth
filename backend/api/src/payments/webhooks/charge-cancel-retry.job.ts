/**
 * F3-E5: rotina `cobranca-cancelamento-pendente` do worker do financeiro (pendência da B5, decisão do
 * coordenador na onda 4).
 *
 * Reprogramar, cancelar ou renegociar a parcela cancela a cobrança viva dela DEPOIS do commit (o provedor
 * fica fora da transação, B5); se o provedor falhar, a cobrança continua viva no provedor e o cliente
 * ainda pode pagar. Esta rotina acha essas cobranças pelo ESTADO (nada depende de marca gravada pela B5):
 * cobrança 'ativa' cuja parcela foi cancelada, renegociada ou paga por outro meio, ou reprogramada para
 * depois do vencimento da cobrança (boleto/Pix), e tenta o cancelamento de novo pelo serviço da E1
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
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import {
  DrizzleIntegrationAuditRecorder,
  DrizzleIntegrationConnectionRepository,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
} from '../../integration-connections/index.js';
import { ChargesService, DrizzleChargesRepository } from '../charges/index.js';
import { integrationPaymentConnections } from '../payment-connections.js';
import { createPaymentProviderRouter } from '../payment-router.js';
import { DrizzlePaymentWebhookRepository } from './unapplied-payments.repository.js';
import { PAYMENT_WEBHOOK_SYSTEM_ACTOR } from './payment-webhook.service.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { ChargeContext } from '../charges/index.js';
import type { PaymentRouterEnv } from '../payment-router.js';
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
      failed += 1;
      const code = (error as { code?: unknown }).code;
      errors.push(typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'CHARGE_CANCEL_FAILED');
    }
  }
  return { processed, failed, errors };
}

/** Monta a rotina com o ambiente do processo; `null` quando nenhum provedor de cobrança está ligado. */
export function defaultChargeCancelRetryRuntime(ctx: FinanceJobContext): ChargeCancelRetryRuntime<DatabaseTransaction> | null {
  const config = ConfigService.fromEnv();
  const partnerWebhookSecret = config.get('PARTNER_WEBHOOK_SECRET');
  const env: PaymentRouterEnv = {
    NODE_ENV: config.get('NODE_ENV'),
    APP_PUBLIC_URL: config.get('APP_PUBLIC_URL'),
    PAYMENT_PIX_PROVIDER: config.get('PAYMENT_PIX_PROVIDER'),
    PIX_SIMULATOR_URL: config.get('PIX_SIMULATOR_URL'),
    PAYMENT_BOLETO_PROVIDER: config.get('PAYMENT_BOLETO_PROVIDER'),
    PAYMENT_BATCH_PROVIDER: config.get('PAYMENT_BATCH_PROVIDER'),
    PARTNER_API_BASE_URL: config.get('PARTNER_API_BASE_URL'),
    PARTNER_SIMULATOR_URL: config.get('PARTNER_SIMULATOR_URL'),
    ...(partnerWebhookSecret ? { PARTNER_WEBHOOK_SECRET: partnerWebhookSecret } : {}),
    PAYMENT_CARD_PROVIDER: config.get('PAYMENT_CARD_PROVIDER'),
    STRIPE_SECRET_KEY: config.get('STRIPE_SECRET_KEY'),
    STRIPE_CONNECT_WEBHOOK_SECRET: config.get('STRIPE_CONNECT_WEBHOOK_SECRET'),
    STRIPE_CARD_SIMULATOR_URL: config.get('STRIPE_CARD_SIMULATOR_URL'),
  };
  if (env.PAYMENT_PIX_PROVIDER === 'none' && env.PAYMENT_BOLETO_PROVIDER === 'none' && (env.PAYMENT_CARD_PROVIDER ?? 'none') === 'none') return null;
  const connections = integrationPaymentConnections(new IntegrationConnectionService({
    repository: new DrizzleIntegrationConnectionRepository(ctx.database),
    audit: new DrizzleIntegrationAuditRecorder(ctx.database),
    crypto: new IntegrationCredentialCrypto({ secret: config.get('JWT_SECRET'), keyId: 'integration-v1' }),
    providers: new IntegrationProviderRegistry(),
  }));
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  // A trilha pede uma requisição: o worker usa uma sintética, sem sessão (actorKind: system).
  const systemRequest = { id: `worker:${CHARGE_CANCEL_RETRY_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const chargesRepository = new DrizzleChargesRepository(ctx.database);
  const charges = new ChargesService<DatabaseTransaction>({
    backend: { repository: chargesRepository, publicScope: chargesRepository, transaction: (scope, work) => ctx.database.withTenantScope(scope, work) },
    router: createPaymentProviderRouter({ env, connections }),
    tokenSecret: config.get('JWT_SECRET'),
    publicBaseUrl: config.get('APP_PUBLIC_URL'),
    now: () => ctx.now,
  });
  const repository = new DrizzlePaymentWebhookRepository();
  return {
    repository,
    transaction: (scope, work) => ctx.database.withTenantScope(scope, work),
    charges,
    audit: (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, scope }, tx as DatabaseTransaction | undefined),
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
