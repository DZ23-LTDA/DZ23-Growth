import {
  FakeEmbeddingProvider,
  OllamaEmbeddingProvider,
  type EmbeddingProvider,
} from '../../memory/index.js';
import { SofiaMemoryEngine } from '../memory/sofia-memory.engine.js';
import {
  CompositeSofiaMediaFetcher,
  HttpSofiaMediaFetcher,
} from './multimodal/http-media.fetcher.js';
import { MetaWhatsAppMediaFetcher } from './multimodal/meta-whatsapp-media.fetcher.js';
import { EvolutionSofiaMediaFetcher } from './multimodal/evolution-media.fetcher.js';
import {
  SofiaMultimodalService,
} from './multimodal/sofia-multimodal.service.js';
import { SofiaStorageMediaStore } from './multimodal/storage-media.store.js';
import {
  DEEPSEEK_DEFAULT_BASE_URL,
  FallbackSofiaLlmProvider,
  OllamaSofiaLlmProvider,
  OpenAiCompatibleSofiaLlmProvider,
} from './sofia-llm.provider.js';
import { TenantAwareSofiaLlmProvider } from './tenant-sofia-llm.provider.js';
import { auditSinkOf } from '../../../audit-trail/audit-writer.js';
import { SOFIA_CONTEXT_ACCESS, SofiaEnterpriseActionsService } from './sofia-enterprise.actions.js';
import { postgresCommercialContextReaders } from '../../../commercial-context/commercial-context.js';
import { DrizzleSofiaMediaRegistry } from './multimodal/media-registry.js';
import { isPreviousOwnerMessage } from '../../../omnichannel/previous-owner.js';
import { financeReadBackendOf } from '../../../finance/finance-read-backend.js';
import type { CommercialContextReaders } from '../../../commercial-context/commercial-context.js';
import type { SofiaContextAccessPort } from './sofia-enterprise.actions.js';
import { SofiaEnterpriseService } from './sofia-enterprise.service.js';

import type { FastifyInstance } from 'fastify';
import type { SofiaLlmProvider } from './sofia-enterprise.types.js';

// D22: a Sofia usa DeepSeek (principal) e Ollama Cloud (alternativa).
type ConfiguredLlmProvider = 'deepseek' | 'ollama' | 'disabled';

/**
 * F1-FIX14: `contextAccess` troca o acesso do contexto (registros e memória). O chat autenticado
 * passa o acesso de atendimento cruzado com o perfil de quem pergunta; os canais (WhatsApp, API)
 * usam o acesso fixo de atendimento.
 */
/** F2-I2: `commercial` troca os leitores do domínio novo (padrão: Postgres). */
export type SofiaEnterpriseServiceOverrides = { contextAccess?: SofiaContextAccessPort; commercial?: CommercialContextReaders };

export function createSofiaEnterpriseService(app: FastifyInstance, overrides: SofiaEnterpriseServiceOverrides = {}): SofiaEnterpriseService | undefined {
  if (!app.config.get('SOFIA_ENTERPRISE_ENABLED')) {
    return undefined;
  }

  const isProduction = app.config.get('NODE_ENV') === 'production';
  const configuredProvider = app.config.get('SOFIA_LLM_PROVIDER');
  const llm = createLlmProvider(app);
  if (isProduction && !llm && configuredProvider !== 'disabled') {
    return undefined;
  }
  const tenantLlmProvider = createTenantLlmProvider(app, isProduction);

  const memory = createSofiaMemoryEngine(app);
  return new SofiaEnterpriseService(
    app.config,
    app.sofiaOrchestrator,
    memory,
    llm ?? new OpenAiCompatibleSofiaLlmProvider({}),
    new SofiaMultimodalService(
      new CompositeSofiaMediaFetcher([
        new EvolutionSofiaMediaFetcher(app.config, fetch, undefined, async (input) => {
          const route = input.event.resolvedRoute;
          if (!route?.companyId || !app.hasDecorator('evolutionTenantInstances')) return undefined;
          return app.evolutionTenantInstances.resolveOwnedInstanceName({
            tenantId: route.tenantId,
            companyId: route.companyId,
          });
        }),
        new HttpSofiaMediaFetcher(fetch, {
          allowedOrigins: isProduction
            ? [
                app.config.get('EVOLUTION_URL'),
                app.config.get('EVOLUTION_API_URL'),
              ].filter((value): value is string => Boolean(value))
            : [],
        }),
        new MetaWhatsAppMediaFetcher(app.config, fetch),
      ]),
      new SofiaStorageMediaStore(app.storage, app.hasDecorator('database') ? new DrizzleSofiaMediaRegistry(app.database) : undefined,
        (event, error) => app.log.warn({ event, errorType: error instanceof Error ? error.name : typeof error }, 'Sofia inbound media was not stored')),
    ),
    // F1-FIX3 item 7: o contexto da Sofia só lê o que o acesso fixo de atendimento permite.
    app.hasDecorator('workspaceRecords') ? new SofiaEnterpriseActionsService(app.workspaceRecords, app.log, overrides.contextAccess ?? (async () => SOFIA_CONTEXT_ACCESS), () => auditSinkOf(app), overrides.commercial ?? postgresCommercialContextReaders(app.database), financeReadBackendOf(app),
      app.hasDecorator('database') ? (scope, messageId) => isPreviousOwnerMessage(app.database, scope, messageId) : undefined) : undefined,
    {
      ...(app.hasDecorator('billing')
        ? {
          featurePolicy: app.billing.features,
          consumeMessageQuota: async (scope: { tenantId: string; companyId: string }) => {
            await app.billing.limits.consume({ ...scope, key: 'sofiaMessagesPerMonth' });
          },
          refundMessageQuota: (scope: { tenantId: string; companyId: string }) =>
            app.billing.limits.refund({ ...scope, key: 'sofiaMessagesPerMonth' }),
        }
        : {}),
      tenantLlmProvider,
      logger: app.log,
    },
  );
}

