import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { AssetService, InMemoryAssetRepository } from '../api/src/assets/index.js';
import { InMemoryBillingRepository, PlanLimitError, PlanLimitService, createBillingPlansFromEnv } from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DocumentService, InMemoryDocumentRepository } from '../api/src/documents/index.js';
import { StorageError, StorageService } from '../api/src/storage/index.js';
import { validEnv } from './helpers/env.js';

import type { BillingPlanCode } from '../api/src/billing/index.js';
import type { ObjectStorageClient, PutObjectInput, SignedUrlInput, SignedUrlService, StorageQuotaPort, StoredObject } from '../api/src/storage/index.js';

/**
 * F0-D6c item 2 (auditorias Codex e Qwen da D6b, ALTO): a cota de armazenamento
 * só crescia — o pedido de upload somava bytes num contador eterno e nada
 * devolvia. Agora: reserva → confirma ou devolve. Upload que não termina (URL
 * assinada expirada sem confirmação) devolve; falha devolve; excluir o arquivo
 * ou o documento devolve; o total nunca fica negativo; tudo idempotente.
 */

const GB = 1024 * 1024 * 1024;
const KIB = 1024;
const scope = { tenantId: 't1', companyId: 'c1' };
const outra = { tenantId: 't1', companyId: 'c2' };

function limits(plan: BillingPlanCode = 'starter') {
  const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
  const planId = plans.find((item) => item.code === plan)!.id;
  const now = new Date().toISOString();
  const repository = new InMemoryBillingRepository({
    plans,
    subscriptions: [scope, outra].map((item) => ({
      id: randomUUID(), ...item, billingCustomerId: randomUUID(), planId, status: 'active' as const,
      interval: 'monthly' as const, currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    })),
  });
  return new PlanLimitService(repository);
}

function port(service: PlanLimitService): StorageQuotaPort {
  return {
    reserve: (input) => service.reserveStorage(input).then(() => undefined),
    confirm: (input) => service.confirmStorage(input).then(() => undefined),
    release: (input) => service.releaseStorage(input).then(() => undefined),
  };
}

const inAMinute = () => new Date(Date.now() + 60_000);

