import { requireAccess } from '../access-control/require-access.js';
import { z } from 'zod';
import { BrandingService, DrizzleBrandingRepository, InMemoryBrandingRepository } from '../branding/index.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';
import { documentQuery } from './openapi-request-body.js';
import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
const querySchema = z.object({ companyId: z.string().trim().min(1).optional() });
const updateSchema = z.object({ brandName: z.string().trim().min(1).max(80), primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/u), logoAssetId: z.string().uuid().nullable().optional() }).strict();
export async function registerPublicBrandingRoutes(app: FastifyInstance, config: ConfigService) { const repository = config.get('NODE_ENV') === 'test' ? new InMemoryBrandingRepository() : new DrizzleBrandingRepository(app.database); const service = new BrandingService(repository, app.assets); const rateLimit = { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 60), timeWindow: config.get('RATE_LIMIT_WINDOW') } };
  app.get('/api/branding', { schema: documentQuery(querySchema) }, async (request) => { requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:read'); const branding = await service.get(scope); let logoUrl: string | undefined; if (branding?.logoAssetId) logoUrl = await app.assets.contentDataUrl({ ...scope, id: branding.logoAssetId }); return successResponse(branding ? view(branding, logoUrl) : { brandName: 'DZ23', primaryColor: '#0f766e' }, request.id); });
  app.put('/api/branding', { config: rateLimit }, async (request) => { const actor = requireAuthentication(request); await requireAccess(request, { resource: 'settings', action: 'edit' }); /* F1-FIX14: marca é configuração, antes do corpo */ const scope = resolveScope(request, 'workspace:data:write'); const body = updateSchema.parse(request.body); const branding = await service.update({ ...scope, brandName: body.brandName, primaryColor: body.primaryColor, ...(body.logoAssetId !== undefined ? { logoAssetId: body.logoAssetId } : {}), actorId: actor.id, requestId: request.id }); let logoUrl: string | undefined; if (branding.logoAssetId) logoUrl = await app.assets.contentDataUrl({ ...scope, id: branding.logoAssetId }); return successResponse(view(branding, logoUrl), request.id); });
}
function resolveScope(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write') { const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, permission, { ...scope, scope: 'company' }); return scope; }
function view(value: Awaited<ReturnType<BrandingService['update']>>, logoUrl?: string) { return { brandName: value.brandName, primaryColor: value.primaryColor, ...(value.logoAssetId ? { logoAssetId: value.logoAssetId } : {}), ...(logoUrl ? { logoUrl } : {}), updatedAt: value.updatedAt.toISOString() }; }
