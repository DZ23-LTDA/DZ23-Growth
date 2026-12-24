import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';

import {
  AGENT_TOOL_LIST_MAX_LIMIT,
  AgentExecutionRepositoryFactory,
  AgentExecutionService,
  AgentToolService,
  DrizzleAgentToolRepository,
  InMemoryAgentToolRepository,
  createBuiltinAgentToolRegistry,
  requiresHuman,
} from '../agent-executions/index.js';
import { createSofiaAgentExecutionLlm } from '../ai/sofia/index.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { EffectiveAccess } from '../access-control/access.types.js';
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
// F7-C5: o resumo da prévia que a pessoa viu na tela.
const approveSchema = z.object({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: o resumo de 64 caracteres da prévia.').optional() }).strict();
const grantSchema = z.object({ enabled: z.boolean() }).strict();
const limitsSchema = z.object({ agentId: z.string().uuid().optional(), executionsPerHour: z.number().int().min(1).max(10_000), costUnitsPerHour: z.number().int().min(1).max(1_000_000), concurrentTools: z.number().int().min(1).max(100) }).strict();
const limitsQuerySchema = querySchema.extend({ agentId: z.string().uuid() });
const killSwitchSchema = z.object({ disabled: z.boolean(), reason: z.string().trim().min(3).max(500) }).strict();
// F1-FIX19 item 1: página da lista (padrão 50, de 1 a 100) e cursor opaco devolvido em `meta.nextCursor`.
const operationQuerySchema = querySchema.extend({
  status: z.enum(['pending_approval','approved','running','completed','failed','denied','expired','cancelled']).optional(),
  limit: z.string().trim().regex(/^\d{1,3}$/u).transform(Number).pipe(z.number().int().min(1).max(AGENT_TOOL_LIST_MAX_LIMIT)).optional(),
  cursor: z.string().trim().min(1).max(500).optional(),
});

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
    async (scope) => (app.hasDecorator('companySettings') ? app.companySettings.ownSites(scope) : []),
  );
  app.decorate('agentExecutions', resolved);
  const toolRepository = config.get('NODE_ENV') === 'test' ? new InMemoryAgentToolRepository() : new DrizzleAgentToolRepository(database);
  app.decorate('agentTools', toolService ?? new AgentToolService(toolRepository, await new AgentExecutionRepositoryFactory(config, database).create(), createBuiltinAgentToolRegistry(app, database), config.get('JWT_SECRET'), () => new Date(), app.log));

  app.post('/api/agents/:agentId/test', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request) => handleAgentTest(request, app));
  // F1-FIX14: o perfil decide ANTES de ler parâmetros, corpo e banco.
  //   - ler o catálogo, as ferramentas do agente, as operações e os limites: `sofia.view`;
  //   - configurar o agente (ligar ferramenta, limites, desligar tudo): `settings.edit`;
  //   - executar: `sofia.create` E a ação do recurso que a ferramenta toca;
  //   - aprovar, cancelar e retomar: `sofia.approve` E a ação do recurso da ferramenta;
  //   - cada operação listada só aparece com `view` no recurso da ferramenta dela.
  const sofiaView = { resource: 'sofia', action: 'view' } as const;
  const settingsEdit = { resource: 'settings', action: 'edit' } as const;
  app.get('/api/agent-tools/registry', { schema: documentQuery(querySchema) }, async (request) => { const actor = requireAuthentication(request); await requireAccess(request, sofiaView); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); return successResponse({ actorId: actor.id, tools: app.agentTools.listRegistry() }, request.id); });
  app.get('/api/agents/:agentId/tools', { schema: { ...documentQuery(querySchema), ...documentParams(paramsSchema) } }, async (request) => { requireAuthentication(request); await requireAccess(request, sofiaView); const { agentId } = paramsSchema.parse(request.params); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); return successResponse(await app.agentTools.listForAgent(scope, agentId), request.id); });
  app.put('/api/agents/:agentId/tools/:toolName', async (request) => { const actor = requireAuthentication(request); await requireAccess(request, settingsEdit); const { agentId, toolName } = toolParamsSchema.parse(request.params); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); const { enabled } = grantSchema.parse(request.body); await app.agentTools.setGrant({ ...scope, agentId, toolName, enabled, actorId: actor.id, requestId: request.id }); return successResponse({ enabled }, request.id); });
  app.post('/api/agents/:agentId/tools/:toolName/execute', async (request) => { const actor = requireAuthentication(request); await requireAccess(request, { resource: 'sofia', action: 'create' }); const { agentId, toolName } = toolParamsSchema.parse(request.params); const access = await requireAccess(request, app.agentTools.accessTargetFor(toolName)); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, app.agentTools.requiredPermission(toolName) as never, { ...scope, scope: 'company' }); const body = toolRequestSchema.parse(request.body); /* F1-FIX17 item 2: o perfil vai junto; ferramenta que toca registro decide com ele (só os seus). */ return successResponse(await app.agentTools.request({ ...scope, agentId, toolName, payload: body.payload, idempotencyKey: body.idempotencyKey, actorId: actor.id, requestId: request.id, access, origin: { channel: 'tela', authKind: request.authKind ?? 'nenhum' } }), request.id); });
  app.get('/api/agent-tool-operations', { schema: documentQuery(operationQuerySchema) }, async (request) => {
    const actor = requireAuthentication(request);
    const access = await requireAccess(request, sofiaView);
    const { companyId, status, limit, cursor } = operationQuerySchema.parse(request.query);
    const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
    requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' });
    // F1-FIX18 item 2: "só os seus" vê só as próprias operações (e as do próprio registro).
    // F1-FIX19 item 1: uma página; `data` segue sendo a lista (o front não muda) e a próxima
    // página vem em `meta.nextCursor` (null no fim).
    const page = await app.agentTools.listPage(scope, { ...(status ? { status } : {}), ...(limit ? { limit } : {}), ...(cursor ? { cursor } : {}), viewer: { actorId: actor.id, access } });
    return successResponse(page.items.filter((operation) => toolVisible(app, actor.id, access, operation.toolName)), request.id, { nextCursor: page.nextCursor });
  });
  // F7-C5: decidir sobre uma ação é só com a sessão de uma pessoa. Token de aplicativo, chave de API e conector param aqui, antes de tudo.
  const humanOnly = async (request: FastifyRequest): Promise<void> => {
    if (request.authKind === 'delegado' || request.authKind === 'chave_api') throw requiresHuman();
    requireAuthentication(request);
    if (request.authKind !== 'sessao') throw requiresHuman();
  };
  for (const action of ['approve', 'cancel', 'resume'] as const) {
    app.post(`/api/agent-tool-operations/:operationId/${action}`, { preValidation: humanOnly }, async (request) => {
      const actor = requireAuthentication(request);
      await requireAccess(request, { resource: 'sofia', action: 'approve' });
      const { operationId } = operationParamsSchema.parse(request.params);
      const { companyId } = querySchema.parse(request.query);
      const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
      requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' });
      const access = await requireAccess(request, app.agentTools.accessTargetFor(await app.agentTools.operationToolName(scope, operationId)));
      // F1-FIX18 item 1: cancelar também leva o perfil (decide com o registro, como aprovar).
      if (action !== 'approve') return successResponse(await app.agentTools[action](scope, operationId, actor.id, request.id, access), request.id);
      const { previewHash } = approveSchema.parse(request.body ?? {});
      return successResponse(await app.agentTools.approve(scope, operationId, actor.id, request.id, access, { authKind: request.authKind, ...(previewHash ? { previewHash } : {}) }), request.id);
    });
  }
  app.get('/api/agent-tool-limits', { schema: documentQuery(limitsQuerySchema) }, async (request) => { requireAuthentication(request); await requireAccess(request, sofiaView); const { companyId, agentId } = limitsQuerySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); return successResponse(await app.agentTools.limits(scope, agentId), request.id); });
  app.put('/api/agent-tool-limits', async (request) => { const actor = requireAuthentication(request); await requireAccess(request, settingsEdit); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); const body = limitsSchema.parse(request.body); await app.agentTools.setLimits({ ...scope, executionsPerHour: body.executionsPerHour, costUnitsPerHour: body.costUnitsPerHour, concurrentTools: body.concurrentTools, ...(body.agentId ? { agentId: body.agentId } : {}), actorId: actor.id, requestId: request.id }); return successResponse({ updated: true }, request.id); });
  app.put('/api/agent-tool-kill-switch', async (request) => { const actor = requireAuthentication(request); await requireAccess(request, settingsEdit); const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' }); const body = killSwitchSchema.parse(request.body); await app.agentTools.setKillSwitch({ ...scope, ...body, actorId: actor.id, requestId: request.id }); return successResponse({ disabled: body.disabled }, request.id); });
}

async function handleAgentTest(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<AgentExecutionResult>> {
  const actor = requireAuthentication(request);
  // F1-FIX14: testar o agente é mexer na configuração dele (sofia.edit), antes do corpo.
  await requireAccess(request, { resource: 'sofia', action: 'edit' });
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

/** F1-FIX14: a operação só aparece para quem vê o recurso que a ferramenta dela toca (ferramenta desconhecida: some). */
function toolVisible(app: FastifyInstance, actorId: string, access: EffectiveAccess, toolName: string): boolean {
  try {
    const target = app.agentTools.accessTargetFor(toolName);
    return decideAccess(actorId, access, { resource: target.resource, action: 'view' }).allowed;
  } catch {
    return false;
  }
}
