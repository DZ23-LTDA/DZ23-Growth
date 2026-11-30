import { describe, expect, it } from 'vitest';

import { DrizzleDocumentRepository } from '../api/src/documents/drizzle-document.repository.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { DocumentAuditEvent, DocumentShare, DocumentUploadSession, TenantDocument } from '../api/src/documents/document.types.js';

type Kind = 'read' | 'write';
class Query implements PromiseLike<unknown[]> {
  constructor(private readonly fake: FakeClient, private readonly kind: Kind) {}
  from() { return this; } where() { return this; } orderBy() { return this; } limit() { return this; } returning() { return this; }
  values(value: unknown) { this.fake.values.push(value); return this; }
  set(value: unknown) { this.fake.values.push(value); return this; }
  then<TResult1 = unknown[], TResult2 = never>(fulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null, rejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve(this.fake.next(this.kind)).then(fulfilled, rejected);
  }
}
class FakeClient {
  readonly reads: unknown[][] = []; readonly writes: unknown[][] = []; readonly values: unknown[] = []; readonly contexts: unknown[] = [];
  select() { return new Query(this, 'read'); } insert() { return new Query(this, 'write'); } update() { return new Query(this, 'write'); }
  transaction<T>(callback: (client: FakeClient) => Promise<T>) { return callback(this); }
  next(kind: Kind) { return (kind === 'read' ? this.reads : this.writes).shift() ?? []; }
}
// F0-C4: o repositório só fala com o banco dentro de um escopo RLS (inquilino/empresa ou chave).
function repository(fake: FakeClient) {
  return new DrizzleDocumentRepository({
    getClient: () => { throw new Error('UNSCOPED_DATABASE_ACCESS'); },
    withTenantScope: <T>(scope: unknown, handler: (client: FakeClient) => Promise<T>) => { fake.contexts.push({ scope }); return handler(fake); },
    withRlsContext: <T>(context: unknown, handler: (client: FakeClient) => Promise<T>) => { fake.contexts.push(context); return handler(fake); },
  } as unknown as DatabaseService);
}

const now = new Date('2026-07-30T10:00:00.000Z');
const later = new Date('2026-07-31T10:00:00.000Z');
const scope = { tenantId: 'tenant-id', companyId: 'company-id' };
const envelope = { version: 1 as const, algorithm: 'AES-256-GCM' as const, keyId: 'key', salt: 'salt', iv: 'iv', ciphertext: 'cipher', authTag: 'tag' };
const upload: DocumentUploadSession = { ...scope, id: 'upload-id', idempotencyKeyHash: 'idem', requestFingerprint: 'fingerprint', objectKey: 'tenant/file.pdf', filename: 'file.pdf', mimeType: 'application/pdf', sizeBytes: 10, sha256: 'a'.repeat(64), status: 'url_issued', uploadUrlEnvelope: envelope, uploadUrlExpiresAt: later, documentId: 'document-id', createdBy: 'user-id', createdAt: now, updatedAt: now };
const document: TenantDocument = { ...scope, id: 'document-id', uploadSessionId: upload.id, objectKey: upload.objectKey, filename: upload.filename, mimeType: upload.mimeType, sizeBytes: upload.sizeBytes, sha256: upload.sha256, status: 'ready', createdBy: 'user-id', createdAt: now };
const share: DocumentShare = { ...scope, id: 'share-id', documentId: document.id, tokenHash: 'token-hash', expiresAt: later, createdBy: 'user-id', createdAt: now };
const audit: DocumentAuditEvent = { ...scope, id: 'audit-id', targetType: 'document', targetId: document.id, actorId: 'user-id', action: 'document.created', requestId: 'request-id', occurredAt: now };

