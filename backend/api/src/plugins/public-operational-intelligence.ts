import { z } from 'zod';

import { successResponse } from '../core/responses.js';
import { OperationalIntelligenceService } from '../operational-intelligence/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';

import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance } from 'fastify';

const scopeQuerySchema = z.object({ companyId: z.string().trim().min(1).optional() }).strict();
const timelineQuerySchema = scopeQuerySchema.extend({ limit: z.coerce.number().int().min(1).max(250).default(100), resource: z.string().trim().min(1).max(80).optional(), recordId: z.string().trim().min(1).max(160).optional() });

export async function registerPublicOperationalIntelligenceRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  const service = new OperationalIntelligenceService(app.database);
  const routeConfig = { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 120), timeWindow: config.get('RATE_LIMIT_WINDOW') } };

  app.get('/api/operational-intelligence/timeline', { config: routeConfig }, async (request) => {
    requireAuthentication(request);
    const { companyId, limit, resource, recordId } = timelineQuerySchema.parse(request.query);
    const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
    requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
    return successResponse(await service.timeline(scope, limit, { ...(resource ? { resource } : {}), ...(recordId ? { recordId } : {}) }), request.id);
  });

  app.get('/api/operational-intelligence/next-best-actions', { config: routeConfig }, async (request) => {
    requireAuthentication(request);
    const { companyId } = scopeQuerySchema.parse(request.query);
    const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
    requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
    return successResponse(await service.recommendations(scope), request.id);
  });
}
