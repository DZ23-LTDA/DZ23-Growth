import { z } from 'zod';

import { DocumentService, documentNotFound, documentShareNotFound, documentUploadNotFound, DrizzleDocumentRepository, InMemoryDocumentRepository } from '../documents/index.js';
import { FiscalArchiveService, postgresFiscalArchiveBackend } from '../fiscal/archive/index.js';
import { planStorageQuota } from '../billing/index.js';
import { requireRecordAccess } from '../access-control/record-access.js';
import { canViewAllOf, requireAccess } from '../access-control/require-access.js';
import { listPageQuerySchema, pageOf, rowWindow } from '../core/list-page.js';
import { successResponse } from '../core/responses.js';
import { eraseDocumentUnlessHeld } from '../privacy/subject-requests/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';

import type { AccessAction } from '../access-control/access.types.js';
import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    documents: DocumentService;
  }
}

const querySchema = z.object({ companyId: z.string().trim().min(1).optional() });
const uploadParamsSchema = z.object({ uploadSessionId: z.string().uuid() });
const documentParamsSchema = z.object({ documentId: z.string().uuid() });
const shareParamsSchema = z.object({ shareId: z.string().uuid() });
const uploadSchema = z.object({ filename: z.string().trim().min(1).max(255), mimeType: z.string().trim().min(1).max(120), sizeBytes: z.number().int().positive(), sha256: z.string().regex(/^[0-9a-f]{64}$/u) }).strict();
const downloadSchema = z.object({ ttlSeconds: z.number().int().positive().max(900).optional() }).strict();
const shareSchema = z.object({ expiresInSeconds: z.number().int().min(60).max(30 * 24 * 60 * 60) }).strict();
const shareAccessSchema = z.object({ token: z.string().trim().min(43).max(128) }).strict();
const maxProxyUploadBodyBytes = 36 * 1024 * 1024;
const uploadContentSchema = z.object({
  contentBase64: z.string().min(4).max(35 * 1024 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/u),
}).strict();

