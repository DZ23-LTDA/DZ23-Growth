import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { AssetService, InMemoryAssetRepository } from '../api/src/assets/index.js';
import { InMemoryBillingRepository, PlanLimitService, createBillingPlansFromEnv, planStorageQuota } from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DocumentService, InMemoryDocumentRepository } from '../api/src/documents/index.js';
import { MembershipRepositoryFactory, MembershipService } from '../api/src/membership/index.js';
import { StorageError, StorageService } from '../api/src/storage/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { loadEnv } from '../api/src/config/env.js';
import { validEnv } from './helpers/env.js';

import type { ObjectStorageClient, PutObjectInput, SignedUrlInput, SignedUrlService, StorageQuotaPort, StoredObject } from '../api/src/storage/index.js';

/**
 * F0-D6e:
 *  5. Devolver a cota falhou no meio da limpeza: o erro original sobe e a falha fica
 *     registrada (só nome e código).
 *  6. Corrida A falha / B conclui o mesmo recurso: o recurso pronto nunca fica com a cota devolvida.
 *  7. DATABASE_POOL_MAX < 2 é recusado na subida, com mensagem clara.
 *  9. Reconvite alinha o papel do tenant; aceite não ativa o tenant se a empresa não foi ativada.
 */

const scope = { tenantId: 't-d6e', companyId: 'c-d6e' };
const DAY = 24 * 60 * 60 * 1000;

function limits() {
  const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
  const planId = plans.find((item) => item.code === 'starter')!.id;
  const now = new Date();
  return new PlanLimitService(new InMemoryBillingRepository({
    plans,
    subscriptions: [{
      id: randomUUID(), ...scope, billingCustomerId: randomUUID(), planId, status: 'active' as const, interval: 'monthly' as const,
      currentPeriodEnd: new Date(now.getTime() + 30 * DAY).toISOString(), cancelAtPeriodEnd: false,
      createdAt: now.toISOString(), updatedAt: now.toISOString(),
    }],
  }));
}

