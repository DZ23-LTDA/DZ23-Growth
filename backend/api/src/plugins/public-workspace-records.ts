import { requireAccess, requireWorkspaceActionFirst } from '../access-control/require-access.js';
import { WorkspaceRecordsRepository } from '../workspace-records/index.js';
import { isF3MovedWorkspaceResource, isMovedWorkspaceResource } from '../workspace-records/moved-resources.js';
import { UNIT_SCOPED_RESOURCES, workspaceRecordResources } from '../workspace-records/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';
import { createTenantContextFromRequest } from '../composition/index.js';
import { createSofiaMemoryEngine } from '../ai/sofia/enterprise/sofia-enterprise.factory.js';
import { knowledgeArticleText } from '../ai/sofia/memory/knowledge-article-text.js';
import { successResponse } from '../core/responses.js';
import { applyRoutePolicy, matchRequestRoutePolicy, matchedRoutePath, requireAuthentication, requirePermission } from '../security/index.js';
import { z } from 'zod';
import {
  assignableCompanyMembershipRoles,
  canAssignRole,
  canChangeMember,
  COMPANY_ADMIN_ROLES,
  effectiveMembershipRole,
  keepsCompanyAdministrable,
} from '../membership/index.js';
import { accountChangesFor } from '../auth/account-changes/account-change.runtime.js';
import { countUsersTowardLimit } from '../billing/index.js';
import { countsTowardUserLimit } from '../../../shared/src/plan-matrix.js';
import {
  companySettingsParamsSchema,
  normalizeCompanySettingsPatch,
} from '../companies/index.js';
import {
  handleCreateWorkspaceRecord,
  handleBulkTaskMutation,
  handleDeleteWorkspaceRecord,
  handleGetWorkspaceRecord,
  handleGetWorkspaceLayout,
  handleListWorkspaceRecords,
  handleSaveWorkspaceFavorites,
  handleSaveWorkspacePreferences,
  handleSaveWorkspaceRecents,
  handleUpdateWorkspaceRecord,
  gateMovedResource,
} from '../routes/workspace-records/index.js';

import { auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { requireWorkspaceRecordAccess } from '../access-control/record-access.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ProtectedRoutePolicy } from '../security/index.js';
import type { Company } from '../companies/index.js';
import type { ConfigService } from '../config/config.service.js';
import type { CompanyMembership, MemberManagementDecision, MembershipRole, MembershipService } from '../membership/index.js';
import type { TenantContext } from '../tenant/index.js';
import type { User } from '../users/index.js';

declare module 'fastify' {
  interface FastifyInstance {
    workspaceRecords: WorkspaceRecordsRepository;
  }
}

export async function registerPublicWorkspaceRecordRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  app.decorate('workspaceRecords', new WorkspaceRecordsRepository(app.database));
  registerScopedRoutePolicies(app);

  app.post(
    '/api/knowledge/:id/train',
    { config: rateLimitConfig(config) },
    async (request) => handleTrainKnowledgeArticle(request, app),
  );

  app.get('/api/workspace', async (request) => handleGetWorkspaceLayout(request, app));
  app.put(
    '/api/workspace/favorites',
    { config: rateLimitConfig(config) },
    async (request) => handleSaveWorkspaceFavorites(request, app),
  );

  app.put(
    '/api/workspace/recents',
    { config: rateLimitConfig(config) },
    async (request) => handleSaveWorkspaceRecents(request, app),
  );
  app.put(
    '/api/workspace/preferences',
    { config: rateLimitConfig(config) },
    async (request) => handleSaveWorkspacePreferences(request, app),
  );

  app.post(
    '/api/tasks/bulk',
    unitScopedRouteOptions(app, 'POST', '/api/tasks/bulk', config),
    async (request) => handleBulkTaskMutation(request, app),
  );

  for (const resource of workspaceRecordResources) {
    // F3-C5: o financeiro antigo (títulos em JSON, categorias e centros de custo) foi cortado: as cinco rotas
    // genéricas de cada um respondem 410 RESOURCE_MOVED com o destino no financeiro novo, antes do corpo.
    if (isF3MovedWorkspaceResource(resource)) {
      registerMovedResourceRoutes(app, resource, config);
      continue;
    }
    if (resource.startsWith('pos-')) {
      // F2-I3: orçamento, regra e comissão do PDV saíram de workspace_records; as rotas genéricas
      // (que não existiam) respondem 410 RESOURCE_MOVED com o destino, como as dos outros movidos.
      if (isMovedWorkspaceResource(resource)) registerMovedResourceRoutes(app, resource, config);
      continue;
    }
    const basePath = `/api/${resource}`;
    const detailPath = `${basePath}/:id`;

    if (resource === 'companies') {
      app.get(basePath, async (request) => handleListCompanies(request, app));
      app.get(`${detailPath}/settings`, async (request) => handleGetCompanySettings(request, app));
      app.patch(
        `${detailPath}/settings`,
        { config: rateLimitConfig(config) },
        async (request) => handleUpdateCompanySettings(request, app),
      );
      app.get(detailPath, async (request) => handleGetCompany(request, app));
    } else if (resource === 'users') {
      app.get(basePath, async (request) => handleListUsers(request, app));
      app.post(
        `${basePath}/invitations`,
        { config: rateLimitConfig(config) },
        async (request) => handleInviteUser(request, app),
      );
      app.get(detailPath, async (request) => handleGetUser(request, app));
      app.patch(
        `${detailPath}/membership`,
        { config: rateLimitConfig(config) },
        async (request) => handleUpdateUserMembership(request, app),
      );
    } else {
      app.get(basePath, hasExplicitResourcePolicy(resource) ? unitScopedRouteOptions(app, 'GET', basePath) : {}, async (request) => handleListWorkspaceRecords(request, app, resource));
      app.get(detailPath, hasExplicitResourcePolicy(resource) ? unitScopedRouteOptions(app, 'GET', detailPath) : {}, async (request) => handleGetWorkspaceRecord(request, app, resource));
    }

    app.post(
      basePath,
      hasExplicitResourcePolicy(resource) ? unitScopedRouteOptions(app, 'POST', basePath, config) : { config: rateLimitConfig(config) },
      async (request) => handleCreateWorkspaceRecord(request, app, resource),
    );
    app.patch(
      detailPath,
      hasExplicitResourcePolicy(resource) ? unitScopedRouteOptions(app, 'PATCH', detailPath, config) : { config: rateLimitConfig(config) },
      async (request) => {
        if (resource === 'companies') {
          return handleUpdateCompany(request, app);
        }

        return handleUpdateWorkspaceRecord(request, app, resource);
      },
    );
    app.delete(
      detailPath,
      hasExplicitResourcePolicy(resource) ? unitScopedRouteOptions(app, 'DELETE', detailPath, config) : { config: rateLimitConfig(config) },
      async (request) => handleDeleteWorkspaceRecord(request, app, resource),
    );
  }
}

