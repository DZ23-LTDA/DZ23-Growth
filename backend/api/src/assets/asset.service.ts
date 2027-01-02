import { createHash, randomUUID } from 'node:crypto';
import { withoutLock } from '../database/index.js';
import { buildContentDisposition, logQuotaCleanupFailure, ObjectKeyBuilder, reportQuotaReconfirmFailure, STORAGE_RESERVATION_GRACE_SECONDS, StorageError, validateFileContent, validateUpload } from '../storage/index.js';
import { AssetError, assetNotFound } from './asset.types.js';
import { ERASED_ASSET_FILENAME } from './asset.repository.js';
import type { WhileLocked } from '../database/index.js';
import type { AssetRepository } from './asset.repository.js';
import type { AssetPurpose, AssetScope, TenantAsset } from './asset.types.js';
import type { QuotaCleanupLogger, StorageQuotaPort, StorageService } from '../storage/index.js';

export class AssetService {
  /**
   * D18 (F0-D6c): cota de armazenamento da empresa. O pedido de upload reserva
   * os bytes (402 PLAN_LIMIT_REACHED acima do limite), concluir confirma, falha
   * e exclusão devolvem; reserva não confirmada vence com a URL. Ligado pelo plugin.
   */
  storageQuota?: StorageQuotaPort;
  /** F0-D6e: registra falha da limpeza de cota (só nome/código). Ligado pelo plugin. */
  logger?: QuotaCleanupLogger;

  constructor(private readonly repository: AssetRepository, private readonly storage: StorageService, private readonly now: () => Date = () => new Date(), private readonly keys = new ObjectKeyBuilder()) {}

  async get(scope: AssetScope, id: string): Promise<TenantAsset> { validateScope(scope); return this.requireAsset(scope, id); }

  async requestUpload(input: AssetScope & { purpose: AssetPurpose; filename: string; mimeType: string; sizeBytes: number; sha256: string; actorId: string; requestId: string }) {
    validateScope(input); const validation = validateUpload({ module: input.purpose === 'logo' ? 'logos' : 'attachments', filename: input.filename, mimeType: input.mimeType, sizeBytes: input.sizeBytes });
    if (!validation.allowed || !validation.normalizedFilename) throw new AssetError(validation.code, validation.reason ?? 'Upload was rejected.', 400);
    if (!/^[0-9a-f]{64}$/u.test(input.sha256)) throw new AssetError('ASSET_SHA256_INVALID', 'SHA-256 is invalid.', 400);
    const id = randomUUID(); const objectKey = this.keys.build({ tenantId: input.tenantId, companyId: input.companyId, module: input.purpose === 'logo' ? 'logos' : 'attachments', filename: validation.normalizedFilename, uuid: id });
    const quota = { tenantId: input.tenantId, companyId: input.companyId, resourceKey: quotaKey(id) };
    await this.storageQuota?.reserve({ ...quota, bytes: input.sizeBytes, expiresAt: new Date(this.now().getTime() + (uploadUrlTtlSeconds + STORAGE_RESERVATION_GRACE_SECONDS) * 1_000) });
    try {
      const uploadUrl = await this.storage.createSignedUploadUrl({ key: stagingKey(objectKey), ttlSeconds: uploadUrlTtlSeconds, contentType: input.mimeType });
      const createdAt = this.now(); const asset: TenantAsset = { id, tenantId: input.tenantId, companyId: input.companyId, purpose: input.purpose, objectKey, filename: validation.normalizedFilename, mimeType: input.mimeType.toLowerCase(), sizeBytes: input.sizeBytes, sha256: input.sha256, status: 'pending', createdBy: input.actorId, createdAt };
      await this.repository.create(asset, audit(asset, input.actorId, input.requestId, 'asset.upload_requested', createdAt));
      return { asset, uploadUrl, expiresInSeconds: uploadUrlTtlSeconds };
    } catch (error) {
      await this.storageQuota?.release(quota);
      throw error;
    }
  }

