import { z } from 'zod';
import { requireAccess, requireAnyAccess } from '../access-control/require-access.js';
import type { AccessTarget } from '../access-control/access-policy.js';
import type { AssetPurpose, AssetService } from '../assets/index.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';
import { documentQuery, documentParams } from './openapi-request-body.js';
import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const querySchema = z.object({ companyId: z.string().trim().min(1).optional() });
const paramsSchema = z.object({ id: z.string().uuid() });
const requestSchema = z.object({ purpose: z.enum(['logo', 'onboarding', 'attachment']), filename: z.string().trim().min(1).max(255), mimeType: z.string().trim().min(1).max(120), sizeBytes: z.number().int().positive(), sha256: z.string().regex(/^[0-9a-f]{64}$/u) }).strict();
const contentSchema = z.object({ contentBase64: z.string().min(4).max(12_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/u) }).strict();

export async function registerPublicAssetRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  const rateLimit = { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 60), timeWindow: config.get('RATE_LIMIT_WINDOW') } };
  // F1-FIX14: o arquivo segue o uso dele. Logo e arquivo de implantação são configuração da empresa
  // (gravar = settings.edit; baixar o logo é de todo membro, que o vê no cabeçalho; baixar arquivo
  // de implantação = settings.view). Anexo de conversa é atendimento (enviar = inbox.create, baixar =
  // inbox.view, apagar = inbox.delete). Antes do corpo e do banco, nega quem não tem NENHUMA das
  // ações de escrita; com o arquivo (ou o pedido) em mãos, confere a ação exata do uso.
  app.post('/api/assets/upload-requests', { config: rateLimit }, async (request) => { const actor = requireAuthentication(request); await requireAnyAccess(request, ANY_WRITE); const scope = resolveScope(request, 'storage:upload'); const body = requestSchema.parse(request.body); const target = assetTarget(body.purpose, 'write'); if (target) await requireAccess(request, target); const result = await app.assets.requestUpload({ ...scope, ...body, actorId: actor.id, requestId: request.id }); return successResponse({ asset: view(result.asset), uploadUrl: result.uploadUrl, expiresInSeconds: result.expiresInSeconds }, request.id); });
  app.post('/api/assets/:id/complete', { config: rateLimit }, async (request) => { const actor = requireAuthentication(request); await requireAnyAccess(request, ANY_WRITE); const scope = resolveScope(request, 'storage:upload'); const { id } = paramsSchema.parse(request.params); await requireAssetAccess(app, request, scope, id, 'write'); return successResponse(view(await app.assets.complete({ ...scope, id, actorId: actor.id, requestId: request.id })), request.id); });
  app.post('/api/assets/:id/content', { config: rateLimit }, async (request) => { const actor = requireAuthentication(request); await requireAnyAccess(request, ANY_WRITE); const scope = resolveScope(request, 'storage:upload'); const { id } = paramsSchema.parse(request.params); await requireAssetAccess(app, request, scope, id, 'write'); const { contentBase64 } = contentSchema.parse(request.body); return successResponse(view(await app.assets.uploadContent({ ...scope, id, body: Buffer.from(contentBase64, 'base64'), actorId: actor.id, requestId: request.id })), request.id); });
  app.get('/api/assets/:id/download-url', { schema: { ...documentQuery(querySchema), ...documentParams(paramsSchema) } }, async (request) => { requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:read'); const { id } = paramsSchema.parse(request.params); await requireAssetAccess(app, request, scope, id, 'read'); const result = await app.assets.downloadUrl({ ...scope, id }); return successResponse({ asset: view(result.asset), downloadUrl: result.downloadUrl, expiresInSeconds: result.expiresInSeconds }, request.id); });
  app.delete('/api/assets/:id', { config: rateLimit }, async (request) => { const actor = requireAuthentication(request); await requireAnyAccess(request, ANY_DELETE); const scope = resolveScope(request, 'storage:upload'); const { id } = paramsSchema.parse(request.params); await requireAssetAccess(app, request, scope, id, 'delete'); return successResponse(view(await app.assets.remove({ ...scope, id, actorId: actor.id, requestId: request.id })), request.id); });
}
function resolveScope(request: FastifyRequest, permission: 'storage:upload' | 'workspace:data:read') { const { companyId } = querySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId); requirePermission(request, permission, { ...scope, scope: 'company' }); return scope; }
function view(asset: Awaited<ReturnType<AssetService['complete']>>) { return { id: asset.id, purpose: asset.purpose, filename: asset.filename, mimeType: asset.mimeType, sizeBytes: asset.sizeBytes, status: asset.status, createdAt: asset.createdAt.toISOString(), ...(asset.completedAt ? { completedAt: asset.completedAt.toISOString() } : {}), ...(asset.deletedAt ? { deletedAt: asset.deletedAt.toISOString() } : {}) }; }

type AssetUse = 'read' | 'write' | 'delete';
const ANY_WRITE: readonly AccessTarget[] = [{ resource: 'settings', action: 'edit' }, { resource: 'inbox', action: 'create' }];
const ANY_DELETE: readonly AccessTarget[] = [{ resource: 'settings', action: 'edit' }, { resource: 'inbox', action: 'delete' }];

/** F1-FIX14: ação do perfil que o uso do arquivo exige; `null` = todo membro (só baixar o logo). */
export function assetTarget(purpose: AssetPurpose, use: AssetUse): AccessTarget | null {
  if (purpose === 'attachment') return { resource: 'inbox', action: use === 'read' ? 'view' : use === 'delete' ? 'delete' : 'create' };
  if (purpose === 'logo' && use === 'read') return null;
  return { resource: 'settings', action: use === 'read' ? 'view' : 'edit' };
}

async function requireAssetAccess(app: FastifyInstance, request: FastifyRequest, scope: { tenantId: string; companyId: string }, id: string, use: AssetUse): Promise<void> {
  const asset = await app.assets.get(scope, id);
  const target = assetTarget(asset.purpose, use);
  if (target) await requireAccess(request, target);
}