const explicitPolicyResources = new Set<string>([...UNIT_SCOPED_RESOURCES, 'inventory', 'products']);
const scopedRoutePolicies: ProtectedRoutePolicy[] = [
  ...resourcePolicies('tasks'),
  unitScopedPolicy('POST', '/api/tasks/bulk', 'workspace:data:write'),
  ...resourcePolicies('calendar'),
  ...resourcePolicies('projects'),
  ...resourcePolicies('purchases'),
  ...resourcePolicies('inventory'),
  ...resourcePolicies('products'),
];

function resourcePolicies(resource: 'tasks' | 'calendar' | 'projects' | 'purchases' | 'inventory' | 'products'): ProtectedRoutePolicy[] {
  const basePath = `/api/${resource}`;
  return [
    unitScopedPolicy('GET', basePath, 'workspace:data:read'),
    unitScopedPolicy('HEAD', basePath, 'workspace:data:read'),
    unitScopedPolicy('GET', `${basePath}/:id`, 'workspace:data:read'),
    unitScopedPolicy('HEAD', `${basePath}/:id`, 'workspace:data:read'),
    unitScopedPolicy('POST', basePath, 'workspace:data:write'),
    unitScopedPolicy('PATCH', `${basePath}/:id`, 'workspace:data:write'),
    unitScopedPolicy('DELETE', `${basePath}/:id`, 'workspace:data:write'),
  ];
}

function registerScopedRoutePolicies(app: FastifyInstance): void {
  for (const policy of scopedRoutePolicies) app.routePolicyRegistry.register(policy);
}

function hasExplicitResourcePolicy(resource: string): boolean {
  return explicitPolicyResources.has(resource);
}

export function unitScopedRouteOptions(app: FastifyInstance, method: string, path: string, config?: ConfigService) {
  return {
    ...(config ? { config: rateLimitConfig(config) } : {}),
    preHandler: async (request: FastifyRequest) => {
      // F1-FIX8 item 1: política pela rota que casou, não pelo `request.url` cru.
      const match = matchRequestRoutePolicy(app.routePolicyRegistry, request);
      if (!match.matched || match.policy?.path !== path || (request.method !== 'HEAD' && request.method !== method)) {
        throw new Error(`Unit-scoped Route Policy registration mismatch for ${request.method} ${matchedRoutePath(request) ?? request.url}.`);
      }
      applyRoutePolicy(request, match.policy, match.params);
    },
  };
}

export function unitScopedPolicy(
  method: string,
  path: string,
  permission: 'workspace:data:read' | 'workspace:data:write',
): ProtectedRoutePolicy {
  return {
    method,
    path,
    mode: 'permission',
    description: `Canonical unit-scoped resource ${method} policy.`,
    permission: {
      permission,
      context: (request) => {
        const membership = request.membershipContext;
        const companyId = membership?.companyId ?? (membership?.allowedCompanyIds.length === 1 ? membership.allowedCompanyIds[0] : undefined);
        return { tenantId: membership?.tenantId ?? '', ...(companyId ? { companyId } : {}), scope: 'company' };
      },
    },
  };
}

const knowledgeArticleParamsSchema = z.object({ id: z.string().uuid() }).strict();
const knowledgeArticleQuerySchema = z.object({ companyId: z.string().min(1).optional() }).strict();

