import { createHash } from 'node:crypto';

import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { DocumentService, InMemoryDocumentRepository } from '../api/src/documents/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { StorageError, StorageService } from '../api/src/storage/index.js';
import { buildTestApp as buildTestAppBase } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { ObjectStorageClient, PutObjectInput, SignedUrlInput, SignedUrlService, StoredObject } from '../api/src/storage/index.js';

// D6b: convite, upload e conexão de WhatsApp gastam cota do plano (D18) — sem
// assinatura válida a API recusa com 402. Estes contratos rodam com plano Business.
const buildTestApp: typeof buildTestAppBase = (overrides = {}, options = {}) =>
  buildTestAppBase(overrides, { billing: cobrancaComPlano('business', 'tenant_1', 'company-1'), ...options });

class MemoryStorage implements ObjectStorageClient, SignedUrlService {
  readonly objects = new Map<string, StoredObject>();
  readonly uploadKeys: string[] = [];
  readonly downloadKeys: string[] = [];
  readonly downloadTtls: number[] = [];
  async connect() {} async disconnect() {} async bucketExists() { return true; }
  async putObject(input: PutObjectInput) { this.objects.set(input.key, { key: input.key, body: Buffer.from(input.body), ...(input.contentType ? { contentType: input.contentType } : {}) }); }
  async getObject(_bucket: string, key: string) { const value = this.objects.get(key); if (!value) throw new StorageError('OBJECT_NOT_FOUND', 'missing'); return value; }
  async deleteObject(_bucket: string, key: string) { this.objects.delete(key); }
  async listObjects() { return [...this.objects.keys()]; }
  async createSignedUploadUrl(input: SignedUrlInput) { this.uploadKeys.push(input.key); return `https://storage.example/upload/${encodeURIComponent(input.key)}?signature=short-lived`; }
  async createSignedDownloadUrl(input: SignedUrlInput) { this.downloadKeys.push(input.key); this.downloadTtls.push(input.ttlSeconds); return `https://storage.example/download/${encodeURIComponent(input.key)}`; }
}

const bytes = Buffer.from('%PDF-1.7\ndocument bytes\n%%EOF');
const uploadBody = { filename: 'contrato.pdf', mimeType: 'application/pdf', sizeBytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
const idempotencyKey = 'document-upload-company-a-0001';

function storageSetup() {
  const adapter = new MemoryStorage();
  const storage = new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter);
  return { adapter, storage };
}

async function token(role: 'manager' | 'viewer' = 'manager'): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  const subject = role === 'manager' ? 'manager-1' : 'viewer-1';
  return new SignJWT({ tenantId: 'tenant_1', role, allowedRoles: [role], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }] } satisfies Partial<JwtClaimsPayload>)
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(subject).setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

async function requestUpload(context: Awaited<ReturnType<typeof buildTestApp>>, key = idempotencyKey, body = uploadBody) {
  return context.app.inject({ method: 'POST', url: '/api/documents/uploads', headers: { authorization: `Bearer ${await token()}`, 'idempotency-key': key }, payload: body });
}

