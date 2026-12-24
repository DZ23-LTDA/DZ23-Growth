import { accessFirst } from '../access-control/require-access.js';
import { z } from 'zod';
import { BusinessUnitService, DrizzleBusinessUnitRepository, InMemoryBusinessUnitRepository } from '../business-units/index.js';
import { successResponse } from '../core/responses.js';
import { applyRoutePolicy, matchRequestRoutePolicy } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';
import { documentQuery, documentParams } from './openapi-request-body.js';
import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ProtectedRoutePolicy } from '../security/index.js';

const companyQuery = z.object({ companyId: z.string().trim().min(1).optional() }).strict();
const unitParams = z.object({ unitId: z.string().uuid() }).strict();
const createBody = z.object({
  companyId: z.string().trim().min(1).optional(),
  code: z.string().trim().min(1).max(32),
  name: z.string().trim().min(1).max(120),
}).strict();

const policies: ProtectedRoutePolicy[] = [
  policy('GET', '/api/business-units', 'workspace:data:read'),
  policy('GET', '/api/business-units/:unitId', 'workspace:data:read'),
  policy('POST', '/api/business-units', 'workspace:data:write'),
];

export async function registerPublicBusinessUnitRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  const repository = config.get('NODE_ENV') === 'test' ? new InMemoryBusinessUnitRepository() : new DrizzleBusinessUnitRepository(app.database);
  const service = new BusinessUnitService(repository);
  for (const item of policies) app.routePolicyRegistry.register(item);

  await app.register(async (scoped) => {
    scoped.addHook('preHandler', async (request) => {
      // F1-FIX8 item 1: política pela rota que casou, não pelo `request.url` cru.
      const match = matchRequestRoutePolicy(app.routePolicyRegistry, request);
      applyRoutePolicy(request, match.policy, match.params);
    });

    scoped.get('/api/business-units', { schema: { tags: ['companies'], querystring: companyQueryJson, ...documentQuery(companyQuery) } }, async (request) => {
      const scope = requestScope(request);
      return successResponse((await service.list(scope)).map(view), request.id);
    });

    scoped.get('/api/business-units/:unitId', { schema: { tags: ['companies'], querystring: companyQueryJson, params: unitParamsJson, ...documentQuery(companyQuery), ...documentParams(unitParams) } }, async (request) => {
      const scope = requestScope(request);
      const { unitId } = unitParams.parse(request.params);
      return successResponse(view(await service.get(scope, unitId)), request.id);
    });

    // F1-FIX14: criar unidade (filial) é estrutura da empresa: settings.edit, antes do esquema do corpo.
    scoped.post('/api/business-units', { preValidation: accessFirst({ resource: 'settings', action: 'edit' }), schema: { tags: ['companies'], body: createBodyJson } }, async (request, reply) => {
      const actor = request.actor!;
      const body = createBody.parse(request.body);
      const scope = resolveWorkspaceRecordScope(request.membershipContext, body.companyId);
      const unit = await service.create({ ...scope, code: body.code, name: body.name, actorId: actor.id });
      return reply.status(201).send(successResponse(view(unit), request.id));
    });
  });
}

function policy(method: string, path: string, permission: 'workspace:data:read' | 'workspace:data:write'): ProtectedRoutePolicy {
  return { method, path, mode: 'permission', permission: { permission, context: (request) => ({ ...requestScope(request), scope: 'company' }) } };
}
function requestScope(request: FastifyRequest) {
  const query = companyQuery.parse(request.query);
  const body = request.body && typeof request.body === 'object' ? createBody.partial().parse(request.body) : {};
  return resolveWorkspaceRecordScope(request.membershipContext, query.companyId ?? body.companyId);
}
function view(unit: Awaited<ReturnType<BusinessUnitService['get']>>) {
  return { id: unit.id, companyId: unit.companyId, code: unit.code, name: unit.name, status: unit.status, createdAt: unit.createdAt.toISOString(), updatedAt: unit.updatedAt.toISOString() };
}

const companyQueryJson = { type: 'object', additionalProperties: false, properties: { companyId: { type: 'string', minLength: 1 } } } as const;
const unitParamsJson = { type: 'object', additionalProperties: false, required: ['unitId'], properties: { unitId: { type: 'string', format: 'uuid' } } } as const;
const createBodyJson = { type: 'object', additionalProperties: false, required: ['code', 'name'], properties: { companyId: { type: 'string', minLength: 1 }, code: { type: 'string', minLength: 1, maxLength: 32 }, name: { type: 'string', minLength: 1, maxLength: 120 } } } as const;
