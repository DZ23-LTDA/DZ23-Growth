import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { HeldLockLostError, withoutLock } from '../database/index.js';
import { IntegrationCredentialCrypto } from '../integration-connections/index.js';
import { buildContentDisposition, logQuotaCleanupFailure, ObjectKeyBuilder, reportQuotaReconfirmFailure, STORAGE_RESERVATION_GRACE_SECONDS, StorageError, validateFileContent, validateUpload } from '../storage/index.js';
import { DocumentError, documentNotFound, documentShareNotFound, documentUploadNotFound } from './document.types.js';

import type { WhileLocked } from '../database/index.js';
import type { DocumentRepository } from './document.repository.js';
import type { DocumentAuditAction, DocumentScope, DocumentUploadSession, TenantDocument } from './document.types.js';
import type { QuotaCleanupLogger, StorageQuotaPort, StorageService } from '../storage/index.js';

const uploadUrlTtlSeconds = 300;
const maxDownloadTtlSeconds = 900;
const maxShareTtlSeconds = 30 * 24 * 60 * 60;
const idempotencyPattern = /^[A-Za-z0-9._:-]{16,128}$/u;
/** F4-G1: prefixo dos objetos do arquivo fiscal (só-inserção, guardados pelo servidor). */
const fiscalArchivePrefix = 'fiscal/';

/**
 * F4-G1: guarda legal fiscal. Diz se o objeto ou o conteúdo (sha256) do documento é de um arquivo fiscal ainda sob
 * guarda (XML/PDF de nota; prazo da matriz, PEND-32 aberta → nunca expira). Erro dela recusa a exclusão (falha fechada).
 */
export interface DocumentRetentionGuard {
  isUnderLegalRetention(scope: DocumentScope, target: { objectKey: string; sha256: string }): Promise<boolean>;
}

export class DocumentService {
  private readonly crypto: IntegrationCredentialCrypto;
  /**
   * D18 (F0-D6c): cota de armazenamento da empresa, por sessão de upload. O
   * pedido reserva (402 PLAN_LIMIT_REACHED acima do limite) e renova a reserva
   * ao reemitir a URL; concluir confirma; falha e exclusão devolvem; reserva
   * não confirmada vence com a URL. Ligado pelo plugin.
   */
  storageQuota?: StorageQuotaPort;
  /** F0-D6e: registra falha da limpeza de cota (só nome/código). Ligado pelo plugin. */
  logger?: QuotaCleanupLogger;
  /** F4-G1: guarda legal do arquivo fiscal (ligada pelo plugin); sem ela vale só a regra do prefixo `fiscal/`. */
  retentionGuard?: DocumentRetentionGuard;

  constructor(
    private readonly repository: DocumentRepository,
    private readonly storage: StorageService,
    encryptionSecret: string,
    private readonly now: () => Date = () => new Date(),
    private readonly keys = new ObjectKeyBuilder(),
  ) {
    this.crypto = new IntegrationCredentialCrypto({ secret: encryptionSecret, keyId: 'document-upload-url-v1' });
  }

