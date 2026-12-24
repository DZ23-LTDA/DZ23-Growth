import {
  handleConnectEvolutionInstance,
  handleActivateEvolutionInstance,
  handleActivateMetaSofia,
  handleDeleteEvolutionInstance,
  handleDeleteMetaConnection,
  handleDisconnectEvolutionInstance,
  handleGetEvolutionConnectionState,
  handleSendWhatsAppTestMessage,
  handleWhatsAppRuntimeStatus,
  handleGetWhatsAppChannelPreference,
  handleSetWhatsAppChannelPreference,
} from '../routes/whatsapp/index.js';
import { requireAccess } from '../access-control/require-access.js';
import { requireAuthentication } from '../security/index.js';
import { EvolutionInstanceClient } from '../whatsapp/evolution-instance.client.js';
import { DrizzleEvolutionTenantInstanceRepository } from '../whatsapp/evolution-tenant-instance.repository.js';
import { EvolutionTenantInstanceService } from '../whatsapp/evolution-tenant-instance.service.js';
import { InMemoryEvolutionTenantInstanceRepository } from '../whatsapp/in-memory-evolution-tenant-instance.repository.js';
import { inMemoryWhatsAppNumbers } from '../whatsapp/whatsapp-number-claims.js';
import { semFiltros } from './openapi-request-body.js';

import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/config.service.js';

declare module 'fastify' {
  interface FastifyInstance {
    evolutionTenantInstances: EvolutionTenantInstanceService;
  }
}

export async function registerPublicWhatsAppRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  const webhookSecret = config.get('EVOLUTION_WEBHOOK_SECRET');
  const evolutionApiKey = config.get('EVOLUTION_API_KEY');
  const instanceNamespaceSecret = evolutionApiKey ?? webhookSecret;
  const repository = config.get('NODE_ENV') === 'test'
    ? new InMemoryEvolutionTenantInstanceRepository(inMemoryWhatsAppNumbers(app.database))
    : new DrizzleEvolutionTenantInstanceRepository(app.database);
  app.decorate('evolutionTenantInstances', new EvolutionTenantInstanceService(
    repository,
    new EvolutionInstanceClient({
      baseUrl: config.get('EVOLUTION_URL'),
      apiKey: evolutionApiKey,
    }),
    {
      webhookUrl: `${config.get('API_PUBLIC_URL').replace(/\/+$/u, '')}/api/webhooks/evolution/whatsapp`,
      ...(webhookSecret ? { webhookSecret } : {}),
      ...(instanceNamespaceSecret ? { instanceNamespaceSecret } : {}),
    },
  ));
  app.get('/api/whatsapp/status', { schema: semFiltros() }, async (request) => handleWhatsAppRuntimeStatus(request, app));
  app.post('/api/whatsapp/test-message', {
    schema: whatsappOutboundSchema,
    // F1-FIX13: o perfil de acesso decide antes da validação do corpo pelo esquema (403, não 400).
    preValidation: async (request) => {
      requireAuthentication(request);
      await requireAccess(request, { resource: 'inbox', action: 'create' });
    },
    config: { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 30), timeWindow: config.get('RATE_LIMIT_WINDOW') } },
  }, async (request) => handleSendWhatsAppTestMessage(request, app));
  app.get('/api/whatsapp/channel-preference', { schema: semFiltros() }, async (request) => handleGetWhatsAppChannelPreference(request, app));
  app.put('/api/whatsapp/channel-preference', async (request) => handleSetWhatsAppChannelPreference(request, app));

  const mutationOptions = (schema: Record<string, unknown>) => ({
    schema,
    config: {
      rateLimit: {
        max: Math.min(config.get('RATE_LIMIT_MAX'), 20),
        timeWindow: config.get('RATE_LIMIT_WINDOW'),
      },
    },
  });

  app.post('/api/whatsapp/evolution/connect', mutationOptions(evolutionConnectSchema), async (request) => handleConnectEvolutionInstance(request, app));
  app.get('/api/whatsapp/evolution/connection-state', { schema: { ...evolutionStateSchema, ...semFiltros() } }, async (request) => handleGetEvolutionConnectionState(request, app));
  app.post('/api/whatsapp/evolution/activate', mutationOptions(evolutionActivateSchema), async (request) => handleActivateEvolutionInstance(request, app));
  app.post('/api/whatsapp/meta/activate', mutationOptions(metaActivateSchema), async (request) => handleActivateMetaSofia(request, app));
  app.delete('/api/whatsapp/meta/connection', mutationOptions(metaDeleteSchema), async (request) => handleDeleteMetaConnection(request, app));
  app.post('/api/whatsapp/evolution/disconnect', mutationOptions(evolutionDisconnectSchema), async (request) => handleDisconnectEvolutionInstance(request, app));
  app.delete('/api/whatsapp/evolution/instance', mutationOptions(evolutionDeleteSchema), async (request) => handleDeleteEvolutionInstance(request, app));
}