class MemoryStorage implements ObjectStorageClient, SignedUrlService {
  readonly objects = new Map<string, StoredObject>();
  failPut = false;
  async connect() {} async disconnect() {} async bucketExists() { return true; }
  async putObject(input: PutObjectInput) {
    if (this.failPut && !input.key.endsWith('.pending-upload')) throw new StorageError('STORAGE_UNAVAILABLE', 'down');
    this.objects.set(input.key, { key: input.key, body: Buffer.from(input.body), ...(input.contentType ? { contentType: input.contentType } : {}) });
  }
  async getObject(_bucket: string, key: string) { const value = this.objects.get(key); if (!value) throw new StorageError('OBJECT_NOT_FOUND', 'missing'); return value; }
  async deleteObject(_bucket: string, key: string) { this.objects.delete(key); }
  async listObjects() { return [...this.objects.keys()]; }
  async createSignedUploadUrl(input: SignedUrlInput) { return `https://storage.example/upload/${encodeURIComponent(input.key)}`; }
  async createSignedDownloadUrl(input: SignedUrlInput) { return `https://storage.example/download/${encodeURIComponent(input.key)}`; }
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const pdf = Buffer.from('%PDF-1.7\ndocument bytes\n%%EOF');
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const storageFor = (adapter: MemoryStorage) => new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function assetSetup(quotaOverrides: Partial<StorageQuotaPort> = {}) {
  const adapter = new MemoryStorage();
  const quota = limits();
  const repository = new InMemoryAssetRepository();
  const service = new AssetService(repository, storageFor(adapter));
  const logger = { error: vi.fn() };
  service.storageQuota = { ...planStorageQuota(quota), ...quotaOverrides };
  service.logger = logger;
  const { asset } = await service.requestUpload({ ...scope, purpose: 'logo', filename: 'marca.png', mimeType: 'image/png', sizeBytes: png.byteLength, sha256: sha(png), actorId: 'dona', requestId: 'r1' });
  // O envio do arquivo (a URL assinada); `restage` repõe para uma segunda conclusão concorrente.
  const restage = () => adapter.objects.set(`${asset.objectKey}.pending-upload`, { key: `${asset.objectKey}.pending-upload`, body: png, contentType: 'image/png' });
  restage();
  return { adapter, asset, logger, quota, repository, restage, service };
}

async function documentSetup(quotaOverrides: Partial<StorageQuotaPort> = {}) {
  const adapter = new MemoryStorage();
  const quota = limits();
  const repository = new InMemoryDocumentRepository();
  const service = new DocumentService(repository, storageFor(adapter), 'placeholder-jwt-secret-at-least-32-chars');
  const logger = { error: vi.fn() };
  service.storageQuota = { ...planStorageQuota(quota), ...quotaOverrides };
  service.logger = logger;
  const { uploadSession } = await service.requestUpload({ ...scope, idempotencyKey: `document-upload-d6e-${randomUUID()}`, filename: 'contrato.pdf', mimeType: 'application/pdf', sizeBytes: pdf.byteLength, sha256: sha(pdf), actorId: 'dona', requestId: 'r1' });
  const session = (await repository.findUpload(scope, uploadSession.id))!;
  const restage = () => adapter.objects.set(`${session.objectKey}.pending-upload`, { key: `${session.objectKey}.pending-upload`, body: pdf, contentType: 'application/pdf' });
  restage();
  return { adapter, logger, quota, repository, restage, service, uploadSession };
}

const usedNow = (quota: PlanLimitService) => quota.storageUsageKib({ ...scope, now: new Date() });

describe('item 5: falha ao devolver a cota na limpeza não esconde o erro original', () => {
  it('asset: gravar o objeto falhou e a devolução também; sobe ASSET_STORAGE_UNAVAILABLE e registra só nome/código', async () => {
    const releaseError = Object.assign(new Error('senha=segredo cota fora'), { code: 'QUOTA_DOWN' });
    const { adapter, asset, logger, service } = await assetSetup({ release: async () => { throw releaseError; } });
    adapter.failPut = true;
    await expect(service.complete({ ...scope, id: asset.id, actorId: 'dona', requestId: 'r2' })).rejects.toMatchObject({ code: 'ASSET_STORAGE_UNAVAILABLE' });
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'asset_quota_release_failed', errorName: 'Error', errorCode: 'QUOTA_DOWN' }), expect.any(String));
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('segredo');
  });

  it('asset: markReady falhou e a devolução também; sobe o erro do markReady', async () => {
    const { asset, logger, repository, service } = await assetSetup({ release: async () => { throw new Error('cota fora'); } });
    const original = new Error('banco caiu');
    vi.spyOn(repository, 'markReady').mockRejectedValueOnce(original);
    await expect(service.complete({ ...scope, id: asset.id, actorId: 'dona', requestId: 'r2' })).rejects.toBe(original);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'asset_quota_release_failed' }), expect.any(String));
  });

  it('documento: gravar o documento falhou e a devolução também; sobe o erro original', async () => {
    const { logger, repository, service, uploadSession } = await documentSetup({ release: async () => { throw Object.assign(new Error('cota fora'), { code: 'QUOTA_DOWN' }); } });
    const original = new Error('banco caiu');
    vi.spyOn(repository, 'completeUpload').mockRejectedValueOnce(original);
    await expect(service.completeUpload({ ...scope, uploadSessionId: uploadSession.id, actorId: 'dona', requestId: 'r2' })).rejects.toBe(original);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'document_quota_release_failed', errorCode: 'QUOTA_DOWN' }), expect.any(String));
  });

  it('documento: gravar o objeto falhou e a devolução também; sobe DOCUMENT_STORAGE_UNAVAILABLE', async () => {
    const { adapter, logger, service, uploadSession } = await documentSetup({ release: async () => { throw new Error('cota fora'); } });
    adapter.failPut = true;
    await expect(service.completeUpload({ ...scope, uploadSessionId: uploadSession.id, actorId: 'dona', requestId: 'r2' })).rejects.toMatchObject({ code: 'DOCUMENT_STORAGE_UNAVAILABLE' });
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'document_quota_release_failed' }), expect.any(String));
  });
});

