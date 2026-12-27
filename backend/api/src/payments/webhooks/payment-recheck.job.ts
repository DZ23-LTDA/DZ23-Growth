/**
 * F3-FIX4 (5.1, auditoria da onda 5): rotina `cobranca-reconsulta-pagamento` do worker do financeiro.
 *
 * O aviso "pago" do provedor só vira baixa depois da RECONSULTA (E5). Quando o aviso chega antes da compensação
 * e o provedor ainda diz "ativa", o aviso fica `ignorado` (contra aviso forjado) e o webhook grava uma reconsulta
 * em `fin_charge_payment_rechecks` (migração 001750). Esta rotina, a cada 15 min, pergunta de novo ao provedor
 * as reconsultas vencidas da empresa (`PaymentWebhookService.recheckPending`): confirmado → a MESMA baixa do
 * aviso (chave `cobranca:<id>`, sem baixa dupla); encerrada → fecha; ainda "ativa" → mais tarde (15 min dobrando
 * até 6 h), até 30 dias do primeiro aviso (depois, trilha `charge.payment_recheck_expired`). F3-FIX7b: o mesmo prazo
 * vale quando o provedor FALHA em toda rodada — a reconsulta encerra como `prazo_esgotado` (`last_provider_status`
 * 'sem_resposta'), com a mesma trilha, e para de tentar.
 *
 * Depois, procura no provedor a segunda cobrança de quem teve dúvida ao gerar (`ChargesService.sweepLeftovers`): a viva vira aviso na tela, com o botão de
 * cancelar; a paga vira pagamento sem título (`PaymentWebhookService.receiveLeftover`).
 *
 * Dados pelo papel dz23_app (DATABASE_URL, RLS da empresa da rodada); nenhum privilégio novo para
 * dz23_scheduler. Sem nenhum provedor de cobrança ligado: não faz nada.
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { DrizzleFinanceLedgerRepository, FinanceLedgerService, postgresFinanceLedgerDeps } from '../../finance/ledger/index.js';
import { DrizzleFinanceSetupRepository } from '../../finance/setup/index.js';
import {
  DrizzleIntegrationAuditRecorder,
  DrizzleIntegrationConnectionRepository,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
} from '../../integration-connections/index.js';
import { DrizzleWebhookEventsRepository } from '../../integrations/webhook-events/index.js';
import { routerWebhookProviders } from '../../plugins/payment-webhooks.js';
import { integrationPaymentConnections } from '../payment-connections.js';
import { createPaymentProviderRouter } from '../payment-router.js';
import { workerCharges } from '../charges/charges-worker.js';
import { DrizzlePaymentWebhookOwners, DrizzlePaymentWebhookRepository } from './unapplied-payments.repository.js';
import { ledgerSettlementPort, PAYMENT_WEBHOOK_SYSTEM_ACTOR, PaymentWebhookService } from './payment-webhook.service.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { WorkerCharges } from '../charges/charges-worker.js';
import type { PaymentRouterEnv } from '../payment-router.js';

export const PAYMENT_RECHECK_JOB = 'cobranca-reconsulta-pagamento';
export const PAYMENT_RECHECK_EVERY_MS = 15 * 60 * 1000;

export interface PaymentRecheckRuntime {
  service: Pick<PaymentWebhookService<unknown>, 'recheckPending' | 'receiveLeftover'>;
  /** Quem procura as sobras no provedor. */
  leftovers: { charges: Pick<WorkerCharges['charges'], 'sweepLeftovers'>; audit: WorkerCharges['audit'] } | null;
}

