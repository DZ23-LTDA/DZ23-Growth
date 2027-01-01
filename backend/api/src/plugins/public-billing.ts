import {
  handleCancelSubscription,
  handleChangeBillingPlan,
  handleCreateBillingPortal,
  handleCreateCheckoutSession,
  handleCreatePublicCheckoutSession,
  handleRequestTrialVerification,
  handleListBillingPlans,
  handlePlanChangeStatus,
  handlePreviewPlanChange,
  handleReactivateSubscription,
  handleReconcileBillingPayment,
  handleStripeConnectWebhook,
  handleStripeWebhook,
  handleUndoPlanChange,
} from '../routes/billing/index.js';
import {
  handleCheckLicenseFeature,
  handleLicenseFeatures,
  handleLicenseLimits,
  handleLicenseStatus,
} from '../routes/license/index.js';

import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import { Readable } from 'node:stream';

export async function registerPublicBillingRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  app.get('/api/billing/plans', async (request) => handleListBillingPlans(request, app));
  app.get('/api/license/status', async (request) => handleLicenseStatus(request, app));
  app.get('/api/license/features', async (request) => handleLicenseFeatures(request, app));
  app.get('/api/license/limits', async (request) => handleLicenseLimits(request, app));
  app.post(
    '/api/license/check-feature',
    { config: rateLimitConfig(config) },
    async (request) => handleCheckLicenseFeature(request, app),
  );

  app.post(
    '/api/billing/checkout/session',
    { config: rateLimitConfig(config) },
    async (request) => handleCreateCheckoutSession(request, app),
  );
  app.post(
    '/api/billing/checkout/public-session',
    { config: rateLimitConfig(config) },
    async (request) => handleCreatePublicCheckoutSession(request, app),
  );
  app.post(
    '/api/billing/checkout/trial-verification',
    { config: rateLimitConfig(config) },
    async (request) => handleRequestTrialVerification(request, app),
  );
  app.post(
    '/api/billing/portal/session',
    { config: rateLimitConfig(config) },
    async (request) => handleCreateBillingPortal(request, app),
  );
  app.post(
    '/api/billing/reconcile',
    { config: rateLimitConfig(config) },
    async (request) => handleReconcileBillingPayment(request, app),
  );
  app.get('/api/billing/subscriptions/plan-change', async (request) => handlePlanChangeStatus(request, app));
  app.post(
    '/api/billing/subscriptions/plan-change/preview',
    { config: rateLimitConfig(config) },
    async (request) => handlePreviewPlanChange(request, app),
  );
  app.post(
    '/api/billing/subscriptions/plan-change/undo',
    { config: rateLimitConfig(config) },
    async (request) => handleUndoPlanChange(request, app),
  );
  app.post(
    '/api/billing/subscriptions/change-plan',
    { config: rateLimitConfig(config) },
    async (request) => handleChangeBillingPlan(request, app),
  );
  app.post(
    '/api/billing/subscriptions/cancel',
    { config: rateLimitConfig(config) },
    async (request) => handleCancelSubscription(request, app),
  );
  app.post(
    '/api/billing/subscriptions/reactivate',
    { config: rateLimitConfig(config) },
    async (request) => handleReactivateSubscription(request, app),
  );
  app.post('/api/webhooks/stripe', {
    preParsing: async (request, _reply, payload) => {
      const rawBody = await collectPayload(payload);
      (request as typeof request & { rawBody?: Buffer }).rawBody = rawBody;
      return Readable.from(rawBody);
    },
  }, async (request) => handleStripeWebhook(request, app));
  app.post('/api/webhooks/stripe/connect', {
    preParsing: async (request, _reply, payload) => {
      const rawBody = await collectPayload(payload);
      (request as typeof request & { rawBody?: Buffer }).rawBody = rawBody;
      return Readable.from(rawBody);
    },
  }, async (request) => handleStripeConnectWebhook(request, app));

}

function rateLimitConfig(config: ConfigService) {
  return {
    rateLimit: {
      max: Math.min(config.get('RATE_LIMIT_MAX'), 30),
      timeWindow: config.get('RATE_LIMIT_WINDOW'),
    },
  };
}

async function collectPayload(payload: AsyncIterable<Buffer | string>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of payload) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 1024 * 1024) throw new WebhookPayloadError();
    chunks.push(bytes);
  }

  return Buffer.concat(chunks);
}

class WebhookPayloadError extends Error {
  readonly code = 'WEBHOOK_PAYLOAD_TOO_LARGE';
  readonly statusCode = 413;
  constructor() {
    super('Webhook payload is too large.');
    this.name = 'WebhookPayloadError';
  }
}
