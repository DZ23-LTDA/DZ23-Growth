import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AssetService, InMemoryAssetRepository } from '../api/src/assets/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { StorageError, StorageService } from '../api/src/storage/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import type { ObjectStorageClient, PutObjectInput, StoredObject } from '../api/src/storage/index.js';
import type { SignedUrlInput, SignedUrlService } from '../api/src/storage/index.js';

class MemoryStorage implements ObjectStorageClient, SignedUrlService {
  readonly objects = new Map<string, StoredObject>();
  lastDownloadInput?: SignedUrlInput;
  lastUploadInput?: SignedUrlInput;
  async connect() {} async disconnect() {} async bucketExists() { return true; }
  async putObject(input: PutObjectInput) { this.objects.set(input.key, { key: input.key, body: Buffer.from(input.body), ...(input.contentType ? { contentType: input.contentType } : {}) }); }
  async getObject(_bucket: string, key: string) { const value = this.objects.get(key); if (!value) throw new StorageError('OBJECT_NOT_FOUND', 'missing'); return value; }
  async deleteObject(_bucket: string, key: string) { this.objects.delete(key); }
  async listObjects() { return [...this.objects.keys()]; }
  async createSignedUploadUrl(input: SignedUrlInput) { this.lastUploadInput = input; return `https://storage.example/upload/${encodeURIComponent(input.key)}`; }
  async createSignedDownloadUrl(input: SignedUrlInput) { this.lastDownloadInput = input; return `https://storage.example/download/${encodeURIComponent(input.key)}`; }
}

function setup() { const adapter = new MemoryStorage(); const storage = new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter); const repository = new InMemoryAssetRepository(); const service = new AssetService(repository, storage, () => new Date('2026-07-25T20:00:00.000Z')); return { adapter, repository, service }; }
const scopeA = { tenantId: 'tenant-a', companyId: 'company-a' };
const scopeB = { tenantId: 'tenant-b', companyId: 'company-b' };
const pngBytes = (_label: string) => Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

