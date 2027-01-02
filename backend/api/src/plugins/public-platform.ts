import {
  handlePlatformAudit,
  handlePlatformAggregate,
  handlePlatformAiMemory,
  handlePlatformBilling,
  handlePlatformCloseUnknownRefund,
  handlePlatformCloseUnreleasedPayment,
  handlePlatformFeatureFlags,
  handlePlatformCompanies,
  handlePlatformEvolutionInventory,
  handlePlatformIntegrationRotate,
  handlePlatformIntegrations,
  handlePlatformIntegrationTest,
  handlePlatformLogs,
  handlePlatformOverview,
  handlePlatformSaveSettings,
  handlePlatformSecondFactorRequests,
  handlePlatformSecondFactorResolve,
  handlePlatformSecurityAlerts,
  handlePlatformSecretRotation,
  handlePlatformSecretRotationAttest,
  handlePlatformServices,
  handlePlatformHealth,
  handlePlatformSettings,
  handlePlatformStoppedWork,
  handlePlatformStoppedWorkRetry,
  handlePlatformTenants,
  handlePlatformUnknownRefunds,
  handlePlatformUnreleasedPayments,
  handlePlatformUsers,
  handlePlatformWebhookRetry,
  handlePlatformWebhooks,
} from '../routes/platform/index.js';
import { requirePlatformAdmin } from '../routes/platform/platform.handlers.js';
import { secondFactorRequestListSchema, secondFactorResolveSchema } from './second-factor-request.schemas.js';
import { closeUnreleasedPaymentSchema, unreleasedPaymentsListSchema } from './unreleased-payments.schemas.js';
import { closeUnknownRefundSchema, unknownRefundsListSchema } from './unknown-refunds.schemas.js';
import { stoppedWorkListSchema, stoppedWorkRetrySchema } from './stopped-work.schemas.js';

import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/config.service.js';

export async function registerPublicPlatformRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  app.get('/api/platform/overview', async (request) => handlePlatformOverview(request, app));
  app.get('/api/platform/aggregate', async (request) => handlePlatformAggregate(request, app));
  app.get('/api/platform/ai-memory', {
    schema: { tags: ['platform'], security: [{ bearerAuth: [] }], summary: 'Read privacy-safe AI memory health and audit aggregates' },
  }, async (request) => handlePlatformAiMemory(request, app));
  app.get('/api/platform/tenants', async (request) => handlePlatformTenants(request, app));
  app.get('/api/platform/companies', async (request) => handlePlatformCompanies(request, app));
  app.get('/api/platform/users', async (request) => handlePlatformUsers(request, app));
  app.get('/api/platform/integrations', async (request) => handlePlatformIntegrations(request, app));
  app.get('/api/platform/integrations/evolution/instances', {
    schema: {
      tags: ['platform'],
      security: [{ bearerAuth: [] }],
      summary: 'List claimed and unclaimed Evolution instances for platform operations',
    },
  }, async (request) => handlePlatformEvolutionInventory(request, app));
  app.post(
    '/api/platform/integrations/:id/test',
    { config: rateLimitConfig(config) },
    async (request) => handlePlatformIntegrationTest(request, app),
  );
  app.post(
    '/api/platform/integrations/:id/rotate',
    { config: rateLimitConfig(config) },
    async (request) => handlePlatformIntegrationRotate(request),
  );
  app.get('/api/platform/webhooks', async (request) => handlePlatformWebhooks(request, app));
  app.post(
    '/api/platform/webhooks/:id/retry',
    { config: rateLimitConfig(config) },
    async (request) => handlePlatformWebhookRetry(request, app),
  );
  app.get(
    '/api/platform/unreleased-payments',
    { schema: unreleasedPaymentsListSchema, preValidation: async (request) => requirePlatformAdmin(request) },
    async (request) => handlePlatformUnreleasedPayments(request, app),
  );
  app.post(
    '/api/platform/unreleased-payments/:id/close',
    { config: rateLimitConfig(config), schema: closeUnreleasedPaymentSchema, preValidation: async (request) => requirePlatformAdmin(request) },
    async (request) => handlePlatformCloseUnreleasedPayment(request, app),
  );
  app.get(
    '/api/platform/unknown-refunds',
    { schema: unknownRefundsListSchema, preValidation: async (request) => requirePlatformAdmin(request) },
    async (request) => handlePlatformUnknownRefunds(request, app),
  );
  app.post(
    '/api/platform/unknown-refunds/:id/close',
    { config: rateLimitConfig(config), schema: closeUnknownRefundSchema, preValidation: async (request) => requirePlatformAdmin(request) },
    async (request) => handlePlatformCloseUnknownRefund(request, app),
  );
  app.get(
    '/api/platform/stopped',
    { schema: stoppedWorkListSchema, preValidation: async (request) => requirePlatformAdmin(request) },
    async (request) => handlePlatformStoppedWork(request, app),
  );
  app.post(
    '/api/platform/stopped/:queue/:id/retry',
    { config: rateLimitConfig(config), schema: stoppedWorkRetrySchema, preValidation: async (request) => requirePlatformAdmin(request) },
    async (request) => handlePlatformStoppedWorkRetry(request, app),
  );
  app.get('/api/platform/services', async (request) => handlePlatformServices(request, app));
  app.get('/api/platform/health', async (request) => handlePlatformHealth(request, app));
  app.get('/api/platform/audit', async (request) => handlePlatformAudit(request));
  app.get('/api/platform/logs', async (request) => handlePlatformLogs(request, app));
  app.get('/api/platform/feature-flags', async (request) => handlePlatformFeatureFlags(request, app));
  app.get('/api/platform/billing', async (request) => handlePlatformBilling(request, app));
  app.get('/api/platform/security-alerts', async (request) => handlePlatformSecurityAlerts(request));
  app.get('/api/platform/security/secret-rotation', {
    schema: { tags: ['platform'], security: [{ bearerAuth: [] }], summary: 'Read sanitized provider secret rotation status and plan' },
  }, async (request) => handlePlatformSecretRotation(request, app));
  app.post('/api/platform/security/secret-rotation/:scope/attest', {
    config: rateLimitConfig(config),
    schema: { tags: ['platform'], security: [{ bearerAuth: [] }], summary: 'Append provider secret rotation evidence to the immutable ledger' },
  }, async (request) => handlePlatformSecretRotationAttest(request, app));
  app.get(
    '/api/platform/second-factor-requests',
    { schema: secondFactorRequestListSchema, preValidation: async (request) => requirePlatformAdmin(request) },
    async (request) => handlePlatformSecondFactorRequests(request, app),
  );
  app.post(
    '/api/platform/second-factor-requests/:id/resolve',
    {
      config: rateLimitConfig(config),
      schema: secondFactorResolveSchema,
      // Quem não é da administração master recebe 403 antes de o corpo ser conferido.
      preValidation: async (request) => requirePlatformAdmin(request),
    },
    async (request) => handlePlatformSecondFactorResolve(request, app),
  );
  app.get('/api/platform/settings', async (request) => handlePlatformSettings(request, app));
  app.post(
    '/api/platform/settings',
    { config: rateLimitConfig(config) },
    async (request) => handlePlatformSaveSettings(request, app),
  );
}

function rateLimitConfig(config: ConfigService) {
  return {
    rateLimit: {
      max: Math.min(config.get('RATE_LIMIT_MAX'), 30),
      timeWindow: config.get('RATE_LIMIT_WINDOW'),
    },
  };
}