export function createSofiaAgentExecutionLlm(app: FastifyInstance): SofiaLlmProvider {
  const tenant = createTenantLlmProvider(app, app.config.get('NODE_ENV') === 'production');
  const fallback = createLlmProvider(app);
  return {
    async generate(input) {
      const scoped = await tenant.generate(input);
      if (scoped.provider !== 'disabled' && scoped.text.trim()) return scoped;
      return fallback?.generate(input) ?? { provider: 'disabled', text: '' };
    },
  };
}

function createTenantLlmProvider(app: FastifyInstance, isProduction: boolean): TenantAwareSofiaLlmProvider {
  return new TenantAwareSofiaLlmProvider({
    resolver: {
      resolveCredential: (scope, providerId) => {
        const resolve = app.integrationConnections.resolveRuntimeCredential.bind(
          app.integrationConnections,
        ) as unknown as (
          resolvedScope: typeof scope,
          resolvedProviderId: string,
        ) => ReturnType<typeof app.integrationConnections.resolveRuntimeCredential>;
        return resolve(scope, providerId);
      },
      resolveCredentialSet: (scope, providerId) => {
        const resolve = app.integrationConnections.resolveRuntimeCredentialSet.bind(
          app.integrationConnections,
        ) as unknown as (
          resolvedScope: typeof scope,
          resolvedProviderId: string,
        ) => ReturnType<typeof app.integrationConnections.resolveRuntimeCredentialSet>;
        return resolve(scope, providerId);
      },
    },
    ...(isProduction ? { concurrencyLimiter: {
      acquire: async (scope) => {
        const keyPrefix = app.redis.getConfig().keyPrefix;
        const key = `${keyPrefix}:sofia:ai:concurrency:${encodeURIComponent(scope.tenantId)}:${encodeURIComponent(scope.companyId)}`;
        const token = await app.redis.acquireConcurrencyLease(key, 4, 30_000);
        return token
          ? async () => {
              await app.redis.releaseConcurrencyLease(key, token).catch(() => undefined);
            }
          : undefined;
      },
    } } : {}),
    auditOperation: async (scope, providerId, outcome, errorCode) => {
      await app.integrationConnections.recordRuntimeOperation(
        { ...scope, actorId: 'sofia-enterprise' },
        providerId,
        'generate_ai',
        outcome,
        errorCode,
      );
    },
  });
}

/**
 * Escolhe como transformar texto em vetor: Ollama ou nada (F0-B5b: a OpenAI saiu).
 *
 * Extraída porque existia uma segunda cópia dessa decisão em
 * `plugins/internal-routes.ts`, e ela estava errada: usava o provedor falso
 * SEM guarda de ambiente. As rotas internas de memória da Sofia rodavam em
 * produção gerando vetor pela soma dos códigos dos caracteres — dois textos
 * diferentes com a mesma soma viravam idênticos, e a busca semântica passava a
 * devolver qualquer coisa.
 *
 * Em produção sem provedor real, devolve `undefined`. Quem chama decide o que
 * fazer com a ausência; ninguém finge que mediu.
 */