  async requestUpload(input: DocumentScope & {
    idempotencyKey: string; filename: string; mimeType: string; sizeBytes: number; sha256: string;
    actorId: string; requestId: string;
  }) {
    validateScope(input);
    if (!idempotencyPattern.test(input.idempotencyKey)) throw new DocumentError('DOCUMENT_IDEMPOTENCY_KEY_INVALID', 'A valid Idempotency-Key header is required.', 400);
    const validation = validateUpload({ module: 'documents', filename: input.filename, mimeType: input.mimeType, sizeBytes: input.sizeBytes });
    if (!validation.allowed || !validation.normalizedFilename) throw new DocumentError(validation.code, validation.reason ?? 'Document upload was rejected.', 400);
    if (!/^[0-9a-f]{64}$/u.test(input.sha256)) throw new DocumentError('DOCUMENT_SHA256_INVALID', 'SHA-256 is invalid.', 400);
    // A chave de repetição vale para quem a enviou: a mesma chave de outra pessoa é outro envio.
    const keyHash = createHash('sha256').update(`${input.actorId}:${input.idempotencyKey}`).digest('hex');
    const fingerprint = digest(JSON.stringify({ filename: validation.normalizedFilename, mimeType: input.mimeType.toLowerCase(), sizeBytes: input.sizeBytes, sha256: input.sha256 }));
    const existing = await this.repository.findUploadByIdempotency(input, keyHash);
    if (existing) {
      if (existing.requestFingerprint !== fingerprint) throw new DocumentError('DOCUMENT_IDEMPOTENCY_CONFLICT', 'Idempotency-Key was already used with a different request.', 409);
      if (existing.status === 'completed') return this.ensureUploadUrl(existing, input.actorId, input.requestId);
      return this.withStorageReservation(existing, () => this.ensureUploadUrl(existing, input.actorId, input.requestId));
    }
    const now = this.now();
    const id = randomUUID();
    const session: DocumentUploadSession = {
      id, tenantId: input.tenantId, companyId: input.companyId, idempotencyKeyHash: keyHash,
      requestFingerprint: fingerprint,
      objectKey: this.keys.build({ tenantId: input.tenantId, companyId: input.companyId, module: 'documents', filename: validation.normalizedFilename, uuid: id, date: now }),
      filename: validation.normalizedFilename, mimeType: input.mimeType.toLowerCase(), sizeBytes: input.sizeBytes,
      sha256: input.sha256, status: 'reserved', createdBy: input.actorId, createdAt: now, updatedAt: now,
    };
    return this.withStorageReservation(session, async () => {
      const reserved = await this.repository.reserveUpload(session, audit(session, 'upload', input.actorId, input.requestId, 'document.upload_reserved', now));
      return this.ensureUploadUrl(reserved, input.actorId, input.requestId);
    });
  }

  /** Reserva (ou renova) os bytes da sessão; se o pedido falhar, devolve. */
  private async withStorageReservation<T>(session: DocumentUploadSession, action: () => Promise<T>): Promise<T> {
    const quota = quotaResource(session);
    await this.storageQuota?.reserve({ ...quota, bytes: session.sizeBytes, expiresAt: new Date(this.now().getTime() + (uploadUrlTtlSeconds + STORAGE_RESERVATION_GRACE_SECONDS) * 1_000) });
    try {
      return await action();
    } catch (error) {
      await this.storageQuota?.release(quota);
      throw error;
    }
  }