async function handleTrainKnowledgeArticle(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  // F1-FIX14: treinar a Sofia com um artigo é editar a base de conhecimento (`sofia.edit`, o recurso
  // da base no mapa da C2): decidido antes do módulo, do registro e da memória; depois, de novo com
  // o artigo (dono do registro).
  await requireWorkspaceActionFirst(request, 'knowledge', 'edit');
  const { id } = knowledgeArticleParamsSchema.parse(request.params);
  const { companyId } = knowledgeArticleQuerySchema.parse(request.query);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);

  requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' });
  await app.workspaceModuleAccess.assertEnabled(scope, 'knowledge-base');

  const article = await app.workspaceRecords.get({ ...scope, resource: 'knowledge', id });
  const notFound = () => knowledgeTrainingError(404, 'KNOWLEDGE_ARTICLE_NOT_FOUND', 'Artigo da base de conhecimento não encontrado.');
  if (!article) throw notFound();
  await requireWorkspaceRecordAccess(request, 'knowledge', 'edit', article, notFound);

  const title = requiredKnowledgeText(article.title, 'título', 240);
  requiredKnowledgeText(article.content, 'conteúdo', 100_000);
  const category = optionalKnowledgeText(article.category, 160) ?? 'Geral';
  const memory = createSofiaMemoryEngine(app);
  if (!memory) {
    throw knowledgeTrainingError(503, 'SOFIA_MEMORY_NOT_CONFIGURED', 'O treinamento da Sofia não está configurado neste ambiente.');
  }

  const health = await memory.health();
  if (health.status === 'disconnected') {
    throw knowledgeTrainingError(503, 'SOFIA_MEMORY_UNAVAILABLE', 'A memória da Sofia está indisponível no momento.');
  }

  const trainedAt = new Date().toISOString();
  // Qdrant accepts UUID string point identifiers; the workspace article UUID is
  // stable, tenant-scoped by collection, and makes retraining idempotent.
  const memoryDocumentId = id;
  const indexed = await memory.remember({
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    userId: actor.id,
    requestId: request.id,
    module: 'support',
    scope: 'company',
    content: knowledgeArticleText(article),
    metadata: {
      origin: 'workspace-knowledge-base',
      sourceObjectKey: `knowledge:${id}`,
      articleId: id,
      title,
      category,
      status: optionalKnowledgeText(article.status, 40) ?? 'Rascunho',
    },
    sensitivity: 'internal',
    id: memoryDocumentId,
    tenantContext: createTenantContextFromRequest(request),
  });

  const updated = await app.workspaceRecords.update({
    ...scope,
    resource: 'knowledge',
    id,
    actorId: actor.id,
    data: { trainedAt, memoryDocumentId: indexed.memoryDocumentId },
  });
  if (!updated) {
    throw knowledgeTrainingError(409, 'KNOWLEDGE_TRAINING_STATE_NOT_SAVED', 'O conteúdo foi indexado, mas o estado do artigo não pôde ser atualizado. Tente novamente.');
  }

  return successResponse({ article: updated, memoryDocumentId: indexed.memoryDocumentId, trainedAt }, request.id);
}

function requiredKnowledgeText(value: unknown, field: string, maxLength: number): string {
  const normalized = optionalKnowledgeText(value, maxLength);
  if (!normalized) throw knowledgeTrainingError(422, 'KNOWLEDGE_ARTICLE_INVALID', `O ${field} do artigo é obrigatório para treinar a Sofia.`);
  return normalized;
}

function optionalKnowledgeText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  if (!normalized) return undefined;
  if (normalized.length > maxLength) throw knowledgeTrainingError(422, 'KNOWLEDGE_ARTICLE_INVALID', 'Um campo do artigo excede o tamanho permitido.');
  return normalized;
}

function knowledgeTrainingError(statusCode: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { statusCode, code });
}

const userMembershipPatchSchema = z.object({
  companyId: z.string().min(1).optional(),
  role: z.enum(assignableCompanyMembershipRoles).optional(),
  status: z.enum(['active', 'invited', 'suspended', 'disabled', 'revoked']).optional(),
}).refine((value) => value.role || value.status, {
  message: 'At least one membership field is required.',
});

const userInvitationSchema = z.object({
  email: z.string().trim().email().transform((value) => value.toLowerCase()),
  name: z.string().trim().min(2).max(120).optional(),
  companyId: z.string().min(1).optional(),
  role: z.enum(assignableCompanyMembershipRoles).default('operator'),
}).strict();

const companyProfilePatchSchema = z.object({
  name: z.string().trim().min(2).max(160).optional(),
  slug: z.string().trim().min(2).max(80).regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/).optional(),
}).strict().refine((value) => value.name || value.slug, {
  message: 'At least one company field is required.',
});

const protectedMembershipRoles = new Set<MembershipRole>([
  'tenant_owner',
  'company_owner',
  'platform_owner',
  'system',
]);

/**
 * F2-I3 / F3-C5: rotas genéricas de um recurso movido sem rota própria (`pos-*` e o financeiro antigo): as
 * cinco formas de sempre, todas com 410 RESOURCE_MOVED (`gateMovedResource`) no `onRequest` da rota — depois da
 * sessão (o `onRequest` da autenticação roda antes) e ANTES de ler o corpo (nem o parser de JSON roda: corpo
 * inválido, enorme ou de tipo desconhecido não muda a resposta), sem ler consulta nem banco.
 */