  async complete(input: AssetScope & { id: string; actorId: string; requestId: string }): Promise<TenantAsset> {
    validateScope(input); const asset = await this.requireAsset(input, input.id); if (asset.status === 'ready') return asset; if (asset.status !== 'pending') throw new AssetError('ASSET_NOT_AVAILABLE', 'Asset is not available.', 409);
    let stored;
    try { stored = await this.storage.getObject(stagingKey(asset.objectKey)); }
    catch (error) {
      if (error instanceof StorageError && error.code === 'OBJECT_NOT_FOUND') throw new AssetError('ASSET_OBJECT_MISSING', 'Uploaded object was not found.', 409);
      throw new AssetError('ASSET_STORAGE_UNAVAILABLE', 'Asset storage is temporarily unavailable.', 503);
    }
    const body = Buffer.from(stored.body); const actualHash = createHash('sha256').update(body).digest('hex');
    if (body.byteLength !== asset.sizeBytes || actualHash !== asset.sha256 || (stored.contentType && stored.contentType.toLowerCase() !== asset.mimeType)) throw new AssetError('ASSET_OBJECT_MISMATCH', 'Uploaded object does not match the declared metadata.', 409);
    const contentValidation = validateFileContent(body, asset.mimeType);
    if (!contentValidation.valid || contentValidation.derivedMimeType !== asset.mimeType) throw new AssetError('ASSET_CONTENT_INVALID', contentValidation.valid ? 'Uploaded content type does not match the asset.' : contentValidation.reason, 400);
    const validation = validateUpload({ module: asset.purpose === 'logo' ? 'logos' : 'attachments', filename: asset.filename, mimeType: asset.mimeType, sizeBytes: asset.sizeBytes, buffer: body });
    if (!validation.allowed) throw new AssetError(validation.code, validation.reason ?? 'Uploaded content is invalid.', 409);
    // F0-D6d (Qwen C): confirma a cota antes de mover o objeto. Sem espaço (reserva
    // vencida que não cabe mais), 402 sem gravar nada; o envio continua pendente.
    const quota = { tenantId: asset.tenantId, companyId: asset.companyId, resourceKey: quotaKey(asset.id) };
    await this.storageQuota?.confirm({ ...quota, bytes: asset.sizeBytes });
    // Daqui em diante, se não terminar, a confirmação volta (salvo se outra requisição concluiu).
    // F0-D6e: a checagem "ficou pronto?" roda dentro da trava de armazenamento, junto da
    // devolução; e a falha da devolução é registrada sem esconder o erro original.
    const releaseUnlessReady = async () => {
      try {
        await this.storageQuota?.release({ ...quota, unless: async () => (await this.repository.findById(input, asset.id))?.status === 'ready' });
      } catch (releaseError) {
        logQuotaCleanupFailure(this.logger, 'asset_quota_release_failed', quota, releaseError);
      }
    };
    try {
      await this.storage.putObject({ key: asset.objectKey, body, contentType: asset.mimeType });
      await this.storage.deleteObject(stagingKey(asset.objectKey));
    } catch {
      await releaseUnlessReady();
      throw new AssetError('ASSET_STORAGE_UNAVAILABLE', 'Asset storage is temporarily unavailable.', 503);
    }
    const completedAt = this.now();
    let updated;
    try {
      updated = await this.repository.markReady({ scope: input, id: asset.id, completedAt, audit: audit(asset, input.actorId, input.requestId, 'asset.completed', completedAt) });
    } catch (error) {
      await releaseUnlessReady();
      throw error;
    }
    if (!updated) {
      // Outra requisição concluiu (fica a confirmação dela) ou excluiu o arquivo (devolve).
      await releaseUnlessReady();
      throw new AssetError('ASSET_STATE_CONFLICT', 'Asset state changed before completion.', 409);
    }
    // F0-D6e (corrida): outra requisição que falhou pode ter devolvido a cota entre a nossa
    // confirmação e o markReady. Reconfirmar (sob a trava) põe o arquivo pronto de volta na conta.
    // F0-D6f: só se ele continua pronto (checado dentro da trava, simétrico ao release): uma
    // exclusão concorrente depois do markReady já devolveu, e reocupar seria cota fantasma.
    try {
      await this.storageQuota?.confirm({ ...quota, bytes: asset.sizeBytes, force: true, onlyIf: async () => (await this.repository.findById(input, asset.id))?.status === 'ready' });
    } catch (reconfirmError) {
      await reportQuotaReconfirmFailure(this.storageQuota, this.logger, 'asset_quota_reconfirm_failed', quota, reconfirmError);
    }
    return updated;
  }

