import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  normalizeSofiaChannelEvent,
  SofiaChannelGateway,
  SofiaEnterpriseService,
} from '../api/src/ai/sofia/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

import type {
  SofiaChannelRoute,
  SofiaEnterpriseDecision,
  SofiaEnterpriseInput,
  SofiaFeaturePolicyProvider,
} from '../api/src/ai/sofia/index.js';

/**
 * F0-G3 itens 1 e 2 (auditorias da F0-G2).
 *
 * Item 1: a conferência de licença no gateway da Sofia é obrigatória. Se, mesmo assim, o
 * serviço de licença faltar em tempo de execução, o gateway recusa (402) sem chamar o provedor.
 *
 * Item 2: rota de canal (WhatsApp/Evolution/API pública) sem empresa é recusada antes de
 * qualquer efeito; sem módulo de cobrança, a Sofia recusa (fecha em falha), salvo em ambiente
 * de teste configurado explicitamente. O web_chat mantém o comportamento atual.
 */

const baseRoute = {
  id: 'route-g3',
  provider: 'meta_whatsapp',
  channelKey: 'phone-g3',
  tenantId: 'tenant_1',
  companyId: 'company-1',
  project: 'dz23',
  qdrantCollection: 'dz23_sofia',
  autoReplyEnabled: true,
  status: 'active',
  createdAt: '2026-11-30T00:00:00.000Z',
  updatedAt: '2026-11-30T00:00:00.000Z',
} as const satisfies SofiaChannelRoute;

const whatsappEnv = () => ConfigService.fromEnv(validEnv({
  WHATSAPP_ACCESS_TOKEN: 'placeholder-meta-token',
  WHATSAPP_PHONE_NUMBER_ID: '123456789',
  EVOLUTION_API_KEY: 'placeholder-evolution-api-key',
  EVOLUTION_URL: 'http://evolution.test',
}));

type Provider = 'meta_whatsapp' | 'evolution' | 'public_api' | 'web_chat';

function channelEvent(provider: Provider, text = 'Quero comprar o plano Professional agora') {
  return normalizeSofiaChannelEvent({
    provider,
    channel: provider === 'web_chat' ? 'web' : provider === 'public_api' ? 'api' : 'whatsapp',
    channelKey: 'phone-g3',
    contactId: '5561981003000',
    messageId: `${provider}-g3-${text.length}`,
    type: 'text',
    text,
  });
}

function allowingPolicy(): SofiaFeaturePolicyProvider {
  return {
    checkFeature: vi.fn(async (input) => ({ allowed: true, reasonCode: 'FEATURE_ALLOWED', featureKey: input.featureKey }) as never),
    getPlanLimits: vi.fn(async () => ({}) as never),
  };
}

function harness(options: {
  route?: SofiaChannelRoute;
  config?: ConfigService;
  serviceOptions?: ConstructorParameters<typeof SofiaEnterpriseService>[6];
} = {}) {
  const route = options.route ?? baseRoute;
  const orchestrator = {
    resolveRoute: vi.fn(async () => route),
    hasConversationLog: vi.fn(async () => false),
    logConversation: vi.fn(async () => undefined),
    enqueueHuman: vi.fn(async () => undefined),
  };
  const memory = {
    remember: vi.fn(async () => undefined),
    search: vi.fn(async () => []),
  };
  const llm = { generate: vi.fn(async () => ({ provider: 'deepseek', text: 'Resposta da Sofia.' })) };
  const actions = {
    collectContext: vi.fn(async () => []),
    createSalesFollowUpTask: vi.fn(async () => undefined),
    createHumanHandoffTask: vi.fn(async () => undefined),
    syncInboxThread: vi.fn(async () => undefined),
  };
  const service = new SofiaEnterpriseService(
    options.config ?? ConfigService.fromEnv(validEnv()),
    orchestrator as never,
    memory as never,
    llm as never,
    undefined,
    actions as never,
    options.serviceOptions ?? {},
  );
  return { service, orchestrator, memory, llm, actions };
}

function expectNoEffects(context: ReturnType<typeof harness>) {
  expect(context.orchestrator.logConversation).not.toHaveBeenCalled();
  expect(context.orchestrator.enqueueHuman).not.toHaveBeenCalled();
  expect(context.memory.remember).not.toHaveBeenCalled();
  expect(context.llm.generate).not.toHaveBeenCalled();
  expect(context.actions.createSalesFollowUpTask).not.toHaveBeenCalled();
  expect(context.actions.createHumanHandoffTask).not.toHaveBeenCalled();
}

describe('F0-G3 item 1: o gateway da Sofia exige o serviço de licença', () => {
  it('sem serviço de licença em tempo de execução: 402 BILLING_LICENSE_REQUIRED, sem provedor e sem decisão', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));
    const enterprise = {
      process: vi.fn(async (input: SofiaEnterpriseInput): Promise<SofiaEnterpriseDecision> => ({
        action: 'reply', replyText: 'oi', route: { ...baseRoute, provider: input.event.provider }, intent: 'support', confidence: 0.9, context: [], plan: [], auditStatus: 'answered',
      }) as SofiaEnterpriseDecision),
      recordInbound: vi.fn(async () => undefined),
      recordOutbound: vi.fn(async () => undefined),
      recordDeliveryFailure: vi.fn(async () => undefined),
    };
    const gateway = new SofiaChannelGateway(whatsappEnv(), enterprise as never, fetchMock, undefined, undefined as never);

    await expect(gateway.process(channelEvent('meta_whatsapp'))).rejects.toMatchObject({ code: 'BILLING_LICENSE_REQUIRED', statusCode: 402 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(enterprise.process).not.toHaveBeenCalled();
    expect(enterprise.recordOutbound).not.toHaveBeenCalled();
  });
});