function registerMovedResourceRoutes(app: FastifyInstance, resource: string, config: ConfigService): void {
  const basePath = `/api/${resource}`;
  const detailPath = `${basePath}/:id`;
  const onRequest = async (request: FastifyRequest): Promise<void> => {
    gateMovedResource(request, resource);
  };
  const moved = async (): Promise<never> => {
    throw new Error('recurso movido sem 410');
  };
  app.get(basePath, { onRequest }, moved);
  app.get(detailPath, { onRequest }, moved);
  app.post(basePath, { onRequest, config: rateLimitConfig(config) }, moved);
  app.patch(detailPath, { onRequest, config: rateLimitConfig(config) }, moved);
  app.delete(detailPath, { onRequest, config: rateLimitConfig(config) }, moved);
}

function rateLimitConfig(config: ConfigService) {
  return {
    rateLimit: {
      max: Math.min(config.get('RATE_LIMIT_MAX'), 60),
      timeWindow: config.get('RATE_LIMIT_WINDOW'),
    },
  };
}

async function handleListCompanies(request: FastifyRequest, app: FastifyInstance) {
  const tenantContext = createTenantContextFromRequest(request);
  const companyId = request.membershipContext?.companyId ?? request.membershipContext?.allowedCompanyIds[0];

  requirePermission(request, 'workspace:data:read', {
    tenantId: tenantContext.identity.tenantId,
    ...(companyId ? { companyId } : {}),
    scope: 'company',
  });

  const allowedCompanyIds = new Set(request.membershipContext?.allowedCompanyIds ?? []);
  const companies = await app.companies.listCompaniesForTenant(tenantContext);
  const visibleCompanies = allowedCompanyIds.size > 0
    ? companies.filter((company) => allowedCompanyIds.has(company.id))
    : companies;

  return successResponse({
    items: visibleCompanies.map(toFrontendCompany),
    total: visibleCompanies.length,
    page: 1,
    pageSize: visibleCompanies.length,
  }, request.id);
}

async function handleGetCompany(request: FastifyRequest, app: FastifyInstance) {
  const { id: companyId = '' } = request.params as { id?: string };
  const tenantContext = createTenantContextFromRequest(request);

  requirePermission(request, 'workspace:data:read', {
    tenantId: tenantContext.identity.tenantId,
    companyId,
    scope: 'company',
  });

  if (!request.membershipContext?.allowedCompanyIds.includes(companyId)) {
    throw new CompanyRouteError('COMPANY_ACCESS_DENIED', 'Company is not available for this user.', 403);
  }

  const company = await app.companies.getCompanyById(tenantContext, companyId);
  if (!company) {
    throw new CompanyRouteError('COMPANY_NOT_FOUND', 'Company was not found.', 404);
  }

  return successResponse(toFrontendCompany(company), request.id);
}

async function handleUpdateCompany(request: FastifyRequest, app: FastifyInstance) {
  requireAuthentication(request);
  // F1-FIX14: mudar o cadastro da empresa é configuração (`settings.edit`), antes do corpo.
  await requireAccess(request, { resource: 'settings', action: 'edit' });
  const { id: companyId = '' } = request.params as { id?: string };
  assertSessionCompanyTarget(request, companyId);
  const tenantContext = createTenantContextFromRequest(request);
  const patch = companyProfilePatchSchema.parse(request.body);

  requirePermission(request, 'workspace:data:write', {
    tenantId: tenantContext.identity.tenantId,
    companyId,
    scope: 'company',
  });

  if (!request.membershipContext?.allowedCompanyIds.includes(companyId)) {
    throw new CompanyRouteError('COMPANY_ACCESS_DENIED', 'Company is not available for this user.', 403);
  }

  const updated = await app.companies.updateCompanyProfile(tenantContext, {
    companyId,
    ...(patch.name ? { name: patch.name } : {}),
    ...(patch.slug ? { slug: patch.slug } : {}),
  });
  if (!updated) {
    throw new CompanyRouteError('COMPANY_NOT_FOUND', 'Company was not found.', 404);
  }

  return successResponse(toFrontendCompany(updated), request.id);
}

/**
 * F1-FIX17 item 1: o perfil que decide (`requireAccess`) é o da empresa da SESSÃO; então só se
 * grava na empresa da sessão. Outra empresa, mesmo com vínculo (e mesmo que apareça em
 * `allowedCompanyIds`), só pela troca de sessão (POST /api/auth/session/company, F1-E1).
 */
function assertSessionCompanyTarget(request: FastifyRequest, companyId: string): void {
  const sessionCompanyId = request.membershipContext?.companyId;
  if (!sessionCompanyId || companyId !== sessionCompanyId) {
    throw new CompanyRouteError('COMPANY_NOT_SESSION', 'Esta empresa não é a da sua sessão. Troque de empresa para alterá-la.', 403);
  }
}

class CompanyRouteError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'CompanyRouteError';
  }
}

function toFrontendCompany(company: Company) {
  return {
    id: company.id,
    tenantId: company.tenantId,
    name: company.name,
    slug: company.slug,
    plan: company.type === 'internal' ? 'enterprise' : 'starter',
    branding: {
      brandName: company.name,
      accent: '#0f766e',
    },
    status: company.status,
    type: company.type,
    createdAt: company.createdAt,
    updatedAt: company.updatedAt,
  };
}

