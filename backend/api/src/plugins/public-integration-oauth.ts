import { accessFirst } from '../access-control/require-access.js';
import { z } from 'zod';

import { successResponse } from '../core/responses.js';
import {
  DrizzleIntegrationOAuthAuditRecorder,
  DrizzleIntegrationOAuthGrantRepository,
  DrizzleIntegrationOAuthStateRepository,
  InMemoryIntegrationOAuthGrantRepository,
  InMemoryIntegrationOAuthStateRepository,
  IntegrationConnectionError,
  IntegrationCredentialCrypto,
  IntegrationOAuthCrypto,
  IntegrationOAuthPersistenceService,
} from '../integration-connections/index.js';
import {
  GoogleOAuthError,
  GoogleOAuthProvider,
  googleScopesFor,
} from '../integration-oauth/google-oauth.provider.js';
import {
  GoogleWorkspaceConsumer,
  GoogleWorkspaceError,
} from '../integration-oauth/google-workspace.consumer.js';
import { requireAuthentication } from '../security/index.js';
import { requireIntegrationScope } from './public-integration-connections.js';
import { semFiltros, documentQuery } from './openapi-request-body.js';

import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import type {
  IntegrationOAuthActorScope,
  IntegrationOAuthAuditEvent,
  IntegrationOAuthAuditOperation,
  IntegrationOAuthAuditRecorder,
  IntegrationOAuthGrantRecord,
  IntegrationOAuthTokenSet,
} from '../integration-connections/index.js';

// v1 (F0-B5): the only OAuth integration is Google Workspace (login and calendar).
const oauthProviderIds = [
  'google_workspace',
] as const;
type OAuthProviderId = typeof oauthProviderIds[number];

const providerParamsSchema = z.object({ providerId: z.enum(oauthProviderIds) });
const callbackBodySchema = z.object({
  providerId: z.enum(oauthProviderIds),
  code: z.string().trim().min(4).max(16_384),
  state: z.string().trim().min(40).max(128).regex(/^[A-Za-z0-9_-]+$/),
}).strict();
const pageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(25),
  cursor: z.string().trim().min(1).max(8_192).optional(),
});
const calendarQuerySchema = pageQuerySchema.extend({
  startAt: z.string().datetime({ offset: true }).optional(),
  endAt: z.string().datetime({ offset: true }).optional(),
}).refine(
  (value) => Boolean(value.startAt) === Boolean(value.endAt),
  { message: 'startAt and endAt must be provided together.' },
);
const calendarBodySchema = z.object({
  title: z.string().trim().min(1).max(255),
  startAt: z.string().datetime({ offset: true }),
  endAt: z.string().datetime({ offset: true }),
  timeZone: z.string().trim().min(1).max(100).optional(),
  description: z.string().max(100_000).optional(),
  location: z.string().trim().min(1).max(255).optional(),
}).strict().refine(
  (value) => Date.parse(value.startAt) < Date.parse(value.endAt),
  { message: 'Event end must be after its start.' },
);
class LogOAuthAuditRecorder implements IntegrationOAuthAuditRecorder {
  constructor(private readonly app: FastifyInstance) {}

  async record(event: IntegrationOAuthAuditEvent): Promise<void> {
    this.app.log.info({
      event: 'integration_oauth_audit',
      ...event,
      occurredAt: event.occurredAt.toISOString(),
    });
  }
}

async function resolveAccessToken(
  persistence: IntegrationOAuthPersistenceService,
  config: ConfigService,
  flights: Map<string, Promise<string>>,
  scope: IntegrationOAuthActorScope,
  providerId: OAuthProviderId,
): Promise<string> {
  const runtime = await persistence.getRuntimeTokens(scope, providerId);
  if (!runtime.grant.expiresAt || runtime.grant.expiresAt.getTime() > Date.now() + 60_000) {
    return runtime.tokens.accessToken;
  }
  if (!runtime.tokens.refreshToken) {
    throw new IntegrationConnectionError(
      'INTEGRATION_OAUTH_RECONNECT_REQUIRED',
      'The OAuth authorization must be renewed.',
      409,
    );
  }

  const key = `${scope.tenantId}:${scope.companyId}:${providerId}`;
  const current = flights.get(key);
  if (current) return current;
  const refresh = refreshAccessToken(
    persistence,
    config,
    scope,
    providerId,
    runtime.grant,
    runtime.tokens,
  ).finally(() => flights.delete(key));
  flights.set(key, refresh);
  return refresh;
}

