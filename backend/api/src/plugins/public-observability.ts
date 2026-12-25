import { accessFirst, requireAccess } from '../access-control/require-access.js';
import { z } from 'zod';
import { and, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import {
  DrizzleObservabilityRepository,
  InMemoryObservabilityRepository,
  ObservabilityIntegrationService,
  ObservabilityMetricsService,
  ObservabilityService,
  evaluateTechnicalObservabilityPolicy,
  resolveSofiaRuntimeReadiness,
} from '../observability/index.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';
import { sofiaConversationLog, sofiaHumanQueue } from '../ai/sofia/index.js';
import { agentExecutionAudit, agentToolOperations } from '../agent-executions/index.js';
import { sofiaResponseEvaluations } from '../observability/observability.schema.js';
import { documentQuery } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import type { ObservabilityIncident, ObservabilityIntegration, ObservabilityMetricsSnapshot } from '../observability/index.js';

const querySchema = z.object({ companyId: z.string().trim().min(1).optional() });
const sofiaQuerySchema = querySchema.extend({ from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional() });
const sofiaEvaluationSchema = z.object({
  messageId: z.string().trim().min(1).max(255),
  score: z.union([z.literal(-1), z.literal(1)]),
  note: z.string().trim().min(1).max(500).optional(),
}).strict();
const paramsSchema = z.object({ id: z.string().uuid() });
const openSchema = z.object({
  service: z.string().trim().min(1).max(120),
  severity: z.enum(['info', 'warning', 'critical']),
  message: z.string().trim().min(1).max(2_000),
  source: z.string().trim().min(1).max(120),
}).strict();
const integrationSchema = z.object({
  provider: z.enum(['uptime-kuma', 'grafana', 'prometheus', 'datadog', 'custom']),
  label: z.string().trim().min(1).max(120),
  endpoint: z.string().trim().url().max(2_048),
  apiKey: z.string().trim().min(1).max(8_192).optional(),
}).strict();
const integrationToggleSchema = z.object({ enabled: z.boolean() }).strict();
const metricId = z.string().trim().min(1).max(160);
const metricsSchema = z.object({
  source: z.enum(['uptime-kuma', 'grafana', 'prometheus', 'datadog', 'custom']),
  observedAt: z.string().datetime({ offset: true }),
  services: z.array(z.object({ id: metricId, name: metricId, category: z.enum(['integration', 'queue', 'worker', 'external']), status: z.enum(['operational', 'degraded', 'down', 'maintenance', 'unknown']), uptime30d: z.number().min(0).max(100).nullable(), latencyMs: z.number().int().min(0).max(86_400_000).nullable(), lastCheckAt: z.string().datetime({ offset: true }).nullable() }).strict()).max(500),
  queues: z.array(z.object({ id: metricId, name: metricId, pending: z.number().int().min(0), processing: z.number().int().min(0), failed: z.number().int().min(0), rate: z.number().min(0) }).strict()).max(500),
  jobs: z.array(z.object({ id: metricId, service: metricId, action: metricId, status: z.enum(['queued', 'running', 'success', 'failed', 'retrying']), durationMs: z.number().int().min(0).max(86_400_000), createdAt: z.string().datetime({ offset: true }), error: z.string().trim().min(1).max(2_000).optional() }).strict()).max(1_000),
}).strict();

export async function registerPublicObservabilityRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  const repository = config.get('NODE_ENV') === 'test'
    ? new InMemoryObservabilityRepository()
    : new DrizzleObservabilityRepository(app.database);
  const service = new ObservabilityService(repository);
  const integrationService = new ObservabilityIntegrationService(repository, config.get('JWT_SECRET'));
  const metricsService = new ObservabilityMetricsService(repository);
  const rateLimit = { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 60), timeWindow: config.get('RATE_LIMIT_WINDOW') } };
  // F1-FIX14: abrir/resolver incidente e mexer em destino de monitoramento é configuração (settings.edit).
  const SETTINGS_EDIT = { resource: 'settings', action: 'edit' } as const;

  app.get('/api/observability/incidents', { schema: documentQuery(querySchema) }, async (request) => {
    const scope = resolveScope(request, 'workspace:data:read');
    return successResponse((await service.listIncidents(scope)).map(view), request.id);
  });

  app.post('/api/observability/incidents', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    await requireAccess(request, SETTINGS_EDIT);
    const scope = resolveScope(request, 'workspace:data:write');
    const body = openSchema.parse(request.body);
    const incident = await service.openIncident({ scope, actorId: actor.id, requestId: request.id, ...body });
    return successResponse(view(incident), request.id);
  });

  app.post('/api/observability/incidents/:id/resolve', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    await requireAccess(request, SETTINGS_EDIT);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = paramsSchema.parse(request.params);
    const incident = await service.resolveIncident({ scope, incidentId: id, actorId: actor.id, requestId: request.id });
    return successResponse(view(incident), request.id);
  });

  app.get('/api/observability/integrations', { schema: documentQuery(querySchema) }, async (request) => {
    const scope = resolveScope(request, 'workspace:data:read');
    return successResponse((await integrationService.list(scope)).map(integrationView), request.id);
  });

  app.post('/api/observability/integrations', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    await requireAccess(request, SETTINGS_EDIT);
    const scope = resolveScope(request, 'workspace:data:write');
    const body = integrationSchema.parse(request.body);
    const integration = await integrationService.create({
      scope, actorId: actor.id, requestId: request.id, provider: body.provider,
      label: body.label, endpoint: body.endpoint, ...(body.apiKey ? { apiKey: body.apiKey } : {}),
    });
    return successResponse(integrationView(integration), request.id);
  });

  app.patch('/api/observability/integrations/:id', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    await requireAccess(request, SETTINGS_EDIT);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = paramsSchema.parse(request.params);
    const { enabled } = integrationToggleSchema.parse(request.body);
    const integration = await integrationService.setEnabled({ scope, id, enabled, actorId: actor.id, requestId: request.id });
    return successResponse(integrationView(integration), request.id);
  });

  app.delete('/api/observability/integrations/:id', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    await requireAccess(request, SETTINGS_EDIT);
    const scope = resolveScope(request, 'workspace:data:write');
    const { id } = paramsSchema.parse(request.params);
    await integrationService.remove({ scope, id, actorId: actor.id, requestId: request.id });
    return successResponse({ removed: true }, request.id);
  });

  app.get('/api/observability/metrics', { schema: documentQuery(querySchema) }, async (request) => {
    const scope = resolveScope(request, 'workspace:data:read');
    const snapshot = await metricsService.latest(scope);
    return successResponse(snapshot ? metricsView(snapshot) : null, request.id);
  });

  app.post('/api/observability/metrics', { config: rateLimit }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'platform:admin');
    const body = metricsSchema.parse(request.body);
    const snapshot = await metricsService.ingest({
      ...scope, source: body.source, observedAt: new Date(body.observedAt), ingestedBy: actor.id, requestId: request.id,
      services: body.services.map((item) => ({ ...item, lastCheckAt: item.lastCheckAt ? new Date(item.lastCheckAt) : null })),
      queues: body.queues,
      jobs: body.jobs.map(({ error, ...item }) => ({ ...item, createdAt: new Date(item.createdAt), ...(error ? { error } : {}) })),
    });
    return successResponse(metricsView(snapshot), request.id);
  });

  app.get('/api/observability/sofia', { schema: { ...sofiaObservabilityRouteSchema, ...documentQuery(sofiaQuerySchema) } }, async (request) => {
    const scope = resolveScope(request, 'workspace:data:read');
    const query = sofiaQuerySchema.parse(request.query);
    const to = query.to ? new Date(query.to) : new Date();
    const from = query.from ? new Date(query.from) : new Date(to.getTime() - 30 * 86_400_000);
    if (from > to || to.getTime() - from.getTime() > 180 * 86_400_000) {
      throw Object.assign(new Error('Período inválido. Use no máximo 180 dias.'), { statusCode: 400, code: 'SOFIA_OBSERVABILITY_RANGE_INVALID' });
    }
    const conversationScope = and(eq(sofiaConversationLog.tenantId, scope.tenantId), eq(sofiaConversationLog.companyId, scope.companyId), gte(sofiaConversationLog.createdAt, from), lte(sofiaConversationLog.createdAt, to), isNull(sofiaConversationLog.deletedAt));
    const handoffScope = and(eq(sofiaHumanQueue.tenantId, scope.tenantId), eq(sofiaHumanQueue.companyId, scope.companyId), gte(sofiaHumanQueue.createdAt, from), lte(sofiaHumanQueue.createdAt, to), isNull(sofiaHumanQueue.deletedAt));
    const executionScope = and(eq(agentExecutionAudit.tenantId, scope.tenantId), eq(agentExecutionAudit.companyId, scope.companyId), gte(agentExecutionAudit.occurredAt, from), lte(agentExecutionAudit.occurredAt, to));
    // Só as da Sofia, como na inteligência operacional. A ação de uma conexão aparece no histórico da empresa, pela trilha do próprio registro.
    const toolScope = and(eq(agentToolOperations.tenantId, scope.tenantId), eq(agentToolOperations.companyId, scope.companyId), isNull(agentToolOperations.connectionId), gte(agentToolOperations.createdAt, from), lte(agentToolOperations.createdAt, to));
    const analysisScope = and(eq(sofiaConversationLog.tenantId, scope.tenantId), eq(sofiaConversationLog.companyId, scope.companyId), eq(sofiaConversationLog.direction, 'analysis'), gte(sofiaConversationLog.createdAt, from), lte(sofiaConversationLog.createdAt, to), isNull(sofiaConversationLog.deletedAt));
    const evaluationScope = and(eq(sofiaResponseEvaluations.tenantId, scope.tenantId), eq(sofiaResponseEvaluations.companyId, scope.companyId), gte(sofiaResponseEvaluations.createdAt, from), lte(sofiaResponseEvaluations.createdAt, to));
    const [conversationRows, analysisRows, analysisProviderRows, handoffRows, executionRows, providerRows, toolRows, conversationUsageRows, executionUsageRows, channelUsageRows, userUsageRows, evaluationRows] = await app.database.withTenantScope(scope, async (db) => Promise.all([
      db.select({
        total: sql<number>`count(*) filter (where ${sofiaConversationLog.direction} in ('in', 'inbound', 'out', 'outbound'))::int`,
        inbound: sql<number>`count(*) filter (where ${sofiaConversationLog.direction} in ('in', 'inbound'))::int`,
        outbound: sql<number>`count(*) filter (where ${sofiaConversationLog.direction} in ('out', 'outbound'))::int`,
        answered: sql<number>`count(*) filter (where ${sofiaConversationLog.direction} in ('out', 'outbound') and ${sofiaConversationLog.status} in ('answered', 'sent', 'delivered', 'recorded'))::int`,
        failures: sql<number>`count(*) filter (where ${sofiaConversationLog.status} in ('failed', 'error', 'delivery_failed', 'processing_failed'))::int`,
        averageLatencyMs: sql<number | null>`round(avg(${sofiaConversationLog.latencyMs}))::int`,
        audio: sql<number>`count(*) filter (where ${sofiaConversationLog.messageType} = 'audio')::int`,
        images: sql<number>`count(*) filter (where ${sofiaConversationLog.messageType} in ('image', 'sticker'))::int`,
        documents: sql<number>`count(*) filter (where ${sofiaConversationLog.messageType} in ('document', 'file', 'pdf'))::int`,
      }).from(sofiaConversationLog).where(conversationScope),
      db.select({
        audio: sql<number>`count(*) filter (where ${sofiaConversationLog.messageType} = 'audio')::int`,
        images: sql<number>`count(*) filter (where ${sofiaConversationLog.messageType} = 'image')::int`,
        documents: sql<number>`count(*) filter (where ${sofiaConversationLog.messageType} = 'document')::int`,
        failures: sql<number>`count(*) filter (where ${sofiaConversationLog.status} = 'analysis_failed')::int`,
        averageLatencyMs: sql<number | null>`round(avg(${sofiaConversationLog.latencyMs}))::int`,
      }).from(sofiaConversationLog).where(analysisScope),
      db.select({
        provider: sofiaConversationLog.provider,
        modality: sofiaConversationLog.messageType,
        analyses: sql<number>`count(*)::int`,
        failures: sql<number>`count(*) filter (where ${sofiaConversationLog.status} = 'analysis_failed')::int`,
        averageLatencyMs: sql<number | null>`round(avg(${sofiaConversationLog.latencyMs}))::int`,
      }).from(sofiaConversationLog).where(analysisScope).groupBy(sofiaConversationLog.provider, sofiaConversationLog.messageType),
      db.select({ total: sql<number>`count(*)::int`, pending: sql<number>`count(*) filter (where ${sofiaHumanQueue.status} = 'pending')::int`, resolved: sql<number>`count(*) filter (where ${sofiaHumanQueue.status} in ('resolved', 'completed'))::int` }).from(sofiaHumanQueue).where(handoffScope),
      db.select({ total: sql<number>`count(*)::int`, completed: sql<number>`count(*) filter (where ${agentExecutionAudit.status} = 'completed')::int`, failed: sql<number>`count(*) filter (where ${agentExecutionAudit.status} = 'failed')::int`, denied: sql<number>`count(*) filter (where ${agentExecutionAudit.status} = 'denied')::int`, averageDurationMs: sql<number | null>`round(avg(${agentExecutionAudit.durationMs}))::int` }).from(agentExecutionAudit).where(executionScope),
      db.select({ provider: agentExecutionAudit.provider, model: agentExecutionAudit.model, executions: sql<number>`count(*)::int`, failures: sql<number>`count(*) filter (where ${agentExecutionAudit.status} = 'failed')::int`, averageDurationMs: sql<number | null>`round(avg(${agentExecutionAudit.durationMs}))::int` }).from(agentExecutionAudit).where(executionScope).groupBy(agentExecutionAudit.provider, agentExecutionAudit.model),
      db.select({ operations: sql<number>`count(*)::int`, costUnits: sql<number>`coalesce(sum(${agentToolOperations.costUnits}), 0)::int`, failed: sql<number>`count(*) filter (where ${agentToolOperations.status} = 'failed')::int` }).from(agentToolOperations).where(toolScope),
      db.select({ inputTokens: sql<number>`coalesce(sum(${sofiaConversationLog.inputTokens}), 0)::float8`, outputTokens: sql<number>`coalesce(sum(${sofiaConversationLog.outputTokens}), 0)::float8`, totalTokens: sql<number>`coalesce(sum(${sofiaConversationLog.totalTokens}), 0)::float8`, reportedCostUsdMicros: sql<number>`coalesce(sum(${sofiaConversationLog.reportedCostUsdMicros}), 0)::float8`, metered: sql<number>`count(*) filter (where ${sofiaConversationLog.totalTokens} is not null)::int`, costReported: sql<number>`count(*) filter (where ${sofiaConversationLog.reportedCostUsdMicros} is not null)::int` }).from(sofiaConversationLog).where(conversationScope),
      db.select({ inputTokens: sql<number>`coalesce(sum(${agentExecutionAudit.inputTokens}), 0)::float8`, outputTokens: sql<number>`coalesce(sum(${agentExecutionAudit.outputTokens}), 0)::float8`, totalTokens: sql<number>`coalesce(sum(${agentExecutionAudit.totalTokens}), 0)::float8`, reportedCostUsdMicros: sql<number>`coalesce(sum(${agentExecutionAudit.reportedCostUsdMicros}), 0)::float8`, metered: sql<number>`count(*) filter (where ${agentExecutionAudit.totalTokens} is not null)::int`, costReported: sql<number>`count(*) filter (where ${agentExecutionAudit.reportedCostUsdMicros} is not null)::int` }).from(agentExecutionAudit).where(executionScope),
      db.select({ channel: sofiaConversationLog.provider, inputTokens: sql<number>`coalesce(sum(${sofiaConversationLog.inputTokens}), 0)::float8`, outputTokens: sql<number>`coalesce(sum(${sofiaConversationLog.outputTokens}), 0)::float8`, totalTokens: sql<number>`coalesce(sum(${sofiaConversationLog.totalTokens}), 0)::float8`, reportedCostUsdMicros: sql<number>`coalesce(sum(${sofiaConversationLog.reportedCostUsdMicros}), 0)::float8`, metered: sql<number>`count(*) filter (where ${sofiaConversationLog.totalTokens} is not null)::int`, costReported: sql<number>`count(*) filter (where ${sofiaConversationLog.reportedCostUsdMicros} is not null)::int` }).from(sofiaConversationLog).where(conversationScope).groupBy(sofiaConversationLog.provider),
      db.select({ actorId: agentExecutionAudit.actorId, inputTokens: sql<number>`coalesce(sum(${agentExecutionAudit.inputTokens}), 0)::float8`, outputTokens: sql<number>`coalesce(sum(${agentExecutionAudit.outputTokens}), 0)::float8`, totalTokens: sql<number>`coalesce(sum(${agentExecutionAudit.totalTokens}), 0)::float8`, reportedCostUsdMicros: sql<number>`coalesce(sum(${agentExecutionAudit.reportedCostUsdMicros}), 0)::float8`, metered: sql<number>`count(*) filter (where ${agentExecutionAudit.totalTokens} is not null)::int`, costReported: sql<number>`count(*) filter (where ${agentExecutionAudit.reportedCostUsdMicros} is not null)::int` }).from(agentExecutionAudit).where(executionScope).groupBy(agentExecutionAudit.actorId),
      db.select({ total: sql<number>`count(*)::int`, positive: sql<number>`count(*) filter (where ${sofiaResponseEvaluations.score} = 1)::int`, negative: sql<number>`count(*) filter (where ${sofiaResponseEvaluations.score} = -1)::int` }).from(sofiaResponseEvaluations).where(evaluationScope),
    ]));
    const conversations = conversationRows[0] ?? { total: 0, inbound: 0, outbound: 0, answered: 0, failures: 0, averageLatencyMs: null, audio: 0, images: 0, documents: 0 };
    const analyses = analysisRows[0] ?? { audio: 0, images: 0, documents: 0, failures: 0, averageLatencyMs: null };
    const handoffs = handoffRows[0] ?? { total: 0, pending: 0, resolved: 0 };
    const executions = executionRows[0] ?? { total: 0, completed: 0, failed: 0, denied: 0, averageDurationMs: null };
    const tools = toolRows[0] ?? { operations: 0, costUnits: 0, failed: 0 };
    const conversationUsage = conversationUsageRows[0] ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0, reportedCostUsdMicros: 0, metered: 0, costReported: 0 };
    const executionUsage = executionUsageRows[0] ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0, reportedCostUsdMicros: 0, metered: 0, costReported: 0 };
    const evaluations = evaluationRows[0] ?? { total: 0, positive: 0, negative: 0 };
    const userUsage = await Promise.all(userUsageRows.map(async (row) => {
      const user = await app.users.getUserById(row.actorId);
      return {
        ...row,
        actorName: user?.profile.displayName ?? actorLabel(row.actorId),
      };
    }));
    const usage = {
      inputTokens: conversationUsage.inputTokens + executionUsage.inputTokens,
      outputTokens: conversationUsage.outputTokens + executionUsage.outputTokens,
      totalTokens: conversationUsage.totalTokens + executionUsage.totalTokens,
      reportedCostUsdMicros: conversationUsage.reportedCostUsdMicros + executionUsage.reportedCostUsdMicros,
      metered: conversationUsage.metered + executionUsage.metered,
      costReported: conversationUsage.costReported + executionUsage.costReported,
    };
    const runtime = await resolveSofiaRuntimeReadiness(app.config);
    return successResponse({
      period: { from: from.toISOString(), to: to.toISOString() },
      conversations,
      multimodal: {
        audio: analyses.audio,
        images: analyses.images,
        documents: analyses.documents,
        failures: analyses.failures,
        averageLatencyMs: analyses.averageLatencyMs,
        providers: analysisProviderRows.map((row) => ({
          provider: row.provider ?? 'unknown',
          modality: row.modality,
          analyses: row.analyses,
          failures: row.failures,
          averageLatencyMs: row.averageLatencyMs,
        })),
      },
      handoffs,
      quality: { ...evaluations, positiveRate: evaluations.total > 0 ? Math.round((evaluations.positive / evaluations.total) * 100) : null, source: 'team_evaluation' },
      executions: { ...executions, providers: providerRows.map((row) => ({ provider: row.provider ?? 'unknown', model: row.model ?? 'unknown', executions: row.executions, failures: row.failures, averageDurationMs: row.averageDurationMs })) },
      costs: {
        toolOperations: tools.operations,
        toolCostUnits: tools.costUnits,
        toolFailures: tools.failed,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        reportedCostUsdMicros: usage.reportedCostUsdMicros,
        llmCostStatus: costStatus(usage),
        byChannel: channelUsageRows.map((row) => ({
          channel: row.channel ?? 'unknown',
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          totalTokens: row.totalTokens,
          reportedCostUsdMicros: row.reportedCostUsdMicros,
          costStatus: costStatus(row),
        })),
        byUser: userUsage.map((row) => ({
          actorId: row.actorId,
          actorName: row.actorName,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          totalTokens: row.totalTokens,
          reportedCostUsdMicros: row.reportedCostUsdMicros,
          costStatus: costStatus(row),
        })),
      },
      runtime,
      hasData: conversations.total > 0 || handoffs.total > 0 || executions.total > 0 || tools.operations > 0 || evaluations.total > 0,
    }, request.id);
  });

  // F1-FIX14: avaliar a resposta da Sofia numa conversa exige ver o atendimento (antes do esquema).
  app.post('/api/observability/sofia/evaluations', { config: rateLimit, schema: sofiaEvaluationRouteSchema, preValidation: accessFirst({ resource: 'inbox', action: 'view' }) }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    const body = sofiaEvaluationSchema.parse(request.body);
    const evaluation = await app.database.withTenantScope(scope, async (db) => {
    const [message] = await db.select({
      id: sofiaConversationLog.messageId,
      contactId: sofiaConversationLog.contactWaId,
      channel: sofiaConversationLog.provider,
    }).from(sofiaConversationLog).where(and(
      eq(sofiaConversationLog.tenantId, scope.tenantId),
      eq(sofiaConversationLog.companyId, scope.companyId),
      eq(sofiaConversationLog.messageId, body.messageId),
      inArray(sofiaConversationLog.direction, ['out', 'outbound']),
      isNull(sofiaConversationLog.deletedAt),
    )).limit(1);
    if (!message) throw Object.assign(new Error('A resposta da Sofia não foi encontrada nesta empresa.'), { statusCode: 404, code: 'SOFIA_RESPONSE_NOT_FOUND' });
    const now = new Date();
    const [saved] = await db.insert(sofiaResponseEvaluations).values({
      id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId, messageId: body.messageId,
      contactId: message.contactId, channel: message.channel ?? 'unknown', score: body.score, note: body.note ?? null,
      evaluatorId: actor.id, requestId: request.id, createdAt: now, updatedAt: now,
    }).onConflictDoUpdate({
      target: [sofiaResponseEvaluations.tenantId, sofiaResponseEvaluations.companyId, sofiaResponseEvaluations.messageId, sofiaResponseEvaluations.evaluatorId],
      set: { score: body.score, note: body.note ?? null, channel: message.channel ?? 'unknown', contactId: message.contactId, requestId: request.id, updatedAt: now },
    }).returning();
    return saved;
    });
    return successResponse({ messageId: evaluation!.messageId, score: evaluation!.score, updatedAt: evaluation!.updatedAt.toISOString() }, request.id);
  });
}