async function handleGetCompanySettings(request: FastifyRequest, app: FastifyInstance) {
  const { id: companyId } = companySettingsParamsSchema.parse(request.params);
  const tenantContext = createTenantContextFromRequest(request);

  requirePermission(request, 'workspace:data:read', {
    tenantId: tenantContext.identity.tenantId,
    companyId,
    scope: 'company',
  });

  if (!request.membershipContext?.allowedCompanyIds.includes(companyId)) {
    throw new CompanyRouteError('COMPANY_ACCESS_DENIED', 'Company is not available for this user.', 403);
  }

  return successResponse(await app.companySettings.get(tenantContext, {
    tenantId: tenantContext.identity.tenantId,
    companyId,
  }), request.id);
}

async function handleUpdateCompanySettings(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  // F1-FIX14: configurações da empresa (regime, filial…) exigem `settings.edit`, antes do corpo.
  await requireAccess(request, { resource: 'settings', action: 'edit' });
  const { id: companyId } = companySettingsParamsSchema.parse(request.params);
  assertSessionCompanyTarget(request, companyId);
  const tenantContext = createTenantContextFromRequest(request);
  const patch = normalizeCompanySettingsPatch(request.body);

  requirePermission(request, 'workspace:data:write', {
    tenantId: tenantContext.identity.tenantId,
    companyId,
    scope: 'company',
  });

  if (!request.membershipContext?.allowedCompanyIds.includes(companyId)) {
    throw new CompanyRouteError('COMPANY_ACCESS_DENIED', 'Company is not available for this user.', 403);
  }

  // F1-D3: company.settings.update / company.branch.change na mesma transação da gravação.
  return successResponse(await app.companySettings.update(tenantContext, {
    tenantId: tenantContext.identity.tenantId,
    companyId,
    patch,
    actorId: actor.id,
  }, auditHook(request, auditSinkOf(app))), request.id);
}

async function handleListUsers(request: FastifyRequest, app: FastifyInstance) {
  requireAuthentication(request);
  const tenantContext = createTenantContextFromRequest(request);
  const companyId = request.membershipContext?.companyId ?? request.membershipContext?.allowedCompanyIds[0];

  if (!companyId) {
    throw new UserRouteError('USER_COMPANY_REQUIRED', 'Company context is required.', 400);
  }

  requirePermission(request, 'workspace:data:read', {
    tenantId: tenantContext.identity.tenantId,
    companyId,
    scope: 'company',
  });

  const memberships = await app.membership.listCompanyMembers(tenantContext, {
    tenantId: tenantContext.identity.tenantId,
    companyId,
  });
  const users = await Promise.all(memberships.map(async (membership) => ({
    membership,
    user: await app.users.getUserById(membership.actorId),
  })));
  const visibleUsers = users.filter((entry): entry is { membership: CompanyMembership; user: User } => !!entry.user);

  return successResponse({
    items: visibleUsers.map(({ membership, user }) => toFrontendUser(user, membership)),
    total: visibleUsers.length,
    page: 1,
    pageSize: visibleUsers.length,
  }, request.id);
}

async function handleGetUser(request: FastifyRequest, app: FastifyInstance) {
  requireAuthentication(request);
  const { id: userId = '' } = request.params as { id?: string };
  const tenantContext = createTenantContextFromRequest(request);
  const companyId = request.membershipContext?.companyId ?? request.membershipContext?.allowedCompanyIds[0];

  if (!companyId) {
    throw new UserRouteError('USER_COMPANY_REQUIRED', 'Company context is required.', 400);
  }

  requirePermission(request, 'workspace:data:read', {
    tenantId: tenantContext.identity.tenantId,
    companyId,
    scope: 'company',
  });

  const membership = await app.membership.getCompanyMembership(tenantContext, {
    tenantId: tenantContext.identity.tenantId,
    companyId,
    actorId: userId,
  });
  if (!membership) {
    throw new UserRouteError('USER_ACCESS_DENIED', 'User is not available for this company.', 403);
  }

  const user = await app.users.getUserById(userId);
  if (!user) {
    throw new UserRouteError('USER_NOT_FOUND', 'User was not found.', 404);
  }

  return successResponse(toFrontendUser(user, membership), request.id);
}

