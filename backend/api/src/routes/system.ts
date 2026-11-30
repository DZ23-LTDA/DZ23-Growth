import type { FastifyInstance } from 'fastify';
import { errorResponse, successResponse } from '../core/responses.js';
import type { AiMemoryAuditHealthStatus, AiMemoryHealthStatus } from '../ai/memory/index.js';
import type { SofiaForgetAuditHealthStatus, SofiaForgetIdempotencyHealthStatus } from '../ai/sofia/index.js';
import type {
  AccountFlowHealthStatus,
  AuthAttemptHealthStatus,
  AuthSessionAuditHealthStatus,
  CredentialHealthStatus,
  SessionHealthStatus,
} from '../auth/index.js';
import type { BillingHealthStatus } from '../billing/index.js';
import type { CompanyHealthStatus } from '../companies/index.js';
import type { ConfigService } from '../config/config.service.js';
import type { DatabaseHealthStatus } from '../database/index.js';
import type { MembershipHealthStatus } from '../membership/index.js';
import type { RedisHealthStatus } from '../redis/index.js';
import type { StorageAuditHealthStatus, StorageHealthStatus } from '../storage/index.js';
import type { UserHealthStatus } from '../users/index.js';
import { requireInternalService } from '../security/index.js';

type SystemStatus = {
  status: 'ok' | 'live' | 'ready';
  uptime: number;
  version: string;
  build: string;
  environment: string;
  timestamp: string;
  database?: DatabaseHealthStatus;
  redis?: RedisHealthStatus;
  storage?: StorageHealthStatus;
  storageAudit?: StorageAuditHealthStatus;
  aiMemory?: AiMemoryHealthStatus;
  aiMemoryAudit?: AiMemoryAuditHealthStatus;
  sofiaForgetAudit?: SofiaForgetAuditHealthStatus;
  sofiaForgetIdempotency?: SofiaForgetIdempotencyHealthStatus;
  credentials?: CredentialHealthStatus;
  authAttempts?: AuthAttemptHealthStatus;
  accountFlows?: AccountFlowHealthStatus;
  authSessionAudit?: AuthSessionAuditHealthStatus;
  sessions?: SessionHealthStatus;
  users?: UserHealthStatus;
  membership?: MembershipHealthStatus;
  companies?: CompanyHealthStatus;
  billing?: BillingHealthStatus | {
    status: 'ready';
    repository: 'direct';
    databaseStatus: 'disconnected';
    checkoutProvider: 'none';
    checkoutEnvironment: 'unknown';
    checkoutGateway: 'not_configured';
    stripeGateway: 'configured' | 'not_configured';
    stripeEnvironment: 'test' | 'live' | 'unknown';
    checkedAt: string;
  };
}

type PublicReadinessStatus = {
  status: 'ready' | 'not_ready';
  version: string;
  build: string;
  timestamp: string;
};

function systemPayload(
  config: ConfigService,
  status: SystemStatus['status'],
  database?: DatabaseHealthStatus,
  redis?: RedisHealthStatus,
  storage?: StorageHealthStatus,
  storageAudit?: StorageAuditHealthStatus,
  aiMemory?: AiMemoryHealthStatus,
  aiMemoryAudit?: AiMemoryAuditHealthStatus,
  sofiaForgetAudit?: SofiaForgetAuditHealthStatus,
  sofiaForgetIdempotency?: SofiaForgetIdempotencyHealthStatus,
  credentials?: CredentialHealthStatus,
  authAttempts?: AuthAttemptHealthStatus,
  accountFlows?: AccountFlowHealthStatus,
  authSessionAudit?: AuthSessionAuditHealthStatus,
  sessions?: SessionHealthStatus,
  users?: UserHealthStatus,
  membership?: MembershipHealthStatus,
  companies?: CompanyHealthStatus,
  billing?: SystemStatus['billing'],
): SystemStatus {
  const env = config.env;

  return {
    status,
    uptime: process.uptime(),
    version: env.SERVICE_VERSION,
    build: env.BUILD_SHA,
    environment: env.NODE_ENV,
    timestamp: new Date().toISOString(),
    ...(database ? { database } : {}),
    ...(redis ? { redis } : {}),
    ...(storage ? { storage } : {}),
    ...(storageAudit ? { storageAudit } : {}),
    ...(aiMemory ? { aiMemory } : {}),
    ...(aiMemoryAudit ? { aiMemoryAudit } : {}),
    ...(sofiaForgetAudit ? { sofiaForgetAudit } : {}),
    ...(sofiaForgetIdempotency ? { sofiaForgetIdempotency } : {}),
    ...(credentials ? { credentials } : {}),
    ...(authAttempts ? { authAttempts } : {}),
    ...(accountFlows ? { accountFlows } : {}),
    ...(authSessionAudit ? { authSessionAudit } : {}),
    ...(sessions ? { sessions } : {}),
    ...(users ? { users } : {}),
    ...(membership ? { membership } : {}),
    ...(companies ? { companies } : {}),
    ...(billing ? { billing } : {}),
  };
}