const evolutionInstanceProperties = {
  instanceName: { type: 'string' },
} as const;

const whatsappOutboundSchema = {
  tags: ['whatsapp'],
  security: [{ bearerAuth: [] }],
  summary: 'Send a tenant-scoped WhatsApp text or stored attachment',
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['to'],
    properties: {
      provider: { type: 'string', enum: ['meta_whatsapp', 'evolution'] },
      channelKey: { type: 'string', minLength: 1, maxLength: 160 },
      to: { type: 'string', minLength: 8, maxLength: 32 },
      text: { type: 'string', maxLength: 1000, default: '' },
      mediaAssetId: { type: 'string', format: 'uuid' },
    },
    anyOf: [{ required: ['text'] }, { required: ['mediaAssetId'] }],
  },
};

const errorResponseSchema = {
  type: 'object',
  required: ['success', 'error', 'requestId', 'timestamp'],
  properties: {
    success: { type: 'boolean', const: false },
    error: {
      type: 'object',
      required: ['code', 'message'],
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
      },
    },
    requestId: { type: 'string' },
    timestamp: { type: 'string' },
  },
} as const;

const evolutionErrorResponses = {
  401: errorResponseSchema,
  403: errorResponseSchema,
  404: errorResponseSchema,
  409: errorResponseSchema,
  429: errorResponseSchema,
  502: errorResponseSchema,
  503: errorResponseSchema,
  504: errorResponseSchema,
} as const;

const evolutionConnectSchema = {
  tags: ['whatsapp'],
  security: [{ bearerAuth: [] }],
  summary: 'Create or reconnect the authenticated company Evolution instance',
  response: {
    200: responseSchema({
      ...evolutionInstanceProperties,
      state: { type: 'string', enum: ['open', 'connecting', 'close', 'unknown'] },
      qrCode: { type: 'string' },
      pairingCode: { type: 'string' },
    }, ['instanceName', 'state']),
    ...evolutionErrorResponses,
  },
};

const evolutionStateSchema = {
  tags: ['whatsapp'],
  security: [{ bearerAuth: [] }],
  summary: 'Read the authenticated company Evolution connection state',
  response: {
    200: responseSchema({
      ...evolutionInstanceProperties,
      state: { type: 'string', enum: ['open', 'connecting', 'close', 'unknown'] },
      connected: { type: 'boolean' },
      connectedPhoneNumber: { type: 'string', pattern: '^\\+[1-9]\\d{7,14}$' },
    }, ['instanceName', 'state', 'connected']),
    ...evolutionErrorResponses,
  },
};

const evolutionDisconnectSchema = {
  tags: ['whatsapp'],
  security: [{ bearerAuth: [] }],
  summary: 'Idempotently disconnect the authenticated company Evolution instance',
  response: {
    200: responseSchema({ ...evolutionInstanceProperties, disconnected: { type: 'boolean' } }, ['instanceName', 'disconnected']),
    ...evolutionErrorResponses,
  },
};

const evolutionActivateSchema = {
  tags: ['whatsapp'],
  security: [{ bearerAuth: [] }],
  summary: 'Enable Sofia auto-reply after the company Evolution instance is open',
  response: {
    200: responseSchema({ ...evolutionInstanceProperties, active: { type: 'boolean' } }, ['instanceName', 'active']),
    ...evolutionErrorResponses,
  },
};

const metaActivateSchema = {
  tags: ['whatsapp'],
  security: [{ bearerAuth: [] }],
  summary: 'Enable Sofia auto-reply for the authenticated company Meta WhatsApp connection',
  response: {
    200: responseSchema({ phoneNumberId: { type: 'string' }, active: { type: 'boolean' } }, ['phoneNumberId', 'active']),
    ...evolutionErrorResponses,
  },
};

const metaDeleteSchema = {
  tags: ['whatsapp'],
  security: [{ bearerAuth: [] }],
  summary: 'Delete the authenticated company Meta WhatsApp connection and archive its Sofia route',
  response: {
    200: responseSchema({ providerId: { type: 'string', const: 'meta_whatsapp' }, deleted: { type: 'boolean' } }, ['providerId', 'deleted']),
    ...evolutionErrorResponses,
  },
};

const evolutionDeleteSchema = {
  tags: ['whatsapp'],
  security: [{ bearerAuth: [] }],
  summary: 'Idempotently delete the authenticated company Evolution instance',
  response: {
    200: responseSchema({ ...evolutionInstanceProperties, deleted: { type: 'boolean' } }, ['instanceName', 'deleted']),
    ...evolutionErrorResponses,
  },
};

function responseSchema(properties: Record<string, unknown>, required: string[]) {
  return {
    type: 'object',
    required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
    properties: {
      success: { type: 'boolean' },
      data: { type: 'object', required, properties },
      error: { type: ['object', 'null'] },
      meta: { type: 'object' },
      requestId: { type: 'string' },
      timestamp: { type: 'string' },
    },
  };
}