async function refreshAccessToken(
  persistence: IntegrationOAuthPersistenceService,
  config: ConfigService,
  scope: IntegrationOAuthActorScope,
  providerId: OAuthProviderId,
  grant: IntegrationOAuthGrantRecord,
  tokens: IntegrationOAuthTokenSet,
): Promise<string> {
  if (!tokens.refreshToken) {
    throw new IntegrationConnectionError(
      'INTEGRATION_OAUTH_RECONNECT_REQUIRED',
      'The OAuth authorization must be renewed.',
      409,
    );
  }
  try {
    const refreshed = await googleProvider(config).refresh(tokens.refreshToken);
    await persistence.saveGrant(scope, {
      providerId,
      tokens: {
        accessToken: refreshed.accessToken,
        ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
        ...(refreshed.idToken ? { idToken: refreshed.idToken } : {}),
      },
      scopes: refreshed.scopes.length ? refreshed.scopes : grant.scopes,
      tokenType: refreshed.tokenType,
      expiresAt: new Date(Date.now() + refreshed.expiresInSeconds * 1000),
      operation: 'refresh',
      refreshOf: grant,
    });
    return refreshed.accessToken;
  } catch (error) {
    // Outro processo renovou, ou a pessoa ligou a conta de novo: vale o acesso que está gravado. Desligada: não vale nenhum (FIX-SEG-3, M3).
    if (error instanceof IntegrationConnectionError && error.code === 'INTEGRATION_OAUTH_GRANT_CHANGED') {
      const current = await persistence.getRuntimeTokens(scope, providerId);
      if (!current.grant.expiresAt || current.grant.expiresAt.getTime() > Date.now()) return current.tokens.accessToken;
    }
    throw normalizeProviderError(error);
  }
}

async function auditedOAuthOperation<T>(
  persistence: IntegrationOAuthPersistenceService,
  scope: IntegrationOAuthActorScope,
  providerId: OAuthProviderId,
  operation: Exclude<
    IntegrationOAuthAuditOperation,
    'authorize_start' | 'authorize_exchange' | 'refresh' | 'revoke'
  >,
  execute: () => Promise<T>,
): Promise<T> {
  try {
    const result = await execute();
    await persistence.recordRuntimeOperation(scope, providerId, operation, 'success');
    return result;
  } catch (error) {
    await persistence.recordRuntimeOperation(
      scope,
      providerId,
      operation,
      'failure',
      oauthRuntimeErrorCode(error),
    ).catch(() => undefined);
    if (error instanceof GoogleWorkspaceError) {
      throw new IntegrationConnectionError(error.code, error.message, error.statusCode);
    }
    throw error;
  }
}

function oauthRuntimeErrorCode(error: unknown): string {
  if (error instanceof IntegrationConnectionError || error instanceof GoogleWorkspaceError) {
    return error.code;
  }
  if (error instanceof GoogleOAuthError) return error.code;
  return 'INTEGRATION_OAUTH_OPERATION_FAILED';
}

function upcomingCalendarRange(): { startAt: string; endAt: string } {
  const now = new Date();
  return {
    startAt: now.toISOString(),
    endAt: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString(),
  };
}

export async function registerPublicIntegrationOAuthRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  const isTest = config.get('NODE_ENV') === 'test';
  const states = isTest
    ? new InMemoryIntegrationOAuthStateRepository()
    : new DrizzleIntegrationOAuthStateRepository(app.database);
  const grants = isTest
    ? new InMemoryIntegrationOAuthGrantRepository()
    : new DrizzleIntegrationOAuthGrantRepository(app.database);
  const audit = isTest
    ? new LogOAuthAuditRecorder(app)
    : new DrizzleIntegrationOAuthAuditRecorder(app.database);
  const persistence = new IntegrationOAuthPersistenceService({
    states,
    grants,
    audit,
    crypto: new IntegrationOAuthCrypto(new IntegrationCredentialCrypto({
      secret: config.get('JWT_SECRET'),
      keyId: 'integration-oauth-v1',
    })),
  });
  const googleWorkspace = new GoogleWorkspaceConsumer();
  const refreshFlights = new Map<string, Promise<string>>();

  app.get('/api/integration-oauth', protectedOptions({ ...listSchema, ...semFiltros() }), async (request) => {
    const scope = requireIntegrationScope(request, false);
    const values = [];
    for (const providerId of oauthProviderIds) {
      const grant = await persistence.getGrant(scope, providerId);
      if (!grant || grant.status === 'revoked') continue;
      values.push({
        providerId,
        status: grant.status === 'active' ? 'connected' : 'error',
        ...(grant.externalAccountLabel ? { accountLabel: grant.externalAccountLabel } : {}),
        grantedScopes: grant.scopes,
        ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
        connectedAt: grant.createdAt,
        updatedAt: grant.updatedAt,
      });
    }
    return successResponse(values, request.id);
  });

  app.post('/api/integration-oauth/:providerId/start', mutationOptions(config, startSchema), async (request) => {
    const scope = requireIntegrationScope(request, true);
    const { providerId } = providerParamsSchema.parse(request.params);
    const redirectUri = redirectUriFor(config);
    const scopes = scopesFor(providerId);
    const state = await persistence.createAuthorizationState(scope, {
      providerId,
      redirectUri,
      scopes,
    });
    const authorizationUrl = googleProvider(config).createAuthorizationUrl({
      capability: providerId,
      state: state.state,
      codeChallenge: state.codeChallenge,
    });
    return successResponse({ authorizationUrl, expiresAt: state.expiresAt }, request.id);
  });

  app.post('/api/integration-oauth/callback', mutationOptions(config, callbackSchema), async (request) => {
    const scope = requireIntegrationScope(request, true);
    const body = callbackBodySchema.parse(request.body);
    const pending = await persistence.consumeAuthorizationState(
      scope,
      body.providerId,
      body.state,
    );
    try {
      const tokens = await googleProvider(config).exchangeCode({
        code: body.code,
        codeVerifier: pending.codeVerifier,
      });
      const saved = await persistence.saveGrant(scope, {
        providerId: body.providerId,
        tokens: {
          accessToken: tokens.accessToken,
          ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
          ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
        },
        scopes: tokens.scopes.length ? tokens.scopes : pending.scopes,
        tokenType: tokens.tokenType,
        expiresAt: new Date(Date.now() + tokens.expiresInSeconds * 1000),
      });
      return successResponse(toConnection(saved), request.id);
    } catch (error) {
      throw normalizeProviderError(error);
    }
  });

  app.delete('/api/integration-oauth/:providerId', mutationOptions(config, disconnectSchema), async (request) => {
    const scope = requireIntegrationScope(request, true);
    const { providerId } = providerParamsSchema.parse(request.params);
    const runtime = await persistence.getRuntimeTokens(scope, providerId).catch(() => null);
    if (runtime) {
      await googleProvider(config)
        .revoke(runtime.tokens.refreshToken ?? runtime.tokens.accessToken)
        .catch((error) => app.log.warn({
          event: 'integration_oauth_remote_revoke_failed',
          providerId,
          code: error instanceof GoogleOAuthError ? error.code : 'GOOGLE_OAUTH_REVOKE_FAILED',
        }));
    }
    const disconnected = await persistence.revoke(scope, providerId);
    return successResponse({ providerId, disconnected }, request.id);
  });

  // F1-FIX14: a agenda do Google da empresa é agenda (calendar.view / calendar.create), antes do esquema.
  app.get('/api/integrations/google/calendar/events', { ...protectedOptions({ ...calendarListRouteSchema, ...documentQuery(calendarQuerySchema) }), preValidation: [requireOAuthAuthentication, accessFirst({ resource: 'calendar', action: 'view' })] }, async (request) => {
    const scope = requireIntegrationScope(request, false);
    const query = calendarQuerySchema.parse(request.query);
    const result = await auditedOAuthOperation(
      persistence,
      scope,
      'google_workspace',
      'list_events',
      async () => {
        const defaultRange = upcomingCalendarRange();
        const token = await resolveAccessToken(
          persistence, config, refreshFlights, scope, 'google_workspace',
        );
        const page = await googleWorkspace.listCalendarEvents(token, {
          calendarId: 'primary',
          limit: query.limit,
          ...(query.cursor ? { pageToken: query.cursor } : {}),
          timeMin: query.startAt ?? defaultRange.startAt,
          timeMax: query.endAt ?? defaultRange.endAt,
        });
        return {
          items: page.items.map((item) => ({
            id: item.id,
            title: item.title ?? 'Sem título',
            startAt: item.startAt ?? '',
            endAt: item.endAt ?? '',
            ...(item.location ? { location: item.location } : {}),
            ...(item.htmlLink ? { webUrl: item.htmlLink } : {}),
          })),
          ...(page.nextPageToken ? { nextCursor: page.nextPageToken } : {}),
        };
      },
    );
    return successResponse(result, request.id);
  });

  app.post('/api/integrations/google/calendar/events', { ...mutationOptions(config, calendarCreateRouteSchema), preValidation: [requireOAuthAuthentication, accessFirst({ resource: 'calendar', action: 'create' })] }, async (request) => {
    const scope = requireIntegrationScope(request, true);
    const body = calendarBodySchema.parse(request.body);
    const item = await auditedOAuthOperation(
      persistence,
      scope,
      'google_workspace',
      'create_event',
      async () => {
        const token = await resolveAccessToken(
          persistence, config, refreshFlights, scope, 'google_workspace',
        );
        const created = await googleWorkspace.createCalendarEvent(token, {
          calendarId: 'primary',
          title: body.title,
          startAt: body.startAt,
          endAt: body.endAt,
          ...(body.timeZone ? { timeZone: body.timeZone } : {}),
          ...(body.description ? { description: body.description } : {}),
          ...(body.location ? { location: body.location } : {}),
        });
        return {
          id: created.id,
          title: created.title ?? body.title,
          startAt: created.startAt ?? body.startAt,
          endAt: created.endAt ?? body.endAt,
          ...(created.location ? { location: created.location } : {}),
          ...(created.htmlLink ? { webUrl: created.htmlLink } : {}),
        };
      },
    );
    return successResponse(item, request.id);
  });
}

