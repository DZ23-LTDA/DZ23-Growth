import { accessFirst } from '../access-control/require-access.js';
import {
  AutomationScheduler,
  AutomationService,
} from '../automations/index.js';
import { channelRouting } from '../ai/sofia/index.js';
import { integrationConnections, integrationOAuthGrants } from '../integration-connections/index.js';
import { listAllWorkspaceRecordItems, WorkspaceRecordsRepository } from '../workspace-records/index.js';
import { and, eq, isNull } from 'drizzle-orm';
import { PostgresSchedulerLeaseStore, SchedulerLeaseCoordinator } from '../scheduling/index.js';
import { postgresSchedulerCommercialSource } from '../automations/automation-commercial-source.js';
import {
  handleCreateAutomationRule,
  handleDeleteAutomationRule,
  handleExecuteAutomationEvent,
  handleListAutomationRules,
  handleListAutomationRuns,
  handleListAutomationTemplates,
  handleInstallAutomationTemplate,
  handleTestAutomationRule,
  handleUpdateAutomationRule,
} from '../routes/automations/index.js';
import { documentQuery } from './openapi-request-body.js';
import { automationCompanyQuerySchema, automationRunsQuerySchema } from '../routes/automations/automation.schemas.js';

import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import type { AutomationCapability, AutomationScope } from '../automations/index.js';
import type { IntegrationOAuthGrantStatus } from '../integration-connections/integration-oauth.types.js';

declare module 'fastify' {
  interface FastifyInstance {
    automation: AutomationService;
    automationScheduler: AutomationScheduler;
    automationCapabilities: (scope: AutomationScope) => Promise<AutomationCapability[]>;
  }
}

export async function registerPublicAutomationRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  const records = new WorkspaceRecordsRepository(app.database);
  const schedulerEnabled = config.env.NODE_ENV !== 'test';
  app.decorate('automation', new AutomationService(records));
  const schedulerLeases = new SchedulerLeaseCoordinator(new PostgresSchedulerLeaseStore(app.database));
  app.decorate('automationScheduler', new AutomationScheduler(records, app.automation, app.log, 15 * 60_000, schedulerLeases, postgresSchedulerCommercialSource(app.database)));
  app.decorate('automationCapabilities', async (scope: AutomationScope) => resolveCapabilities(app, scope, schedulerEnabled));
  if (schedulerEnabled) app.automationScheduler.start();
  app.addHook('onClose', async () => app.automationScheduler.stop());

  const writeOptions = { config: rateLimitConfig(config) };

  // F1-FIX14: automação é configuração da empresa. Ler exige `settings.view`; instalar, criar,
  // alterar, desinstalar, testar e disparar evento exigem `settings.edit`. A decisão roda no
  // `preValidation`, antes do esquema (corpo e parâmetros), do banco e das capacidades.
  const read = { preValidation: accessFirst({ resource: 'settings', action: 'view' }) };
  const write = { ...writeOptions, preValidation: accessFirst({ resource: 'settings', action: 'edit' }) };

  app.get('/api/automation/templates', { ...read, schema: { ...automationRoute('Lista modelos de automação nativos'), ...documentQuery(automationCompanyQuerySchema) } }, async (request) => handleListAutomationTemplates(request, app));
  app.post('/api/automation/templates/:templateKey/install', { ...write, schema: { ...automationRoute('Instala um pacote de automação'), params: templateParams } }, async (request) => handleInstallAutomationTemplate(request, app));
  app.get('/api/automation/rules', { ...read, schema: { ...automationRoute('Lista automações instaladas'), ...documentQuery(automationCompanyQuerySchema) } }, async (request) => handleListAutomationRules(request, app));
  app.post('/api/automation/rules', { ...write, schema: automationRoute('Cria uma regra de automação') }, async (request) => handleCreateAutomationRule(request, app));
  app.patch('/api/automation/rules/:id', { ...write, schema: { ...automationRoute('Atualiza uma regra de automação'), params: idParams } }, async (request) => handleUpdateAutomationRule(request, app));
  app.delete('/api/automation/rules/:id', { ...write, schema: { ...automationRoute('Desinstala uma regra de automação'), params: idParams } }, async (request) => handleDeleteAutomationRule(request, app));
  app.post('/api/automation/rules/:id/test', { ...write, schema: { ...automationRoute('Valida a configuração sem executar efeitos externos'), params: idParams } }, async (request) => handleTestAutomationRule(request, app));
  app.get('/api/automation/runs', { ...read, schema: { ...automationRoute('Lista execuções e diagnósticos'), ...documentQuery(automationRunsQuerySchema) } }, async (request) => handleListAutomationRuns(request, app));
  app.post('/api/automation/events', { ...write, schema: { ...automationRoute('Processa evento interno de automação com idempotência'), body: eventBody } }, async (request) => handleExecuteAutomationEvent(request, app));
}

