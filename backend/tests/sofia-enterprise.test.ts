import { describe, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { buildSofiaSystemPrompt, SofiaEnterpriseActionsService, SofiaEnterpriseService as SofiaEnterpriseServiceReal } from '../api/src/ai/sofia/index.js';
import { SOFIA_AUDIO_TEXT_ONLY_REPLY, SOFIA_DOCUMENT_TEXT_ONLY_REPLY, SOFIA_IMAGE_TEXT_ONLY_REPLY } from '../api/src/ai/sofia/enterprise/sofia-enterprise.service.js';
import { SOFIA_CONTEXT_ACCESS } from '../api/src/ai/sofia/enterprise/sofia-enterprise.actions.js';
import { SofiaNativePipelineService } from '../api/src/whatsapp/index.js';
import { validEnv } from './helpers/env.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/in-memory-catalog.repository.js';
import { InMemoryCrmRepository } from '../api/src/crm/in-memory-crm.repository.js';
import { InMemoryPartiesRepository } from '../api/src/parties/in-memory-parties.repository.js';
import type { CommercialContextReaders } from '../api/src/commercial-context/commercial-context.js';

import type {
  SofiaChannelRoute,
  SofiaConversationLogInput,
  SofiaHumanQueueInput,
  SofiaOrchestratorService,
} from '../api/src/ai/sofia/index.js';
import type {
  SofiaEnterpriseDecision,
  SofiaFeaturePolicyProvider,
  SofiaLlmProvider,
  SofiaMultimodalService,
} from '../api/src/ai/sofia/index.js';
import type { SofiaMemoryEngine } from '../api/src/ai/sofia/index.js';
import type { SofiaMemorySearchInput } from '../api/src/ai/sofia/index.js';
import type { NormalizedWhatsAppInboundEvent } from '../api/src/whatsapp/index.js';
import type { WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';

/**
 * F0-G3 item 2: sem módulo de cobrança (sem `featurePolicy`) a Sofia fecha em falha nos canais.
 * Estes testes exercitam o cérebro da Sofia, não a cobrança: rodam no ambiente de teste
 * configurado explicitamente (`allowWithoutBillingInTest`, que só vale em NODE_ENV=test).
 * A recusa sem cobrança está coberta em sofia-f0g3.test.ts.
 */
class SofiaEnterpriseService extends SofiaEnterpriseServiceReal {
  constructor(...args: ConstructorParameters<typeof SofiaEnterpriseServiceReal>) {
    const [config, orchestrator, memory, llm, multimodal, actions, options] = args;
    super(config, orchestrator, memory, llm, multimodal, actions, { allowWithoutBillingInTest: true, ...options });
  }
}

const route: SofiaChannelRoute = {
  id: 'route-1',
  provider: 'meta_whatsapp',
  channelKey: 'phone-1',
  displayName: 'DZ23 Principal',
  tenantId: '11111111-1111-4111-8111-111111111111',
  companyId: '22222222-2222-4222-8222-222222222222',
  project: 'dz23',
  qdrantCollection: 'dz23_tenant_support',
  autoReplyEnabled: true,
  status: 'active',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

/**
 * F1-FIX17 item 7: sem o serviço de ações a memória falha fechada (nenhum módulo). Estes testes
 * provam o mapeamento de domínios em módulos: o acesso libera EXPLICITAMENTE os 7 módulos e não
 * há registros de workspace (só a memória entra no contexto).
 */
function memoryOnlyActions(): SofiaEnterpriseActionsService {
  return {
    allowedMemoryModules: async () => new Set(['support', 'customers', 'products', 'contracts', 'financial', 'appointments', 'documents']),
    collectContext: async () => [],
    syncInboxThread: async () => undefined,
    createHumanHandoffTask: async () => undefined,
    createSalesFollowUpTask: async () => undefined,
  } as unknown as SofiaEnterpriseActionsService;
}

function event(text = 'Quero conhecer o plano Professional'): NormalizedWhatsAppInboundEvent {
  return {
    provider: 'meta_whatsapp',
    channel: 'whatsapp',
    channelKey: 'phone-1',
    phoneNumberId: 'phone-1',
    contactWaId: '5561981003000',
    contactName: 'Cliente Teste',
    messages: [{
      messageId: `wamid.${text.slice(0, 8)}`,
      from: '5561981003000',
      type: 'text',
      text,
    }],
    statuses: [],
    rawEventHash: 'a'.repeat(64),
  };
}

function orchestrator(overrides: Partial<{
  route: SofiaChannelRoute | undefined;
  duplicate: boolean;
}> = {}) {
  const logs: SofiaConversationLogInput[] = [];
  const queue: SofiaHumanQueueInput[] = [];

  return {
    logs,
    queue,
    service: {
      async resolveRoute() {
        return 'route' in overrides ? overrides.route : route;
      },
      async hasConversationLog() {
        return overrides.duplicate ?? false;
      },
      async logConversation(input: SofiaConversationLogInput) {
        logs.push(input);
        return {
          ...input,
          id: `log-${logs.length}`,
          messageType: input.messageType ?? 'text',
          status: input.status ?? 'recorded',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      },
      async enqueueHuman(input: SofiaHumanQueueInput) {
        queue.push(input);
        return {
          ...input,
          id: `queue-${queue.length}`,
          status: input.status ?? 'pending',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      },
    } as unknown as SofiaOrchestratorService,
  };
}

function memory() {
  const remembered: string[] = [];
  const rememberedInputs: Array<{
    tenantId: string;
    companyId?: string;
    module: string;
    scope: string;
    content: string;
    metadata?: Record<string, unknown>;
    sensitivity?: string;
    id?: string;
  }> = [];
  const searchedModules: string[] = [];

  return {
    remembered,
    rememberedInputs,
    searchedModules,
    engine: {
      async search(input: SofiaMemorySearchInput) {
        searchedModules.push(input.module);
        return [{
          memoryDocumentId: 'memory-1',
          content: input.module === 'customers'
            ? 'CRM registra clientes, historico de relacionamento e oportunidades por empresa.'
            : 'Professional inclui Sofia AI, WhatsApp e automacoes conforme limites do plano.',
          score: 0.91,
          source: {
            type: 'ai-memory',
            tenantId: route.tenantId,
            companyId: route.companyId,
            module: input.module,
            scope: 'tenant',
          },
          metadata: {},
        }];
      },
      async remember(input: {
        tenantId: string;
        companyId?: string;
        module: string;
        scope: string;
        content: string;
        metadata?: Record<string, unknown>;
        sensitivity?: string;
        id?: string;
      }) {
        remembered.push(input.content);
        rememberedInputs.push(input);
        return {
          memoryDocumentId: `memory-${remembered.length}`,
          source: {
            type: 'ai-memory',
            tenantId: route.tenantId,
            companyId: route.companyId,
            module: 'conversations',
            scope: 'conversation',
          },
          metadata: {},
        };
      },
    } as unknown as SofiaMemoryEngine,
  };
}

function llm(text = 'O plano Professional e uma boa opcao para comecar com Sofia e automacoes.'): SofiaLlmProvider {
  return {
    async generate() {
      return {
        provider: 'deepseek',
        model: 'test-model',
        text,
      };
    },
  };
}

// F0-B7 (auditoria da D6b): dublê do plano sem o limite removido (suporte remoto saiu da v1).
// sofiaAllowed=false representa licença suspensa (D18: todos os planos vendem a Sofia).
function featurePolicy(options: { sofiaAllowed?: boolean; whatsappAllowed?: boolean; whatsappConversations?: number } = {}): SofiaFeaturePolicyProvider {
  return {
    async checkFeature(input) {
      const sofiaAllowed = options.sofiaAllowed ?? true;
      const whatsappAllowed = options.whatsappAllowed ?? true;
      const allowed = input.featureKey === 'analytics.advanced'
        ? false
        : input.featureKey === 'whatsapp.evolution'
          ? whatsappAllowed
          : input.featureKey === 'sofia.ai'
            ? sofiaAllowed
            : true;

      return {
        allowed,
        featureKey: input.featureKey,
        enabled: allowed,
        source: allowed ? 'plan' : 'plan',
        license: {
          allowed: sofiaAllowed,
          status: sofiaAllowed && whatsappAllowed ? 'active' : 'suspended',
          reasonCode: sofiaAllowed && whatsappAllowed ? 'BILLING_LICENSE_ACTIVE' : 'BILLING_LICENSE_SUSPENDED',
          planCode: sofiaAllowed ? 'professional' : 'starter',
        },
        reasonCode: allowed ? 'BILLING_FEATURE_ENABLED' : 'BILLING_FEATURE_DISABLED',
        ...(input.featureKey === 'sofia.ai' ? { limitValue: sofiaAllowed ? 1000 : 0 } : {}),
      };
    },
    async getPlanLimits() {
      const sofiaAllowed = options.sofiaAllowed ?? true;
      return {
        allowed: sofiaAllowed,
        limits: {
          users: 10,
          companies: 3,
          storageGb: 50,
          integrations: 5,
          automations: 1000,
          sofiaAiMessages: sofiaAllowed ? 1000 : 0,
          whatsappConversations: options.whatsappConversations ?? (options.whatsappAllowed === false ? 0 : 1000),
          aiMemoryDocuments: 1000,
        },
        license: {
          allowed: sofiaAllowed,
          status: sofiaAllowed ? 'active' : 'suspended',
          reasonCode: sofiaAllowed ? 'BILLING_LICENSE_ACTIVE' : 'BILLING_LICENSE_SUSPENDED',
          planCode: sofiaAllowed ? 'professional' : 'starter',
        },
        reasonCode: sofiaAllowed ? 'BILLING_LIMITS_RESOLVED' : 'BILLING_LICENSE_SUSPENDED',
      };
    },
  };
}

/** F2-I2: funil, catálogo e pessoas em memória; `calls` registra a ordem das leituras. */
async function commercialReaders(): Promise<{ readers: CommercialContextReaders; calls: string[] }> {
  const scope = { tenantId: route.tenantId, companyId: route.companyId ?? '' };
  const calls: string[] = [];
  const crm = new InMemoryCrmRepository();
  await crm.transaction(async (tx) => {
    const pipelineId = '00000000-0000-4000-8000-000000000001';
    const stageId = '00000000-0000-4000-8000-000000000011';
    await crm.insertPipeline(tx, scope, { id: pipelineId, name: 'Funil', isDefault: true, position: 0, stages: [{ id: stageId, pipelineId, name: 'Proposta', position: 0, probabilityBp: 6000, kind: 'aberta' }] }, 'owner');
    await crm.insertOpportunity(tx, scope, { id: '00000000-0000-4000-8000-0000000000a1', pipelineId, stageId, title: 'Oportunidade Growth Command Center', valueCents: 100, ownerId: 'owner', status: 'aberta', position: 0, notes: 'must-not-leak' }, 'owner');
  });
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  return {
    calls,
    readers: {
      // A pergunta inteira vira busca; o funil em memória ignora a busca para o item aparecer.
      opportunities: { listOpportunities: async (target, query) => { calls.push('opportunities'); return crm.listOpportunities(target, { ...query, search: undefined }); } },
      parties: { list: async (target, query) => { calls.push('parties'); return parties.list(target, query); } },
      catalog: { list: async (target, query) => { calls.push('catalog'); return catalog.list(target, query); } },
    },
  };
}

function workspaceRecords(options: { existingSalesFollowUp?: boolean } = {}) {
  const lists: string[] = [];
  const created: Array<{ resource: string; data: Record<string, unknown>; actorId: string; tenantId: string; companyId: string }> = [];
  const updated: Array<{ resource: string; id: string; data: Record<string, unknown>; actorId: string; tenantId: string; companyId: string }> = [];

  return {
    lists,
    created,
    updated,
    repository: {
      async list(input) {
        lists.push(input.resource);
        if (input.resource === 'tasks' && options.existingSalesFollowUp) {
          return {
            items: [{
              id: 'existing-follow-up',
              type: 'sofia_sales_follow_up',
              sofiaMessageId: input.q,
            }],
            total: 1,
            page: 1,
            pageSize: input.pageSize,
          };
        }

        return {
          items: input.resource === 'whatsapp'
            ? created
              .filter((item) => item.resource === 'whatsapp')
              .map((item, index) => ({
                ...item.data,
                id: `created-${index + 1}`,
                tenantId: item.tenantId,
                companyId: item.companyId,
              }))
            : [{
                id: 'deal-1',
                title: 'Oportunidade Growth Command Center',
                stage: 'proposal',
                password: 'must-not-leak',
                apiToken: 'must-not-leak',
                nested: {
                  secretHash: 'must-not-leak',
                },
              }],
          total: 1,
          page: 1,
          pageSize: input.pageSize,
        };
      },
      async create(input) {
        created.push({
          resource: input.resource,
          data: input.data,
          actorId: input.actorId,
          tenantId: input.tenantId,
          companyId: input.companyId,
        });
        return {
          ...input.data,
          id: `created-${created.length}`,
          tenantId: input.tenantId,
          companyId: input.companyId,
        };
      },
      async update(input) {
        updated.push({
          resource: input.resource,
          id: input.id,
          data: input.data,
          actorId: input.actorId,
          tenantId: input.tenantId,
          companyId: input.companyId,
        });
        return {
          ...input.data,
          id: input.id,
          tenantId: input.tenantId,
          companyId: input.companyId,
        };
      },
    } as WorkspaceRecordsRepository,
  };
}

describe('Sofia Enterprise native pipeline', () => {
  it('builds a project-aware prompt so Sofia does not answer every tenant with a generic persona', () => {
    const connectPrompt = buildSofiaSystemPrompt({
      ...route,
      project: 'dz23connect',
      displayName: 'DZ23 Connect',
    });
    const signPrompt = buildSofiaSystemPrompt({
      ...route,
      project: 'dz23sign',
      displayName: 'DZ23 Sign',
    });

    expect(connectPrompt).toContain('Empresas que conectam canais, integracoes e automacoes.');
    expect(connectPrompt).toContain('Nao expor tokens, webhooks, chaves ou detalhes internos.');
    expect(connectPrompt).not.toContain('Nao dar parecer juridico definitivo.');
    expect(signPrompt).toContain('Empresas que precisam organizar contratos, documentos e assinaturas.');
    expect(signPrompt).toContain('Nao dar parecer juridico definitivo.');
    expect(signPrompt).not.toContain('Empresas que conectam canais, integracoes e automacoes.');
  });

  it('passes the route project profile to the LLM without leaking another project context', async () => {
    const connectRoute: SofiaChannelRoute = {
      ...route,
      project: 'dz23connect',
      displayName: 'Conecta Modelo',
    };
    const orch = orchestrator({ route: connectRoute });
    const capturedMessages: string[] = [];
    const llmSpy: SofiaLlmProvider = {
      async generate(input) {
        capturedMessages.push(input.messages.map((message) => message.content).join('\n'));
        return {
          provider: 'deepseek',
          text: 'Posso orientar a integracao com base no contexto disponivel.',
        };
      },
    };
    const inbound = event('Quero conectar meus canais e organizar as automacoes');
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llmSpy,
    );

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'reply' });

    const prompt = capturedMessages.join('\n');
    expect(prompt).toContain('Conecta Modelo');
    expect(prompt).toContain('Orquestradora de canais, atendimento e automacoes integradas.');
    expect(prompt).not.toContain('DZ23 Sign');
    expect(prompt).not.toContain('Nao substituir advogado');
  });

  it('preserves recent conversation turns when answering a contextual follow-up', async () => {
    const orch = orchestrator();
    const capturedMessages: Array<{ role: string; content: string }> = [];
    const llmSpy: SofiaLlmProvider = {
      async generate(input) {
        capturedMessages.push(...input.messages);
        return { provider: 'deepseek', text: 'Para esse cenario, eu recomendo o Business.' };
      },
    };
    const inbound = {
      ...event('Qual deles voce recomenda?'),
      conversationHistory: [
        { role: 'user' as const, content: 'Compare os planos Professional e Business.' },
        { role: 'assistant' as const, content: 'O Professional atende equipes menores; o Business amplia os limites.' },
      ],
    };
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llmSpy,
    );

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'reply', replyText: 'Para esse cenario, eu recomendo o Business.' });

    expect(capturedMessages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(capturedMessages[1]?.content).toContain('Professional e Business');
    expect(capturedMessages.at(-1)?.content).toContain('Qual deles voce recomenda?');
  });

  it('regenerates a reply once when the model repeats a recent Sofia answer', async () => {
    const orch = orchestrator();
    const generate = vi.fn()
      .mockResolvedValueOnce({ provider: 'deepseek', text: 'Olá! Sou a Sofia da DZ23. Como posso ajudar?' })
      .mockResolvedValueOnce({ provider: 'deepseek', text: 'O CRM organiza contatos, oportunidades e o histórico de cada cliente.' });
    const inbound = {
      ...event('Como funciona o CRM?'),
      conversationHistory: [
        { role: 'user' as const, content: 'Oi' },
        { role: 'assistant' as const, content: 'Ola, sou a Sofia da DZ23! Como posso ajudar?' },
      ],
    };
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      { generate },
    );

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({
        action: 'reply',
        replyText: 'O CRM organiza contatos, oportunidades e o histórico de cada cliente.',
      });

    expect(generate).toHaveBeenCalledTimes(2);
    const retryMessages = generate.mock.calls[1]?.[0].messages as Array<{ role: string; content: string }>;
    expect(retryMessages.at(-1)?.content).toContain('sem saudacao');
  });

  it('uses a bounded non-repeating fallback when the provider repeats twice', async () => {
    const orch = orchestrator();
    const repeated = 'Olá! Sou a Sofia da DZ23. Como posso ajudar?';
    const generate = vi.fn().mockResolvedValue({ provider: 'deepseek', text: repeated });
    const inbound = {
      ...event('Quero entender as automações do sistema'),
      conversationHistory: [
        { role: 'assistant' as const, content: repeated },
      ],
    };
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      { generate },
    );

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({ action: 'reply' });
    if (decision.action === 'reply') {
      expect(decision.replyText).not.toBe(repeated);
      expect(decision.replyText).toContain('Quero entender as automações do sistema');
    }
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('injects billing feature policy and plan limits before Sofia promises marketplace modules', async () => {
    const orch = orchestrator();
    const capturedPrompts: string[] = [];
    const llmSpy: SofiaLlmProvider = {
      async generate(input) {
        capturedPrompts.push(input.messages.map((message) => message.content).join('\n'));
        return {
          provider: 'deepseek',
          text: 'Posso orientar os modulos liberados pelo seu plano.',
        };
      },
    };
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llmSpy,
      undefined,
      undefined,
      { featurePolicy: featurePolicy() },
    );
    const inbound = event('Quais modulos eu posso ativar no marketplace?');

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({ action: 'reply' });
    if (decision.action === 'reply') {
      expect(decision.plan).toContainEqual(expect.objectContaining({ tool: 'check_license' }));
      expect(decision.context.some((item) => item.content.includes('Billing policy'))).toBe(true);
    }
    const prompt = capturedPrompts.join('\n');
    expect(prompt).toContain('Enabled features:');
    expect(prompt).toContain('Blocked features: analytics.advanced');
    expect(prompt).toContain('"sofiaAiMessages":1000');
    expect(prompt).not.toContain('secret');
  });

  it('blocks automatic Sofia replies when the billing policy denies sofia.ai', async () => {
    const orch = orchestrator();
    const llmSpy = vi.fn(async () => ({
      provider: 'deepseek' as const,
      text: 'nao deve responder',
    }));
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      { generate: llmSpy },
      undefined,
      undefined,
      { featurePolicy: featurePolicy({ sofiaAllowed: false }) },
    );
    const inbound = event('Quero usar a Sofia AI');

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'handoff', reason: 'license_denied' });

    expect(llmSpy).not.toHaveBeenCalled();
    expect(orch.logs).toHaveLength(1);
    expect(orch.queue).toHaveLength(1);
    expect(orch.queue[0]).toMatchObject({ reason: 'manual_review', intent: 'support' });
  });

  it('uses route, RAG context, LLM and learning loop to answer text messages', async () => {
    const orch = orchestrator();
    const mem = memory();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      mem.engine,
      llm(),
      undefined,
      memoryOnlyActions(),
    );
    const inbound = event();
    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({
      action: 'reply',
      intent: 'sales',
      replyText: expect.stringContaining('Professional'),
    });
    expect(orch.logs).toHaveLength(1);
    expect(mem.remembered.join(' ')).toContain('Sofia');
    if (decision.action === 'reply') {
      expect(decision.context[0]?.content).toContain('Professional');
      await service.recordOutbound({ event: inbound, message: inbound.messages[0]! }, decision, 'wamid.out');
    }
    expect(orch.logs).toHaveLength(2);
    expect(orch.logs[1]).toMatchObject({ direction: 'out', intent: 'sales' });
  });

  it('uses the native deterministic reply when the configured LLM provider is disabled', async () => {
    const orch = orchestrator();
    const disabledLlm: SofiaLlmProvider = {
      async generate() {
        return { provider: 'disabled', text: '' };
      },
    };
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'production', SOFIA_LLM_PROVIDER: 'disabled' })),
      orch.service,
      memory().engine,
      disabledLlm,
      undefined,
      undefined,
      // F0-G3 item 2: em produção a Sofia só responde com o módulo de cobrança liberando.
      { featurePolicy: featurePolicy() },
    );
    const inbound = event('Quero conhecer o preco dos planos da DZ23');

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({
      action: 'reply',
      intent: 'sales',
      replyText: expect.stringContaining('posso te orientar sobre o melhor plano'),
    });
    expect(orch.logs).toEqual([
      expect.objectContaining({ direction: 'in', messageId: inbound.messages[0]!.messageId }),
    ]);
  });

  it('syncs inbound and outbound WhatsApp messages to the admin inbox thread', async () => {
    const orch = orchestrator();
    const workspace = workspaceRecords();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llm('Resposta da Sofia visivel no atendimento.'),
      undefined,
      new SofiaEnterpriseActionsService(workspace.repository),
    );
    const inbound = event('Quero falar com a Sofia no WhatsApp');

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({ action: 'reply' });
    const inboxThread = workspace.created.find((item) => item.resource === 'whatsapp');
    expect(inboxThread).toBeDefined();
    expect(inboxThread?.data).toMatchObject({
      recordType: 'inbox_thread',
      channel: 'WhatsApp',
      unread: true,
      assignee: null,
      contactWaId: '5561981003000',
    });
    expect(inboxThread?.data.tags).toEqual(expect.arrayContaining([
      'wa:5561981003000',
      'provider:meta_whatsapp',
      'channel:phone-1',
      'sofia',
    ]));
    expect(inboxThread?.data.messages).toContainEqual(expect.objectContaining({
      id: inbound.messages[0]!.messageId,
      author: 'customer',
      body: 'Quero falar com a Sofia no WhatsApp',
    }));

    if (decision.action === 'reply') {
      await service.recordOutbound({ event: inbound, message: inbound.messages[0]! }, decision, 'wamid.sofia.out');
    }

    expect(workspace.updated).toHaveLength(1);
    expect(workspace.updated[0]).toMatchObject({
      resource: 'whatsapp',
      actorId: 'sofia-enterprise',
    });
    expect(workspace.updated[0]?.data).toMatchObject({
      assignee: 'Sofia',
    });
    expect(workspace.updated[0]?.data.messages).toContainEqual(expect.objectContaining({
      id: 'wamid.sofia.out',
      author: 'agent',
      body: 'Resposta da Sofia visivel no atendimento.',
    }));
  });

  it('does not append duplicate inbox messages when Sofia receives the same WhatsApp message id again', async () => {
    const workspace = workspaceRecords();
    const actions = new SofiaEnterpriseActionsService(workspace.repository);
    const input = {
      route,
      messageId: 'wamid.same-inbox-message',
      contactWaId: '5561981003000',
      contactName: 'Cliente Teste',
      direction: 'in' as const,
      body: 'Oi Sofia token=customer-secret',
      messageType: 'text' as const,
    };

    await expect(actions.syncInboxThread(input)).resolves.toMatchObject({
      recordType: 'inbox_thread',
    });
    await expect(actions.syncInboxThread(input)).resolves.toMatchObject({
      recordType: 'inbox_thread',
    });

    expect(workspace.created.filter((item) => item.resource === 'whatsapp')).toHaveLength(1);
    expect(workspace.updated).toHaveLength(0);
    const thread = workspace.created.find((item) => item.resource === 'whatsapp');
    expect(thread?.data.messages).toEqual([
      expect.objectContaining({
        id: 'wamid.same-inbox-message',
        author: 'customer',
        body: 'Oi Sofia token=[redacted]',
      }),
    ]);
    expect(JSON.stringify(thread?.data)).not.toContain('customer-secret');
  });

  it('preserves safe multimodal metadata in the tenant inbox history', async () => {
    const workspace = workspaceRecords();
    const actions = new SofiaEnterpriseActionsService(workspace.repository);

    await actions.syncInboxThread({
      route,
      messageId: 'wamid.media-document',
      contactWaId: '5561981003000',
      direction: 'in',
      body: 'Documento recebido.',
      messageType: 'document',
      media: {
        url: 'https://storage.example/signed/manual.pdf',
        mimeType: 'application/pdf',
        filename: 'manual.pdf',
        caption: 'Manual do produto',
      },
    });

    const thread = workspace.created.find((item) => item.resource === 'whatsapp');
    expect(thread?.data.messages).toContainEqual(expect.objectContaining({
      id: 'wamid.media-document',
      messageType: 'document',
      media: {
        url: 'https://storage.example/signed/manual.pdf',
        mimeType: 'application/pdf',
        filename: 'manual.pdf',
        caption: 'Manual do produto',
      },
    }));
  });

  it('reuses a legacy Evolution inbox thread when the same direct contact arrives in canonical form', async () => {
    const workspace = workspaceRecords();
    const actions = new SofiaEnterpriseActionsService(workspace.repository);

    await actions.syncInboxThread({
      route: { ...route, provider: 'evolution', channelKey: 'main' },
      messageId: 'legacy-message',
      contactWaId: '5561981003000@s.whatsapp.net',
      direction: 'in',
      body: 'Mensagem antiga',
      messageType: 'text',
    });
    await actions.syncInboxThread({
      route: { ...route, provider: 'evolution', channelKey: 'main' },
      messageId: 'canonical-message',
      contactWaId: '+55 (61) 98100-3000',
      direction: 'in',
      body: 'Mensagem nova',
      messageType: 'text',
    });

    expect(workspace.created.filter((item) => item.resource === 'whatsapp')).toHaveLength(1);
    expect(workspace.updated).toHaveLength(1);
    expect(workspace.updated[0]?.data).toMatchObject({
      contactWaId: '5561981003000',
      tags: expect.arrayContaining(['wa:5561981003000']),
    });
  });

  it('logs sanitized WhatsApp inbox sync outcomes for panel diagnostics', async () => {
    const workspace = workspaceRecords();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const actions = new SofiaEnterpriseActionsService(workspace.repository, logger);
    const input = {
      route,
      messageId: 'wamid.panel-diagnostics-1',
      contactWaId: '5561981003000',
      contactName: 'Cliente Teste',
      direction: 'in' as const,
      body: 'Oi Sofia',
      messageType: 'text' as const,
    };

    await expect(actions.syncInboxThread(input)).resolves.toMatchObject({ recordType: 'inbox_thread' });
    await expect(actions.syncInboxThread(input)).resolves.toBeDefined();
    await expect(actions.syncInboxThread({
      ...input,
      messageId: 'wamid.panel-diagnostics-2',
      direction: 'out',
      body: 'Resposta Sofia',
    })).resolves.toMatchObject({ assignee: 'Sofia' });

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'sofia_inbox_sync_completed',
        outcome: 'created',
        provider: 'meta_whatsapp',
        direction: 'in',
      }),
      'Sofia synced the WhatsApp inbox thread.',
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'sofia_inbox_sync_completed',
        outcome: 'updated',
        direction: 'out',
      }),
      'Sofia synced the WhatsApp inbox thread.',
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'sofia_inbox_sync_completed',
        outcome: 'deduped',
        direction: 'in',
      }),
      'Sofia synced the WhatsApp inbox thread.',
    );
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('5561981003000');
  });

  it('warns and skips admin inbox sync when channel routing is not company-scoped', async () => {
    const workspace = workspaceRecords();
    const warn = vi.fn();
    const actions = new SofiaEnterpriseActionsService(workspace.repository, { warn });
    const tenantOnlyRoute: SofiaChannelRoute = {
      ...route,
      companyId: undefined,
    };

    await expect(actions.syncInboxThread({
      route: tenantOnlyRoute,
      messageId: 'wamid.tenant-only',
      contactWaId: '5561981003000',
      direction: 'in',
      body: 'Oi Sofia',
      messageType: 'text',
    })).resolves.toBeUndefined();

    expect(workspace.created.filter((item) => item.resource === 'whatsapp')).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'sofia_inbox_sync_skipped',
        reasonCode: 'SOFIA_ROUTE_COMPANY_REQUIRED',
        provider: 'meta_whatsapp',
        direction: 'in',
      }),
      'Sofia could not sync the WhatsApp inbox thread.',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('5561981003000');
  });

  it('syncs Evolution inbound and outbound messages to the tenant WhatsApp inbox thread', async () => {
    const evolutionRoute: SofiaChannelRoute = {
      ...route,
      id: 'route-evolution-main',
      provider: 'evolution',
      channelKey: 'evolution-main',
    };
    const orch = orchestrator({ route: evolutionRoute });
    const workspace = workspaceRecords();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv({ SOFIA_LLM_PROVIDER: 'disabled' })),
      orch.service,
      memory().engine,
      llm('Resposta nativa da Sofia para Evolution.'),
      undefined,
      new SofiaEnterpriseActionsService(workspace.repository),
    );
    const inbound = {
      ...event('Oi Sofia pelo Evolution'),
      provider: 'evolution' as const,
      channelKey: 'evolution-main',
      phoneNumberId: undefined,
      contactWaId: '5561981003000@s.whatsapp.net',
      contactName: 'Cliente Evolution',
      messages: [{
        messageId: 'evolution-inbox-1',
        from: '5561981003000@s.whatsapp.net',
        type: 'text' as const,
        text: 'Oi Sofia pelo Evolution',
      }],
      resolvedRoute: evolutionRoute,
    };

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({ action: 'reply' });
    expect(orch.logs[0]).toMatchObject({
      tenantId: evolutionRoute.tenantId,
      companyId: evolutionRoute.companyId,
      provider: 'evolution',
      direction: 'in',
      messageId: 'evolution-inbox-1',
    });

    const inboxThread = workspace.created.find((item) => item.resource === 'whatsapp');
    expect(inboxThread).toMatchObject({
      tenantId: evolutionRoute.tenantId,
      companyId: evolutionRoute.companyId,
      actorId: 'sofia-enterprise',
    });
    expect(inboxThread?.data).toMatchObject({
      recordType: 'inbox_thread',
      provider: 'evolution',
      channelKey: 'evolution-main',
      contactWaId: '5561981003000',
      unread: true,
    });
    expect(inboxThread?.data.tags).toEqual(expect.arrayContaining([
      'wa:5561981003000',
      'provider:evolution',
      'channel:evolution-main',
      'sofia',
    ]));

    if (decision.action === 'reply') {
      await service.recordOutbound({ event: inbound, message: inbound.messages[0]! }, decision, 'evolution-reply-1');
    }

    expect(orch.logs[1]).toMatchObject({
      tenantId: evolutionRoute.tenantId,
      companyId: evolutionRoute.companyId,
      provider: 'evolution',
      direction: 'out',
      messageId: 'evolution-reply-1',
    });
    expect(workspace.updated[0]?.data.messages).toContainEqual(expect.objectContaining({
      id: 'evolution-reply-1',
      author: 'agent',
      body: 'Resposta nativa da Sofia para Evolution.',
    }));
  });

  it('answers simple Evolution text greetings when auto reply is enabled', async () => {
    const evolutionRoute: SofiaChannelRoute = {
      ...route,
      id: 'route-evolution-simple-text',
      provider: 'evolution',
      channelKey: 'dz23-default',
    };
    const orch = orchestrator({ route: evolutionRoute });
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv({ SOFIA_LLM_PROVIDER: 'disabled' })),
      orch.service,
      memory().engine,
      llm('Oi! Sou a Sofia da DZ23. Como posso ajudar?'),
    );
    const inbound = {
      ...event('Oi'),
      provider: 'evolution' as const,
      channelKey: 'dz23-default',
      phoneNumberId: undefined,
      contactWaId: '5561981003000@s.whatsapp.net',
      messages: [{
        messageId: 'evolution-simple-text-1',
        from: '5561981003000@s.whatsapp.net',
        type: 'text' as const,
        text: 'Oi',
      }],
      resolvedRoute: evolutionRoute,
    };

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({
      action: 'reply',
      intent: 'support',
      auditStatus: 'answered',
    });
    expect(orch.queue).toHaveLength(0);
    expect(orch.logs).toEqual([
      expect.objectContaining({
        provider: 'evolution',
        direction: 'in',
        status: 'received',
        messageId: 'evolution-simple-text-1',
      }),
    ]);
  });

  it('stores sanitized domain learning memory with tenant isolation and stable ids', async () => {
    const orch = orchestrator();
    const mem = memory();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      mem.engine,
      llm('Vou explicar o plano sem repetir senha=reply-secret.'),
    );
    const inbound = event('Quero comprar o plano Professional senha=customer-secret');

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'reply', intent: 'sales' });

    const learning = mem.rememberedInputs.find((item) => item.id?.endsWith(':learning'));
    expect(learning).toMatchObject({
      tenantId: route.tenantId,
      companyId: route.companyId,
      module: 'customers',
      scope: 'company',
      sensitivity: 'confidential',
      id: `sofia:meta_whatsapp:${inbound.messages[0]!.messageId}:learning`,
    });
    expect(learning?.metadata).toMatchObject({
      origin: 'sofia-learning-loop',
      provider: 'meta_whatsapp',
      channelKey: 'phone-1',
      intent: 'sales',
      project: 'dz23',
      domainModule: 'customers',
    });
    expect(learning?.content).toContain('Intencao: sales');
    expect(learning?.content).not.toContain('5561981003000');
    expect(learning?.content).not.toContain('customer-secret');
    expect(learning?.content).not.toContain('reply-secret');
  });

  it('maps enterprise CRM, billing, tickets and workflow context into allowed AI memory modules without duplicate searches', async () => {
    const orch = orchestrator();
    const mem = memory();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      mem.engine,
      llm(),
      undefined,
      memoryOnlyActions(),
    );
    const inbound = event('Preciso consultar CRM, tickets, cobrancas e workflow da empresa');

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'reply' });

    expect(mem.searchedModules).toEqual([
      'support',
      'customers',
      'products',
      'contracts',
      'financial',
      'appointments',
      'documents',
    ]);
    expect(new Set(mem.searchedModules).size).toBe(mem.searchedModules.length);
  });

  it('uses workspace records as a read-only action context and redacts sensitive fields before prompting the LLM', async () => {
    const orch = orchestrator();
    const workspace = workspaceRecords();
    const commercial = await commercialReaders();
    const capturedPrompts: string[] = [];
    const llmSpy: SofiaLlmProvider = {
      async generate(input) {
        capturedPrompts.push(input.messages.map((message) => message.content).join('\n'));
        return {
          provider: 'deepseek',
          text: 'Encontrei a oportunidade no CRM e posso orientar o proximo passo comercial.',
        };
      },
    };
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llmSpy,
      undefined,
      new SofiaEnterpriseActionsService(workspace.repository, undefined, async () => SOFIA_CONTEXT_ACCESS, undefined, commercial.readers),
    );
    const inbound = event('Quais oportunidades existem no CRM para vender?');

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({ action: 'reply', intent: 'sales' });
    if (decision.action === 'reply') {
      // F2-I2: a oportunidade vem do funil (domínio novo), não de `workspace_records` (deals).
      expect(decision.context.some((item) => item.content.includes('Cadastro opportunities') && item.content.includes('Oportunidade Growth Command Center'))).toBe(true);
      expect(decision.plan).toContainEqual(expect.objectContaining({ tool: 'read_workspace_records' }));
      expect(decision.context.map((item) => item.content).join(' ')).not.toContain('must-not-leak');
    }
    expect(commercial.calls).toEqual(['catalog', 'opportunities', 'parties']);
    expect(workspace.lists.filter((item) => item !== 'whatsapp')).toEqual(['tasks']);
    expect(capturedPrompts.join('\n')).not.toContain('must-not-leak');
  });

  it('uses operational workspace records for marketplace, modules and integrations questions', async () => {
    const orch = orchestrator();
    const workspace = workspaceRecords();
    const capturedPrompts: string[] = [];
    const llmSpy: SofiaLlmProvider = {
      async generate(input) {
        capturedPrompts.push(input.messages.map((message) => message.content).join('\n'));
        return {
          provider: 'deepseek',
          text: 'Posso orientar os modulos ativos e integracoes conforme o workspace.',
        };
      },
    };
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llmSpy,
      undefined,
      new SofiaEnterpriseActionsService(workspace.repository, undefined, async () => SOFIA_CONTEXT_ACCESS),
    );
    const inbound = event('Quais modulos do marketplace, WhatsApp, agentes e automacoes minha empresa ativou?');

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({ action: 'reply', intent: 'operations' });
    if (decision.action === 'reply') {
      // F1-FIX3 item 7 (risco 2): configuração da empresa (módulos, automações, empresas e
      // usuários) nunca vai para o contexto de quem fala pelo canal; conversas, estoque e a base da Sofia podem.
      expect(decision.context.some((item) => item.content.includes('Workspace modules'))).toBe(false);
      for (const hidden of ['modules', 'automations', 'companies', 'users']) {
        expect(decision.context.some((item) => item.metadata.resource === hidden), hidden).toBe(false);
      }
    }
    expect(workspace.lists.slice(1)).toEqual([
      'modules',
      'automations',
      'whatsapp',
      'agents',
      'companies',
      'users',
      'inventory',
    ]);
    expect(capturedPrompts.join('\n')).toContain('Intencao estimada: operations');
    expect(capturedPrompts.join('\n')).not.toContain('must-not-leak');
  });

  it('creates a sanitized CRM follow-up task for sales replies without leaking secrets', async () => {
    const orch = orchestrator();
    const workspace = workspaceRecords();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llm('Vou te orientar sobre o plano sem expor token=reply-secret.'),
      undefined,
      new SofiaEnterpriseActionsService(workspace.repository),
    );
    const inbound = event('Quero comprar o plano Business token=customer-secret');

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({ action: 'reply', intent: 'sales' });
    if (decision.action === 'reply') {
      expect(decision.plan).toContainEqual(expect.objectContaining({ tool: 'create_crm_task' }));
    }
    const followUp = workspace.created.find((item) => item.data.type === 'sofia_sales_follow_up');
    expect(followUp).toMatchObject({
      resource: 'tasks',
      actorId: 'sofia-enterprise',
      tenantId: route.tenantId,
      companyId: route.companyId,
    });
    expect(followUp?.data).toMatchObject({
      status: 'open',
      nextAction: 'review_and_follow_up',
      sofiaMessageId: inbound.messages[0]!.messageId,
      intent: 'sales',
    });
    expect(JSON.stringify(followUp?.data)).not.toContain('customer-secret');
    expect(JSON.stringify(followUp?.data)).not.toContain('reply-secret');
  });

  it('does not duplicate CRM follow-up tasks for an already processed sales message', async () => {
    const orch = orchestrator();
    const workspace = workspaceRecords({ existingSalesFollowUp: true });
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llm(),
      undefined,
      new SofiaEnterpriseActionsService(workspace.repository),
    );
    const inbound = event('Quero comprar o plano Professional');

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'reply', intent: 'sales' });

    expect(workspace.created.filter((item) => item.data.type === 'sofia_sales_follow_up')).toHaveLength(0);
  });

  it('queues human handoff when the customer explicitly asks for a person', async () => {
    const orch = orchestrator();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llm(),
    );
    const inbound = event('quero falar com um atendente humano senha=customer-secret token=abc123');

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'handoff', reason: 'requested_human' });
    expect(orch.queue).toHaveLength(1);
    expect(orch.queue[0]).toMatchObject({ reason: 'manual_review' });
    expect(JSON.stringify(orch.logs)).not.toContain('customer-secret');
    expect(JSON.stringify(orch.logs)).not.toContain('abc123');
  });

  it.each([
    'Sou pessoa jurídica e quero conhecer os planos.',
    'Qual pessoa cuida do financeiro da empresa?',
  ])('does not confuse ordinary use of pessoa with a human handoff request: %s', async (message) => {
    const orch = orchestrator();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llm('Posso ajudar com isso por aqui.'),
    );
    const inbound = event(message);

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'reply', replyText: 'Posso ajudar com isso por aqui.' });
    expect(orch.queue).toEqual([]);
  });

  it('skips unknown routes without queueing unsafe automatic replies', async () => {
    const orch = orchestrator({ route: undefined });
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llm('nao deve responder'),
    );
    const inbound = event('Oi');

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'skip', reason: 'route_not_found' });
    expect(orch.logs).toHaveLength(0);
    expect(orch.queue).toHaveLength(0);
  });

  it('asks a natural clarification for low-confidence messages instead of forcing human handoff', async () => {
    const orch = orchestrator();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llm('Não consegui entender bem. Você pode me contar com outras palavras o que deseja resolver?'),
    );
    const inbound = event('??');

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({
      action: 'reply',
      intent: 'unknown',
      replyText: 'Não consegui entender bem. Você pode me contar com outras palavras o que deseja resolver?',
    });
    expect(orch.logs).toEqual([
      expect.objectContaining({
        direction: 'in',
        status: 'received',
        tenantId: route.tenantId,
        companyId: route.companyId,
        messageId: inbound.messages[0]!.messageId,
      }),
    ]);
    expect(orch.queue).toEqual([]);
  });

  it('answers informational finance questions without robotic handoff', async () => {
    const orch = orchestrator();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llm('Claro. Posso explicar sua fatura e mostrar onde conferir cada cobrança.'),
    );
    const inbound = event('Pode me explicar o valor da minha fatura?');

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({
        action: 'reply',
        intent: 'billing',
        replyText: 'Claro. Posso explicar sua fatura e mostrar onde conferir cada cobrança.',
      });
    expect(orch.queue).toEqual([]);
  });

  it('keeps handoff for an explicit irreversible financial action', async () => {
    const orch = orchestrator();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llm('não deve ser enviada'),
    );
    const inbound = event('Cancele minha assinatura agora');

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'handoff', reason: 'sensitive_intent' });
    expect(orch.queue).toHaveLength(1);
  });

  it('creates a sanitized workspace task when human handoff is required', async () => {
    const orch = orchestrator();
    const workspace = workspaceRecords();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      llm(),
      undefined,
      new SofiaEnterpriseActionsService(workspace.repository),
    );
    const inbound = event('quero falar com humano senha=supersecret token=abc123');

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'handoff', reason: 'requested_human' });

    const handoffTask = workspace.created.find((item) => item.data.type === 'sofia_human_handoff');
    expect(handoffTask).toMatchObject({
      resource: 'tasks',
      actorId: 'sofia-enterprise',
      tenantId: route.tenantId,
      companyId: route.companyId,
    });
    expect(handoffTask?.data).toMatchObject({
      type: 'sofia_human_handoff',
      status: 'open',
      priority: 'high',
      contactWaId: '5561981003000',
      intent: 'human_handoff',
      reason: 'requested_human',
    });
    expect(JSON.stringify(handoffTask?.data)).not.toContain('supersecret');
    expect(JSON.stringify(handoffTask?.data)).not.toContain('abc123');
  });

  it('asks for text when an audio arrives, without calling the LLM (F0-B5b, D22)', async () => {
    const orch = orchestrator();
    const multimodal = {
      async analyze() {
        return {
          text: '',
          modality: 'audio',
          provider: 'stt-unavailable',
          artifacts: { inputMedia: { objectKey: 'tenants/t/companies/c/sofia-media/audio.ogg', mimeType: 'audio/ogg', filename: 'audio.ogg' } },
        };
      },
    } as unknown as SofiaMultimodalService;
    const generate = vi.fn<SofiaLlmProvider['generate']>();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      { generate },
      multimodal,
    );
    const inbound = event('');
    inbound.messages[0] = {
      messageId: 'wamid.audio',
      from: '5561981003000',
      type: 'audio',
      media: { id: 'media-1', mimeType: 'audio/ogg', voice: true },
    };

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({ action: 'reply', intent: 'support', auditStatus: 'answered', replyText: SOFIA_AUDIO_TEXT_ONLY_REPLY });
    if (decision.action === 'reply') {
      expect(decision.artifacts).toMatchObject({ inputMedia: expect.objectContaining({ mimeType: 'audio/ogg' }) });
      expect(decision.llm).toBeUndefined();
    }
    expect(generate).not.toHaveBeenCalled();
    expect(orch.queue).toHaveLength(0);
    expect(orch.logs[0]).toMatchObject({ messageType: 'audio', status: 'received' });
    expect(orch.logs[1]).toMatchObject({
      direction: 'analysis', messageType: 'audio', provider: 'stt-unavailable', status: 'audio_text_only',
    });
    // A resposta de texto é o comportamento esperado da v1, não uma falha de análise.
    expect(orch.logs.some((log) => (log as { status?: string }).status === 'analysis_failed')).toBe(false);
  });

  it('keeps a real media download failure counted as analysis_failed', async () => {
    const orch = orchestrator();
    const multimodal = {
      async analyze() {
        return { text: 'Mensagem de audio recebida.', modality: 'audio', provider: 'media-unavailable', artifacts: {} };
      },
    } as unknown as SofiaMultimodalService;
    const service = new SofiaEnterpriseService(ConfigService.fromEnv(validEnv()), orch.service, memory().engine, { generate: vi.fn<SofiaLlmProvider['generate']>() }, multimodal);
    const inbound = event('');
    inbound.messages[0] = { messageId: 'wamid.audio-fail', from: '5561981003000', type: 'audio', media: { id: 'media-x', mimeType: 'audio/ogg', voice: true } };

    await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(orch.logs[1]).toMatchObject({ direction: 'analysis', provider: 'media-unavailable', status: 'analysis_failed' });
  });

  it('checks the license before the audio rule: a denied license hands off without the audio reply', async () => {
    const orch = orchestrator();
    const analyze = vi.fn(async () => ({ text: '', modality: 'audio', provider: 'stt-unavailable', artifacts: {} }));
    const generate = vi.fn<SofiaLlmProvider['generate']>();
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      { generate },
      { analyze } as unknown as SofiaMultimodalService,
      undefined,
      { featurePolicy: featurePolicy({ sofiaAllowed: false }) },
    );
    const inbound = event('');
    inbound.messages[0] = { messageId: 'wamid.audio-denied', from: '5561981003000', type: 'audio', media: { id: 'media-d', mimeType: 'audio/ogg', voice: true } };

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({ action: 'handoff', reason: 'license_denied' });
    expect(JSON.stringify(decision)).not.toContain(SOFIA_AUDIO_TEXT_ONLY_REPLY);
    expect(analyze).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(orch.queue).toHaveLength(1);
    expect(orch.queue[0]).toMatchObject({ reason: 'manual_review' });
  });

  it.each([
    { type: 'image' as const, mimeType: 'image/jpeg', filename: 'foto.jpg', provider: 'vision-unavailable', reply: () => SOFIA_IMAGE_TEXT_ONLY_REPLY },
    { type: 'document' as const, mimeType: 'application/pdf', filename: 'orcamento.pdf', provider: 'document-unavailable', reply: () => SOFIA_DOCUMENT_TEXT_ONLY_REPLY },
  ])('asks for text when a $type arrives, keeps the file and does not call the LLM (F0-B6, DEC-45)', async ({ type, mimeType, filename, provider, reply }) => {
    const orch = orchestrator();
    const inputMedia = { objectKey: `tenants/t/companies/c/sofia-media/${filename}`, mimeType, filename };
    const multimodal = {
      async analyze() {
        return { text: 'Arquivo recebido.', modality: type, provider, artifacts: { inputMedia } };
      },
    } as unknown as SofiaMultimodalService;
    const generate = vi.fn<SofiaLlmProvider['generate']>();
    const service = new SofiaEnterpriseService(ConfigService.fromEnv(validEnv()), orch.service, memory().engine, { generate }, multimodal);
    const inbound = event('');
    inbound.messages[0] = { messageId: `wamid.${type}`, from: '5561981003000', type, media: { id: `media-${type}`, mimeType, filename } };

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(reply()).toMatch(/texto/);
    expect(decision).toMatchObject({ action: 'reply', intent: 'support', auditStatus: 'answered', replyText: reply() });
    if (decision.action === 'reply') {
      expect(decision.artifacts).toMatchObject({ inputMedia: expect.objectContaining({ mimeType, filename }) });
      expect(decision.llm).toBeUndefined();
    }
    expect(generate).not.toHaveBeenCalled();
    expect(orch.queue).toHaveLength(0);
    expect(orch.logs[0]).toMatchObject({ messageType: type, status: 'received' });
    expect(orch.logs[1]).toMatchObject({ direction: 'analysis', messageType: type, provider, status: `${type}_text_only` });
  });

  it('keeps answering text normally after the audio rule', async () => {
    const orch = orchestrator();
    const service = new SofiaEnterpriseService(ConfigService.fromEnv(validEnv()), orch.service, memory().engine, llm());
    const inbound = event();

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'reply', intent: 'sales' });
  });

  it('skips duplicate and unknown route without calling tools unsafely', async () => {
    const duplicate = orchestrator({ duplicate: true });
    const missing = orchestrator({ route: undefined });
    const duplicateService = new SofiaEnterpriseService(ConfigService.fromEnv(validEnv()), duplicate.service, memory().engine, llm());
    const missingService = new SofiaEnterpriseService(ConfigService.fromEnv(validEnv()), missing.service, memory().engine, llm());
    const inbound = event();

    await expect(duplicateService.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'skip', reason: 'duplicate' });
    await expect(missingService.process({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ action: 'skip', reason: 'route_not_found' });
    expect(duplicate.logs).toHaveLength(0);
    expect(missing.logs).toHaveLength(0);
  });

  it('uses authenticated web app route without requiring channel_routing lookup', async () => {
    const missing = orchestrator({ route: undefined });
    const service = new SofiaEnterpriseService(ConfigService.fromEnv(validEnv()), missing.service, memory().engine, llm('Resposta direta da Sofia autenticada.'));
    const inbound = {
      ...event('Explique o que voce faz no DZ23'),
      provider: 'web_chat' as const,
      channel: 'web' as const,
      channelKey: route.companyId!,
      resolvedRoute: {
        ...route,
        id: `web_chat:${route.companyId}`,
        provider: 'web_chat' as const,
        channelKey: route.companyId!,
        displayName: 'DZ23 Web Chat',
        project: 'dz23-web',
      },
    };

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({
      action: 'reply',
      route: expect.objectContaining({
        provider: 'web_chat',
        channelKey: route.companyId,
      }),
    });
    expect(missing.logs).toEqual([
      expect.objectContaining({ direction: 'in', provider: 'web_chat' }),
    ]);
  });

  it('lets WhatsApp native pipeline send the enterprise reply and record outbound audit', async () => {
    const enterprise = {
      async process(): Promise<SofiaEnterpriseDecision> {
        return {
          action: 'reply',
          replyText: 'Resposta enterprise da Sofia',
          route,
          intent: 'support',
          confidence: 0.9,
          context: [],
          plan: [],
          auditStatus: 'answered',
        };
      },
      recordOutbound: vi.fn(async () => undefined),
    } as unknown as SofiaEnterpriseService;
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      messages: [{ id: 'wamid.enterprise.out' }],
    }), { status: 200 }));
    const pipeline = new SofiaNativePipelineService(ConfigService.fromEnv(validEnv({
      WHATSAPP_ACCESS_TOKEN: 'placeholder-whatsapp-token',
      WHATSAPP_PHONE_NUMBER_ID: 'phone-1',
    })), fetchMock, enterprise, { validateLicense: async () => ({ allowed: true }) } as never); // F0-G2: rota licenciada
    const inbound = event();

    await expect(pipeline.dispatch(inbound)).resolves.toMatchObject({
      status: 'queued',
      provider: 'native',
      dispatchedMessages: 1,
    });
    expect(fetchMock.mock.calls[0]?.[1]?.body).toContain('Resposta enterprise da Sofia');
    expect(enterprise.recordOutbound).toHaveBeenCalledWith(
      { event: inbound, message: inbound.messages[0] },
      expect.objectContaining({ action: 'reply' }),
      'wamid.enterprise.out',
      'text',
    );
  });


  it('D6b: sem cota da Sofia no mês, não chama o modelo e responde neutro ao cliente final', async () => {
    const generate = vi.fn().mockResolvedValue({ provider: 'deepseek', text: 'nao deveria aparecer' });
    const consumeMessageQuota = vi.fn(async () => {
      throw Object.assign(new Error('Seu plano permite até 100 mensagens da Sofia por mês. Faça upgrade em Configurações > Plano.'), { code: 'PLAN_LIMIT_REACHED' });
    });
    const inbound = event('Quero conhecer o plano Professional');
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orchestrator().service,
      memory().engine,
      { generate },
      undefined,
      undefined,
      { consumeMessageQuota },
    );

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(consumeMessageQuota).toHaveBeenCalledWith({ tenantId: route.tenantId, companyId: route.companyId });
    expect(generate).not.toHaveBeenCalled();
    expect(decision).toMatchObject({ action: 'reply' });
    if (decision.action === 'reply') {
      expect(decision.replyText).toMatch(/atendente/u);
      expect(decision.replyText).not.toMatch(/plano/u);
    }
  });

  it('D6b: com cota, gasta uma mensagem por resposta da Sofia', async () => {
    const generate = vi.fn().mockResolvedValue({ provider: 'deepseek', text: 'O Professional atende bem a sua operacao.' });
    const consumeMessageQuota = vi.fn(async () => undefined);
    const inbound = event('Quero conhecer o plano Professional');
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orchestrator().service,
      memory().engine,
      { generate },
      undefined,
      undefined,
      { consumeMessageQuota },
    );

    await service.process({ event: inbound, message: inbound.messages[0]! });
    expect(consumeMessageQuota).toHaveBeenCalledTimes(1);
    // F0-D6e: simétrico à devolução — desconta da empresa da rota.
    expect(consumeMessageQuota).toHaveBeenCalledWith({ tenantId: route.tenantId, companyId: route.companyId });
    expect(generate).toHaveBeenCalled();
  });
  it('F0-G3 item 2 (substitui D6c no WhatsApp): rota de canal sem empresa é recusada (402) sem modelo, cota nem registro', async () => {
    const generate = vi.fn().mockResolvedValue({ provider: 'deepseek', text: 'nao deveria aparecer' });
    const consumeMessageQuota = vi.fn(async () => undefined);
    const inbound = event('Quero conhecer o plano Professional');
    const { companyId: _semEmpresa, ...rotaSemEmpresa } = route;
    const orch = orchestrator({ route: rotaSemEmpresa });
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orch.service,
      memory().engine,
      { generate },
      undefined,
      undefined,
      { consumeMessageQuota },
    );

    await expect(service.process({ event: inbound, message: inbound.messages[0]! }))
      .rejects.toMatchObject({ code: 'BILLING_LICENSE_REQUIRED', statusCode: 402 });
    expect(generate).not.toHaveBeenCalled();
    expect(consumeMessageQuota).not.toHaveBeenCalled();
    expect(orch.logs).toEqual([]);
    expect(orch.queue).toEqual([]);
  });

  it('D6c (web_chat): rota sem empresa não chama o modelo sem cota — resposta neutra', async () => {
    const generate = vi.fn().mockResolvedValue({ provider: 'deepseek', text: 'nao deveria aparecer' });
    const consumeMessageQuota = vi.fn(async () => undefined);
    const inbound = event('Quero conhecer o plano Professional');
    const { companyId: _semEmpresa, ...rotaSemEmpresa } = route;
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orchestrator({ route: { ...rotaSemEmpresa, provider: 'web_chat' } }).service,
      memory().engine,
      { generate },
      undefined,
      undefined,
      { consumeMessageQuota },
    );

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(generate).not.toHaveBeenCalled();
    expect(consumeMessageQuota).not.toHaveBeenCalled();
    expect(decision).toMatchObject({ action: 'reply' });
    if (decision.action === 'reply') expect(decision.replyText).toMatch(/atendente/u);
  });

  it('D6c: provedor falhou e a resposta pronta foi usada — devolve a mensagem da cota', async () => {
    const generate = vi.fn().mockRejectedValue(new Error('provedor fora do ar'));
    const consumeMessageQuota = vi.fn(async () => undefined);
    const refundMessageQuota = vi.fn(async () => undefined);
    const inbound = event('Quero conhecer o plano Professional');
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orchestrator().service,
      memory().engine,
      { generate },
      undefined,
      undefined,
      { consumeMessageQuota, refundMessageQuota },
    );

    const decision = await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(decision).toMatchObject({ action: 'reply' });
    expect(consumeMessageQuota).toHaveBeenCalledTimes(1);
    expect(refundMessageQuota).toHaveBeenCalledTimes(1);
    expect(refundMessageQuota).toHaveBeenCalledWith({ tenantId: route.tenantId, companyId: route.companyId });
  });

  it('D6c: provedor respondeu — não devolve', async () => {
    const generate = vi.fn().mockResolvedValue({ provider: 'deepseek', text: 'O Professional atende bem a sua operacao.' });
    const consumeMessageQuota = vi.fn(async () => undefined);
    const refundMessageQuota = vi.fn(async () => undefined);
    const inbound = event('Quero conhecer o plano Professional');
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orchestrator().service,
      memory().engine,
      { generate },
      undefined,
      undefined,
      { consumeMessageQuota, refundMessageQuota },
    );

    await service.process({ event: inbound, message: inbound.messages[0]! });

    expect(generate).toHaveBeenCalled();
    // F0-D6e: simétrico ao caso de devolução — gastou uma, da empresa da rota, e não devolveu.
    expect(consumeMessageQuota).toHaveBeenCalledTimes(1);
    expect(consumeMessageQuota).toHaveBeenCalledWith({ tenantId: route.tenantId, companyId: route.companyId });
    expect(refundMessageQuota).not.toHaveBeenCalled();
  });
});

