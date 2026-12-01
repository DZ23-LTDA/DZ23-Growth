import { randomUUID } from 'node:crypto';

import {
  BillingService,
  InMemoryBillingRepository,
  createBillingPlanFeatures,
  createBillingPlansFromEnv,
} from '../../api/src/billing/index.js';
import { ConfigService } from '../../api/src/config/config.service.js';
import { validEnv } from './env.js';

/**
 * Uma cobrança de teste com assinatura ativa no plano pedido.
 *
 * As rotas de desenvolvedor passaram a exigir `api.public` — antes
 * verificavam apenas RBAC, e qualquer plano criava
 * chave de API. A verificação nega licença ausente ANTES de consultar qualquer
 * exceção, então um teste dessas rotas precisa de assinatura de verdade, não de
 * um override. Isso também documenta a exigência: a rota é de plano pago.
 */
export function cobrancaComPlano(
  planCode: 'starter' | 'professional' | 'business' | 'enterprise' = 'business',
  tenantId = 'tenant_1',
  companyId = 'company-1',
): BillingService {
  return cobrancaComPlanoPara(planCode, [{ tenantId, companyId }]);
}

/**
 * F0-G (DEC-65): o inbox e o envio de WhatsApp exigem licença válida para escrever. Testes
 * com várias empresas (isolamento entre escopos) precisam de uma assinatura ativa por empresa.
 */
export function cobrancaComPlanoPara(
  planCode: 'starter' | 'professional' | 'business' | 'enterprise',
  scopes: ReadonlyArray<{ tenantId: string; companyId: string }>,
  /** F1-FIX16: direitos (featureKey) que este plano NÃO vende (ex.: `modules.business`, o PDV). */
  semDireitos: readonly string[] = [],
): BillingService {
  const env = ConfigService.fromEnv(validEnv()).env;
  const plans = createBillingPlansFromEnv(env);
  const plan = plans.find((item) => item.code === planCode)!;
  const planFeatures = semDireitos.length === 0 ? undefined : plans.flatMap((item) => createBillingPlanFeatures(item))
    .map((feature) => feature.planId === plan.id && semDireitos.includes(feature.featureKey) ? { ...feature, enabled: false } : feature);
  const agora = new Date().toISOString();
  // F0-D6d: 'active' só libera com período pago conhecido (como a Stripe manda).
  const fimDoPeriodo = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

  return new BillingService(
    new InMemoryBillingRepository({
      plans,
      ...(planFeatures ? { planFeatures } : {}),
      subscriptions: scopes.map(({ tenantId, companyId }) => ({
        id: randomUUID(),
        tenantId,
        companyId,
        billingCustomerId: randomUUID(),
        planId: plan.id,
        status: 'active' as const,
        interval: 'monthly' as const,
        currentPeriodEnd: fimDoPeriodo,
        cancelAtPeriodEnd: false,
        createdAt: agora,
        updatedAt: agora,
      })),
    }),
    { stripeWebhookSecret: 'whsec_test' },
  );
}
