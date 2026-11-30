import {
  handleCompleteBillingOnboarding,
  handleCompleteProfileOnboarding,
  handleCompleteOperationalOnboarding,
  handleCreateOperationalDeploymentPlan,
  handleReviewOperationalDeploymentPlan,
} from '../routes/onboarding/index.js';
import { requireAuthentication } from '../security/index.js';
import { businessTypeIds } from '../operational-onboarding/index.js';

import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance } from 'fastify';

export async function registerPublicOnboardingRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  app.post(
    '/api/onboarding/operational/plan',
    {
      schema: operationalOnboardingPlanRouteSchema,
      preValidation: requireOnboardingAuthentication,
      config: rateLimitConfig(config),
    },
    async (request) => handleCreateOperationalDeploymentPlan(request, app),
  );
  app.post(
    '/api/onboarding/operational/plan/review',
    {
      schema: operationalOnboardingPlanRouteSchema,
      preValidation: requireOnboardingAuthentication,
      config: rateLimitConfig(config),
    },
    async (request) => handleReviewOperationalDeploymentPlan(request, app),
  );
  app.post(
    '/api/onboarding/operational/complete',
    {
      schema: operationalOnboardingCompleteRouteSchema,
      preValidation: requireOnboardingAuthentication,
      config: rateLimitConfig(config),
    },
    async (request) => handleCompleteOperationalOnboarding(request, app),
  );
  app.post(
    '/api/onboarding/complete',
    { config: rateLimitConfig(config) },
    async (request) => handleCompleteBillingOnboarding(request, app),
  );
  app.post(
    '/api/onboarding/profile/complete',
    {
      schema: profileOnboardingCompleteRouteSchema,
      preValidation: requireOnboardingAuthentication,
      config: {
        rateLimit: {
          max: Math.min(config.get('RATE_LIMIT_MAX'), 10),
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
        },
      },
    },
    async (request) => handleCompleteProfileOnboarding(request, app),
  );
}

async function requireOnboardingAuthentication(
  request: Parameters<typeof requireAuthentication>[0],
): Promise<void> {
  requireAuthentication(request);
}

const profileOnboardingCompleteRouteSchema = {
  tags: ['onboarding'],
  security: [{ bearerAuth: [] }],
  body: {
    type: 'object',
    additionalProperties: false,
    maxProperties: 0,
  },
  response: {
    200: {
      type: 'object',
      required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
      additionalProperties: false,
      properties: {
        success: { type: 'boolean', const: true },
        data: {
          type: 'object',
          required: [
            'completed',
            'completedAt',
            'onboardingRequired',
            'nextRoute',
          ],
          additionalProperties: false,
          properties: {
            completed: { type: 'boolean', const: true },
            completedAt: { type: 'string', format: 'date-time' },
            onboardingRequired: { type: 'boolean', const: false },
            nextRoute: { type: 'null' },
          },
        },
        error: { type: 'null' },
        meta: { type: 'object', additionalProperties: true },
        requestId: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' },
      },
    },
  },
} as const;

const operationalOnboardingCompleteRouteSchema = {
  tags: ['onboarding'],
  security: [{ bearerAuth: [] }],
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['companyName', 'settings', 'requestedModules', 'wantsSofia', 'attendance', 'hours'],
    properties: {
      companyName: { type: 'string', minLength: 2, maxLength: 160 },
      businessType: { type: 'string', enum: businessTypeIds, default: 'servicos_e_comercio' },
      settings: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cnpj: { type: 'string', maxLength: 32 },
          segment: { type: 'string', maxLength: 120 },
          phone: { type: 'string', maxLength: 40 },
          website: { type: 'string', format: 'uri', maxLength: 500 },
          address: { type: 'string', maxLength: 500 },
          businessHours: { type: 'string', maxLength: 200 },
        },
      },
      requestedModules: {
        type: 'array',
        maxItems: 9,
        uniqueItems: true,
        items: {
          type: 'string',
          enum: ['CRM', 'WhatsApp', 'Agenda', 'Financeiro', 'Produtos', 'Estoque', 'PDV', 'Automações', 'Sofia IA'],
        },
      },
      wantsSofia: { type: 'boolean' },
      skill: { type: 'string', maxLength: 120 },
      offeringDescription: { type: 'string', maxLength: 500 },
      teamSize: { type: 'string', enum: ['solo', '2-5', '6-20', '21-50', '51+'] },
      channels: {
        type: 'array', maxItems: 2, uniqueItems: true,
        items: { type: 'string', enum: ['WhatsApp', 'Chat'] },
      },
      billingMethods: {
        type: 'array', maxItems: 6, uniqueItems: true,
        items: { type: 'string', enum: ['PIX', 'Boleto', 'Cartão', 'Dinheiro', 'Transferência', 'Assinatura'] },
      },
      attendance: { type: 'string', enum: ['sofia', 'humano', 'hibrido'] },
      hours: { type: 'string', minLength: 1, maxLength: 200 },
      deploymentPlanId: { type: 'string', pattern: '^dp_[a-f0-9]{24}$' },
    },
  },
  response: {
    200: {
      type: 'object',
      required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
      additionalProperties: false,
      properties: {
        success: { type: 'boolean', const: true },
        data: {
          type: 'object',
          required: ['completed', 'completedAt', 'onboardingRequired', 'nextRoute', 'activationStatus', 'activatedModules', 'unavailableModules', 'nichePackage'],
          additionalProperties: false,
          properties: {
            completed: { type: 'boolean', const: true },
            completedAt: { type: 'string', format: 'date-time' },
            onboardingRequired: { type: 'boolean', const: false },
            nextRoute: { type: 'null' },
            activationStatus: { type: 'string', enum: ['channel_pending', 'profile_complete', 'plan_upgrade_required'] },
            activatedModules: { type: 'array', uniqueItems: true, items: { type: 'string' } },
            unavailableModules: {
              type: 'array',
              uniqueItems: true,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['moduleId', 'featureKey', 'reasonCode'],
                properties: {
                  moduleId: { type: 'string' },
                  featureKey: { type: 'string' },
                  reasonCode: { type: 'string' },
                },
              },
            },
            nichePackage: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'version', 'familyName', 'variationName'],
              properties: {
                id: { type: 'string' }, version: { type: 'integer', minimum: 1 },
                familyName: { type: 'string' }, variationName: { type: 'string' },
              },
            },
          },
        },
        error: { type: 'null' },
        meta: { type: 'object', additionalProperties: true },
        requestId: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' },
      },
    },
  },
} as const;

const operationalOnboardingPlanRouteSchema = {
  tags: ['onboarding'],
  security: [{ bearerAuth: [] }],
  body: operationalOnboardingCompleteRouteSchema.body,
} as const;

function rateLimitConfig(config: ConfigService) {
  return {
    rateLimit: {
      max: Math.min(config.get('RATE_LIMIT_MAX'), 20),
      timeWindow: config.get('RATE_LIMIT_WINDOW'),
    },
  };
}