describe('PlanLimitService: reserva, confirmação e devolução de armazenamento', () => {
  it('reserva conta, devolução tira; o total nunca fica negativo', async () => {
    const service = limits();
    await service.reserveStorage({ ...scope, resourceKey: 'asset:a', bytes: 10 * KIB, expiresAt: inAMinute() });
    expect(await service.storageUsageKib(scope)).toBe(10);

    await service.releaseStorage({ ...scope, resourceKey: 'asset:a' });
    await service.releaseStorage({ ...scope, resourceKey: 'asset:a' });
    await service.releaseStorage({ ...scope, resourceKey: 'asset:nunca-existiu' });
    expect(await service.storageUsageKib(scope)).toBe(0);
  });

  it('idempotente: reservar o mesmo recurso duas vezes conta uma vez; confirmar duas vezes também', async () => {
    const service = limits();
    await service.reserveStorage({ ...scope, resourceKey: 'document:x', bytes: 4 * KIB, expiresAt: inAMinute() });
    await service.reserveStorage({ ...scope, resourceKey: 'document:x', bytes: 4 * KIB, expiresAt: inAMinute() });
    await service.confirmStorage({ ...scope, resourceKey: 'document:x', bytes: 4 * KIB });
    await service.confirmStorage({ ...scope, resourceKey: 'document:x', bytes: 4 * KIB });
    expect(await service.storageUsageKib(scope)).toBe(4);
  });

  it('upload que não termina: depois que a reserva expira, os bytes voltam para a empresa', async () => {
    const service = limits();
    const expiresAt = new Date(Date.now() + 1_000);
    await service.reserveStorage({ ...scope, resourceKey: 'asset:abandonado', bytes: 5 * GB, expiresAt });
    await expect(service.reserveStorage({ ...scope, resourceKey: 'asset:novo', bytes: KIB, expiresAt: inAMinute() }))
      .rejects.toBeInstanceOf(PlanLimitError);

    const depois = new Date(expiresAt.getTime() + 1_000);
    expect(await service.storageUsageKib({ ...scope, now: depois })).toBe(0);
    await expect(service.reserveStorage({ ...scope, resourceKey: 'asset:novo', bytes: KIB, expiresAt: new Date(depois.getTime() + 60_000), now: depois }))
      .resolves.toBeDefined();
  });

  it('confirmado não expira; confirmar depois de expirado reocupa só se couber', async () => {
    const service = limits();
    const expiresAt = new Date(Date.now() + 1_000);
    await service.reserveStorage({ ...scope, resourceKey: 'asset:ok', bytes: 3 * GB, expiresAt });
    await service.confirmStorage({ ...scope, resourceKey: 'asset:ok', bytes: 3 * GB });
    const depois = new Date(expiresAt.getTime() + 10_000);
    expect(await service.storageUsageKib({ ...scope, now: depois })).toBe(3 * 1024 * 1024);

    await service.reserveStorage({ ...scope, resourceKey: 'asset:tarde', bytes: GB, expiresAt });
    await service.reserveStorage({ ...scope, resourceKey: 'asset:outro', bytes: 2 * GB, expiresAt: new Date(depois.getTime() + 60_000), now: depois });
    await expect(service.confirmStorage({ ...scope, resourceKey: 'asset:tarde', bytes: GB, now: depois }))
      .rejects.toMatchObject({ code: 'PLAN_LIMIT_REACHED', statusCode: 402 });
  });

  it('acima do limite recusa com 402 e a reserva recusada não ocupa nada; empresas não se misturam', async () => {
    const service = limits();
    await service.reserveStorage({ ...scope, resourceKey: 'asset:cheio', bytes: 5 * GB, expiresAt: inAMinute() });
    await expect(service.reserveStorage({ ...scope, resourceKey: 'asset:um-byte', bytes: 1, expiresAt: inAMinute() }))
      .rejects.toMatchObject({ code: 'PLAN_LIMIT_REACHED', message: expect.stringMatching(/até 5 GB de armazenamento/u) });
    expect(await service.storageUsageKib(scope)).toBe(5 * 1024 * 1024);
    await expect(service.reserveStorage({ ...outra, resourceKey: 'asset:um-byte', bytes: 1, expiresAt: inAMinute() })).resolves.toBeDefined();
  });

  it('reservas simultâneas não passam do limite juntas', async () => {
    const service = limits();
    const results = await Promise.allSettled([1, 2, 3].map((index) =>
      service.reserveStorage({ ...scope, resourceKey: `asset:c${index}`, bytes: 2 * GB, expiresAt: inAMinute() })));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(2);
    expect(await service.storageUsageKib(scope)).toBe(4 * 1024 * 1024);
  });
});

class MemoryStorage implements ObjectStorageClient, SignedUrlService {
  readonly objects = new Map<string, StoredObject>();
  failUploadUrl = false;
  lastUploadKey?: string;
  async connect() {} async disconnect() {} async bucketExists() { return true; }
  async putObject(input: PutObjectInput) { this.objects.set(input.key, { key: input.key, body: Buffer.from(input.body), ...(input.contentType ? { contentType: input.contentType } : {}) }); }
  async getObject(_bucket: string, key: string) { const value = this.objects.get(key); if (!value) throw new StorageError('OBJECT_NOT_FOUND', 'missing'); return value; }
  async deleteObject(_bucket: string, key: string) { this.objects.delete(key); }
  async listObjects() { return [...this.objects.keys()]; }
  async createSignedUploadUrl(input: SignedUrlInput) {
    if (this.failUploadUrl) throw new StorageError('STORAGE_UNAVAILABLE', 'down');
    this.lastUploadKey = input.key;
    return `https://storage.example/upload/${encodeURIComponent(input.key)}`;
  }
  async createSignedDownloadUrl(input: SignedUrlInput) { return `https://storage.example/download/${encodeURIComponent(input.key)}`; }
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const pdf = Buffer.from('%PDF-1.7\ndocument bytes\n%%EOF');
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const kib = (body: Buffer) => Math.max(1, Math.ceil(body.byteLength / 1024));

function assetSetup() {
  const adapter = new MemoryStorage();
  const storage = new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter);
  const quota = limits();
  const service = new AssetService(new InMemoryAssetRepository(), storage);
  service.storageQuota = port(quota);
  return { adapter, quota, service };
}