/** Uma rodada para uma empresa: acha as sobras e leva o dinheiro das pagas à conferência. Falha de uma não para as outras. */
export async function runLeftoverSweep(runtime: PaymentRecheckRuntime, scope: FinanceScope, checkpoint: () => Promise<void>): Promise<{ received: number; errors: string[] }> {
  if (!runtime.leftovers) return { received: 0, errors: [] };
  const { charges, audit } = runtime.leftovers;
  const { paid, errors } = await charges.sweepLeftovers({ actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR, authorize: () => undefined,
    audit: (event, tx) => audit(scope, { ...event, actorKind: 'system', actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR }, tx) }, scope, { checkpoint });
  let received = 0;
  for (const item of paid) {
    await checkpoint();
    try {
      await runtime.service.receiveLeftover(scope, item);
      received += 1;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      errors.push(typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'CHARGE_LEFTOVER_FAILED');
    }
  }
  return { received, errors };
}

/** Monta a rotina com o ambiente do processo; `null` quando nenhum provedor de cobrança está ligado. */
export function defaultPaymentRecheckRuntime(ctx: FinanceJobContext): PaymentRecheckRuntime | null {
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
  const systemRequest = { id: `worker:${PAYMENT_RECHECK_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const record = (event: Parameters<typeof recordAuditMaybeInForeignTransaction>[2], tx: unknown) =>
    recordAuditMaybeInForeignTransaction(trail, systemRequest, event, tx as DatabaseTransaction | undefined);
  const ledger = ledgerSettlementPort<DatabaseTransaction>({
    service: new FinanceLedgerService(postgresFinanceLedgerDeps({
      audit: (event, tx, actor) => record(actor.access === 'system' ? { ...event, actorKind: 'system', actorId: actor.actorId } : event, tx),
      now: () => ctx.now,
    })),
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
  });
  const service = new PaymentWebhookService<DatabaseTransaction>({
    repository: new DrizzlePaymentWebhookRepository(),
    owners: new DrizzlePaymentWebhookOwners(ctx.database),
    transaction: (scope: FinanceScope, work) => ctx.database.withTenantScope(scope, work),
    events: new DrizzleWebhookEventsRepository(ctx.database),
    ledger,
    providers: routerWebhookProviders(env, createPaymentProviderRouter({ env, connections })),
    audit: (event, tx) => record(event, tx),
    now: () => ctx.now,
    logger: ctx.logger,
  });
  return { service: service as unknown as PaymentRecheckRuntime['service'], leftovers: workerCharges(ctx, PAYMENT_RECHECK_JOB) };
}

export function createPaymentRecheckJob(build: (ctx: FinanceJobContext) => PaymentRecheckRuntime | null): FinanceJob {
  return {
    name: PAYMENT_RECHECK_JOB,
    everyMs: PAYMENT_RECHECK_EVERY_MS,
    async run(ctx) {
      let runtime: PaymentRecheckRuntime | null;
      try {
        runtime = build(ctx);
      } catch (error) {
        // Configuração perigosa (simulador em produção): falha a rotina com o código.
        throw Object.assign(new Error('PAYMENT_RECHECK_CONFIG_INVALID'), {
          code: error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : 'PAYMENT_RECHECK_CONFIG_INVALID',
        });
      }
      if (!runtime) return { processed: 0, failed: 0 };
      const report = await runtime.service.recheckPending(ctx.scope, { checkpoint: ctx.checkpoint });
      if (report.checked > 0 || report.failed > 0) {
        ctx.logger.info({ job: PAYMENT_RECHECK_JOB, checked: report.checked, settled: report.settled, failed: report.failed, codes: [...new Set(report.errors)] },
          'reconsulta de pagamento');
      }
      const sweep = await runLeftoverSweep(runtime, ctx.scope, ctx.checkpoint);
      if (sweep.received > 0 || sweep.errors.length > 0) ctx.logger.info({ job: PAYMENT_RECHECK_JOB, received: sweep.received, failed: sweep.errors.length, codes: [...new Set(sweep.errors)] }, 'segunda cobrança no provedor');
      return { processed: report.checked + sweep.received, failed: report.failed + sweep.errors.length };
    },
  };
}

export const paymentRecheckFinanceJob: FinanceJob = createPaymentRecheckJob(defaultPaymentRecheckRuntime);