describe('Document storage public contract', () => {
  it('rejects upload URL creation without write permission', async () => {
    const { storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try { const response = await context.app.inject({ method: 'POST', url: '/api/documents/uploads', headers: { authorization: `Bearer ${await token('viewer')}`, 'idempotency-key': idempotencyKey }, payload: uploadBody }); expect(response.statusCode).toBe(403); }
    finally { await context.close(); }
  });

  it('creates a short-lived signed upload URL without exposing storage secrets', async () => {
    const { storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try { const response = await requestUpload(context); expect(response.statusCode).toBe(200); expect(response.json().data).toMatchObject({ uploadUrl: expect.stringContaining('https://storage.example/upload/'), expiresInSeconds: 300, uploadSession: { filename: 'contrato.pdf', status: 'url_issued' } }); expect(JSON.stringify(response.json())).not.toContain('uploadUrlEnvelope'); expect(JSON.stringify(response.json())).not.toContain('idempotencyKeyHash'); }
    finally { await context.close(); }
  });

  it('requires Idempotency-Key for upload URL creation', async () => {
    const { storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try { const response = await context.app.inject({ method: 'POST', url: '/api/documents/uploads', headers: { authorization: `Bearer ${await token()}` }, payload: uploadBody }); expect(response.statusCode).toBe(400); expect(response.json().error.code).toBe('DOCUMENT_IDEMPOTENCY_KEY_INVALID'); }
    finally { await context.close(); }
  });

  it('returns the original response for an idempotent upload replay', async () => {
    const { adapter, storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try { const first = await requestUpload(context); const replay = await requestUpload(context); expect(replay.json().data).toEqual(first.json().data); expect(adapter.uploadKeys).toHaveLength(1); }
    finally { await context.close(); }
  });

  it('returns an idempotency conflict for the same key with a different body', async () => {
    const { storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try { await requestUpload(context); const conflict = await requestUpload(context, idempotencyKey, { ...uploadBody, filename: 'outro.pdf' }); expect(conflict.statusCode).toBe(409); expect(conflict.json().error.code).toBe('DOCUMENT_IDEMPOTENCY_CONFLICT'); }
    finally { await context.close(); }
  });

  it('rejects upload completion when the object is missing from storage', async () => {
    const { storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try { const upload = await requestUpload(context); const id = upload.json().data.uploadSession.id; const response = await context.app.inject({ method: 'POST', url: `/api/documents/uploads/${id}/complete`, headers: { authorization: `Bearer ${await token()}` } }); expect(response.statusCode).toBe(409); expect(response.json().error.code).toBe('DOCUMENT_OBJECT_MISSING'); }
    finally { await context.close(); }
  });

  it('binds completed storage metadata to the tenant-scoped document record', async () => {
    const { adapter, storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try { const upload = await requestUpload(context); const id = upload.json().data.uploadSession.id; const uploadKey = adapter.uploadKeys[0]!; await adapter.putObject({ bucket: 'dz23-storage', key: uploadKey, body: bytes, contentType: uploadBody.mimeType }); const response = await context.app.inject({ method: 'POST', url: `/api/documents/uploads/${id}/complete`, headers: { authorization: `Bearer ${await token()}` } }); expect(response.statusCode).toBe(200); expect(response.json().data).toMatchObject({ filename: uploadBody.filename, sha256: uploadBody.sha256, status: 'ready' }); await adapter.putObject({ bucket: 'dz23-storage', key: uploadKey, body: Buffer.from('late overwrite'), contentType: uploadBody.mimeType }); const download = await context.app.inject({ method: 'POST', url: `/api/documents/${response.json().data.id}/download-url`, headers: { authorization: `Bearer ${await token()}` }, payload: {} }); expect(download.statusCode).toBe(200); expect(adapter.downloadKeys.at(-1)).not.toBe(uploadKey); expect(Buffer.from(adapter.objects.get(adapter.downloadKeys.at(-1)!)!.body)).toEqual(bytes); }
    finally { await context.close(); }
  });

  it('accepts authenticated upload content through the API when object storage is not browser-addressable', async () => {
    const { adapter, storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try {
      const upload = await requestUpload(context, 'document-proxy-upload-0001');
      const id = upload.json().data.uploadSession.id;
      const response = await context.app.inject({
        method: 'POST',
        url: `/api/documents/uploads/${id}/content`,
        headers: { authorization: `Bearer ${await token()}` },
        payload: { contentBase64: bytes.toString('base64') },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().data).toMatchObject({ filename: uploadBody.filename, sha256: uploadBody.sha256, status: 'ready' });
      expect(adapter.objects.size).toBe(1);
    } finally { await context.close(); }
  });

  it('rejects proxy upload content that does not match the reserved size and hash', async () => {
    const { adapter, storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try {
      const upload = await requestUpload(context, 'document-proxy-mismatch-0001');
      const id = upload.json().data.uploadSession.id;
      const response = await context.app.inject({
        method: 'POST',
        url: `/api/documents/uploads/${id}/content`,
        headers: { authorization: `Bearer ${await token()}` },
        payload: { contentBase64: Buffer.from('different document').toString('base64') },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('DOCUMENT_OBJECT_MISMATCH');
      expect(adapter.objects.size).toBe(0);
    } finally { await context.close(); }
  });

  it('lists only documents belonging to the authenticated company', async () => {
    const { adapter, storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try { const upload = await requestUpload(context, 'document-list-company-a-0001'); await adapter.putObject({ bucket: 'dz23-storage', key: adapter.uploadKeys[0]!, body: bytes, contentType: uploadBody.mimeType }); await context.app.inject({ method: 'POST', url: `/api/documents/uploads/${upload.json().data.uploadSession.id}/complete`, headers: { authorization: `Bearer ${await token()}` } }); const listed = await context.app.inject({ method: 'GET', url: '/api/storage/documents', headers: { authorization: `Bearer ${await token()}` } }); expect(listed.statusCode).toBe(200); expect(listed.json().data).toHaveLength(1); expect(listed.json().data[0]).toMatchObject({ filename: uploadBody.filename }); }
    finally { await context.close(); }
  });

  it('requires write permission and deletes the tenant document from storage', async () => {
    const { adapter, storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try {
      const upload = await requestUpload(context, 'document-delete-company-a-0001'); await adapter.putObject({ bucket: 'dz23-storage', key: adapter.uploadKeys[0]!, body: bytes, contentType: uploadBody.mimeType });
      const completed = await context.app.inject({ method: 'POST', url: `/api/documents/uploads/${upload.json().data.uploadSession.id}/complete`, headers: { authorization: `Bearer ${await token()}` } });
      const documentId = completed.json().data.id;
      const denied = await context.app.inject({ method: 'DELETE', url: `/api/documents/${documentId}/file`, headers: { authorization: `Bearer ${await token('viewer')}` } });
      expect(denied.statusCode).toBe(403); expect(adapter.objects.size).toBe(1);
      const removed = await context.app.inject({ method: 'DELETE', url: `/api/documents/${documentId}/file`, headers: { authorization: `Bearer ${await token()}` } });
      expect(removed.statusCode).toBe(200); expect(removed.json().data.status).toBe('deleted'); expect(adapter.objects.size).toBe(0);
      const listed = await context.app.inject({ method: 'GET', url: '/api/storage/documents', headers: { authorization: `Bearer ${await token()}` } });
      expect(listed.json().data).toEqual([]);
    } finally { await context.close(); }
  });

  it('rejects signed download URL creation for a document outside the company scope', async () => {
    const { adapter, storage } = storageSetup(); const repository = new InMemoryDocumentRepository(); const service = new DocumentService(repository, storage, 'placeholder-jwt-secret-at-least-32-chars');
    const session = await service.requestUpload({ tenantId: 'tenant-a', companyId: 'company-a', idempotencyKey, ...uploadBody, actorId: 'owner-a', requestId: 'upload-a' });
    await adapter.putObject({ bucket: 'dz23-storage', key: adapter.uploadKeys[0]!, body: bytes, contentType: uploadBody.mimeType });
    const document = await service.completeUpload({ tenantId: 'tenant-a', companyId: 'company-a', uploadSessionId: session.uploadSession.id, actorId: 'owner-a', requestId: 'complete-a' });
    await expect(service.downloadUrl({ tenantId: 'tenant-b', companyId: 'company-b', documentId: document.id })).rejects.toMatchObject({ code: 'DOCUMENT_NOT_FOUND', statusCode: 404 });
  });

  it('enforces maximum signed download URL TTL', async () => {
    const { storage } = storageSetup(); const service = new DocumentService(new InMemoryDocumentRepository(), storage, 'placeholder-jwt-secret-at-least-32-chars');
    await expect(service.downloadUrl({ tenantId: 'tenant-a', companyId: 'company-a', documentId: 'missing', ttlSeconds: 901 })).rejects.toMatchObject({ code: 'DOCUMENT_DOWNLOAD_TTL_INVALID', statusCode: 400 });
  });

  it('requires share write permission before creating a share artifact', async () => {
    const { storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try { const response = await context.app.inject({ method: 'POST', url: '/api/documents/11111111-1111-4111-8111-111111111111/share', headers: { authorization: `Bearer ${await token('viewer')}` }, payload: { expiresInSeconds: 3600 } }); expect(response.statusCode).toBe(403); }
    finally { await context.close(); }
  });

  it('stores share tokens hash-only and makes them expiring and revocable', async () => {
    const { adapter, storage } = storageSetup(); const repository = new InMemoryDocumentRepository(); const service = new DocumentService(repository, storage, 'placeholder-jwt-secret-at-least-32-chars', () => new Date('2026-07-25T20:00:00.000Z'));
    const upload = await service.requestUpload({ tenantId: 'tenant-a', companyId: 'company-a', idempotencyKey, ...uploadBody, actorId: 'owner-a', requestId: 'upload-a' });
    await adapter.putObject({ bucket: 'dz23-storage', key: adapter.uploadKeys[0]!, body: bytes, contentType: uploadBody.mimeType });
    const document = await service.completeUpload({ tenantId: 'tenant-a', companyId: 'company-a', uploadSessionId: upload.uploadSession.id, actorId: 'owner-a', requestId: 'complete-a' });
    const created = await service.createShare({ tenantId: 'tenant-a', companyId: 'company-a', documentId: document.id, expiresInSeconds: 3600, actorId: 'owner-a', requestId: 'share-a' });
    expect(repository.shares[0]?.tokenHash).toMatch(/^[0-9a-f]{64}$/u); expect(JSON.stringify(repository.shares)).not.toContain(created.oneTimeToken); expect(created.share.expiresAt).toBe('2026-07-25T21:00:00.000Z');
    await expect(service.accessShare({ token: created.oneTimeToken, requestId: 'share-access-a' })).resolves.toMatchObject({ document: { id: document.id }, downloadUrl: expect.stringContaining('https://storage.example/download/'), expiresInSeconds: 300 });
    await expect(service.revokeShare({ tenantId: 'tenant-a', companyId: 'company-a', shareId: created.share.id, actorId: 'owner-a', requestId: 'revoke-a' })).resolves.toMatchObject({ revokedAt: '2026-07-25T20:00:00.000Z' });
    await expect(service.accessShare({ token: created.oneTimeToken, requestId: 'share-access-revoked' })).rejects.toMatchObject({ code: 'DOCUMENT_SHARE_REVOKED', statusCode: 410 });
    expect(repository.audit.map((event) => event.action)).toEqual(['document.upload_reserved', 'document.upload_url_issued', 'document.created', 'document.share_created', 'document.share_accessed', 'document.share_revoked']);
  });

  it('allows a valid public share token and denies it immediately after revocation', async () => {
    const { adapter, storage } = storageSetup(); const context = await buildTestApp({}, { storageService: storage });
    try {
      const upload = await requestUpload(context, 'document-upload-public-share-0001'); const uploadId = upload.json().data.uploadSession.id;
      await adapter.putObject({ bucket: 'dz23-storage', key: adapter.uploadKeys[0]!, body: bytes, contentType: uploadBody.mimeType });
      const completed = await context.app.inject({ method: 'POST', url: `/api/documents/uploads/${uploadId}/complete`, headers: { authorization: `Bearer ${await token()}` } });
      const documentId = completed.json().data.id;
      const shared = await context.app.inject({ method: 'POST', url: `/api/documents/${documentId}/share`, headers: { authorization: `Bearer ${await token()}` }, payload: { expiresInSeconds: 3600 } });
      const share = shared.json().data;
      const accessed = await context.app.inject({ method: 'POST', url: '/api/public/documents/share-access', payload: { token: share.oneTimeToken } });
      expect(accessed.statusCode).toBe(200); expect(accessed.json().data).toMatchObject({ document: { id: documentId }, downloadUrl: expect.stringContaining('https://storage.example/download/') });
      await context.app.inject({ method: 'DELETE', url: `/api/documents/shares/${share.share.id}`, headers: { authorization: `Bearer ${await token()}` } });
      const denied = await context.app.inject({ method: 'POST', url: '/api/public/documents/share-access', payload: { token: share.oneTimeToken } });
      expect(denied.statusCode).toBe(410); expect(denied.json().error.code).toBe('DOCUMENT_SHARE_REVOKED');
    } finally { await context.close(); }
  });
});