  async completeUpload(input: DocumentScope & { uploadSessionId: string; actorId: string; requestId: string }): Promise<TenantDocument> {
    validateScope(input);
    const session = await this.repository.findUpload(input, input.uploadSessionId);
    if (!session) throw documentUploadNotFound();
    if (session.status === 'completed' && session.documentId) return this.requireDocument(input, session.documentId);
    if (session.status !== 'url_issued') throw new DocumentError('DOCUMENT_UPLOAD_NOT_READY', 'Document upload session is not ready.', 409);
    let stored;
    try { stored = await this.storage.getObject(stagingKey(session.objectKey)); }
    catch (error) {
      if (error instanceof StorageError && error.code === 'OBJECT_NOT_FOUND') throw new DocumentError('DOCUMENT_OBJECT_MISSING', 'Uploaded document was not found.', 409);
      throw new DocumentError('DOCUMENT_STORAGE_UNAVAILABLE', 'Document storage is temporarily unavailable.', 503);
    }
    const body = Buffer.from(stored.body);
    const actualHash = createHash('sha256').update(body).digest('hex');
    if (body.byteLength !== session.sizeBytes || actualHash !== session.sha256 || (stored.contentType && stored.contentType.toLowerCase() !== session.mimeType)) throw new DocumentError('DOCUMENT_OBJECT_MISMATCH', 'Uploaded document does not match declared metadata.', 409);
    const contentValidation = validateFileContent(body, session.mimeType);
    if (!contentValidation.valid || contentValidation.derivedMimeType !== session.mimeType) throw new DocumentError('DOCUMENT_CONTENT_INVALID', contentValidation.valid ? 'Uploaded content type does not match the document.' : contentValidation.reason, 400);
    const validation = validateUpload({ module: 'documents', filename: session.filename, mimeType: session.mimeType, sizeBytes: session.sizeBytes, buffer: body });
    if (!validation.allowed) throw new DocumentError(validation.code, validation.reason ?? 'Uploaded document content is invalid.', 409);
    // F0-D6d (Qwen C): confirma a cota antes de mover o objeto (402 sem gravar nada).
    const quota = quotaResource(session);
    await this.storageQuota?.confirm({ ...quota, bytes: session.sizeBytes });
    // Qwen B: daqui em diante, se o documento não for gravado, a confirmação volta
    // (salvo se outra requisição concluiu a mesma sessão).
    // F0-D6e: a checagem roda dentro da trava de armazenamento, junto da devolução; a
    // falha da devolução é registrada sem esconder o erro original.
    const releaseUnlessCompleted = async () => {
      try {
        await this.storageQuota?.release({ ...quota, unless: async () => (await this.repository.findUpload(input, session.id))?.status === 'completed' });
      } catch (releaseError) {
        logQuotaCleanupFailure(this.logger, 'document_quota_release_failed', quota, releaseError);
      }
    };
    try {
      await this.storage.putObject({ key: session.objectKey, body, contentType: session.mimeType });
      await this.storage.deleteObject(stagingKey(session.objectKey));
    } catch {
      await releaseUnlessCompleted();
      throw new DocumentError('DOCUMENT_STORAGE_UNAVAILABLE', 'Document storage is temporarily unavailable.', 503);
    }
    const now = this.now();
    const document: TenantDocument = {
      id: randomUUID(), tenantId: session.tenantId, companyId: session.companyId, uploadSessionId: session.id,
      objectKey: session.objectKey, filename: session.filename, mimeType: session.mimeType, sizeBytes: session.sizeBytes,
      sha256: session.sha256, status: 'ready', // O dono é quem abriu o envio, mesmo que outra pessoa o conclua (a trilha guarda quem concluiu).
      createdBy: session.createdBy, createdAt: now,
    };
    let created;
    try {
      created = await this.repository.completeUpload({ scope: input, uploadId: session.id, document, updatedAt: now, audit: audit(document, 'document', input.actorId, input.requestId, 'document.created', now) });
    } catch (error) {
      await releaseUnlessCompleted();
      throw error;
    }
    if (!created) {
      await releaseUnlessCompleted();
      throw new DocumentError('DOCUMENT_UPLOAD_STATE_CONFLICT', 'Document upload state changed before completion.', 409);
    }
    // F0-D6e (corrida): uma requisição que falhou pode ter devolvido a cota entre a nossa
    // confirmação e a gravação; reconfirmar (sob a trava) põe o documento de volta na conta.
    // F0-D6f: só se o documento continua pronto (checado dentro da trava): excluído por uma
    // requisição concorrente, a devolução dela vale e nada é reocupado.
    try {
      await this.storageQuota?.confirm({ ...quota, bytes: session.sizeBytes, force: true, onlyIf: async () => (await this.repository.findDocument(input, created.id))?.status === 'ready' });
    } catch (reconfirmError) {
      await reportQuotaReconfirmFailure(this.storageQuota, this.logger, 'document_quota_reconfirm_failed', quota, reconfirmError);
    }
    return created;
  }