describe('DrizzleDocumentRepository', () => {
  it('maps upload, document, share and audit reads within the requested company', async () => {
    const fake = new FakeClient(); const client = repository(fake);
    fake.reads.push([upload], [upload], [document], [document, { ...document, id: 'deleted-id', status: 'deleted' }], [share], [share], [audit]);
    await expect(client.findUploadByIdempotency(scope, 'idem')).resolves.toEqual(upload);
    await expect(client.findUpload(scope, upload.id)).resolves.toEqual(upload);
    await expect(client.findDocument(scope, document.id)).resolves.toEqual(document);
    await expect(client.listDocuments(scope)).resolves.toEqual([document]);
    await expect(client.findShare(scope, share.id)).resolves.toEqual(share);
    await expect(client.findShareByTokenHash('token-hash')).resolves.toEqual(share);
    await expect(client.listAudit(scope)).resolves.toEqual([audit]);
    expect(fake.contexts).toEqual([
      { scope }, { scope }, { scope }, { scope }, { scope },
      { keys: { 'dz23.document_share_token_hash': 'token-hash' } },
      { scope },
    ]);
  });

  it('persists the complete upload, deletion and sharing lifecycle with audit events', async () => {
    const fake = new FakeClient(); const client = repository(fake);
    fake.reads.push([]);
    fake.writes.push([upload], [], [upload], [], [upload], [document], [], [document], [], [share], [], [share], [], []);
    await expect(client.reserveUpload(upload, audit)).resolves.toEqual(upload);
    await expect(client.issueUploadUrl({ scope, id: upload.id, envelope, expiresAt: later, updatedAt: now, audit })).resolves.toEqual(upload);
    await expect(client.completeUpload({ scope, uploadId: upload.id, document, updatedAt: now, audit })).resolves.toEqual(document);
    await expect(client.markDocumentDeleted({ scope, id: document.id, deletedAt: now, audit })).resolves.toEqual(document);
    await expect(client.createShare(share, audit)).resolves.toEqual(share);
    await expect(client.revokeShare({ scope, id: share.id, revokedAt: now, audit })).resolves.toEqual(share);
    await expect(client.recordAudit(audit)).resolves.toBeUndefined();
    expect(fake.values).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'upload-id' }), expect.objectContaining({ id: 'share-id' }), audit]));
  });

  it('reuses a completed document idempotently without writing another record', async () => {
    const fake = new FakeClient(); const client = repository(fake); fake.reads.push([document]);
    await expect(client.completeUpload({ scope, uploadId: upload.id, document, updatedAt: now, audit })).resolves.toEqual(document);
    expect(fake.writes).toHaveLength(0);
  });

  it('returns misses and rejects incomplete mandatory writes', async () => {
    const fake = new FakeClient(); const client = repository(fake);
    fake.reads.push([], [], [], [], []);
    fake.writes.push([], [], [], [], [], [], []);
    await expect(client.findUpload(scope, 'missing')).resolves.toBeUndefined();
    await expect(client.findDocument(scope, 'missing')).resolves.toBeUndefined();
    await expect(client.findShare(scope, 'missing')).resolves.toBeUndefined();
    await expect(client.findShareByTokenHash('missing')).resolves.toBeUndefined();
    await expect(client.reserveUpload(upload, audit)).rejects.toThrow('DOCUMENT_UPLOAD_RESERVE_FAILED');
    await expect(client.issueUploadUrl({ scope, id: 'missing', envelope, expiresAt: later, updatedAt: now, audit })).resolves.toBeUndefined();
    await expect(client.completeUpload({ scope, uploadId: upload.id, document, updatedAt: now, audit })).resolves.toBeUndefined();
    await expect(client.markDocumentDeleted({ scope, id: 'missing', deletedAt: now, audit })).resolves.toBeUndefined();
    await expect(client.createShare(share, audit)).rejects.toThrow('DOCUMENT_SHARE_CREATE_FAILED');
    await expect(client.revokeShare({ scope, id: 'missing', revokedAt: now, audit })).resolves.toBeUndefined();
  });
});
