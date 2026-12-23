import { requireAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { effectiveMembershipRole } from '../membership/context/effective-role.js';
import { canManageMembers } from '../membership/policies/member-management-policy.js';
import { PostgresDemoDataRepository } from '../onboarding-missions/demo-data.repository.js';
import { DemoDataService } from '../onboarding-missions/demo-data.service.js';
import { PostgresMissionsRepository } from '../onboarding-missions/missions.repository.js';
import { OnboardingMissionsService } from '../onboarding-missions/missions.service.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { MISSION_ACCESS, MISSION_IDS } from '../../../shared/src/onboarding-missions.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditEvent, AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DemoDataRepository, DemoWrittenHook } from '../onboarding-missions/demo-data.service.js';
import type { GrantedMissions, MissionsRepository } from '../onboarding-missions/missions.service.js';

export type OnboardingMissionsPluginDependencies = {
  /** Serviço pronto (testes). Sem ele, monta com o repositório abaixo (ou o do Postgres). */
  service?: OnboardingMissionsService;
  repository?: MissionsRepository;
  /** Demonstração (F1-F3): serviço pronto (testes) ou repositório; sem eles, o do Postgres. */
  demoService?: DemoDataService;
  demoRepository?: DemoDataRepository;
  /** Trilha de auditoria. Sem ela, usa `app.auditTrail` quando registrada (F1-D2). */
  audit?: AuditSink;
};

/**
 * F1-F2: missões de primeiro uso.
 *   GET  /api/onboarding/missions               → { missions, done, total }
 *   POST /api/onboarding/missions/:id/dismiss   → grava em onboarding_state.dismissedMissions
 *   POST /api/onboarding/missions/:id/restore   → retira de onboarding_state.dismissedMissions
 *
 * Vale só a empresa da sessão (`?companyId` de outra: 403). Ler exige `workspace:data:read`
 * (todo membro vê o próprio Início); dispensar e restaurar mudam um estado da empresa e exigem
 * `settings.edit` no perfil de acesso (F1-FIX4 item 4; antes bastava `workspace:data:write`).
 * J2-D14: cada missão só sai (e só conta) para quem pode fazê-la (`MISSION_ACCESS` declara o acesso de todas).
 *
 * F1-F3: dados de demonstração rotulados (`data.__demo = true` + `data.__demoBatchId`).
 *   GET    /api/demo-data   → { loaded, records, canManage }   (workspace:data:read)
 *   POST   /api/demo-data   → 201 { created, branch }; 409 DEMO_ALREADY_LOADED
 *   DELETE /api/demo-data   → { removed } — só os registros do lote atual
 * Carregar e remover exigem `workspace:data:write` (RBAC) e `settings.edit` (perfil de acesso), só
 * na empresa da sessão, e gravam `demo.load` / `demo.remove` na trilha (na mesma transação quando
 * a trilha sabe gravar nela). O lote nunca sai nas respostas.
 *
 * Junção: `app.ts` chama `registerOnboardingMissionsRoutes(app)` depois do plugin de banco e de
 * `registerAuditTrailRoutes` (para `app.auditTrail` já existir).
 */