  async uploadContent(input: AssetScope & { id: string; body: Buffer; actorId: string; requestId: string }): Promise<TenantAsset> {
    validateScope(input);
    const asset = await this.requireAsset(input, input.id);
    if (asset.status === 'ready') return asset;
    if (asset.status !== 'pending') throw new AssetError('ASSET_NOT_AVAILABLE', 'Asset is not available.', 409);
    const actualHash = createHash('sha256').update(input.body).digest('hex');
    if (input.body.byteLength !== asset.sizeBytes || actualHash !== asset.sha256) throw new AssetError('ASSET_OBJECT_MISMATCH', 'Uploaded object does not match the declared metadata.', 409);
    const validation = validateUpload({ module: asset.purpose === 'logo' ? 'logos' : 'attachments', filename: asset.filename, mimeType: asset.mimeType, sizeBytes: asset.sizeBytes, buffer: input.body });
    if (!validation.allowed) throw new AssetError(validation.code, validation.reason ?? 'Uploaded content is invalid.', 409);
    const contentValidation = validateFileContent(input.body, asset.mimeType);
    if (!contentValidation.valid || contentValidation.derivedMimeType !== asset.mimeType) throw new AssetError('ASSET_CONTENT_INVALID', contentValidation.valid ? 'Uploaded content type does not match the asset.' : contentValidation.reason, 400);
    await this.storage.putObject({ key: stagingKey(asset.objectKey), body: input.body, contentType: asset.mimeType });
    return this.complete(input);
  }

  async contentDataUrl(input: AssetScope & { id: string }): Promise<string> {
    validateScope(input);
    const asset = await this.requireAsset(input, input.id);
    if (asset.status !== 'ready') throw new AssetError('ASSET_NOT_READY', 'Asset is not ready.', 409);
    const stored = await this.storage.getObject(asset.objectKey);
    return `data:${asset.mimeType};base64,${Buffer.from(stored.body).toString('base64')}`;
  }

  async downloadUrl(input: AssetScope & { id: string }): Promise<{ asset: TenantAsset; downloadUrl: string; expiresInSeconds: number }> { validateScope(input); const asset = await this.requireAsset(input, input.id); if (asset.status !== 'ready') throw new AssetError('ASSET_NOT_READY', 'Asset is not ready.', 409); const disposition = asset.mimeType.startsWith('image/') ? 'inline' : 'attachment'; return { asset, downloadUrl: await this.storage.createSignedDownloadUrl({ key: asset.objectKey, ttlSeconds: 300, contentType: asset.mimeType, contentDisposition: buildContentDisposition(asset.filename, disposition) }), expiresInSeconds: 300 }; }
  async remove(input: AssetScope & { id: string; actorId: string; requestId: string; /** SEG-13: a pedido do titular o nome do arquivo também sai, inclusive o do que já tinha sido excluído. */ forgetName?: boolean; whileLocked?: WhileLocked }): Promise<TenantAsset> {
    validateScope(input); const asset = await this.requireAsset(input, input.id);
    // F0-D6d (Qwen D): já excluído devolve de novo (a devolução é idempotente): se a
    // primeira exclusão caiu depois de marcar e antes de devolver, o retry devolve.
    const release = async () => { await this.storageQuota?.release({ tenantId: asset.tenantId, companyId: asset.companyId, resourceKey: quotaKey(asset.id) }); };
    if (asset.status !== 'deleted') await (input.whileLocked ?? withoutLock)(() => this.storage.deleteObject(asset.objectKey));
    else if (!input.forgetName || asset.filename === ERASED_ASSET_FILENAME) { await release(); return asset; }
    const deletedAt = this.now(); const updated = await this.repository.markDeleted({ scope: input, id: asset.id, deletedAt, ...(input.forgetName ? { forgetName: true } : {}), audit: audit(asset, input.actorId, input.requestId, 'asset.deleted', deletedAt) }); if (!updated) throw new AssetError('ASSET_STATE_CONFLICT', 'Asset state changed before deletion.', 409); await release(); return updated; }
  private async requireAsset(scope: AssetScope, id: string) { const asset = await this.repository.findById(scope, id); if (!asset) throw assetNotFound(); return asset; }
}
function validateScope(scope: AssetScope) { if (!scope.tenantId.trim() || !scope.companyId.trim()) throw new AssetError('ASSET_SCOPE_INVALID', 'Tenant and company are required.', 400); }
function audit(asset: TenantAsset, actorId: string, requestId: string, action: Parameters<AssetRepository['create']>[1]['action'], occurredAt: Date) { return { id: randomUUID(), tenantId: asset.tenantId, companyId: asset.companyId, assetId: asset.id, actorId, action, requestId, occurredAt }; }
function stagingKey(objectKey: string) { return `${objectKey}.pending-upload`; }
function quotaKey(assetId: string) { return `asset:${assetId}`; }
const uploadUrlTtlSeconds = 300;