  async uploadContent(input: DocumentScope & { uploadSessionId: string; body: Uint8Array; actorId: string; requestId: string }): Promise<TenantDocument> {
    validateScope(input);
    const session = await this.repository.findUpload(input, input.uploadSessionId);
    if (!session) throw documentUploadNotFound();
    if (session.status === 'completed' && session.documentId) return this.requireDocument(input, session.documentId);
    if (session.status !== 'url_issued') throw new DocumentError('DOCUMENT_UPLOAD_NOT_READY', 'Document upload session is not ready.', 409);

    const body = Buffer.from(input.body);
    const actualHash = createHash('sha256').update(body).digest('hex');
    if (body.byteLength !== session.sizeBytes || actualHash !== session.sha256) {
      throw new DocumentError('DOCUMENT_OBJECT_MISMATCH', 'Uploaded document does not match declared metadata.', 409);
    }
    const validation = validateUpload({ module: 'documents', filename: session.filename, mimeType: session.mimeType, sizeBytes: session.sizeBytes, buffer: body });
    if (!validation.allowed) throw new DocumentError(validation.code, validation.reason ?? 'Uploaded document content is invalid.', 409);
    const contentValidation = validateFileContent(body, session.mimeType);
    if (!contentValidation.valid || contentValidation.derivedMimeType !== session.mimeType) throw new DocumentError('DOCUMENT_CONTENT_INVALID', contentValidation.valid ? 'Uploaded content type does not match the document.' : contentValidation.reason, 400);

    try {
      await this.storage.putObject({ key: stagingKey(session.objectKey), body, contentType: session.mimeType });
    } catch {
      throw new DocumentError('DOCUMENT_STORAGE_UNAVAILABLE', 'Document storage is temporarily unavailable.', 503);
    }

    return this.completeUpload(input);
  }