export async function registerSystemRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  app.get('/api/internal/rotation-verifier/probe', {
    preHandler: async (request) => { requireInternalService(request); },
    schema: {
      tags: ['system'],
      response: {
        200: {
          type: 'object',
          required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              required: ['status', 'purpose', 'serviceName', 'build'],
              properties: {
                status: { type: 'string', const: 'authenticated' },
                purpose: { type: 'string', const: 'rotation-verifier' },
                serviceName: { type: 'string' },
                build: { type: 'string' },
              },
            },
            error: { type: 'null' },
            meta: { type: 'object', additionalProperties: true },
            requestId: { type: 'string' },
            timestamp: { type: 'string' },
          },
        },
      },
    },
  }, async (request) => {
    const identity = requireInternalService(request);
    return successResponse({
      status: 'authenticated' as const,
      purpose: 'rotation-verifier' as const,
      serviceName: identity.serviceName,
      build: config.get('BUILD_SHA'),
    }, request.id);
  });

  app.get('/api/health', {
    schema: {
      tags: ['system'],
      response: {
        200: {
          type: 'object',
          required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              additionalProperties: true,
            },
            error: { type: 'null' },
            meta: {
              type: 'object',
              additionalProperties: true,
            },
            requestId: { type: 'string' },
            timestamp: { type: 'string' },
          },
        },
      },
    },
  }, async (request) => successResponse(systemPayload(config, 'ok'), request.id));

  app.get('/api/live', {
    schema: {
      tags: ['system'],
    },
  }, async (request) => successResponse(systemPayload(config, 'live'), request.id));

  app.get('/api/ready', {
    schema: {
      tags: ['system'],
    },
  }, async (request, reply) => {
    const payload = await detailedReadiness(app, config);
    const unavailableDependencies = config.get('NODE_ENV') === 'production'
      ? productionUnavailableDependencies(payload)
      : [];
    const publicPayload = publicReadiness(config, unavailableDependencies.length === 0 ? 'ready' : 'not_ready');
    if (unavailableDependencies.length > 0) {
      return reply.status(503).send(errorResponse({
        code: 'SERVICE_NOT_READY',
        message: 'One or more required runtime dependencies are unavailable.',
        requestId: request.id,
        details: publicPayload,
      }));
    }

    return successResponse(publicPayload, request.id);
  });

  app.get('/api/internal/ready', {
    preHandler: async (request) => { requireInternalService(request); },
    schema: {
      tags: ['system'],
      description: 'Detailed readiness diagnostics for authenticated internal services.',
    },
  }, async (request, reply) => {
    const payload = await detailedReadiness(app, config);
    // Diagnóstico (A05): qual dependência e por quê, só para serviço interno
    // autenticado. Em qualquer ambiente a lista sai; o 503 segue a regra de produção.
    const unavailable = unavailableDiagnostics(payload);
    const unavailableDependencies = config.get('NODE_ENV') === 'production'
      ? productionUnavailableDependencies(payload)
      : [];
    if (unavailableDependencies.length > 0) {
      return reply.status(503).send(errorResponse({
        code: 'SERVICE_NOT_READY',
        message: 'One or more required runtime dependencies are unavailable.',
        requestId: request.id,
        details: { dependencies: unavailableDependencies, unavailable, readiness: payload },
      }));
    }
    return successResponse({ ...payload, unavailable }, request.id);
  });

  app.get('/api/version', {
    schema: {
      tags: ['system'],
    },
  }, async (request) => successResponse({
    version: config.get('SERVICE_VERSION'),
    build: config.get('BUILD_SHA'),
    environment: config.get('NODE_ENV'),
  }, request.id));
}

