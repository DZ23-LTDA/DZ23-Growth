import { describe, expect, it } from 'vitest';

import { randomUUID } from 'node:crypto';

import { BillingService, InMemoryBillingRepository, createBillingPlansFromEnv } from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

/**
 * O ciclo de vida do direito: mudar de plano recalcula, subir de plano só libera
 * depois da licença reconciliada, e descer de plano tira acesso sem tocar em
 * dado nenhum.
 */

const tenantId = 'tenant-1';
const companyId = 'company-1';

type PlanCode = 'starter' | 'professional' | 'business' | 'enterprise';

/** Um serviço com a assinatura já no plano e estado pedidos. */
function billing(planCode: PlanCode, status: 'active' | 'past_due' = 'active'): BillingService {
  const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
  const plan = plans.find((item) => item.code === planCode)!;
  const now = new Date('2026-08-23T00:00:00.000Z').toISOString();
  return new BillingService(new InMemoryBillingRepository({
    plans,
    subscriptions: [{
      id: randomUUID(),
      tenantId,
      companyId,
      billingCustomerId: randomUUID(),
      planId: plan.id,
      status,
      interval: 'monthly',
      currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      cancelAtPeriodEnd: false,
      createdAt: now,
      updatedAt: now,
    }],
  }), { stripeWebhookSecret: 'whsec_test' });
}

async function permite(service: BillingService, featureKey: string): Promise<boolean> {
  return (await service.features.checkFeature({ tenantId, companyId, featureKey })).allowed;
}

describe('ciclo de vida dos direitos', () => {
  it('nega o que o plano não vende, mesmo com o endereço da API na mão', async () => {
    const service = billing('starter');

    // D18: o Starter tem todas as funções (WhatsApp, financeiro, PDV, API,
    // Sofia); o que ele não compra é o suporte prioritário, só do Enterprise.
    expect(await permite(service, 'whatsapp.evolution')).toBe(true);
    expect(await permite(service, 'modules.business')).toBe(true);
    expect(await permite(service, 'api.public')).toBe(true);
    expect(await permite(service, 'sofia.ai')).toBe(true);
    expect(await permite(service, 'support.priority')).toBe(false);
  });

  it('responde conforme o plano assinado, sem passo manual de sincronização', async () => {
    expect(await permite(billing('starter'), 'support.priority')).toBe(false);
    expect(await permite(billing('business'), 'support.priority')).toBe(false);
    expect(await permite(billing('enterprise'), 'support.priority')).toBe(true);

    // Descer de plano fecha o acesso na mesma consulta, sem apagar dado nenhum:
    // a guarda só nega leitura, os registros seguem em workspace_records.
    expect(await permite(billing('professional'), 'support.priority')).toBe(false);
    expect(await permite(billing('professional'), 'modules.business')).toBe(true);
  });

  it('não libera nada enquanto a licença não estiver reconciliada', async () => {
    // Enterprise vende tudo, mas com a cobrança em atraso a licença não vale.
    const emAtraso = billing('enterprise', 'past_due');
    expect(await permite(emAtraso, 'modules.business')).toBe(false);
    expect(await permite(emAtraso, 'whatsapp.evolution')).toBe(false);

    expect(await permite(billing('enterprise'), 'modules.business')).toBe(true);
  });

  it('deixa uma exceção por tenant prevalecer sobre o plano, para grandfathering', async () => {
    const service = billing('professional');
    expect(await permite(service, 'support.priority')).toBe(false);

    await service.features.enableFeature({ tenantId, featureKey: 'support.priority', source: 'override' });

    expect(await permite(service, 'support.priority')).toBe(true);
  });

  it('deixa a revogação mais recente vencer a liberação anterior', async () => {
    // Uma exceção por tenant e chave, garantida pelo índice único
    // `uq_feature_flags_scope_feature` no banco e pela chave do Map em memória.
    // O que este teste fixa é que revogar depois de liberar realmente revoga —
    // a ordem das ações importa e a última vale.
    const service = billing('professional');

    await service.features.enableFeature({ tenantId, featureKey: 'modules.business', source: 'override' });
    expect(await permite(service, 'modules.business')).toBe(true);

    // Uma revogação posterior tem de vencer a liberação anterior.
    await service.features.disableFeature({ tenantId, featureKey: 'modules.business', source: 'override' });
    expect(await permite(service, 'modules.business')).toBe(false);

    // E voltar a liberar depois também vale: vence sempre a mais recente.
    await service.features.enableFeature({ tenantId, featureKey: 'modules.business', source: 'override' });
    expect(await permite(service, 'modules.business')).toBe(true);
  });
});