describe('F3-FIX5: contexto do financeiro da Sofia', () => {
  it('falha ao ler o razão vira aviso com código (sem dado pessoal) e a Sofia segue sem o financeiro', async () => {
    const warn = vi.fn();
    const finance = { transaction: async () => { throw Object.assign(new Error('banco fora; cliente maria@cliente.test'), { code: 'DB_UNAVAILABLE' }); } };
    const actions = new SofiaEnterpriseActionsService(undefined, { warn }, async () => SOFIA_CONTEXT_ACCESS, undefined, undefined,
      finance as unknown as ConstructorParameters<typeof SofiaEnterpriseActionsService>[5]);
    const route = { id: 'rota-1', provider: 'whatsapp_meta', channelKey: 'canal', tenantId: 'tenant-sofia-fix5', companyId: 'company-sofia-fix5', project: 'p',
      qdrantCollection: 'c', autoReplyEnabled: true } as unknown as Parameters<SofiaEnterpriseActionsService['collectContext']>[0]['route'];
    expect(await actions.collectContext({ route, intent: 'finance', query: 'boleto' })).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    const [payload, message] = warn.mock.calls[0]!;
    expect(payload).toMatchObject({ event: 'sofia_finance_context_failed', provider: 'whatsapp_meta', errorCode: 'DB_UNAVAILABLE', errorType: 'Error' });
    expect(typeof message).toBe('string');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('maria');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('company-sofia-fix5');
  });
});