function costStatus(input: { metered: number; costReported: number }): 'provider_reported' | 'provider_reported_partial' | 'not_reported_by_provider' {
  if (input.costReported === 0) return 'not_reported_by_provider';
  return input.costReported < input.metered ? 'provider_reported_partial' : 'provider_reported';
}

function actorLabel(actorId: string): string {
  const normalized = actorId.trim();
  return normalized === 'system' ? 'Sistema' : `Usuário ${normalized.slice(0, 8)}`;
}

function resolveScope(request: FastifyRequest, permission: 'platform:admin' | 'workspace:data:read' | 'workspace:data:write') {
  const { companyId } = querySchema.parse(request.query);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return scope;
}

function view(incident: ObservabilityIncident) {
  return {
    id: incident.id,
    service: incident.service,
    severity: incident.severity,
    message: incident.message,
    source: incident.source,
    status: incident.status,
    openedAt: incident.openedAt.toISOString(),
    ...(incident.resolvedAt ? { resolvedAt: incident.resolvedAt.toISOString() } : {}),
  };
}

function integrationView(integration: ObservabilityIntegration) {
  return {
    id: integration.id,
    provider: integration.provider,
    label: integration.label,
    endpoint: integration.endpoint,
    credentialConfigured: Boolean(integration.credentialEnvelope),
    enabled: integration.enabled,
    status: integration.status,
    lastTestedAt: integration.lastTestedAt.toISOString(),
    ...(integration.lastErrorCode ? { lastErrorCode: integration.lastErrorCode } : {}),
    createdAt: integration.createdAt.toISOString(),
    updatedAt: integration.updatedAt.toISOString(),
  };
}