export async function registerPublicDocumentRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  const repository = config.get('NODE_ENV') === 'test' ? new InMemoryDocumentRepository() : new DrizzleDocumentRepository(app.database);
  const service = new DocumentService(repository, app.storage, config.get('JWT_SECRET'));
  if (app.hasDecorator('billing')) service.storageQuota = planStorageQuota(app.billing.limits);
  service.logger = app.log; // F0-D6e: falha na limpeza da cota fica registrada
  // F4-G1: documento com o conteúdo de um arquivo fiscal sob guarda não pode ser apagado (409).
  if (config.get('NODE_ENV') !== 'test') {
    service.retentionGuard = new FiscalArchiveService({ backend: postgresFiscalArchiveBackend(app.database), storage: app.storage, clock: { now: () => new Date() } }).documentRetentionGuard();
  }
  app.decorate('documents', service);
  const mutation = { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 30), timeWindow: config.get('RATE_LIMIT_WINDOW') } };

  // F1-FIX13: cada rota de documento decide pelo perfil (`documents`) logo depois do RBAC, antes do
  // corpo, da cota e do armazenamento. O acesso público por link (share-access) segue sem sessão.
  app.get('/api/storage/documents', async (request) => {
    requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:read');
    await requireAccess(request, { resource: 'documents', action: 'view' });
    const ownerId = (await canViewAllOf(request, 'documents')) ? undefined : requireAuthentication(request).id;
    const page = listPageQuerySchema.parse(request.query);
    const { items, meta } = pageOf(await service.listDocuments(scope, { ownerId, window: rowWindow(page) }), page);
    return successResponse(items.map(documentView), request.id, meta);
  });

  app.post('/api/documents/uploads', { config: mutation }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'storage:upload');
    await requireAccess(request, { resource: 'documents', action: 'create' });
    const body = uploadSchema.parse(request.body);
    const idempotencyKey = readIdempotencyKey(request);
    return successResponse(await service.requestUpload({ ...scope, ...body, idempotencyKey, actorId: actor.id, requestId: request.id }), request.id);
  });

  app.post('/api/documents/uploads/:uploadSessionId/complete', { config: mutation }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'storage:upload');
    await requireAccess(request, { resource: 'documents', action: 'create' });
    const { uploadSessionId } = uploadParamsSchema.parse(request.params);
    await requireOwnerAccess(request, 'create', () => service.getUpload({ ...scope, uploadSessionId }), documentUploadNotFound);
    return successResponse(documentView(await service.completeUpload({ ...scope, uploadSessionId, actorId: actor.id, requestId: request.id })), request.id);
  });

  app.post('/api/documents/uploads/:uploadSessionId/content', {
    bodyLimit: maxProxyUploadBodyBytes,
    config: mutation,
  }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'storage:upload');
    await requireAccess(request, { resource: 'documents', action: 'create' });
    const { uploadSessionId } = uploadParamsSchema.parse(request.params);
    await requireOwnerAccess(request, 'create', () => service.getUpload({ ...scope, uploadSessionId }), documentUploadNotFound);
    const { contentBase64 } = uploadContentSchema.parse(request.body);
    const body = Buffer.from(contentBase64, 'base64');
    return successResponse(documentView(await service.uploadContent({
      ...scope,
      uploadSessionId,
      body,
      actorId: actor.id,
      requestId: request.id,
    })), request.id);
  });

  app.post('/api/documents/:documentId/download-url', { config: mutation }, async (request) => {
    requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:read');
    await requireAccess(request, { resource: 'documents', action: 'view' });
    const { documentId } = documentParamsSchema.parse(request.params);
    await requireOwnerAccess(request, 'view', () => service.getDocument({ ...scope, documentId }), documentNotFound);
    const body = downloadSchema.parse(request.body ?? {});
    const result = await service.downloadUrl({ ...scope, documentId, ...(body.ttlSeconds ? { ttlSeconds: body.ttlSeconds } : {}) });
    return successResponse({ document: documentView(result.document), downloadUrl: result.downloadUrl, expiresInSeconds: result.expiresInSeconds }, request.id);
  });

  app.delete('/api/documents/:documentId/file', { config: mutation }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    await requireAccess(request, { resource: 'documents', action: 'delete' });
    const { documentId } = documentParamsSchema.parse(request.params);
    await requireOwnerAccess(request, 'delete', () => service.getDocument({ ...scope, documentId }), documentNotFound);
    return successResponse(documentView(await eraseDocumentUnlessHeld(app, scope, (whileLocked) => service.deleteDocument({ ...scope, documentId, actorId: actor.id, requestId: request.id, whileLocked }))), request.id);
  });

  app.post('/api/documents/:documentId/share', { config: mutation }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    await requireAccess(request, { resource: 'documents', action: 'edit' });
    const { documentId } = documentParamsSchema.parse(request.params);
    await requireOwnerAccess(request, 'edit', () => service.getDocument({ ...scope, documentId }), documentNotFound);
    const body = shareSchema.parse(request.body);
    return successResponse(await service.createShare({ ...scope, documentId, ...body, actorId: actor.id, requestId: request.id }), request.id);
  });

  app.delete('/api/documents/shares/:shareId', { config: mutation }, async (request) => {
    const actor = requireAuthentication(request);
    const scope = resolveScope(request, 'workspace:data:write');
    await requireAccess(request, { resource: 'documents', action: 'edit' });
    const { shareId } = shareParamsSchema.parse(request.params);
    await requireOwnerAccess(request, 'edit', () => service.getSharedDocument({ ...scope, shareId }), documentShareNotFound);
    return successResponse(await service.revokeShare({ ...scope, shareId, actorId: actor.id, requestId: request.id }), request.id);
  });

  app.post('/api/public/documents/share-access', { config: { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 20), timeWindow: config.get('RATE_LIMIT_WINDOW') } } }, async (request) => {
    const { token } = shareAccessSchema.parse(request.body);
    const result = await service.accessShare({ token, requestId: request.id });
    return successResponse({ document: documentView(result.document), downloadUrl: result.downloadUrl, expiresInSeconds: result.expiresInSeconds }, request.id);
  });
}

/** Documento, envio e link são de quem enviou o arquivo: com "só os seus", os dos outros respondem como inexistentes. */
async function requireOwnerAccess(request: FastifyRequest, action: AccessAction, read: () => Promise<{ createdBy: string }>, notFound: () => Error): Promise<void> {
  const { createdBy } = await read();
  await requireRecordAccess(request, { resource: 'documents', action, record: { ownerId: createdBy } }, notFound);
}

function resolveScope(request: FastifyRequest, permission: 'storage:upload' | 'workspace:data:read' | 'workspace:data:write') {
  const { companyId } = querySchema.parse(request.query);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return scope;
}

function readIdempotencyKey(request: FastifyRequest): string {
  const value = request.headers['idempotency-key'];
  if (typeof value !== 'string') return '';
  return value.trim();
}

function documentView(document: { id: string; filename: string; mimeType: string; sizeBytes: number; sha256: string; status: string; createdAt: Date }) {
  return { id: document.id, filename: document.filename, mimeType: document.mimeType, sizeBytes: document.sizeBytes, sha256: document.sha256, status: document.status, createdAt: document.createdAt.toISOString() };
}