function scopesFor(providerId: OAuthProviderId): string[] {
  return googleScopesFor(providerId);
}

function redirectUriFor(config: ConfigService): string {
  const value = config.get('GOOGLE_REDIRECT_URI');
  if (!value) {
    throw new IntegrationConnectionError(
      'INTEGRATION_OAUTH_NOT_CONFIGURED',
      'OAuth is not configured for this provider.',
      503,
    );
  }
  return value;
}

function googleProvider(config: ConfigService): GoogleOAuthProvider {
  const clientId = config.get('GOOGLE_CLIENT_ID');
  const clientSecret = config.get('GOOGLE_CLIENT_SECRET');
  const redirectUri = config.get('GOOGLE_REDIRECT_URI');
  if (!clientId || !clientSecret || !redirectUri) {
    throw new IntegrationConnectionError('INTEGRATION_OAUTH_NOT_CONFIGURED', 'Google OAuth is not configured.', 503);
  }
  return new GoogleOAuthProvider({ clientId, clientSecret, redirectUri });
}

function toConnection(grant: Awaited<ReturnType<IntegrationOAuthPersistenceService['saveGrant']>>) {
  return {
    providerId: grant.providerId,
    status: 'connected' as const,
    ...(grant.externalAccountLabel ? { accountLabel: grant.externalAccountLabel } : {}),
    grantedScopes: grant.scopes,
    ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
    connectedAt: grant.createdAt,
    updatedAt: grant.updatedAt,
  };
}

function normalizeProviderError(error: unknown): Error {
  if (error instanceof GoogleOAuthError) {
    return new IntegrationConnectionError(error.code, error.message, error.statusCode);
  }
  return error instanceof Error
    ? error
    : new IntegrationConnectionError('INTEGRATION_OAUTH_EXCHANGE_FAILED', 'OAuth exchange failed.', 502);
}

function mutationOptions(config: ConfigService, schema: Record<string, unknown>) {
  return {
    schema,
    preValidation: requireOAuthAuthentication,
    config: {
      rateLimit: {
        max: Math.min(config.get('RATE_LIMIT_MAX'), 10),
        timeWindow: config.get('RATE_LIMIT_WINDOW'),
      },
    },
  };
}

function protectedOptions(schema: Record<string, unknown>) {
  return { schema, preValidation: requireOAuthAuthentication };
}

async function requireOAuthAuthentication(
  request: Parameters<typeof requireAuthentication>[0],
): Promise<void> {
  requireAuthentication(request);
}

const authSchema = {
  tags: ['integrations'],
  security: [{ bearerAuth: [] }],
};
const listSchema = authSchema;
const startSchema = authSchema;
const callbackSchema = authSchema;
const disconnectSchema = authSchema;
const pageQueryProperties = {
  limit: { type: 'integer', minimum: 1, maximum: 50, default: 25 },
  cursor: { type: 'string', minLength: 1, maxLength: 8192 },
} as const;
const calendarListRouteSchema = {
  ...authSchema,
  querystring: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...pageQueryProperties,
      startAt: { type: 'string', format: 'date-time' },
      endAt: { type: 'string', format: 'date-time' },
    },
  },
};
const calendarCreateRouteSchema = {
  ...authSchema,
  body: {
    type: 'object',
    required: ['title', 'startAt', 'endAt'],
    additionalProperties: false,
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 255 },
      startAt: { type: 'string', format: 'date-time' },
      endAt: { type: 'string', format: 'date-time' },
      timeZone: { type: 'string', minLength: 1, maxLength: 100 },
      description: { type: 'string', maxLength: 100000 },
      location: { type: 'string', minLength: 1, maxLength: 255 },
    },
  },
};
