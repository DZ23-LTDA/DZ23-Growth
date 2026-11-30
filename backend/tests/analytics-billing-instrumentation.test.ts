import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { AnalyticsService } from '../api/src/analytics/index.js';
import { InMemoryBillingRepository, StripeWebhookService } from '../api/src/billing/index.js';
import {
  InMemoryOperationalOnboardingWriter,
  OperationalOnboardingService,
} from '../api/src/operational-onboarding/index.js';

import type { AnalyticsDelivery, AnalyticsProvider } from '../api/src/analytics/index.js';

/**
 * A regra que estes testes protegem: um evento de analytics só pode existir
 * quando o fato de negócio existe. Métrica de receita que dispara na página de
 * sucesso, no retry do webhook ou num evento rejeitado é métrica falsa — e
 * métrica falsa é pior que métrica ausente, porque parece confiável.
 */

class RecordingProvider implements AnalyticsProvider {
  readonly providerName = 'recording';
  readonly events: AnalyticsDelivery[] = [];

  async deliver(batch: readonly AnalyticsDelivery[]): Promise<void> {
    this.events.push(...batch);
  }

  names(): string[] {
    return this.events.map((event) => event.name);
  }
}

/**
 * F0-D6c: a identidade do analytics é o escopo da assinatura achada pelo id
 * Stripe (sub_1), não o metadata do evento. Por isso a assinatura existe aqui.
 */
function knownSubscription() {
  const now = new Date().toISOString();
  return new InMemoryBillingRepository({
    plans: [],
    subscriptions: [{
      id: 'local-sub-1', tenantId: 'tenant-1', companyId: 'company-1', billingCustomerId: 'bc-1', planId: 'plan-business',
      stripeSubscriptionId: 'sub_1', status: 'active', interval: 'monthly', cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    }],
  });
}

function harness() {
  const provider = new RecordingProvider();
  const analytics = new AnalyticsService({ provider });
  const repository = knownSubscription();
  const service = new StripeWebhookService(repository, 'whsec_test', undefined, analytics);
  return { provider, analytics, repository, service };
}

async function processSignedWebhook(service: StripeWebhookService, event: Record<string, unknown>) {
  const payload = Buffer.from(JSON.stringify(event));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'whsec_test')
    .update(`${timestamp}.${payload.toString('utf8')}`)
    .digest('hex');
  return service.process({ rawBody: payload, signatureHeader: `t=${timestamp},v1=${signature}` });
}

function invoicePaid(id: string) {
  return {
    id,
    type: 'invoice.paid',
    data: {
      object: {
        id: 'in_1',
        // Pagamento real de ciclo (D6c: a fatura de R$ 0 do teste não conta).
        amount_paid: 9990,
        billing_reason: 'subscription_cycle',
        subscription: 'sub_1',
        metadata: { tenantId: 'tenant-1', companyId: 'company-1', planCode: 'business' },
      },
    },
  };
}