async function handleUpdateUserMembership(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  const { id: userId = '' } = request.params as { id?: string };
  const body = userMembershipPatchSchema.parse(request.body);
  const tenantContext = createTenantContextFromRequest(request);
  const companyId = body.companyId ?? request.membershipContext?.companyId ?? request.membershipContext?.allowedCompanyIds[0];

  if (!companyId) {
    throw new UserRouteError('USER_COMPANY_REQUIRED', 'Company context is required.', 400);
  }

  requirePermission(request, 'workspace:data:write', {
    tenantId: tenantContext.identity.tenantId,
    companyId,
    scope: 'company',
  });

  if (!request.membershipContext?.allowedCompanyIds.includes(companyId)) {
    throw new UserRouteError('USER_ACCESS_DENIED', 'User company is not available for this actor.', 403);
  }

  if (actor.id === userId) {
    throw new UserRouteError('USER_MEMBERSHIP_SELF_CHANGE_DENIED', 'Users cannot change their own membership.', 403);
  }

  const currentMembership = await app.membership.getCompanyMembership(tenantContext, {
    tenantId: tenantContext.identity.tenantId,
    companyId,
    actorId: userId,
  });

  if (!currentMembership) {
    throw new UserRouteError('USER_ACCESS_DENIED', 'User is not available for this company.', 403);
  }

  if (protectedMembershipRoles.has(currentMembership.role)) {
    throw new UserRouteError('USER_MEMBERSHIP_PROTECTED', 'Protected memberships cannot be changed from this route.', 403);
  }

  // DEC-64 (F0-G A1): só dono/admin altera membro; nunca quem está no mesmo nível ou acima
  // (o dono também iguais), nunca para um papel acima do próprio, e a empresa não fica sem admin.
  const actorRole = await actorMemberManagementRole(request, app, tenantContext, companyId, actor.id);
  const targetTenantMembership = await app.membership.getTenantMembership(tenantContext, {
    tenantId: tenantContext.identity.tenantId,
    actorId: userId,
  });
  // F0-G2 (a): o papel de inquilino do alvo só vale com vínculo de inquilino ATIVO, o mesmo
  // critério da contagem de admins (item 4); sem isso, vale o papel da empresa.
  const targetTenantRole = targetTenantMembership?.status === 'active' ? targetTenantMembership.role : currentMembership.role;
  const targetRoleBefore = effectiveMembershipRole(targetTenantRole, currentMembership.role);
  enforceMemberManagement(canChangeMember(actorRole, targetRoleBefore));
  if (body.role) enforceMemberManagement(canAssignRole(actorRole, body.role));
  const changesAccountant = body.role !== undefined && body.role !== currentMembership.role && [body.role, currentMembership.role].includes('accountant');
  // Voltar com o acesso fechado devolve o papel e o perfil guardado: se um deles é Contador, também é o dono quem decide.
  const reopens = !isOpenMembership(currentMembership) && isOpenMembership({ status: body.status ?? currentMembership.status });
  if (changesAccountant || (reopens && await app.access.holdsAccountant(tenantContext.identity.tenantId, companyId, userId, currentMembership.role))) {
    await requireOwnerForAccountant(request, app, tenantContext, companyId, actor.id, actorRole);
  }
  const targetRoleAfter = effectiveMembershipRole(targetTenantRole, body.role ?? currentMembership.role);
  const statusAfter = body.status ?? currentMembership.status;
  const losesAdmin = currentMembership.status === 'active' && COMPANY_ADMIN_ROLES.has(targetRoleBefore)
    && !(statusAfter === 'active' && COMPANY_ADMIN_ROLES.has(targetRoleAfter));
  const updateInput = {
    tenantId: tenantContext.identity.tenantId,
    companyId,
    actorId: userId,
    ...(body.role ? { role: body.role } : {}),
    ...(body.status ? { status: body.status } : {}),
  };
  // F0-G2 itens 4 e 5: tirar um dono/admin conta os outros admins ativos (vínculo de empresa
  // E de inquilino ativos) numa única consulta, sob trava por inquilino, e altera na mesma
  // transação: duas remoções simultâneas dos dois últimos admins não passam juntas (409).
  const updateMembership = (membership: MembershipService) => (losesAdmin
    ? membership.updateCompanyMembershipKeepingAdmin(tenantContext, updateInput, (remainingAdmins) => {
      enforceMemberManagement(keepsCompanyAdministrable({
        targetEffectiveRoleBefore: targetRoleBefore,
        targetEffectiveRoleAfter: targetRoleAfter,
        statusBefore: currentMembership.status,
        statusAfter,
        remainingAdmins,
      }));
    })
    : membership.updateCompanyMembership(tenantContext, updateInput));
  // A pessoa entra de novo (as sessões dela neste inquilino caem) e quem deixa de administrar a empresa perde as
  // chaves de API que criou ou renovou, porque conhece o segredo. Vale também para o pedido repetido.
  const update = () => accountChangesFor(app).changeMembership({
    userId,
    tenantId: tenantContext.identity.tenantId,
    companyId,
    actorId: actor.id,
    requestId: request.id,
    update: updateMembership,
    keepsApiKeys: (updated) => updated.status === 'active' && COMPANY_ADMIN_ROLES.has(targetRoleAfter),
  });
  // F0-D6c (Qwen D6b): mudar papel ou status que passa a ocupar vaga
  // (contador → operador, suspenso → ativo) passa pelo limite de usuários,
  // contado e gravado dentro da trava da empresa.
  const occupiesAfter = occupiesSeat({ role: body.role ?? currentMembership.role, status: body.status ?? currentMembership.status });
  const updatedMembership = occupiesAfter && !occupiesSeat(currentMembership)
    ? await app.billing.limits.withCountedLimit(
      { tenantId: tenantContext.identity.tenantId, companyId, key: 'users' },
      async (assertRoom) => {
        const members = await app.membership.listCompanyMembers(tenantContext, {
          tenantId: tenantContext.identity.tenantId,
          companyId,
        });
        await assertRoom(countUsersTowardLimit(members.filter((member) => member.actorId !== userId)));
        return update();
      },
    )
    : await update();

  if (!updatedMembership) {
    throw new UserRouteError('USER_MEMBERSHIP_UPDATE_FAILED', 'User membership could not be updated.', 404);
  }

  const user = await app.users.getUserById(userId);
  if (!user) {
    throw new UserRouteError('USER_NOT_FOUND', 'User was not found.', 404);
  }

  return successResponse(toFrontendUser(user, updatedMembership), request.id);
}

