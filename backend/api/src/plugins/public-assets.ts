import { z } from 'zod';
import type { AssetService } from '../assets/index.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';
import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const querySchema = z.object({ companyId: z.string().trim().min(1).optional() });
const paramsSchema = z.object({ id: z.string().uuid() });
const requestSchema = z.object({ purpose: z.enum(['logo', 'onboarding', 'attachment']), filename: z.string().trim().min(1).max(255), mimeType: z.string().trim().min(1).max(120), sizeBytes: z.number().int().positive(), sha256: z.string().regex(/^[0-9a-f]{64}$/u) }).strict();
const contentSchema = z.object({ contentBase64: z.string().min(4).max(12_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/u) }).strict();

export async function registerPublicAssetRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  const rateLimit = { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 60), timeWindow: config.get('RATE_LIMIT_WINDOW') } };
  app.post('/api/assets/upload-requests', { config: rateLimit }, async (request) => { const actor = requireAuthentication(request); const scope = resolveScope(request, 'storage:upload'); const body = requestSchema.parse(request.body); const result = await app.assets.requestUpload({ ...scope, ...body, actorId: actor.id, requestId: request.id }); return successResponse({ asset: view(result.asset), uploadUrl: result.uploadUrl, expiresInSeconds: result.expiresInSeconds }, request.id); });
  app.post('/api/assets/:id/complete', { config: rateLimit }, async (request) => { const actor = requireAuthentication(request); const scope = resolveScope(request, 'storage:upload'); const { id } = paramsSchema.parse(request.params); return successResponse(view(await app.assets.complete({ ...scope, id, actorId: actor.id, requestId: request.id })), request.id); });
  app.post('/api/assets/:id/content', { config: rateLimit }, async (request) => { const actor = requireAuthentication(request); const scope = resolveScope(request, 'storage:upload'); const { id } = paramsSchema.parse(request.params); const { contentBase64 } = contentSchema.parse(request.body); return successResponse(view(await app.assets.uploadContent({ ...scope, id, body: Buffer.from(contentBase64, 'base64'), actorId: actor.id, requestId: request.id })), request.id); });
  app.get('/api/assets/:id/download-url', async (request) => { requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:read'); const { id } = paramsSchema.parse(request.params); const result = await app.assets.downloadUrl({ ...scope, id }); return successResponse({ asset: view(result.asset), downloadUrl: result.downloadUrl, expiresInSeconds: result.expiresInSeconds }, request.id); });
  app.delete('/api/assets/:id', { config: rateLimit }, async (request) => { const actor = requireAuthentication(request); const scope = resolveScope(request, 'storage:upload'); const { id } = paramsSchema.parse(request.params); return successResponse(view(await app.assets.remove({ ...scope, id, actorId: actor.id, requestId: request.id })), request.id); });
}
function resolveScope(request: FastifyRequest, permission: 'storage:upload' | 'workspace:data:read') { const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, permission, { ...scope, scope: 'company' }); return scope; }
function view(asset: Awaited<ReturnType<AssetService['complete']>>) { return { id: asset.id, purpose: asset.purpose, filename: asset.filename, mimeType: asset.mimeType, sizeBytes: asset.sizeBytes, status: asset.status, createdAt: asset.createdAt.toISOString(), ...(asset.completedAt ? { completedAt: asset.completedAt.toISOString() } : {}), ...(asset.deletedAt ? { deletedAt: asset.deletedAt.toISOString() } : {}) }; }
