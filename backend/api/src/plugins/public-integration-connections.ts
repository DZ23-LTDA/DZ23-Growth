import { z } from 'zod';

import { successResponse } from '../core/responses.js';
import {
  DrizzleIntegrationAuditRecorder,
  DrizzleIntegrationConnectionRepository,
  EmailIntegrationConsumer,
  InMemoryIntegrationConnectionRepository,
  IntegrationConnectionError,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
  integrationProviderIds,
} from '../integration-connections/index.js';
import { archiveMetaRoute, assertMetaNumberFree, metaNumberToClaim } from '../routes/whatsapp/whatsapp-connection.handlers.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { openNotasConnectionOptionsFrom } from '../fiscal/providers/runtime.js';
import { inMemoryWhatsAppNumbers } from '../whatsapp/whatsapp-number-claims.js';
import { semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FiscalProviderRegistryEnv } from '../fiscal/providers/registry.js';
import type {
  IntegrationActorContext,
  IntegrationAuditEvent,
  IntegrationAuditRecorder,
} from '../integration-connections/index.js';
import type { ConfigService } from '../config/config.service.js';

declare module 'fastify' {
  interface FastifyInstance {
    integrationConnections: IntegrationConnectionService;
  }
}

const providerParamsSchema = z.object({ providerId: z.enum(integrationProviderIds) });
const credentialsBodySchema = z.object({
  apiKey: z.string().trim().min(8).max(8192),
  baseUrl: z.string().url().max(2048).optional(),
});
const resendCredentialsBodySchema = z.object({
  credentials: z.object({
    apiKey: z.string().trim().min(8).max(8192),
    fromEmail: z.string().trim().email().max(320),
    fromName: z.string().trim().min(1).max(200).optional(),
  }).strict(),
});
const smtpCredentialsBodySchema = z.object({
  credentials: z.object({
    host: z.string().trim().min(1).max(253),
    port: z.coerce.number().int().min(1).max(65_535),
    secure: z.boolean(),
    username: z.string().trim().min(1).max(320),
    password: z.string().min(1).max(8192),
    fromEmail: z.string().trim().email().max(320),
    fromName: z.string().trim().min(1).max(200).optional(),
  }).strict(),
});
const ollamaCredentialsBodySchema = z.object({
  credentials: z.object({
    baseUrl: z.string().url().max(2048).optional(),
    model: z.string().trim().min(1).max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/),
    bearerToken: z.string().trim().min(16).max(8192)
      .regex(/^\S+$/)
      .refine((value) => Array.from(value).every((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code >= 33 && code !== 127;
      })),
  }).strict(),
});
// O formato do RNTRC é conferido no provedor (mensagem clara em português), não aqui.
const focusCredentialsBodySchema = z.object({
  credentials: z.object({
    apiKey: z.string().trim().min(8).max(8192),
    rntrc: z.string().trim().min(1).max(64).optional(),
  }).strict(),
});
const metaWhatsAppCredentialsBodySchema = z.object({
  credentials: z.object({
    accessToken: z.string().trim().min(16).max(8192),
    phoneNumberId: z.string().trim().min(1).max(128),
    wabaId: z.string().trim().min(1).max(128),
    verifyToken: z.string().trim().min(16).max(8192),
    appSecret: z.string().trim().min(16).max(8192),
  }).strict(),
});
const emailSendBodySchema = z.object({
  to: z.string().trim().email().max(320),
  subject: z.string().trim().min(1).max(998),
  text: z.string().min(1).max(524_288),
  html: z.string().min(1).max(2_097_152).optional(),
}).strict();
class LogIntegrationAuditRecorder implements IntegrationAuditRecorder {
  constructor(private readonly app: FastifyInstance) {}

  async record(event: IntegrationAuditEvent): Promise<void> {
    this.app.log.info({
      event: 'integration_connection_audit',
      ...event,
      occurredAt: event.occurredAt.toISOString(),
    });
  }
}

export async function registerPublicIntegrationConnectionRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  const isTest = config.get('NODE_ENV') === 'test';
  const audit = isTest
    ? new LogIntegrationAuditRecorder(app)
    : new DrizzleIntegrationAuditRecorder(app.database);
  const repository = isTest
    ? new InMemoryIntegrationConnectionRepository(inMemoryWhatsAppNumbers(app.database), audit)
    : new DrizzleIntegrationConnectionRepository(app.database);
  app.decorate('integrationConnections', new IntegrationConnectionService({
    repository,
    audit,
    crypto: new IntegrationCredentialCrypto({
      secret: config.get('JWT_SECRET'),
      keyId: 'integration-v1',
    }),
    // F4-D5: o emissor fiscal (open_notas_br) confere a chave contra o CNPJ da matriz da empresa.
    providers: new IntegrationProviderRegistry({
      openNotas: openNotasConnectionOptionsFrom({ env: config.env as unknown as FiscalProviderRegistryEnv, database: app.database }),
    }),
    whatsAppNumberOf: (scope, result) => metaNumberToClaim(app, scope, result.phoneNumber),
    onPhase: (event) => app.log.info({
      event: 'integration_connection_phase',
      ...event,
    }),
  }));
  const emailConsumer = new EmailIntegrationConsumer({
    connections: app.integrationConnections,
  });

  app.get('/api/integration-connections', { schema: { ...listSchema, ...semFiltros() } }, async (request) => {
    const scope = requireIntegrationScope(request, false);
    return successResponse(await app.integrationConnections.list(scope), request.id);
  });

  app.put('/api/integration-connections/:providerId', mutationOptions(config, saveSchema), async (request) => {
    const scope = requireIntegrationScope(request, true);
    const { providerId } = providerParamsSchema.parse(request.params);
    const body = credentialsBodySchema.parse(request.body);
    const connection = await app.integrationConnections.save(scope, providerId, {
      apiKey: body.apiKey,
      ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}),
    });
    return successResponse(connection, request.id);
  });

  app.put('/api/integration-connections/meta_whatsapp/credentials', mutationOptions(config, metaWhatsAppCredentialSchema), async (request) => {
    // Authenticate and authorize before returning the policy decision so the route
    // cannot become an account-discovery oracle.
    const scope = requireIntegrationScope(request, true);
    // F7-B1 (R-F7-01): a empresa conecta o número DELA; o de suporte da DZ23 e o que já atende outra empresa são recusados.
    const { credentials } = metaWhatsAppCredentialsBodySchema.parse(request.body);
    await assertMetaNumberFree(app, scope, credentials.phoneNumberId);
    return successResponse(await app.integrationConnections.saveCredentialSet(scope, 'meta_whatsapp', { credentials }), request.id);
  });

  app.put('/api/integration-connections/resend/credentials', mutationOptions(config, resendCredentialSchema), async (request) => {
    const scope = requireIntegrationScope(request, true);
    const body = resendCredentialsBodySchema.parse(request.body);
    const credentials = {
      apiKey: body.credentials.apiKey,
      fromEmail: body.credentials.fromEmail,
      ...(body.credentials.fromName ? { fromName: body.credentials.fromName } : {}),
    };
    return successResponse(
      await app.integrationConnections.saveCredentialSet(scope, 'resend', { credentials }),
      request.id,
    );
  });

  app.put('/api/integration-connections/smtp/credentials', mutationOptions(config, smtpCredentialSchema), async (request) => {
    const scope = requireIntegrationScope(request, true);
    const body = smtpCredentialsBodySchema.parse(request.body);
    const credentials = {
      host: body.credentials.host,
      port: String(body.credentials.port),
      secure: String(body.credentials.secure),
      username: body.credentials.username,
      password: body.credentials.password,
      fromEmail: body.credentials.fromEmail,
      ...(body.credentials.fromName ? { fromName: body.credentials.fromName } : {}),
    };
    return successResponse(
      await app.integrationConnections.saveCredentialSet(scope, 'smtp', { credentials }),
      request.id,
    );
  });

  app.put('/api/integration-connections/ollama_cloud/credentials', mutationOptions(config, ollamaCredentialSchema), async (request) => {
    const scope = requireIntegrationScope(request, true);
    const body = ollamaCredentialsBodySchema.parse(request.body);
    return successResponse(
      await app.integrationConnections.saveCredentialSet(scope, 'ollama_cloud', {
        credentials: {
          model: body.credentials.model,
          bearerToken: body.credentials.bearerToken,
        },
        ...(body.credentials.baseUrl ? { baseUrl: body.credentials.baseUrl } : {}),
      }),
      request.id,
    );
  });

  // F4-H6 + FIX-O8: o papel (dono/administrador) é conferido no preValidation comum (`mutationOptions`), ANTES do corpo.
  app.put('/api/integration-connections/focus_nfe/credentials', mutationOptions(config, focusCredentialSchema), async (request) => {
    const scope = requireIntegrationScope(request, true);
    const body = focusCredentialsBodySchema.parse(request.body);
    return successResponse(
      await app.integrationConnections.saveCredentialSet(scope, 'focus_nfe', {
        credentials: {
          apiKey: body.credentials.apiKey,
          ...(body.credentials.rntrc ? { rntrc: body.credentials.rntrc } : {}),
        },
      }),
      request.id,
    );
  });

  app.post('/api/integration-connections/:providerId/emails', mutationOptions(config, emailSendSchema), async (request) => {
    const scope = requireIntegrationScope(request, true);
    const { providerId } = providerParamsSchema.parse(request.params);
    if (providerId !== 'resend' && providerId !== 'smtp') {
      throw new IntegrationConnectionError(
        'EMAIL_PROVIDER_UNSUPPORTED',
        'This provider does not support email delivery.',
        400,
      );
    }
    const body = emailSendBodySchema.parse(request.body);
    const message = {
      to: body.to,
      subject: body.subject,
      text: body.text,
      ...(body.html ? { html: body.html } : {}),
    };
    const result = providerId === 'resend'
      ? await emailConsumer.sendResendEmail(scope, message)
      : await emailConsumer.sendSmtpEmail(scope, message);
    return successResponse(result, request.id);
  });

  app.post('/api/integration-connections/:providerId/test', mutationOptions(config, itemSchema), async (request) => {
    const scope = requireIntegrationScope(request, true);
    const { providerId } = providerParamsSchema.parse(request.params);
    return successResponse(await app.integrationConnections.test(scope, providerId), request.id);
  });

  app.delete('/api/integration-connections/:providerId', mutationOptions(config, disconnectSchema), async (request) => {
    const scope = requireIntegrationScope(request, true);
    const { providerId } = providerParamsSchema.parse(request.params);
    if (providerId === 'meta_whatsapp') await archiveMetaRoute(app, scope);
    await app.integrationConnections.disconnect(scope, providerId);
    return successResponse({ providerId, disconnected: true }, request.id);
  });

}