const idParams = { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } } as const;
const templateParams = { type: 'object', additionalProperties: false, required: ['templateKey'], properties: { templateKey: { type: 'string', minLength: 1, maxLength: 120 } } } as const;
const eventBody = { type: 'object', additionalProperties: false, required: ['event', 'idempotencyKey'], properties: { event: { type: 'string', minLength: 1, maxLength: 160 }, idempotencyKey: { type: 'string', minLength: 8, maxLength: 200 }, payload: { type: 'object', additionalProperties: { anyOf: [{ type: 'string', maxLength: 1000 }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] } } } } as const;
function automationRoute(summary: string) { return { tags: ['automation'], summary, security: [{ bearerAuth: [] }], querystring: { type: 'object', additionalProperties: false, properties: { companyId: { type: 'string', minLength: 1 }, ruleId: { type: 'string', format: 'uuid' } } }, response: { 200: { type: 'object', additionalProperties: true }, 400: { type: 'object', additionalProperties: true }, 401: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true }, 409: { type: 'object', additionalProperties: true } } }; }

async function resolveCapabilities(app: FastifyInstance, scope: AutomationScope, schedulerEnabled: boolean): Promise<AutomationCapability[]> {
  const [modules, [connections, oauthGrants, routes]] = await Promise.all([
    listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource: 'modules' }),
    app.database.withTenantScope(scope, async (db) => [
      await db.select({ providerId: integrationConnections.providerId }).from(integrationConnections).where(and(eq(integrationConnections.tenantId, scope.tenantId), eq(integrationConnections.companyId, scope.companyId), eq(integrationConnections.status, 'connected'))),
      await db.select({ providerId: integrationOAuthGrants.providerId, status: integrationOAuthGrants.status, revokedAt: integrationOAuthGrants.revokedAt }).from(integrationOAuthGrants).where(and(eq(integrationOAuthGrants.tenantId, scope.tenantId), eq(integrationOAuthGrants.companyId, scope.companyId), isNull(integrationOAuthGrants.revokedAt))),
      await db.select({ id: channelRouting.id }).from(channelRouting).where(and(eq(channelRouting.tenantId, scope.tenantId), eq(channelRouting.companyId, scope.companyId), eq(channelRouting.status, 'active'), isNull(channelRouting.deletedAt))).limit(1),
    ] as const),
  ]);
  const enabled = new Set(modules.filter((item) => item.recordType === 'module_state' && item.enabled === true).map((item) => String(item.moduleId)));
  const providers = new Set(connections.map((item) => item.providerId));
  const oauthProviders = usableOAuthGrantProviders(oauthGrants);
  return deriveAutomationCapabilities({ enabled, providers, oauthProviders, hasActiveChannelRoute: routes.length > 0, schedulerEnabled });
}

// O grant OAuth é gravado como 'active' (IntegrationOAuthGrantStatus). Antes a consulta filtrava
// por 'connected' (status das conexões por credencial) e nunca achava a agenda Google via OAuth.
const USABLE_OAUTH_GRANT_STATUS: IntegrationOAuthGrantStatus = 'active';

export function usableOAuthGrantProviders(
  grants: ReadonlyArray<{ providerId: string; status: string; revokedAt?: Date | string | null }>,
): ReadonlySet<string> {
  return new Set(grants
    .filter((grant) => grant.status === USABLE_OAUTH_GRANT_STATUS && !grant.revokedAt)
    .map((grant) => grant.providerId));
}

export function deriveAutomationCapabilities(input: {
  enabled: ReadonlySet<string>;
  providers: ReadonlySet<string>;
  oauthProviders: ReadonlySet<string>;
  hasActiveChannelRoute: boolean;
  schedulerEnabled: boolean;
}): AutomationCapability[] {
  const capabilities = new Set<AutomationCapability>(['crm', 'finance']);
  if (input.hasActiveChannelRoute || ['meta_whatsapp', 'evolution'].some((id) => input.providers.has(id))) capabilities.add('messaging');
  if (['calendar', 'agenda'].some((id) => input.enabled.has(id)) || ['google_workspace'].some((id) => input.oauthProviders.has(id))) capabilities.add('calendar');
  if (input.enabled.has('documents')) capabilities.add('documents');
  if (input.enabled.has('inventory')) capabilities.add('inventory');
  if (input.schedulerEnabled) capabilities.add('scheduler');
  return [...capabilities];
}

function rateLimitConfig(config: ConfigService) {
  return {
    rateLimit: {
      max: Math.min(config.get('RATE_LIMIT_MAX'), 60),
      timeWindow: config.get('RATE_LIMIT_WINDOW'),
    },
  };
}
