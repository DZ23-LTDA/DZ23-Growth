import { sql } from 'drizzle-orm';

import { BillingRepositoryProxy, BillingService } from '../billing.service.js';
import { createBillingPlansFromEnv } from '../plans/billing-plan.catalog.js';
import { BillingRepositoryFactory, InMemoryBillingRepository } from '../repositories/index.js';
import { StripeNodeBillingGateway } from '../stripe-node.gateway.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseClient } from '../../database/connection/client.js';
import type { DatabaseService } from '../../database/index.js';
import type { PaymentCheckResult } from './payment-check.service.js';

type Scope = { tenantId: string; companyId: string };
export type PaymentCheckTotals = { companies: number; reconciled: number; failures: number };

/** Quantas empresas por rodada, para não passar do limite de consultas da Stripe. */
export const PAYMENT_CHECK_BATCH = 100;

/** O mesmo "Conferir pagamento" da tela, sozinho. A falha de uma empresa não para as outras; a próxima rodada tenta de novo. */
export async function runPaymentChecks(
  list: (limit: number) => Promise<Scope[]>,
  check: (scope: Scope) => Promise<PaymentCheckResult>,
  onFailure: (scope: Scope, error: unknown) => void = () => {},
  checked: (scope: Scope, confirmed: boolean) => Promise<void> = async () => {},
): Promise<PaymentCheckTotals> {
  const totals = { companies: 0, reconciled: 0, failures: 0 };
  for (const scope of await list(PAYMENT_CHECK_BATCH)) {
    totals.companies += 1;
    let confirmed = false;
    try {
      if ((await check(scope)).reconciled) totals.reconciled += 1;
      confirmed = true;
    } catch (error) {
      totals.failures += 1;
      onFailure(scope, error);
    }
    // Também a que falhou: ela volta para o fim da fila, e as outras têm a vez. Só a que terminou conta para o alerta de conferência parada.
    await checked(scope, confirmed).catch((error: unknown) => onFailure(scope, error));
  }
  return totals;
}

/** Só ids: a função do banco atravessa empresas e só o papel do agendador executa (migração 20261229000370). */
export async function listCompaniesForPaymentCheck(schedulerClient: DatabaseClient, limit: number): Promise<Scope[]> {
  const result = await schedulerClient.execute(sql`SELECT tenant_id, company_id FROM dz23_private.list_companies_for_payment_check(${limit}::integer)`);
  return (result.rows as Array<{ tenant_id: string; company_id: string }>).map((row) => ({ tenantId: row.tenant_id, companyId: row.company_id }));
}

/** A rotina no worker (sem o Fastify). undefined: sem chave da Stripe não há o que conferir. */
export function workerPaymentCheck(config: ConfigService, database: DatabaseService, onFailure: (scope: Scope, error: unknown) => void): (() => Promise<PaymentCheckTotals>) | undefined {
  const secretKey = config.get('STRIPE_SECRET_KEY');
  if (!secretKey) return undefined;
  const factory = new BillingRepositoryFactory(config, database, {
    fallbackRepository: new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) }),
  });
  const repository = new BillingRepositoryProxy(factory);
  const billing = new BillingService(factory, {
    checkoutGateway: new StripeNodeBillingGateway({ secretKey, repository }),
  });
  return () => runPaymentChecks(
    (limit) => listCompaniesForPaymentCheck(database.getSchedulerClient(), limit),
    (scope) => billing.reconcilePayment(scope, { requestId: 'worker:contratos' }),
    onFailure,
    (scope, confirmed) => repository.markPaymentChecked({ ...scope, confirmed }),
  );
}