export function requireIntegrationScope(request: FastifyRequest, write: boolean): IntegrationActorContext {
  const actor = requireAuthentication(request);
  const membership = request.membershipContext;
  const companyId = membership?.companyId
    ?? (membership?.allowedCompanyIds.length === 1 ? membership.allowedCompanyIds[0] : undefined);
  if (!membership || !companyId || !membership.allowedCompanyIds.includes(companyId)) {
    throw new IntegrationConnectionError(
      'INTEGRATION_COMPANY_CONTEXT_REQUIRED',
      'An authorized company context is required.',
      403,
    );
  }
  if (write) {
    const companyAdmin = membership.companyId === companyId
      && (membership.companyRole === 'company_owner' || membership.companyRole === 'company_admin');
    const tenantAdmin = membership.tenantRole === 'tenant_owner'
      || membership.tenantRole === 'tenant_admin'
      || membership.tenantRole === 'platform_owner';
    if (!companyAdmin && !tenantAdmin) {
      throw new IntegrationConnectionError(
        'INTEGRATION_MANAGEMENT_FORBIDDEN',
        'Only an owner or administrator can manage integrations.',
        403,
      );
    }
  }
  requirePermission(request, write ? 'workspace:data:write' : 'workspace:data:read', {
    tenantId: membership.tenantId,
    companyId,
    scope: 'company',
  });
  return { tenantId: membership.tenantId, companyId, actorId: actor.id };
}