  async downloadUrl(input: DocumentScope & { documentId: string; ttlSeconds?: number }) {
    validateScope(input);
    const ttlSeconds = input.ttlSeconds ?? 300;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > maxDownloadTtlSeconds) throw new DocumentError('DOCUMENT_DOWNLOAD_TTL_INVALID', `Download URL TTL must be between 1 and ${maxDownloadTtlSeconds} seconds.`, 400);
    const document = await this.requireDocument(input, input.documentId);
    if (document.status !== 'ready') throw new DocumentError('DOCUMENT_NOT_READY', 'Document is not available for download.', 409);
    return { document, downloadUrl: await this.storage.createSignedDownloadUrl(downloadInput(document, ttlSeconds)), expiresInSeconds: ttlSeconds };
  }

  async getDocument(input: DocumentScope & { documentId: string }) {
    validateScope(input);
    return this.requireDocument(input, input.documentId);
  }

  async listDocuments(scope: DocumentScope, options?: Parameters<DocumentRepository['listDocuments']>[1]) {
    validateScope(scope);
    return this.repository.listDocuments(scope, options);
  }

  /** O envio em andamento, para conferir de quem é antes de mexer nele. */
  async getUpload(input: DocumentScope & { uploadSessionId: string }) {
    validateScope(input);
    const session = await this.repository.findUpload(input, input.uploadSessionId);
    if (!session) throw documentUploadNotFound();
    return session;
  }

  /** O documento por trás do link; o dono do link é o dono do documento. */
  async getSharedDocument(input: DocumentScope & { shareId: string }) {
    validateScope(input);
    const share = await this.repository.findShare(input, input.shareId);
    const document = share ? await this.repository.findDocument(input, share.documentId) : undefined;
    if (!document) throw documentShareNotFound();
    return document;
  }

  async deleteDocument(input: DocumentScope & { documentId: string; actorId: string; requestId: string; whileLocked?: WhileLocked }) {
    validateScope(input);
    const document = await this.requireDocument(input, input.documentId);
    // F0-D6d (Qwen D): já excluído devolve de novo (idempotente) — o retry acerta a cota.
    if (document.status === 'deleted') {
      await this.storageQuota?.release(quotaResource({ ...document, id: document.uploadSessionId }));
      return document;
    }
    // F4-G1: documento sob guarda legal fiscal não se apaga durante o prazo (nem o objeto, nem a linha).
    if (document.objectKey.startsWith(fiscalArchivePrefix)
      || await this.retentionGuard?.isUnderLegalRetention({ tenantId: input.tenantId, companyId: input.companyId }, { objectKey: document.objectKey, sha256: document.sha256 })) {
      throw new DocumentError('DOCUMENT_UNDER_LEGAL_RETENTION', 'Documento sob guarda legal fiscal (XML ou PDF de nota): não pode ser apagado durante o prazo legal.', 409);
    }
    try { await (input.whileLocked ?? withoutLock)(() => this.storage.deleteObject(document.objectKey)); }
    catch (error) {
      if (error instanceof HeldLockLostError) throw error;
      throw new DocumentError('DOCUMENT_STORAGE_UNAVAILABLE', 'Document storage is temporarily unavailable.', 503); }
    const deletedAt = this.now();
    const deleted = await this.repository.markDocumentDeleted({ scope: input, id: document.id, deletedAt, audit: audit(document, 'document', input.actorId, input.requestId, 'document.deleted', deletedAt) });
    if (!deleted) throw new DocumentError('DOCUMENT_STATE_CONFLICT', 'Document state changed before deletion.', 409);
    await this.storageQuota?.release(quotaResource({ ...document, id: document.uploadSessionId }));
    return deleted;
  }

  async createShare(input: DocumentScope & { documentId: string; expiresInSeconds: number; actorId: string; requestId: string }) {
    validateScope(input);
    if (!Number.isInteger(input.expiresInSeconds) || input.expiresInSeconds < 60 || input.expiresInSeconds > maxShareTtlSeconds) throw new DocumentError('DOCUMENT_SHARE_TTL_INVALID', 'Document share expiration is invalid.', 400);
    await this.requireDocument(input, input.documentId);
    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    const share = { id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, documentId: input.documentId, tokenHash: digest(token), expiresAt: new Date(now.getTime() + input.expiresInSeconds * 1_000), createdBy: input.actorId, createdAt: now };
    const created = await this.repository.createShare(share, audit(share, 'share', input.actorId, input.requestId, 'document.share_created', now));
    return { share: publicShare(created), oneTimeToken: token };
  }

  async revokeShare(input: DocumentScope & { shareId: string; actorId: string; requestId: string }) {
    validateScope(input);
    const current = await this.repository.findShare(input, input.shareId);
    if (!current) throw documentShareNotFound();
    if (current.revokedAt) return publicShare(current);
    const now = this.now();
    const revoked = await this.repository.revokeShare({ scope: input, id: current.id, revokedAt: now, audit: audit(current, 'share', input.actorId, input.requestId, 'document.share_revoked', now) });
    if (!revoked) throw new DocumentError('DOCUMENT_SHARE_STATE_CONFLICT', 'Document share state changed before revocation.', 409);
    return publicShare(revoked);
  }

  async accessShare(input: { token: string; requestId: string }) {
    const token = input.token.trim();
    if (!/^[A-Za-z0-9_-]{43,128}$/u.test(token)) throw new DocumentError('DOCUMENT_SHARE_TOKEN_INVALID', 'Document share token is invalid.', 404);
    const share = await this.repository.findShareByTokenHash(digest(token));
    if (!share) throw new DocumentError('DOCUMENT_SHARE_TOKEN_INVALID', 'Document share token is invalid.', 404);
    const now = this.now();
    if (share.revokedAt) throw new DocumentError('DOCUMENT_SHARE_REVOKED', 'Document share was revoked.', 410);
    if (share.expiresAt <= now) throw new DocumentError('DOCUMENT_SHARE_EXPIRED', 'Document share expired.', 410);
    const document = await this.requireDocument(share, share.documentId);
    if (document.status !== 'ready') throw new DocumentError('DOCUMENT_NOT_READY', 'Document is not available for download.', 409);
    await this.repository.recordAudit(audit(share, 'share', 'public-share', input.requestId, 'document.share_accessed', now));
    return { document, downloadUrl: await this.storage.createSignedDownloadUrl(downloadInput(document, 300)), expiresInSeconds: 300 };
  }

  private async ensureUploadUrl(session: DocumentUploadSession, actorId: string, requestId: string) {
    const now = this.now();
    if (session.uploadUrlEnvelope && session.uploadUrlExpiresAt && session.uploadUrlExpiresAt > now) return response(session, this.crypto.decrypt(session.uploadUrlEnvelope, encryptionContext(session)));
    if (session.status === 'completed') throw new DocumentError('DOCUMENT_UPLOAD_ALREADY_COMPLETED', 'Document upload was already completed.', 409);
    const uploadUrl = await this.storage.createSignedUploadUrl({ key: stagingKey(session.objectKey), ttlSeconds: uploadUrlTtlSeconds, contentType: session.mimeType });
    const expiresAt = new Date(now.getTime() + uploadUrlTtlSeconds * 1_000);
    const updated = await this.repository.issueUploadUrl({ scope: session, id: session.id, envelope: this.crypto.encrypt(uploadUrl, encryptionContext(session)), expiresAt, updatedAt: now, audit: audit(session, 'upload', actorId, requestId, 'document.upload_url_issued', now) });
    if (!updated) throw new DocumentError('DOCUMENT_UPLOAD_STATE_CONFLICT', 'Document upload state changed before URL issuance.', 409);
    return response(updated, uploadUrl);
  }

  private async requireDocument(scope: DocumentScope, id: string) { const document = await this.repository.findDocument(scope, id); if (!document) throw documentNotFound(); return document; }
}

