import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import {
  DrizzleIntegrationAuditRecorder,
  DrizzleIntegrationConnectionRepository,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
} from '../../integration-connections/index.js';
import { integrationPaymentConnections } from '../payment-connections.js';
import { createPaymentProviderRouter } from '../payment-router.js';
import { ChargesService, DrizzleChargesRepository } from './index.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { PaymentRouterEnv } from '../payment-router.js';

export interface WorkerCharges {
  charges: ChargesService<DatabaseTransaction>;
  /** Trilha como sistema, na transação da mudança. */
  audit(scope: FinanceScope, event: Omit<AuditEvent, 'scope'>, tx: unknown): Promise<void>;
}

/** O serviço de cobranças dentro do worker do financeiro, com o ambiente do processo; `null` quando nenhum provedor de cobrança está ligado. */
export function workerCharges(ctx: FinanceJobContext, job: string): WorkerCharges | null {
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
  const systemRequest = { id: `worker:${job}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const repository = new DrizzleChargesRepository(ctx.database);
  return {
    charges: new ChargesService<DatabaseTransaction>({
      backend: { repository, publicScope: repository, transaction: (scope, work) => ctx.database.withTenantScope(scope, work) },
      router: createPaymentProviderRouter({ env, connections }),
      tokenSecret: config.get('JWT_SECRET'),
      publicBaseUrl: config.get('APP_PUBLIC_URL'),
      now: () => ctx.now,
    }),
    audit: (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, scope }, tx as DatabaseTransaction | undefined),
  };
}