function mutationOptions(config: ConfigService, schema: Record<string, unknown>) {
  return {
    schema,
    preParsing: async (request: FastifyRequest, _reply: unknown, payload: NodeJS.ReadableStream) => {
      logIntegrationRequestPhase(request, 'body_parsing_started');
      return payload;
    },
    // FIX-O8 (item 13): toda rota de gravação confere o papel (dono/administrador) ANTES da validação do corpo — 403, nunca o 400
    // do corpo para quem não pode gravar (o mesmo que a F4-H6 fez na credencial da Focus).
    preValidation: async (request: FastifyRequest) => {
      logIntegrationRequestPhase(request, 'body_parsing_completed');
      requireIntegrationAuthentication(request);
      requireIntegrationScope(request, true);
      logIntegrationRequestPhase(request, 'route_authentication_completed');
    },
    preHandler: async (request: FastifyRequest) => {
      logIntegrationRequestPhase(request, 'rate_limit_completed');
    },
    config: {
      rateLimit: {
        max: Math.min(config.get('RATE_LIMIT_MAX'), 20),
        timeWindow: config.get('RATE_LIMIT_WINDOW'),
      },
    },
  };
}

function logIntegrationRequestPhase(request: FastifyRequest, phase: string): void {
  request.log.info({
    event: 'integration_connection_request_phase',
    phase,
    requestId: request.id,
  });
}

function requireIntegrationAuthentication(
  request: Parameters<typeof requireAuthentication>[0],
): void {
  requireAuthentication(request);
}

const envelopeSchema = (data: Record<string, unknown>) => ({
  type: 'object',
  required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
  properties: {
    success: { type: 'boolean' },
    data: { type: 'object', properties: data },
    error: { type: ['object', 'null'] },
    meta: { type: 'object' },
    requestId: { type: 'string' },
    timestamp: { type: 'string' },
  },
});

const connectionProperties = {
  id: { type: 'string', format: 'uuid' },
  tenantId: { type: 'string' },
  companyId: { type: 'string' },
  providerId: { type: 'string', enum: integrationProviderIds },
  status: { type: 'string', enum: ['connected', 'error'] },
  managed: { type: 'boolean', description: 'Ligada pelo DZ23: não pode ser trocada, testada nem removida (409 INTEGRATION_CONNECTION_MANAGED)' },
  baseUrl: { type: 'string' },
  lastTestedAt: { type: 'string', format: 'date-time' },
  lastErrorCode: { type: 'string' },
  createdAt: { type: 'string', format: 'date-time' },
  updatedAt: { type: 'string', format: 'date-time' },
  webhookPath: { type: 'string' },
} as const;