describe('instrumentação de analytics no webhook de cobrança', () => {
  it('registra payment_confirmed a partir da reconciliação, não da página de sucesso', async () => {
    const { provider, analytics, service } = harness();

    const result = await processSignedWebhook(service, invoicePaid('evt_paid_1'));
    await analytics.flush();

    expect(result.processed).toBe(true);
    expect(provider.names()).toEqual(['payment_confirmed']);
    expect(provider.events[0]).toMatchObject({
      distinctId: 'tenant_tenant-1',
      properties: { tenant_id: 'tenant-1', company_id: 'company-1', billing_provider: 'stripe' },
    });
  });

  it('não conta duas vezes quando a Stripe reentrega o mesmo evento', async () => {
    const { provider, analytics, service } = harness();

    await processSignedWebhook(service, invoicePaid('evt_paid_2'));
    const retry = await processSignedWebhook(service, invoicePaid('evt_paid_2'));
    await analytics.flush();

    expect(retry.duplicate).toBe(true);
    expect(provider.names()).toEqual(['payment_confirmed']);
  });

  it('carrega $insert_id estável, para o PostHog colapsar reentrega que escape da checagem', async () => {
    const { provider, analytics, service } = harness();
    const outro = harness();

    await processSignedWebhook(service, invoicePaid('evt_paid_3'));
    await processSignedWebhook(outro.service, invoicePaid('evt_paid_3'));
    await analytics.flush();
    await outro.analytics.flush();

    expect(provider.events[0]?.dedupeKey).toBe('stripe:evt_paid_3:payment_confirmed');
    expect(outro.provider.events[0]?.dedupeKey).toBe(provider.events[0]?.dedupeKey);
  });

  it('fatura de R$ 0 do teste grátis não é pagamento confirmado (D6c)', async () => {
    const { provider, analytics, service } = harness();

    await processSignedWebhook(service, {
      id: 'evt_trial_zero',
      type: 'invoice.paid',
      data: { object: { id: 'in_zero', amount_paid: 0, billing_reason: 'subscription_create', subscription: 'sub_1', metadata: {} } },
    });
    await analytics.flush();

    expect(provider.events).toHaveLength(0);
  });

  it('metadata sem assinatura conhecida não gera evento de analytics para o tenant do metadata (D6c)', async () => {
    const { provider, analytics, service } = harness();

    await processSignedWebhook(service, {
      id: 'evt_forjado_meta',
      type: 'invoice.paid',
      data: { object: { id: 'in_x', amount_paid: 9990, billing_reason: 'subscription_cycle', subscription: 'sub_desconhecida', metadata: { tenantId: 'tenant-1', companyId: 'company-1' } } },
    });
    await analytics.flush();

    expect(provider.events).toHaveLength(0);
  });

  it('não emite nada quando o evento é rejeitado por tipo não suportado', async () => {
    const { provider, analytics, service } = harness();

    const result = await processSignedWebhook(service, {
      id: 'evt_unsupported',
      type: 'charge.dispute.created',
      data: { object: { metadata: { tenantId: 'tenant-1', companyId: 'company-1' } } },
    });
    await analytics.flush();

    expect(result.status).toBe('failed');
    expect(provider.events).toHaveLength(0);
  });

  it('não emite nada quando a assinatura é inválida', async () => {
    const { provider, analytics, service } = harness();

    await expect(service.process({
      rawBody: Buffer.from(JSON.stringify(invoicePaid('evt_forjado'))),
      signatureHeader: 't=1,v1=assinatura_invalida',
    })).rejects.toThrow();
    await analytics.flush();

    expect(provider.events).toHaveLength(0);
  });

  it('renovação mensal conta pagamento, não ativação — senão o mesmo cliente ativa todo mês', async () => {
    const { provider, analytics, service } = harness();

    await processSignedWebhook(service, invoicePaid('evt_mes_1'));
    await processSignedWebhook(service, invoicePaid('evt_mes_2'));
    await analytics.flush();

    expect(provider.names()).toEqual(['payment_confirmed', 'payment_confirmed']);
    expect(provider.names()).not.toContain('subscription_activated');
  });

  it('registra cancelamento a partir do evento reconciliado', async () => {
    const { provider, analytics, service } = harness();

    await processSignedWebhook(service, {
      id: 'evt_cancel_1',
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_1',
          status: 'canceled',
          metadata: { tenantId: 'tenant-1', companyId: 'company-1', planCode: 'business' },
        },
      },
    });
    await analytics.flush();

    expect(provider.names()).toEqual(['subscription_cancelled']);
  });

  it('nunca envia o e-mail ou o nome do titular que vêm no payload da Stripe', async () => {
    const { provider, analytics, service } = harness();

    await processSignedWebhook(service, {
      id: 'evt_pii_1',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_pii',
          amount_paid: 9990,
          billing_reason: 'subscription_cycle',
          subscription: 'sub_1',
          metadata: {
            tenantId: 'tenant-1',
            companyId: 'company-1',
            planCode: 'business',
            ownerEmail: 'titular@exemplo.com.br',
            ownerName: 'Titular Da Conta',
            companyName: 'Empresa Do Titular',
          },
        },
      },
    });
    await analytics.flush();

    const serializado = JSON.stringify(provider.events);
    expect(serializado).not.toContain('titular@exemplo.com.br');
    expect(serializado).not.toContain('Titular Da Conta');
    expect(serializado).not.toContain('Empresa Do Titular');
  });

  it('funciona sem analytics configurado — o webhook não depende disso', async () => {
    const repository = knownSubscription();
    const service = new StripeWebhookService(repository, 'whsec_test');

    const result = await processSignedWebhook(service, invoicePaid('evt_sem_analytics'));

    expect(result.processed).toBe(true);
  });
});

describe('instrumentação de analytics no onboarding', () => {
  function onboardingHarness() {
    const provider = new RecordingProvider();
    const analytics = new AnalyticsService({ provider });
    const writer = new InMemoryOperationalOnboardingWriter();
    const service = new OperationalOnboardingService(writer, undefined, analytics);
    return { provider, analytics, service };
  }

  const entrada = {
    tenantId: 'tenant-1',
    companyId: 'company-1',
    actorId: 'user-1',
    companyName: 'Empresa Do Titular',
    businessType: 'servicos',
    requestedModules: [],
    wantsSofia: false,
    offeringDescription: 'atendimento',
    teamSize: '1-5',
    channels: [],
    billingMethods: [],
    attendance: 'presencial',
    hours: 'comercial',
    settings: {},
    requestId: 'req-1',
  } as never;

  it('registra a conclusão com o status de ativação real', async () => {
    const { provider, analytics, service } = onboardingHarness();

    await service.complete(entrada);
    await analytics.flush();

    expect(provider.names()).toEqual(['onboarding_completed']);
    expect(provider.events[0]).toMatchObject({
      distinctId: 'user_user-1',
      properties: {
        tenant_id: 'tenant-1',
        company_id: 'company-1',
        activation_status: 'profile_complete',
        funnel_stage: 'onboarding',
      },
    });
  });

  it('reenvio do formulário não conta uma segunda ativação', async () => {
    const { provider, analytics, service } = onboardingHarness();

    await service.complete(entrada);
    await service.complete(entrada);
    await analytics.flush();

    // O recibo é idempotente; a chave de deduplicação é a empresa, então o
    // PostHog colapsa os dois pelo $insert_id.
    const chaves = new Set(provider.events.map((event) => event.dedupeKey));
    expect(chaves).toEqual(new Set(['onboarding:tenant-1:company-1']));
  });

  it('não envia o nome da empresa informado no formulário', async () => {
    const { provider, analytics, service } = onboardingHarness();

    await service.complete(entrada);
    await analytics.flush();

    expect(JSON.stringify(provider.events)).not.toContain('Empresa Do Titular');
  });
});