function metricsView(snapshot: ObservabilityMetricsSnapshot) {
  const policy = evaluateTechnicalObservabilityPolicy(snapshot, new Date());
  return {
    id: snapshot.id, source: snapshot.source, observedAt: snapshot.observedAt.toISOString(), ingestedAt: snapshot.ingestedAt.toISOString(),
    provenance: 'platform_admin_import', freshness: policy.freshness, ageSeconds: policy.ageSeconds,
    services: snapshot.services.map((item) => ({ ...item, lastCheckAt: item.lastCheckAt?.toISOString() ?? null, source: snapshot.source })),
    queues: snapshot.queues.map((item) => ({ ...item, source: snapshot.source })),
    jobs: snapshot.jobs.map((item) => ({ ...item, createdAt: item.createdAt.toISOString(), source: snapshot.source })),
    policy: {
      ...policy,
      evaluatedAt: policy.evaluatedAt.toISOString(),
    },
  };
}

const sofiaObservabilityRouteSchema = {
  tags: ['observability'],
  summary: 'Agrega telemetria real da Sofia por empresa e período',
  security: [{ bearerAuth: [] }],
  querystring: { type: 'object', additionalProperties: false, properties: { companyId: { type: 'string', minLength: 1 }, from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' } } },
  response: { 200: { type: 'object', additionalProperties: true }, 400: { type: 'object', additionalProperties: true }, 401: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true } },
} as const;

const sofiaEvaluationRouteSchema = {
  tags: ['observability'], summary: 'Registra avaliação humana real de uma resposta da Sofia', security: [{ bearerAuth: [] }],
  querystring: { type: 'object', additionalProperties: false, properties: { companyId: { type: 'string', minLength: 1 } } },
  body: { type: 'object', additionalProperties: false, required: ['messageId', 'score'], properties: { messageId: { type: 'string', minLength: 1, maxLength: 255 }, score: { type: 'integer', enum: [-1, 1] }, note: { type: 'string', minLength: 1, maxLength: 500 } } },
  response: { 200: { type: 'object', additionalProperties: true }, 400: { type: 'object', additionalProperties: true }, 401: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true }, 404: { type: 'object', additionalProperties: true } },
} as const;