export function createEmbeddingProvider(app: FastifyInstance): EmbeddingProvider | undefined {
  const ollamaUrl = app.config.get('OLLAMA_URL');
  const ollamaEmbeddingModel = app.config.get('OLLAMA_EMBEDDING_MODEL');
  if (ollamaUrl && ollamaEmbeddingModel) {
    return new OllamaEmbeddingProvider({
      baseUrl: ollamaUrl,
      model: ollamaEmbeddingModel,
      vectorSize: app.config.get('QDRANT_VECTOR_SIZE'),
      timeoutMs: app.config.get('OLLAMA_TIMEOUT_MS'),
    });
  }

  if (app.config.get('NODE_ENV') === 'production') {
    return undefined;
  }

  return new FakeEmbeddingProvider(app.config.get('QDRANT_VECTOR_SIZE'));
}

export function createSofiaMemoryEngine(app: FastifyInstance): SofiaMemoryEngine | undefined {
  const embeddings = createEmbeddingProvider(app);
  if (!embeddings) {
    return undefined;
  }
  return new SofiaMemoryEngine(app.aiMemory, embeddings, app.aiMemoryAudit);
}

export function createLlmProvider(app: FastifyInstance): SofiaLlmProvider | undefined {
  const provider = app.config.get('SOFIA_LLM_PROVIDER');
  if (provider === 'auto') {
    const providers = configuredLlmProviders(app).map((selected) => createSingleLlmProvider(app, selected)).filter((llm): llm is SofiaLlmProvider => Boolean(llm));
    if (providers.length === 0) {
      return undefined;
    }
    return providers.length === 1 ? providers[0] : new FallbackSofiaLlmProvider({ providers });
  }

  return createSingleLlmProvider(app, provider);
}

function createSingleLlmProvider(app: FastifyInstance, selected: ConfiguredLlmProvider): SofiaLlmProvider | undefined {
  const model = app.config.get('SOFIA_LLM_MODEL');

  if (selected === 'disabled') {
    return undefined;
  }

  if (selected === 'ollama') {
    const providers: SofiaLlmProvider[] = [];
    const cloudUrl = app.config.get('OLLAMA_CLOUD_URL');
    const cloudModel = app.config.get('OLLAMA_CLOUD_MODEL');
    const cloudApiKey = app.config.get('OLLAMA_API_KEY');
    if (cloudUrl && cloudModel && cloudApiKey) {
      providers.push(new OllamaSofiaLlmProvider({
        baseUrl: cloudUrl,
        model: cloudModel,
        apiKey: cloudApiKey,
        providerName: 'ollama_cloud',
        timeoutMs: app.config.get('OLLAMA_TIMEOUT_MS'),
      }));
    }
    const localUrl = app.config.get('OLLAMA_URL');
    // O SOFIA_LLM_MODEL é o modelo do DeepSeek; o Ollama próprio usa só o seu OLLAMA_MODEL.
    const localModel = app.config.get('OLLAMA_MODEL');
    if (localUrl && localModel) {
      providers.push(new OllamaSofiaLlmProvider({
        baseUrl: localUrl,
        model: localModel,
        timeoutMs: app.config.get('OLLAMA_TIMEOUT_MS'),
      }));
    }
    if (providers.length === 0) return undefined;
    return providers.length === 1 ? providers[0] : new FallbackSofiaLlmProvider({ providers });
  }

  if (selected === 'deepseek') {
    const apiKey = app.config.get('DEEPSEEK_API_KEY');
    return apiKey ? new OpenAiCompatibleSofiaLlmProvider({
      apiKey,
      provider: 'deepseek',
      baseUrl: DEEPSEEK_DEFAULT_BASE_URL,
      ...(model ? { model } : {}),
    }) : undefined;
  }

  return undefined;
}

function configuredLlmProviders(app: FastifyInstance): ConfiguredLlmProvider[] {
  const providers: ConfiguredLlmProvider[] = [];
  const cloudConfigured = app.config.get('OLLAMA_CLOUD_URL') && app.config.get('OLLAMA_CLOUD_MODEL') && app.config.get('OLLAMA_API_KEY');
  const localConfigured = app.config.get('OLLAMA_URL') && app.config.get('OLLAMA_MODEL');
  // D22: DeepSeek is Sofia's primary LLM and Ollama Cloud its alternative.
  if (app.config.get('DEEPSEEK_API_KEY')) providers.push('deepseek');
  if (cloudConfigured || localConfigured) providers.push('ollama');
  return providers;
}
