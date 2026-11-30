import { z } from 'zod';

import {
  AgentExecutionRepositoryFactory,
  AgentExecutionService,
  AgentToolService,
  DrizzleAgentToolRepository,
  InMemoryAgentToolRepository,
  createBuiltinAgentToolRegistry,
} from '../agent-executions/index.js';
import { createSofiaAgentExecutionLlm } from '../ai/sofia/index.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';

import type { AgentExecutionResult } from '../agent-executions/index.js';
import type { ConfigService } from '../config/config.service.js';
import type { DatabaseService } from '../database/index.js';
import type { SuccessResponse } from '../core/responses.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    agentExecutions: AgentExecutionService;
    agentTools: AgentToolService;
  }
}

const paramsSchema = z.object({ agentId: z.string().uuid() });
const querySchema = z.object({ companyId: z.string().trim().min(1).optional() });
const bodySchema = z.object({ message: z.string().trim().min(1).max(4_000) }).strict();
const toolParamsSchema = paramsSchema.extend({ toolName: z.string().trim().min(1).max(100) });
const operationParamsSchema = z.object({ operationId: z.string().uuid() });
const toolRequestSchema = z.object({ payload: z.unknown(), idempotencyKey: z.string().min(8).max(128) }).strict();
const grantSchema = z.object({ enabled: z.boolean() }).strict();
const limitsSchema = z.object({ agentId: z.string().uuid().optional(), executionsPerHour: z.number().int().min(1).max(10_000), costUnitsPerHour: z.number().int().min(1).max(1_000_000), concurrentTools: z.number().int().min(1).max(100) }).strict();
const limitsQuerySchema = querySchema.extend({ agentId: z.string().uuid() });
const killSwitchSchema = z.object({ disabled: z.boolean(), reason: z.string().trim().min(3).max(500) }).strict();
const operationQuerySchema = querySchema.extend({ status: z.enum(['pending_approval','approved','running','completed','failed','denied','expired','cancelled']).optional() });

export async function registerAgentExecutionsPlugin(
  app: FastifyInstance,
  config: ConfigService,
  database: DatabaseService,
  service?: AgentExecutionService,
  toolService?: AgentToolService,
): Promise<void> {
  const resolved = service ?? new AgentExecutionService(
    await new AgentExecutionRepositoryFactory(config, database).create(),
    createSofiaAgentExecutionLlm(app),
  );
  app.decorate('agentExecutions', resolved);
  const toolRepository = config.get('NODE_ENV') === 'test' ? new InMemoryAgentToolRepository() : new DrizzleAgentToolRepository(database);
  app.decorate('agentTools', toolService ?? new AgentToolService(toolRepository, await new AgentExecutionRepositoryFactory(config, database).create(), createBuiltinAgentToolRegistry(app, database), config.get('JWT_SECRET'), () => new Date(), app.log));

  app.post('/api/agents/:agentId/test', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request) => handleAgentTest(request, app));
  app.get('/api/agent-tools/registry', async (request) => { const actor = requireAuthentication(request); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); return successResponse({ actorId: actor.id, tools: app.agentTools.listRegistry() }, request.id); });
  app.get('/api/agents/:agentId/tools', async (request) => { requireAuthentication(request); const { agentId } = paramsSchema.parse(request.params); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); return successResponse(await app.agentTools.listForAgent(scope, agentId), request.id); });
  app.put('/api/agents/:agentId/tools/:toolName', async (request) => { const actor = requireAuthentication(request); const { agentId, toolName } = toolParamsSchema.parse(request.params); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); const { enabled } = grantSchema.parse(request.body); await app.agentTools.setGrant({ ...scope, agentId, toolName, enabled, actorId: actor.id, requestId: request.id }); return successResponse({ enabled }, request.id); });
  app.post('/api/agents/:agentId/tools/:toolName/execute', async (request) => { const actor = requireAuthentication(request); const { agentId, toolName } = toolParamsSchema.parse(request.params); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, app.agentTools.requiredPermission(toolName) as never, { ...scope, scope: 'company' }); const body = toolRequestSchema.parse(request.body); return successResponse(await app.agentTools.request({ ...scope, agentId, toolName, payload: body.payload, idempotencyKey: body.idempotencyKey, actorId: actor.id, requestId: request.id }), request.id); });
  app.get('/api/agent-tool-operations', async (request) => { requireAuthentication(request); const { companyId, status } = operationQuerySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); return successResponse(await app.agentTools.list(scope, status), request.id); });
  for (const action of ['approve', 'cancel', 'resume'] as const) app.post(`/api/agent-tool-operations/:operationId/${action}`, async (request) => { const actor = requireAuthentication(request); const { operationId } = operationParamsSchema.parse(request.params); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); return successResponse(await app.agentTools[action](scope, operationId, actor.id, request.id), request.id); });
  app.get('/api/agent-tool-limits', async (request) => { requireAuthentication(request); const { companyId, agentId } = limitsQuerySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); return successResponse(await app.agentTools.limits(scope, agentId), request.id); });
  app.put('/api/agent-tool-limits', async (request) => { const actor = requireAuthentication(request); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); const body = limitsSchema.parse(request.body); await app.agentTools.setLimits({ ...scope, executionsPerHour: body.executionsPerHour, costUnitsPerHour: body.costUnitsPerHour, concurrentTools: body.concurrentTools, ...(body.agentId ? { agentId: body.agentId } : {}), actorId: actor.id, requestId: request.id }); return successResponse({ updated: true }, request.id); });
  app.put('/api/agent-tool-kill-switch', async (request) => { const actor = requireAuthentication(request); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); const body = killSwitchSchema.parse(request.body); await app.agentTools.setKillSwitch({ ...scope, ...body, actorId: actor.id, requestId: request.id }); return successResponse({ disabled: body.disabled }, request.id); });
}

async function handleAgentTest(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<AgentExecutionResult>> {
  const actor = requireAuthentication(request);
  const { agentId } = paramsSchema.parse(request.params);
  const { companyId } = querySchema.parse(request.query);
  const { message } = bodySchema.parse(request.body);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' });

  return successResponse(await app.agentExecutions.execute({
    ...scope,
    actorId: actor.id,
    requestId: request.id,
    agentId,
    message,
  }), request.id);
}