describe('AssetService: a cota acompanha a vida do arquivo', () => {
  const request = (service: AssetService) => service.requestUpload({
    ...scope, purpose: 'logo', filename: 'marca.png', mimeType: 'image/png', sizeBytes: png.byteLength, sha256: sha(png), actorId: 'dona', requestId: 'r1',
  });

  it('pedir reserva; concluir confirma; excluir devolve os bytes', async () => {
    const { quota, service } = assetSetup();
    const { asset } = await request(service);
    expect(await quota.storageUsageKib(scope)).toBe(kib(png));

    await service.uploadContent({ ...scope, id: asset.id, body: png, actorId: 'dona', requestId: 'r2' });
    const muitoDepois = new Date(Date.now() + 24 * 60 * 60 * 1000);
    expect(await quota.storageUsageKib({ ...scope, now: muitoDepois })).toBe(kib(png));

    await service.remove({ ...scope, id: asset.id, actorId: 'dona', requestId: 'r3' });
    expect(await quota.storageUsageKib(scope)).toBe(0);
  });

  it('SEG-13: cada exclusão devolve a cota uma vez só, também ao apagar o nome do que já estava excluído', async () => {
    const { quota, service } = assetSetup();
    const release = vi.fn(port(quota).release);
    service.storageQuota = { ...port(quota), release };
    const { asset } = await request(service);
    await service.uploadContent({ ...scope, id: asset.id, body: png, actorId: 'dona', requestId: 'r2' });
    for (const forgetName of [false, true, true]) {
      release.mockClear();
      await service.remove({ ...scope, id: asset.id, actorId: 'dona', requestId: 'r3', forgetName });
      expect(release).toHaveBeenCalledTimes(1);
      expect(await quota.storageUsageKib(scope)).toBe(0);
    }
  });

  it('falha ao gerar a URL assinada devolve a reserva', async () => {
    const { adapter, quota, service } = assetSetup();
    adapter.failUploadUrl = true;
    await expect(request(service)).rejects.toBeDefined();
    expect(await quota.storageUsageKib(scope)).toBe(0);
  });

  it('upload pedido e nunca concluído não prende a cota depois que a URL expira', async () => {
    const { quota, service } = assetSetup();
    await request(service);
    const depoisDaUrl = new Date(Date.now() + 60 * 60 * 1000);
    expect(await quota.storageUsageKib({ ...scope, now: depoisDaUrl })).toBe(0);
  });
});

function documentSetup() {
  const adapter = new MemoryStorage();
  const storage = new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter);
  const quota = limits();
  const service = new DocumentService(new InMemoryDocumentRepository(), storage, 'placeholder-jwt-secret-at-least-32-chars');
  service.storageQuota = port(quota);
  return { adapter, quota, service };
}

describe('DocumentService: a cota acompanha a vida do documento', () => {
  const request = (service: DocumentService, key = 'document-upload-quota-0001') => service.requestUpload({
    ...scope, idempotencyKey: key, filename: 'contrato.pdf', mimeType: 'application/pdf', sizeBytes: pdf.byteLength, sha256: sha(pdf), actorId: 'dona', requestId: 'r1',
  });

  it('repetir o pedido com a mesma chave não reserva de novo; concluir confirma; excluir devolve', async () => {
    const { quota, service } = documentSetup();
    const first = await request(service);
    await request(service);
    expect(await quota.storageUsageKib(scope)).toBe(kib(pdf));

    const document = await service.uploadContent({ ...scope, uploadSessionId: first.uploadSession.id, body: pdf, actorId: 'dona', requestId: 'r2' });
    await service.deleteDocument({ ...scope, documentId: document.id, actorId: 'dona', requestId: 'r3' });
    await service.deleteDocument({ ...scope, documentId: document.id, actorId: 'dona', requestId: 'r4' });
    expect(await quota.storageUsageKib(scope)).toBe(0);
  });

  it('falha ao gerar a URL devolve a reserva', async () => {
    const { adapter, quota, service } = documentSetup();
    adapter.failUploadUrl = true;
    await expect(request(service)).rejects.toBeDefined();
    expect(await quota.storageUsageKib(scope)).toBe(0);
  });
});