describe('item 6: corrida — A falha e devolve enquanto B conclui o mesmo recurso', () => {
  it('asset: A devolve antes de B marcar pronto; B reconfirma e a cota volta a contar', async () => {
    const { asset, quota, repository, restage, service } = await assetSetup();
    const original = repository.markReady.bind(repository);
    const bArrived = deferred();
    const go = deferred();
    let calls = 0;
    vi.spyOn(repository, 'markReady').mockImplementation(async (input) => {
      calls += 1;
      if (calls === 1) { bArrived.resolve(); await go.promise; return original(input); }
      throw new Error('A caiu');
    });
    const b = service.complete({ ...scope, id: asset.id, actorId: 'b', requestId: 'rb' });
    await bArrived.promise;
    restage();
    await expect(service.complete({ ...scope, id: asset.id, actorId: 'a', requestId: 'ra' })).rejects.toThrow('A caiu');
    expect(await usedNow(quota)).toBe(0); // A devolveu: o recurso ainda não estava pronto
    go.resolve();
    expect(await b).toMatchObject({ status: 'ready' });
    expect(await usedNow(quota)).toBeGreaterThan(0);
  });

  it('devolução com guarda: a checagem roda junto da devolução e, se o recurso ficou pronto, nada é devolvido', async () => {
    const quota = limits();
    const resource = { ...scope, resourceKey: 'asset:guarda' };
    await quota.reserveStorage({ ...resource, bytes: 4096, expiresAt: new Date(Date.now() + 60_000) });
    await quota.confirmStorage({ ...resource, bytes: 4096 });
    await quota.releaseStorage({ ...resource, unless: async () => true });
    expect(await usedNow(quota)).toBe(4);
    await quota.releaseStorage({ ...resource, unless: async () => false });
    expect(await usedNow(quota)).toBe(0);
  });

  it('documento: A devolve antes de B concluir; B reconfirma e a cota volta a contar', async () => {
    const { quota, repository, restage, service, uploadSession } = await documentSetup();
    const original = repository.completeUpload.bind(repository);
    const bArrived = deferred();
    const go = deferred();
    let calls = 0;
    vi.spyOn(repository, 'completeUpload').mockImplementation(async (input) => {
      calls += 1;
      if (calls === 1) { bArrived.resolve(); await go.promise; return original(input); }
      throw new Error('A caiu');
    });
    const b = service.completeUpload({ ...scope, uploadSessionId: uploadSession.id, actorId: 'b', requestId: 'rb' });
    await bArrived.promise;
    restage();
    await expect(service.completeUpload({ ...scope, uploadSessionId: uploadSession.id, actorId: 'a', requestId: 'ra' })).rejects.toThrow('A caiu');
    go.resolve();
    expect(await b).toMatchObject({ status: 'ready' });
    expect(await usedNow(quota)).toBeGreaterThan(0);
  });
});

describe('item 7: DATABASE_POOL_MAX abaixo de 2 é recusado na subida', () => {
  it.each(['1'])('DATABASE_POOL_MAX=%s → erro claro', (value) => {
    expect(() => loadEnv(validEnv({ DATABASE_POOL_MAX: value }))).toThrow(/DATABASE_POOL_MAX.*2/u);
  });

  it('DATABASE_POOL_MAX=2 sobe', () => {
    expect(loadEnv(validEnv({ DATABASE_POOL_MAX: '2' })).DATABASE_POOL_MAX).toBe(2);
  });
});

function membershipFor(data: ConstructorParameters<typeof MembershipRepositoryFactory>[2]) {
  const config = ConfigService.fromEnv(validEnv());
  const service = new MembershipService(new MembershipRepositoryFactory(config, new DatabaseService(config), data));
  const context = createTenantContext({
    identity: { tenantId: 'tenant_1', companyId: 'company-1' },
    scope: 'company',
    source: 'system_operation',
    policy: { requireTenant: true, requireCompany: true, allowSystemOperation: true, allowedCompanyIds: ['company-1'] },
    systemOperation: true,
  });
  return { context, service };
}

describe('item 9: membership — reconvite e aceite', () => {
  it('reconvite de quem saiu volta a invited com o papel pedido no tenant e na empresa', async () => {
    const { context, service } = membershipFor({
      fallbackData: {
        tenantMemberships: [{ actorId: 'saiu-1', tenantId: 'tenant_1', role: 'viewer', status: 'revoked' }],
        companyMemberships: [{ actorId: 'saiu-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'viewer', status: 'revoked' }],
      },
    });
    const result = await service.reinviteMemberships(context, { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'saiu-1', role: 'operator' });
    expect(result.companyMembership).toMatchObject({ status: 'invited', role: 'operator' });
    expect(result.tenantMembership).toMatchObject({ status: 'invited', role: 'operator' });
  });

  it('aceite com a empresa revogada não ativa o tenant', async () => {
    const { context, service } = membershipFor({
      fallbackData: {
        tenantMemberships: [{ actorId: 'conv-1', tenantId: 'tenant_1', role: 'operator', status: 'invited' }],
        companyMemberships: [{ actorId: 'conv-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'operator', status: 'revoked' }],
      },
    });
    const result = await service.activateInvitedMemberships(context, { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'conv-1' });
    expect(result.companyMembership).toBeUndefined();
    expect(await service.getTenantMembership(context, { tenantId: 'tenant_1', actorId: 'conv-1' })).toMatchObject({ status: 'invited' });
  });

  it('aceite normal ativa empresa e tenant', async () => {
    const { context, service } = membershipFor({
      fallbackData: {
        tenantMemberships: [{ actorId: 'conv-2', tenantId: 'tenant_1', role: 'operator', status: 'invited' }],
        companyMemberships: [{ actorId: 'conv-2', tenantId: 'tenant_1', companyId: 'company-1', role: 'operator', status: 'invited' }],
      },
    });
    const result = await service.activateInvitedMemberships(context, { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'conv-2' });
    expect(result.companyMembership).toMatchObject({ status: 'active' });
    expect(result.tenantMembership).toMatchObject({ status: 'active' });
  });
});