describe('tenant asset foundation', () => {
  it('creates, verifies, downloads and deletes a scoped asset with an audit event for every mutation', async () => {
    const { adapter, repository, service } = setup(); const body = pngBytes('real-logo-bytes'); const sha256 = createHash('sha256').update(body).digest('hex');
    const requested = await service.requestUpload({ ...scopeA, purpose: 'logo', filename: 'brand.png', mimeType: 'image/png', sizeBytes: body.byteLength, sha256, actorId: 'owner-a', requestId: 'request-create' });
    expect(requested.uploadUrl).toContain('https://storage.example/upload/'); expect(requested.asset.objectKey).toContain('tenants/tenant-a/companies/company-a/logos/');
    await adapter.putObject({ bucket: 'dz23-storage', key: adapter.lastUploadInput!.key, body, contentType: 'image/png' });
    await expect(service.complete({ ...scopeA, id: requested.asset.id, actorId: 'owner-a', requestId: 'request-complete' })).resolves.toMatchObject({ status: 'ready' });
    await expect(service.downloadUrl({ ...scopeA, id: requested.asset.id })).resolves.toMatchObject({ downloadUrl: expect.stringContaining('/download/') });
    expect(adapter.lastDownloadInput).toMatchObject({ contentType: 'image/png', contentDisposition: expect.stringMatching(/^inline; filename=/u) });
    expect(adapter.lastUploadInput!.key).not.toBe(requested.asset.objectKey);
    await adapter.putObject({ bucket: 'dz23-storage', key: adapter.lastUploadInput!.key, body: Buffer.from('late overwrite'), contentType: 'image/png' });
    await expect(service.contentDataUrl({ ...scopeA, id: requested.asset.id })).resolves.toBe(`data:image/png;base64,${body.toString('base64')}`);
    await expect(service.remove({ ...scopeA, id: requested.asset.id, actorId: 'owner-a', requestId: 'request-delete' })).resolves.toMatchObject({ status: 'deleted' });
    expect(repository.audit.map((event) => event.action)).toEqual(['asset.upload_requested', 'asset.completed', 'asset.deleted']);
    expect(repository.audit.every((event) => event.tenantId === scopeA.tenantId && event.companyId === scopeA.companyId)).toBe(true);
  });

  it('prevents company B from reading, completing or deleting company A assets', async () => {
    const { service } = setup(); const body = Buffer.from('logo'); const requested = await service.requestUpload({ ...scopeA, purpose: 'logo', filename: 'brand.png', mimeType: 'image/png', sizeBytes: body.byteLength, sha256: createHash('sha256').update(body).digest('hex'), actorId: 'owner-a', requestId: 'request-create' });
    await expect(service.downloadUrl({ ...scopeB, id: requested.asset.id })).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND', statusCode: 404 });
    await expect(service.complete({ ...scopeB, id: requested.asset.id, actorId: 'owner-b', requestId: 'request-b-complete' })).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND', statusCode: 404 });
    await expect(service.remove({ ...scopeB, id: requested.asset.id, actorId: 'owner-b', requestId: 'request-b-delete' })).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND', statusCode: 404 });
  });

  it('rejects completion when uploaded bytes do not match declared size and hash', async () => {
    const { adapter, service } = setup(); const declared = Buffer.from('declared'); const requested = await service.requestUpload({ ...scopeA, purpose: 'logo', filename: 'brand.png', mimeType: 'image/png', sizeBytes: declared.byteLength, sha256: createHash('sha256').update(declared).digest('hex'), actorId: 'owner-a', requestId: 'request-create' });
    await adapter.putObject({ bucket: 'dz23-storage', key: adapter.lastUploadInput!.key, body: Buffer.from('tampered'), contentType: 'image/png' });
    await expect(service.complete({ ...scopeA, id: requested.asset.id, actorId: 'owner-a', requestId: 'request-complete' })).rejects.toMatchObject({ code: 'ASSET_OBJECT_MISMATCH', statusCode: 409 });
  });

  it('uploads verified content through the authenticated backend and returns an embeddable logo', async () => {
    const { service } = setup(); const body = pngBytes('private-logo'); const requested = await service.requestUpload({ ...scopeA, purpose: 'logo', filename: 'brand.png', mimeType: 'image/png', sizeBytes: body.byteLength, sha256: createHash('sha256').update(body).digest('hex'), actorId: 'owner-a', requestId: 'request-create' });
    await expect(service.uploadContent({ ...scopeA, id: requested.asset.id, body, actorId: 'owner-a', requestId: 'request-content' })).resolves.toMatchObject({ status: 'ready' });
    await expect(service.contentDataUrl({ ...scopeA, id: requested.asset.id })).resolves.toBe(`data:image/png;base64,${body.toString('base64')}`);
  });

  it('rejects content whose bytes do not match the declared safe MIME type', async () => {
    const { service } = setup();
    const body = Buffer.from('<script>alert(1)</script>');
    const requested = await service.requestUpload({ ...scopeA, purpose: 'logo', filename: 'brand.png', mimeType: 'image/png', sizeBytes: body.byteLength, sha256: createHash('sha256').update(body).digest('hex'), actorId: 'owner-a', requestId: 'request-create' });

    await expect(service.uploadContent({ ...scopeA, id: requested.asset.id, body, actorId: 'owner-a', requestId: 'request-content' }))
      .rejects.toMatchObject({ code: 'FILE_SIGNATURE_MISMATCH', statusCode: 409 });
  });

  it('returns an actionable error when storage is unavailable during completion', async () => {
    const { adapter, service } = setup(); const body = Buffer.from('logo'); const requested = await service.requestUpload({ ...scopeA, purpose: 'logo', filename: 'brand.png', mimeType: 'image/png', sizeBytes: body.byteLength, sha256: createHash('sha256').update(body).digest('hex'), actorId: 'owner-a', requestId: 'request-create' });
    adapter.getObject = async () => { throw new StorageError('STORAGE_UNAVAILABLE', 'provider detail'); };
    await expect(service.complete({ ...scopeA, id: requested.asset.id, actorId: 'owner-a', requestId: 'request-complete' })).rejects.toMatchObject({ code: 'ASSET_STORAGE_UNAVAILABLE', statusCode: 503, message: 'Asset storage is temporarily unavailable.' });
  });

  it('protects the public asset upload route', async () => { const context = await buildTestApp(); try { const response = await context.app.inject({ method: 'POST', url: '/api/assets/upload-requests', payload: { purpose: 'logo', filename: 'brand.png', mimeType: 'image/png', sizeBytes: 10, sha256: 'a'.repeat(64) } }); expect(response.statusCode).toBe(401); } finally { await context.close(); } });
});
