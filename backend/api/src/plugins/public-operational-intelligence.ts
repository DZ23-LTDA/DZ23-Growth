import { z } from 'zod';

import { successResponse } from '../core/responses.js';
import { OperationalIntelligenceService, operationalVisibilityFor } from '../operational-intelligence/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';
import { documentQuery } from './openapi-request-body.js';

import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const scopeQuerySchema = z.object({ companyId: z.string().trim().min(1).optional() }).strict();
const timelineQuerySchema = scopeQuerySchema.extend({ limit: z.coerce.number().int().min(1).max(250).default(100), resource: z.string().trim().min(1).max(80).optional(), recordId: z.string().trim().min(1).max(160).optional() });

export async function registerPublicOperationalIntelligenceRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  // FIX-O17C: fuso da empresa ilegível → a tarefa de data pura sai da conta das próximas ações e o erro fica registrado.
  const service = new OperationalIntelligenceService(app.database, undefined, {
    onBusinessTimeZoneError: (event) => app.log.warn({ event: 'operational_intelligence.business_time_zone_unavailable', ...event }, 'Company time zone could not be read'),
  });
  const routeConfig = { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 120), timeWindow: config.get('RATE_LIMIT_WINDOW') } };

  app.get('/api/operational-intelligence/timeline', { schema: documentQuery(timelineQuerySchema), config: routeConfig }, async (request) => {
    requireAuthentication(request);
    const { companyId, limit, resource, recordId } = timelineQuerySchema.parse(request.query);
    const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
    requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
    return successResponse(await service.timeline(scope, limit, { ...(resource ? { resource } : {}), ...(recordId ? { recordId } : {}) }, await visibilityFor(request)), request.id);
  });

  app.get('/api/operational-intelligence/next-best-actions', { schema: documentQuery(scopeQuerySchema), config: routeConfig }, async (request) => {
    requireAuthentication(request);
    const { companyId } = scopeQuerySchema.parse(request.query);
    const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
    requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
    return successResponse(await service.recommendations(scope, await visibilityFor(request)), request.id);
  });
}

/**
 * F1-FIX14: a linha do tempo e as próximas ações juntam vários recursos; sem 403 geral, cada item
 * passa pelo perfil da empresa da sessão (sem empresa na sessão: 403 ACCESS_CONTEXT_REQUIRED).
 */
async function visibilityFor(request: FastifyRequest) {
  const access = await request.server.access.forRequest(request);
  return operationalVisibilityFor(request.actor?.id ?? '', access);
}