const itemSchema = {
  tags: ['integrations'],
  security: [{ bearerAuth: [] }],
  response: { 200: envelopeSchema(connectionProperties) },
};
const saveSchema = {
  ...itemSchema,
  body: {
    type: 'object',
    required: ['apiKey'],
    additionalProperties: false,
    properties: {
      apiKey: { type: 'string', minLength: 8, maxLength: 8192 },
      baseUrl: { type: 'string', format: 'uri', maxLength: 2048 },
    },
  },
};
const metaWhatsAppCredentialSchema = {
  ...itemSchema,
  body: {
    type: 'object',
    required: ['credentials'],
    additionalProperties: false,
    properties: {
      credentials: {
        type: 'object',
        required: ['accessToken', 'phoneNumberId', 'wabaId', 'verifyToken', 'appSecret'],
        additionalProperties: false,
        properties: {
          accessToken: { type: 'string', minLength: 16, maxLength: 8192 },
          phoneNumberId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' },
          wabaId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' },
          verifyToken: { type: 'string', minLength: 16, maxLength: 8192 },
          appSecret: { type: 'string', minLength: 16, maxLength: 8192 },
        },
      },
    },
  },
};
const resendCredentialSchema = {
  ...itemSchema,
  body: {
    type: 'object',
    required: ['credentials'],
    additionalProperties: false,
    properties: {
      credentials: {
        type: 'object',
        required: ['apiKey', 'fromEmail'],
        additionalProperties: false,
        properties: {
          apiKey: { type: 'string', minLength: 8, maxLength: 8192 },
          fromEmail: { type: 'string', format: 'email', maxLength: 320 },
          fromName: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
  },
};
const focusCredentialSchema = {
  ...itemSchema,
  body: {
    type: 'object',
    required: ['credentials'],
    additionalProperties: false,
    properties: {
      credentials: {
        type: 'object',
        required: ['apiKey'],
        additionalProperties: false,
        properties: {
          apiKey: { type: 'string', minLength: 8, maxLength: 8192 },
          rntrc: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  },
};
const smtpCredentialSchema = {
  ...itemSchema,
  body: {
    type: 'object',
    required: ['credentials'],
    additionalProperties: false,
    properties: {
      credentials: {
        type: 'object',
        required: ['host', 'port', 'secure', 'username', 'password', 'fromEmail'],
        additionalProperties: false,
        properties: {
          host: { type: 'string', minLength: 1, maxLength: 253 },
          port: { type: 'integer', minimum: 1, maximum: 65535 },
          secure: { type: 'boolean' },
          username: { type: 'string', minLength: 1, maxLength: 320 },
          password: { type: 'string', minLength: 1, maxLength: 8192 },
          fromEmail: { type: 'string', format: 'email', maxLength: 320 },
          fromName: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
  },
};
const ollamaCredentialSchema = {
  ...itemSchema,
  body: {
    type: 'object',
    required: ['credentials'],
    additionalProperties: false,
    properties: {
      credentials: {
        type: 'object',
        required: ['model', 'bearerToken'],
        additionalProperties: false,
        properties: {
          baseUrl: { type: 'string', format: 'uri', maxLength: 2048 },
          model: {
            type: 'string',
            minLength: 1,
            maxLength: 200,
            pattern: '^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$',
          },
          bearerToken: {
            type: 'string',
            minLength: 16,
            maxLength: 8192,
            pattern: '^[^\\s\\u0000-\\u001F\\u007F]+$',
          },
        },
      },
    },
  },
};
const emailSendSchema = {
  tags: ['integrations'],
  security: [{ bearerAuth: [] }],
  body: {
    type: 'object',
    required: ['to', 'subject', 'text'],
    additionalProperties: false,
    properties: {
      to: { type: 'string', format: 'email', maxLength: 320 },
      subject: { type: 'string', minLength: 1, maxLength: 998 },
      text: { type: 'string', minLength: 1, maxLength: 524288 },
      html: { type: 'string', minLength: 1, maxLength: 2097152 },
    },
  },
  response: {
    200: envelopeSchema({
      id: { type: 'string' },
      accepted: { type: 'boolean' },
      provider: { type: 'string', enum: ['resend', 'smtp'] },
    }),
  },
};
const listSchema = {
  tags: ['integrations'],
  security: [{ bearerAuth: [] }],
  response: {
    200: {
      ...envelopeSchema({}),
      properties: {
        ...envelopeSchema({}).properties,
        data: { type: 'array', items: { type: 'object', properties: connectionProperties } },
      },
    },
  },
};
const disconnectSchema = {
  tags: ['integrations'],
  security: [{ bearerAuth: [] }],
  response: {
    200: envelopeSchema({
      providerId: { type: 'string', enum: integrationProviderIds },
      disconnected: { type: 'boolean' },
    }),
  },
};