async function handleInviteUser(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  const body = userInvitationSchema.parse(request.body);
  const tenantContext = createTenantContextFromRequest(request);
  const companyId = body.companyId ?? request.membershipContext?.companyId ?? request.membershipContext?.allowedCompanyIds[0];

  if (!companyId) {
    throw new UserRouteError('USER_COMPANY_REQUIRED', 'Company context is required.', 400);
  }

  requirePermission(request, 'workspace:data:write', {
    tenantId: tenantContext.identity.tenantId,
    companyId,
    scope: 'company',
  });

  if (!request.membershipContext?.allowedCompanyIds.includes(companyId)) {
    throw new UserRouteError('USER_ACCESS_DENIED', 'User company is not available for this actor.', 403);
  }

  const tenantId = tenantContext.identity.tenantId;
  // DEC-64 (F0-G A1): só dono/admin convida, nunca para papel acima do próprio, e o convite
  // não serve para mexer em quem já é membro no mesmo nível ou acima (reconvite muda papel).
  const actorRole = await actorMemberManagementRole(request, app, tenantContext, companyId, actor.id);
  enforceMemberManagement(canAssignRole(actorRole, body.role));
  if (body.role === 'accountant') await requireOwnerForAccountant(request, app, tenantContext, companyId, actor.id, actorRole);
  const invitedUser = await app.users.getUserByEmail(body.email);
  if (invitedUser) {
    const existingMembership = await app.membership.getCompanyMembership(tenantContext, { tenantId, companyId, actorId: invitedUser.id });
    if (existingMembership) {
      if (protectedMembershipRoles.has(existingMembership.role)) {
        throw new UserRouteError('USER_MEMBERSHIP_PROTECTED', 'Protected memberships cannot be changed from this route.', 403);
      }
      const existingTenant = await app.membership.getTenantMembership(tenantContext, { tenantId, actorId: invitedUser.id });
      enforceMemberManagement(canChangeMember(
        actorRole,
        effectiveMembershipRole(existingTenant?.status === 'active' ? existingTenant.role : existingMembership.role, existingMembership.role),
      ));
      // Já é Contador: trocar o papel, ou trazer de volta quem está com o acesso fechado, é com o dono.
      if (existingMembership.role === 'accountant'
        || (!isOpenMembership(existingMembership) && await app.access.holdsAccountant(tenantId, companyId, invitedUser.id, existingMembership.role))) {
        await requireOwnerForAccountant(request, app, tenantContext, companyId, actor.id, actorRole);
      }
    }
  }
  // Cria (ou reaproveita) o usuário e as associações. Quem saiu (revogado,
  // desativado, suspenso) volta a 'invited' com o papel pedido (DeepSeek D6c O1).
  const createInvitation = async () => {
    const user = await app.users.findOrCreatePendingUser({
      email: body.email,
      name: body.name ?? body.email.split('@')[0] ?? body.email,
    });
    let tenantMembership = await app.membership.findOrCreateInvitedTenantMembership(tenantContext, {
      tenantId,
      actorId: user.id,
      role: body.role,
    });
    let companyMembership = await app.membership.findOrCreateInvitedCompanyMembership(tenantContext, {
      tenantId,
      companyId,
      actorId: user.id,
      role: body.role,
    });
    if (!isOpenMembership(companyMembership)) {
      const reinvited = await app.membership.reinviteMemberships(tenantContext, {
        tenantId, companyId, actorId: user.id, role: body.role,
      });
      if (!reinvited.companyMembership) {
        throw new UserRouteError('USER_MEMBERSHIP_UPDATE_FAILED', 'User membership could not be updated.', 404);
      }
      companyMembership = reinvited.companyMembership;
      tenantMembership = reinvited.tenantMembership ?? tenantMembership;
    }
    return { user, tenantMembership, companyMembership };
  };
  // D18 (F0-D6c): o convite que ocupa vaga é contado e criado dentro da trava
  // da empresa — convites simultâneos não passam juntos do limite — e a
  // checagem vem antes de criar o usuário. Quem já é membro ativo ou convidado
  // não ocupa vaga nova; quem saiu e volta ocupa.
  const { user, tenantMembership, companyMembership } = countsTowardUserLimit(body.role)
    ? await app.billing.limits.withCountedLimit({ tenantId, companyId, key: 'users' }, async (assertRoom) => {
      const members = await app.membership.listCompanyMembers(tenantContext, { tenantId, companyId });
      const existingUser = await app.users.getUserByEmail(body.email);
      const existing = existingUser ? members.find((member) => member.actorId === existingUser.id) : undefined;
      if (!existing || !isOpenMembership(existing)) {
        await assertRoom(countUsersTowardLimit(members));
      }
      return createInvitation();
    })
    : await createInvitation();
  const teamInvitation = await app.accountFlows.createTeamInvitation({
    tenantId: tenantContext.identity.tenantId,
    companyId,
    userId: user.id,
    invitedEmail: user.email,
    invitedByUserId: actor.id,
    role: body.role,
  });
  const acceptPath = `/auth/accept-invite?token=${encodeURIComponent(teamInvitation.token)}`;

  return successResponse({
    user: toFrontendUser(user, companyMembership),
    invitation: {
      status: companyMembership.status,
      tenantStatus: tenantMembership.status,
      delivery: 'secure_link',
      expiresAt: teamInvitation.invitation.expiresAt,
      acceptPath,
      acceptUrl: new URL(acceptPath, app.config.get('APP_PUBLIC_URL')).toString(),
    },
  }, request.id);
}

