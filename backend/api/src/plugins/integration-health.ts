import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { accessFirst } from '../access-control/require-access.js';
import { auditSinkOf, AuditWriteError, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  FINANCE_WORKER_HEALTH_PREFIX,
  ProviderHealthRegistry,
  createProviderHealthEntries,
  postgresProviderHealthStore,
} from '../integrations/health/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/index.js';
import type { ProviderHealthDeps, ProviderHealthScope, ProviderHealthStore } from '../integrations/health/index.js';

/**
 * F3-F1 (item 27 da F2): cartão de saúde das integrações.
 *   GET  /api/integrations/providers            → { items: ProviderStatusCard[], canCheck } (settings.view)
 *   POST /api/integrations/providers/:id/check  → ProviderStatusCard (settings.edit; 1 por minuto por provedor
 *        e empresa → 429 PROVIDER_CHECK_RATE_LIMITED com Retry-After)
 * Pipeline: sessão → empresa da sessão → RBAC → perfil (preValidation, antes de tudo) → zod → registro →
 * gravação + auditoria `integration.health_checked` na mesma transação (falha da auditoria → 503, nada gravado).
 * A verificação nunca gera custo (ver integrations/health/registry.ts).
 * Junção: `app.ts` chama `registerIntegrationHealthRoutes(app)` depois do banco, do controle de acesso, da
 * trilha e de `public-integration-connections` (usa `app.integrationConnections` para e-mail e WhatsApp).
 */
export type IntegrationHealthPluginDependencies = {
  /** Sem ele: entradas de `PROVIDER_HEALTH_FACTORIES` com o ambiente da app e a guarda do Postgres. */
  registry?: ProviderHealthRegistry;
  /** Sem ela: a trilha da app. Sem nenhuma, a verificação responde 503 (falha fechada). */
  audit?: AuditSink;
  /** Dependências extras das entradas (conexões de Pix, parceiro e Stripe da empresa — E1/D3). */
  deps?: Partial<Omit<ProviderHealthDeps, 'env'>>;
};

const paramsSchema = z.object({ id: z.string().trim().min(1).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u) }).strict();

function sessionScope(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): ProviderHealthScope {
  requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, undefined);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${description} (HTTP ${status}).`,
    type: 'object',
    additionalProperties: true,
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Id de provedor inválido');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil não tem settings.view (ver) ou settings.edit (verificar)');
const E404 = errorEnvelope(404, ['PROVIDER_NOT_FOUND'], 'Provedor desconhecido');
const E429 = errorEnvelope(429, ['PROVIDER_CHECK_RATE_LIMITED'], 'Este provedor foi verificado há menos de 1 minuto nesta empresa (Retry-After em segundos)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A auditoria não gravou; nada foi gravado');
const security = [{ bearerAuth: [] }];
const tags = ['integrations'];

export async function registerIntegrationHealthRoutes(app: FastifyInstance, dependencies: IntegrationHealthPluginDependencies = {}): Promise<void> {
  const sink = (): AuditSink | undefined => dependencies.audit ?? auditSinkOf(app);
  const registry = dependencies.registry ?? defaultRegistry(app, dependencies.deps ?? {});

  app.get('/api/integrations/providers', {
    schema: {
      tags, security,
      summary: 'Modo e saúde de cada provedor externo da empresa (cartão de saúde das integrações)',
      description: 'F3-F1. { items: [{ id, name, group, mode (real|simulador|sem_credencial|desligado), health (null = ainda não verificado), lastSuccessAt, nextAction }], canCheck }. Não chama provedor nenhum. Exige settings.view.',
      response: { 200: ok('{ items, canCheck }'), 401: E401, 403: E403 }, ...semFiltros(),
    },
    preValidation: accessFirst({ resource: 'settings', action: 'view' }),
  }, async (request) => {
    const scope = sessionScope(request, 'workspace:data:read');
    const access = await request.server.access.forRequest(request);
    const canCheck = decideAccess(request.actor?.id ?? '', access, { resource: 'settings', action: 'edit' }).allowed;
    return successResponse({ items: await registry.list(scope), canCheck }, request.id);
  });

  app.post('/api/integrations/providers/:id/check', {
    schema: {
      tags, security,
      summary: 'Verifica agora a saúde de um provedor (sem custo; 1 por minuto por provedor e empresa)',
      description: 'F3-F1. Nunca dispara consulta paga (a Serasa só pega o token). Prazo de 5 s (passou → falha). Grava o resultado ("funcionou pela última vez em") e audita na mesma transação. Exige settings.edit.',
      params: { type: 'object', properties: { id: { type: 'string', description: 'Id do provedor (ex.: pix-bcb)' } } },
      response: { 200: ok('ProviderStatusCard'), 400: E400, 401: E401, 403: E403, 404: E404, 429: E429, 503: E503 },
    },
    preValidation: accessFirst({ resource: 'settings', action: 'edit' }),
  }, async (request) => {
    const scope = sessionScope(request, 'workspace:data:write');
    const actorId = requireAuthentication(request).id;
    const { id } = paramsSchema.parse(request.params);
    const card = await registry.check(scope, id, {
      actorId,
      audit: async (transaction, result) => {
        const target = sink();
        if (!target) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await recordAuditMaybeInForeignTransaction(target, request, {
          action: 'integration.health_checked',
          resource: 'integration_health',
          recordId: id,
          summary: `Saúde do provedor ${result.name} verificada: ${result.health?.status ?? 'sem resultado'}.`,
          after: { providerId: id, mode: result.mode, status: result.health?.status ?? null, latencyMs: result.health?.latencyMs ?? null },
        }, transaction);
      },
    });
    return successResponse(card, request.id);
  });
}

function defaultRegistry(app: FastifyInstance, extra: Partial<Omit<ProviderHealthDeps, 'env'>>): ProviderHealthRegistry {
  const store: ProviderHealthStore = postgresProviderHealthStore(app.database);
  const connections = app.hasDecorator('integrationConnections')
    ? {
      find: async (scope: ProviderHealthScope, providerId: string) => {
        const found = (await app.integrationConnections.list(scope)).find((item) => item.providerId === providerId);
        return found ? { status: found.status, lastTestedAt: found.lastTestedAt, lastErrorCode: found.lastErrorCode } : null;
      },
    }
    : undefined;
  const entries = createProviderHealthEntries({
    env: app.config.env,
    ...(connections ? { connections } : {}),
    workerRows: async (scope) => (await store.list(scope)).filter((row) => row.providerId.startsWith(FINANCE_WORKER_HEALTH_PREFIX)),
    ...extra,
  });
  return new ProviderHealthRegistry({ entries, store });
}