function digest(value: string) { return createHash('sha256').update(value).digest('hex'); }
function validateScope(scope: DocumentScope) { if (!scope.tenantId.trim() || !scope.companyId.trim()) throw new DocumentError('DOCUMENT_SCOPE_INVALID', 'Tenant and company are required.', 400); }
function encryptionContext(session: DocumentUploadSession) { return { tenantId: session.tenantId, companyId: session.companyId, connectionId: session.id, providerId: 'document-upload-url' }; }
function audit(target: DocumentScope & { id: string }, targetType: 'upload' | 'document' | 'share', actorId: string, requestId: string, action: DocumentAuditAction, occurredAt: Date) { return { id: randomUUID(), tenantId: target.tenantId, companyId: target.companyId, targetType, targetId: target.id, actorId, action, requestId, occurredAt }; }
function response(session: DocumentUploadSession, uploadUrl: string) { return { uploadSession: { id: session.id, filename: session.filename, mimeType: session.mimeType, sizeBytes: session.sizeBytes, sha256: session.sha256, status: session.status, expiresAt: session.uploadUrlExpiresAt?.toISOString() }, uploadUrl, expiresInSeconds: uploadUrlTtlSeconds }; }
function publicShare(share: { id: string; documentId: string; expiresAt: Date; revokedAt?: Date; createdAt: Date }) { return { id: share.id, documentId: share.documentId, expiresAt: share.expiresAt.toISOString(), revokedAt: share.revokedAt?.toISOString() ?? null, createdAt: share.createdAt.toISOString() }; }
function downloadInput(document: Pick<TenantDocument, 'objectKey' | 'filename' | 'mimeType'>, ttlSeconds: number) { return { key: document.objectKey, ttlSeconds, contentType: document.mimeType, contentDisposition: buildContentDisposition(document.filename, document.mimeType === 'application/pdf' ? 'inline' : 'attachment') }; }
function stagingKey(objectKey: string) { return `${objectKey}.pending-upload`; }
function quotaResource(session: DocumentScope & { id: string }) { return { tenantId: session.tenantId, companyId: session.companyId, resourceKey: `document:${session.id}` }; }