export async function registerOnboardingMissionsRoutes(
  app: FastifyInstance,
  dependencies: OnboardingMissionsPluginDependencies = {},
): Promise<void> {
  const service = dependencies.service ?? new OnboardingMissionsService({
    repository: dependencies.repository ?? new PostgresMissionsRepository(app.database),
  });
  const audit = (): AuditSink | undefined => dependencies.audit ?? (app.hasDecorator('auditTrail') ? app.auditTrail : undefined);
  const demo = dependencies.demoService ?? new DemoDataService({
    repository: dependencies.demoRepository ?? new PostgresDemoDataRepository(app.database),
  });

  app.get('/api/onboarding/missions', {
    schema: {
      tags: ['onboarding'],
      summary: 'Missões de primeiro uso da empresa da sessão, com progresso calculado no servidor',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const scope = missionScope(request, 'workspace:data:read');
    return successResponse(await service.list(scope, await grantedMissions(request)), request.id);
  });

  for (const operation of ['dismiss', 'restore'] as const) {
    app.post(`/api/onboarding/missions/:id/${operation}`, {
      schema: {
        tags: ['onboarding'],
        summary: operation === 'dismiss'
          ? 'Dispensa uma missão de primeiro uso (sai do total; volta por restaurar)'
          : 'Traz de volta uma missão de primeiro uso dispensada',
        security: [{ bearerAuth: [] }],
      },
    }, async (request) => {
      const actor = requireAuthentication(request);
      // F1-FIX4 item 4: muda uma configuração da empresa → settings.edit no perfil de acesso (não
      // basta workspace:data:write, que todo operador tem). Ler continua com workspace:data:read.
      const scope = missionScope(request, 'workspace:data:read');
      await requireAccess(request, { resource: 'settings', action: 'edit' });
      const id = missionIdParam(request);
      const input = { ...scope, actorId: actor.id };
      const granted = await grantedMissions(request);
      const response = operation === 'dismiss' ? await service.dismiss(input, id, granted) : await service.restore(input, id, granted);
      await audit()?.record(request, {
        action: `mission.${operation}`,
        resource: 'onboarding',
        recordId: id,
        summary: operation === 'dismiss' ? `Missão de primeiro uso dispensada: ${id}` : `Missão de primeiro uso restaurada: ${id}`,
      });
      return successResponse(response, request.id);
    });
  }

  app.get('/api/demo-data', {
    schema: {
      tags: ['onboarding'],
      summary: 'Se a empresa da sessão está com dados de demonstração e se quem pede pode carregar ou remover',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const scope = missionScope(request, 'workspace:data:read');
    const status = await demo.status(scope);
    return successResponse({ ...status, canManage: await canManageDemo(request) }, request.id);
  });

  app.post('/api/demo-data', {
    schema: {
      tags: ['onboarding'],
      summary: 'Carrega dados de demonstração do ramo da empresa (rotulados; saem inteiros com DELETE)',
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const actor = requireAuthentication(request);
    const scope = missionScope(request, 'workspace:data:write');
    await requireAccess(request, { resource: 'settings', action: 'edit' });
    const trail = auditWriter(request, audit(), (result: { batchId: string; created: number }) => ({
      action: 'demo.load',
      resource: 'onboarding',
      recordId: result.batchId,
      summary: `Dados de demonstração carregados: ${result.created} registros`,
    }));
    const result = await demo.load({ tenantId: scope.tenantId, companyId: scope.companyId, actorId: actor.id }, trail.hook);
    await trail.flush();
    return reply.code(201).send(successResponse({ created: result.created, branch: result.branch }, request.id));
  });

  app.delete('/api/demo-data', {
    schema: {
      tags: ['onboarding'],
      summary: 'Remove os dados de demonstração (só os do lote atual; dado real nunca é tocado)',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = missionScope(request, 'workspace:data:write');
    await requireAccess(request, { resource: 'settings', action: 'edit' });
    const trail = auditWriter(request, audit(), (result: { batchId: string | null; removed: number }) => ({
      action: 'demo.remove',
      resource: 'onboarding',
      ...(result.batchId ? { recordId: result.batchId } : {}),
      summary: `Dados de demonstração removidos: ${result.removed} registros`,
    }));
    const result = await demo.remove({ tenantId: scope.tenantId, companyId: scope.companyId, actorId: actor.id }, trail.hook);
    await trail.flush();
    return successResponse(result, request.id);
  });
}

/** `settings.edit` no perfil de acesso: decide se o Início oferece carregar/remover. Falha fechada. */
async function canManageDemo(request: FastifyRequest): Promise<boolean> {
  try {
    await requireAccess(request, { resource: 'settings', action: 'edit' });
    return true;
  } catch {
    return false;
  }
}

/** O mesmo papel que convidar pessoas e conectar o WhatsApp exigem: dono ou administrador, do inquilino ou da empresa. */
function isCompanyAdmin(request: FastifyRequest): boolean {
  const membership = request.membershipContext;
  return membership !== undefined && canManageMembers(effectiveMembershipRole(membership.tenantRole, membership.companyRole)).allowed;
}

/** J2-D14: missões que a pessoa da sessão pode fazer (vê a tela de destino e tem a ação). Sem decisão de acesso, nenhuma (falha fechada). */
async function grantedMissions(request: FastifyRequest): Promise<GrantedMissions> {
  const granted = new Set<(typeof MISSION_IDS)[number]>();
  for (const id of MISSION_IDS) {
    const { resource, action, adminOnly } = MISSION_ACCESS[id];
    if (adminOnly && !isCompanyAdmin(request)) continue;
    try {
      await requireAccess(request, { resource, action: 'view' });
      await requireAccess(request, { resource, action });
      granted.add(id);
    } catch {
      // Sem o acesso (ou sem conseguir decidir), a missão fica de fora.
    }
  }
  return granted;
}

/**
 * Evento da trilha para carga/remoção: dentro da transação do repositório quando a trilha sabe
 * gravar nela (se a trilha falhar, a mudança é desfeita); senão, logo depois, em `flush`.
 */
function auditWriter<TResult>(request: FastifyRequest, sink: AuditSink | undefined, build: (result: TResult) => AuditEvent) {
  let pending: AuditEvent | undefined;
  const hook: DemoWrittenHook<TResult> = async (result, transaction) => {
    if (!sink) return;
    const event = build(result);
    if (transaction && sink.recordInTransaction) await sink.recordInTransaction(request, event, transaction);
    else pending = event;
  };
  return {
    hook,
    flush: async () => {
      const event = pending;
      pending = undefined;
      if (event && sink) await sink.record(request, event);
    },
  };
}

function missionScope(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write') {
  requireAuthentication(request);
  const query = (typeof request.query === 'object' && request.query !== null ? request.query : {}) as Record<string, unknown>;
  const requested = typeof query.companyId === 'string' && query.companyId.trim() !== '' ? query.companyId.trim() : undefined;
  // Só a empresa ATIVA da sessão; outra empresa, pela troca de sessão (F1-E1).
  const { tenantId, companyId } = resolveWorkspaceRecordScope(request.membershipContext, requested);
  requirePermission(request, permission, { tenantId, companyId, scope: 'company' });
  return { tenantId, companyId, businessUnitIds: request.authContext?.businessUnitIds ?? [] };
}

function missionIdParam(request: FastifyRequest): string {
  const params = (typeof request.params === 'object' && request.params !== null ? request.params : {}) as Record<string, unknown>;
  return typeof params.id === 'string' ? params.id : '';
}