describe('F0-G3 item 2: rota de canal sem empresa é recusada antes de qualquer efeito', () => {
  for (const provider of ['meta_whatsapp', 'evolution', 'public_api'] as const) {
    it(`${provider}: sem companyId → 402 sem registro, fila, memória, modelo ou follow-up`, async () => {
      const { companyId: _omit, ...withoutCompany } = baseRoute;
      const context = harness({
        route: { ...withoutCompany, provider } as SofiaChannelRoute,
        serviceOptions: { featurePolicy: allowingPolicy() },
      });
      const event = channelEvent(provider);

      await expect(context.service.process({ event, message: event.messages[0]! }))
        .rejects.toMatchObject({ code: 'BILLING_LICENSE_REQUIRED', statusCode: 402 });
      expectNoEffects(context);
    });
  }

  it('gateway com entrada adiada: rota sem empresa não registra a entrada', async () => {
    const { companyId: _omit, ...withoutCompany } = baseRoute;
    const context = harness({
      route: { ...withoutCompany, provider: 'evolution' } as SofiaChannelRoute,
      serviceOptions: { featurePolicy: allowingPolicy() },
    });
    const fetchMock = vi.fn<typeof fetch>();
    const licenses = { validateLicense: vi.fn(async () => ({ allowed: true })) };
    const gateway = new SofiaChannelGateway(whatsappEnv(), context.service, fetchMock, undefined, licenses as never);
    const event = channelEvent('evolution');
    event.resolvedRoute = { ...withoutCompany, provider: 'evolution' } as SofiaChannelRoute;

    await expect(gateway.process(event, { deferInboundCommit: true })).rejects.toMatchObject({ code: 'BILLING_LICENSE_REQUIRED' });
    expect(fetchMock).not.toHaveBeenCalled();
    expectNoEffects(context);
  });

  it('web_chat sem empresa mantém o comportamento atual (responde)', async () => {
    const { companyId: _omit, ...withoutCompany } = baseRoute;
    const context = harness({ route: { ...withoutCompany, provider: 'web_chat' } as SofiaChannelRoute });
    const event = channelEvent('web_chat');

    await expect(context.service.process({ event, message: event.messages[0]! })).resolves.toMatchObject({ action: 'reply' });
  });
});

describe('F0-G3 item 2: sem módulo de cobrança a Sofia fecha em falha nos canais', () => {
  for (const provider of ['meta_whatsapp', 'evolution', 'public_api'] as const) {
    it(`${provider}: sem featurePolicy → handoff license_denied, sem modelo, memória ou follow-up de venda`, async () => {
      const context = harness({ route: { ...baseRoute, provider } });
      const event = channelEvent(provider);

      const decision = await context.service.process({ event, message: event.messages[0]! });
      expect(decision).toMatchObject({ action: 'handoff', reason: 'license_denied' });
      expect(context.llm.generate).not.toHaveBeenCalled();
      expect(context.memory.remember).not.toHaveBeenCalled();
      expect(context.actions.createSalesFollowUpTask).not.toHaveBeenCalled();
    });
  }

  it('ambiente de teste configurado explicitamente (NODE_ENV=test + opção) mantém a resposta', async () => {
    const context = harness({ serviceOptions: { allowWithoutBillingInTest: true } });
    const event = channelEvent('meta_whatsapp');

    await expect(context.service.process({ event, message: event.messages[0]! })).resolves.toMatchObject({ action: 'reply' });
    expect(context.llm.generate).toHaveBeenCalledTimes(1);
  });

  it('a opção de teste não vale fora de NODE_ENV=test', async () => {
    const context = harness({
      config: ConfigService.fromEnv(validEnv({ NODE_ENV: 'development' })),
      serviceOptions: { allowWithoutBillingInTest: true },
    });
    const event = channelEvent('meta_whatsapp');

    await expect(context.service.process({ event, message: event.messages[0]! }))
      .resolves.toMatchObject({ action: 'handoff', reason: 'license_denied' });
    expect(context.llm.generate).not.toHaveBeenCalled();
  });

  it('web_chat sem módulo de cobrança mantém o comportamento atual (responde)', async () => {
    const context = harness({ route: { ...baseRoute, provider: 'web_chat' } });
    const event = channelEvent('web_chat');

    await expect(context.service.process({ event, message: event.messages[0]! })).resolves.toMatchObject({ action: 'reply' });
  });
});

describe('F0-G3 item 5: o teste do webhook da Evolution sem licença não usa espera fixa', () => {
  it('sofia-license-f0g2.test.ts espera por condição real (vi.waitFor), sem setImmediate/setTimeout fixos', () => {
    const source = readFileSync(join(__dirname, 'sofia-license-f0g2.test.ts'), 'utf8');
    expect(source).not.toMatch(/waitForAsyncDispatch/u);
    expect(source).not.toMatch(/setTimeout\(resolve, \d+\)/u);
    expect(source).not.toMatch(/setImmediate\(resolve\)/u);
    expect(source).toMatch(/vi\.waitFor\(/u);
  });
});