async function detailedReadiness(app: FastifyInstance, config: ConfigService): Promise<SystemStatus> {
  const [
      database,
      redis,
      storage,
      storageAudit,
      aiMemory,
      aiMemoryAudit,
      sofiaForgetAudit,
      sofiaForgetIdempotency,
      credentials,
      authAttempts,
      accountFlows,
      authSessionAudit,
      sessions,
      users,
      membership,
      companies,
      billing,
  ] = await Promise.all([
      app.database.health(),
      app.redis.health(),
      app.storage.health(),
      app.storageAudit.health(),
      app.aiMemory.health(),
      app.aiMemoryAudit.health(),
      app.sofiaForgetAudit.health(),
      app.sofiaForgetIdempotency.health(),
      app.credentials.health(),
      app.authAttempts.health(),
      app.accountFlows.health(),
      app.authSessionAudit.health(),
      app.sessions.health(),
      app.users.health(),
      app.membership.health(),
      app.companies.health(),
      app.billing.health(),
    ]);

  return systemPayload(
        config,
        'ready',
        database,
        redis,
        storage,
        storageAudit,
        aiMemory,
        aiMemoryAudit,
        sofiaForgetAudit,
        sofiaForgetIdempotency,
        credentials,
        authAttempts,
        accountFlows,
        authSessionAudit,
        sessions,
        users,
        membership,
        companies,
        billing,
  );
}

function publicReadiness(config: ConfigService, status: PublicReadinessStatus['status']): PublicReadinessStatus {
  return {
    status,
    version: config.get('SERVICE_VERSION'),
    build: config.get('BUILD_SHA'),
    timestamp: new Date().toISOString(),
  };
}

export type UnavailableDependency = { dependency: string; code: string };

/**
 * Cada dependência fora do estado `connected`, com um código estável derivado
 * do estado relatado (DEPENDENCY_DISCONNECTED, DEPENDENCY_FALLBACK, ...) ou
 * DEPENDENCY_MISSING quando o serviço nem respondeu. O checkout de billing sem
 * gateway configurado também entra, com BILLING_CHECKOUT_NOT_CONFIGURED.
 */
function unavailableDiagnostics(payload: SystemStatus): UnavailableDependency[] {
  const dependencies = readinessDependencies(payload);
  const list: UnavailableDependency[] = Object.entries(dependencies)
    .filter(([, health]) => health?.status !== 'connected')
    .map(([dependency, health]) => ({
      dependency,
      code: health?.status ? `DEPENDENCY_${stableCode(health.status)}` : 'DEPENDENCY_MISSING',
    }));
  if (payload.billing && payload.billing.checkoutGateway === 'not_configured') {
    list.push({ dependency: 'billingCheckout', code: 'BILLING_CHECKOUT_NOT_CONFIGURED' });
  }
  return list;
}

function stableCode(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').replace(/[^A-Za-z0-9]+/gu, '_').toUpperCase();
}

function readinessDependencies(payload: SystemStatus): Record<string, { status?: string } | undefined> {
  return {
    database: payload.database,
    redis: payload.redis,
    storage: payload.storage,
    storageAudit: payload.storageAudit,
    aiMemory: payload.aiMemory,
    aiMemoryAudit: payload.aiMemoryAudit,
    sofiaForgetAudit: payload.sofiaForgetAudit,
    sofiaForgetIdempotency: payload.sofiaForgetIdempotency,
    credentials: payload.credentials,
    authAttempts: payload.authAttempts,
    accountFlows: payload.accountFlows,
    authSessionAudit: payload.authSessionAudit,
    sessions: payload.sessions,
    users: payload.users,
    membership: payload.membership,
    companies: payload.companies,
    billing: payload.billing,
  };
}

function productionUnavailableDependencies(payload: SystemStatus): string[] {
  return Object.entries(readinessDependencies(payload))
    .filter(([, health]) => health?.status !== 'connected')
    .map(([name]) => name);
}