/** Associação viva: ativa ou convidada (as que ocupam vaga, se o papel contar). */
function isOpenMembership(membership: { status: string }): boolean {
  return membership.status === 'active' || membership.status === 'invited';
}

function occupiesSeat(membership: { role: string; status: string }): boolean {
  return isOpenMembership(membership) && countsTowardUserLimit(membership.role);
}

/**
 * DEC-64: papel efetivo do ator NA EMPRESA do pedido (DEC-50: dono/admin do inquilino valem em
 * toda empresa). O papel do token também limita: um token de operador ou leitor não gerencia
 * membros mesmo que o vínculo seja maior.
 */
async function actorMemberManagementRole(
  request: FastifyRequest,
  app: FastifyInstance,
  tenantContext: TenantContext,
  companyId: string,
  actorId: string,
): Promise<MembershipRole> {
  const membershipContext = request.membershipContext;
  const claimRole = request.actor?.role;
  if (!membershipContext || !claimRole || !MEMBER_MANAGER_CLAIM_ROLES.has(claimRole)) {
    throw new UserRouteError('USER_MANAGEMENT_FORBIDDEN', 'Only owners and administrators can manage company members.', 403);
  }
  const companyMembership = membershipContext.companyId === companyId && membershipContext.companyMembership
    ? membershipContext.companyMembership
    : await app.membership.getCompanyMembership(tenantContext, { tenantId: membershipContext.tenantId, companyId, actorId });
  const companyRole = companyMembership?.status === 'active' ? companyMembership.role : undefined;
  return effectiveMembershipRole(membershipContext.tenantRole, companyRole);
}

/**
 * PEND-331: o papel "Contador" dá o perfil Contador, que registra a decisão fiscal da empresa. Só o dono dá ou tira, pelo mesmo critério da tela de
 * perfis (acesso efetivo: papel no grupo, perfil gravado, papel na empresa). Bloquear ou excluir a pessoa continua com quem administra; devolver o
 * acesso dela, não.
 */
async function requireOwnerForAccountant(request: FastifyRequest, app: FastifyInstance, tenantContext: TenantContext, companyId: string, actorId: string, actorRole: MembershipRole): Promise<void> {
  if (actorRole === 'platform_owner') return;
  const context = request.membershipContext!;
  const company = await app.membership.getCompanyMembership(tenantContext, { tenantId: context.tenantId, companyId, actorId });
  const access = await app.access.effectiveFor(context.tenantId, companyId, actorId, {
    activeTenantRole: context.tenantMembership?.status === 'active' ? context.tenantRole : null,
    companyRole: company?.status === 'active' ? company.role : null,
  });
  if (!access.isOwner) throw new UserRouteError('USER_ACCOUNTANT_OWNER_REQUIRED', 'Only an owner can grant or remove the accountant role.', 403);
}

/** Papéis de token que podem corresponder a dono/admin (company_owner/company_admin viram 'manager' no token). */
const MEMBER_MANAGER_CLAIM_ROLES = new Set<string>(['manager', 'tenant_admin', 'tenant_owner', 'platform_owner']);

function enforceMemberManagement(decision: MemberManagementDecision): void {
  if (!decision.allowed) throw new UserRouteError(decision.code, decision.message, decision.statusCode);
}

class UserRouteError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'UserRouteError';
  }
}

/**
 * O que a empresa vê de uma pessoa. Campo novo entra aqui e na lista de tests/account-security.test.ts.
 * Enquanto o convite não é aceito, só aparece o que quem convidou já sabia (o e-mail): nome, foto, situação e
 * datas da conta são da pessoa, e a resposta é igual para conta nova e conta que já existe.
 */
function toFrontendUser(user: User, membership: CompanyMembership) {
  const invited = membership.status === 'invited';
  return {
    id: user.id,
    name: invited ? user.email.split('@')[0] ?? user.email : user.profile.displayName ?? user.email,
    email: user.email,
    ...(user.profile.avatarUrl && !invited ? { avatarUrl: user.profile.avatarUrl } : {}),
    role: toFrontendRole(membership.role),
    membershipRole: membership.role,
    membershipStatus: membership.status,
    permissions: [],
    isPlatformAdmin: membership.role === 'platform_owner',
    status: invited ? 'pending' : user.status,
    ...(invited ? {} : { createdAt: user.createdAt, updatedAt: user.updatedAt }),
  };
}

function toFrontendRole(role: MembershipRole) {
  if (role === 'platform_owner') return 'platform_owner';
  if (role === 'tenant_owner' || role === 'tenant_admin' || role === 'company_owner' || role === 'company_admin') {
    return 'admin';
  }
  if (role === 'manager') return 'manager';
  if (role === 'operator') return 'operator';
  if (role === 'sales') return 'sales';
  if (role === 'financial') return 'financial';

  return 'employee';
}
