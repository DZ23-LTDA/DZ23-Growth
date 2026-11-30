import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { AssetService, InMemoryAssetRepository } from '../api/src/assets/index.js';
import { InMemoryBillingRepository, PlanLimitService, createBillingPlansFromEnv } from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DocumentService, InMemoryDocumentRepository } from '../api/src/documents/index.js';
import { FiscalFocusError, FiscalFocusService, FocusNfeClient, InMemoryFiscalDocumentRepository } from '../api/src/fiscal-focus/index.js';
import { MembershipRepositoryFactory, MembershipService } from '../api/src/membership/index.js';
import { fiscalIssueQuota } from '../api/src/plugins/public-fiscal-focus.js';
import { StorageError, StorageService } from '../api/src/storage/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { PLAN_LIMITS } from '../shared/src/plan-matrix.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance } from 'fastify';
import type { IntegrationConnectionService } from '../api/src/integration-connections/index.js';
import type { ObjectStorageClient, PutObjectInput, SignedUrlInput, SignedUrlService, StorageQuotaPort, StoredObject } from '../api/src/storage/index.js';

/**
 * F0-D6d: achados Codex (5) e Qwen (B–G) da D6c.
 *  B. documento: a reserva confirmada sem documento gravado é devolvida.
 *  C. confirmar a cota antes de mover o objeto; sem cota, nada é movido.
 *  D. excluir de novo (já excluído) devolve a reserva (retry depois de falha).
 *  E. conexão caída depois do envio não devolve a nota (pode ter saído).
 *  F. falha ao desfazer a reserva ou devolver a cota fica registrada e o erro original sobe.
 *  5. sem a cobrança ligada, a emissão fiscal falha fechada (não emite sem contar).
 *  G. reconvite nunca rebaixa membro ativo.
 */

const scope = { tenantId: 't1', companyId: 'c1' };
const GB = 1024 * 1024 * 1024;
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

function port(service: PlanLimitService, overrides: Partial<StorageQuotaPort> = {}): StorageQuotaPort {
  return {
    reserve: (input) => service.reserveStorage(input).then(() => undefined),
    confirm: (input) => service.confirmStorage(input).then(() => undefined),
    release: (input) => service.releaseStorage(input).then(() => undefined),
    ...overrides,
  };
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
const twoHoursAgo = () => new Date(Date.now() - 2 * 60 * 60 * 1000);

function storageFor(adapter: MemoryStorage) {
  return new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter);
}

/** Ocupa o plano inteiro com outra reserva viva: a reserva vencida do arquivo não cabe mais. */
async function fillQuota(quota: PlanLimitService) {
  // F0-D6e (DeepSeek D6d): o limite vem da matriz do plano, não de 5 GiB fixo.
  await quota.reserveStorage({ ...scope, resourceKey: 'asset:outro', bytes: PLAN_LIMITS.starter.storageGb * GB, expiresAt: new Date(Date.now() + 60 * 60 * 1000) });
}

describe('Qwen C: sem cota, o arquivo não é movido', () => {
  it('asset: reserva vencida e sem espaço → 402 antes de gravar o objeto final; o envio continua pendente', async () => {
    const adapter = new MemoryStorage();
    const quota = limits();
    const service = new AssetService(new InMemoryAssetRepository(), storageFor(adapter), twoHoursAgo);
    service.storageQuota = port(quota);
    const { asset } = await service.requestUpload({ ...scope, purpose: 'logo', filename: 'marca.png', mimeType: 'image/png', sizeBytes: png.byteLength, sha256: sha(png), actorId: 'dona', requestId: 'r1' });
    await fillQuota(quota);

    await expect(service.uploadContent({ ...scope, id: asset.id, body: png, actorId: 'dona', requestId: 'r2' }))
      .rejects.toMatchObject({ code: 'PLAN_LIMIT_REACHED', statusCode: 402 });
    expect(adapter.objects.has(asset.objectKey)).toBe(false);
    expect(adapter.objects.has(`${asset.objectKey}.pending-upload`)).toBe(true);
  });

  it('asset: falha ao gravar depois de confirmar devolve a reserva', async () => {
    const adapter = new MemoryStorage();
    const quota = limits();
    const service = new AssetService(new InMemoryAssetRepository(), storageFor(adapter));
    service.storageQuota = port(quota);
    const { asset } = await service.requestUpload({ ...scope, purpose: 'logo', filename: 'marca.png', mimeType: 'image/png', sizeBytes: png.byteLength, sha256: sha(png), actorId: 'dona', requestId: 'r1' });
    adapter.failPut = true;
    await expect(service.uploadContent({ ...scope, id: asset.id, body: png, actorId: 'dona', requestId: 'r2' }))
      .rejects.toMatchObject({ code: 'ASSET_STORAGE_UNAVAILABLE' });
    // F0-D6e: conferido agora (não daqui a 1 dia, quando a reserva venceria sozinha): foi devolvida.
    expect(await quota.storageUsageKib({ ...scope, now: new Date() })).toBe(0);
  });

  it('documento: reserva vencida e sem espaço → 402 antes de gravar o objeto final', async () => {
    const adapter = new MemoryStorage();
    const quota = limits();
    const repository = new InMemoryDocumentRepository();
    const service = new DocumentService(repository, storageFor(adapter), 'placeholder-jwt-secret-at-least-32-chars', twoHoursAgo);
    service.storageQuota = port(quota);
    const { uploadSession } = await service.requestUpload({ ...scope, idempotencyKey: 'document-upload-d6d-0001', filename: 'contrato.pdf', mimeType: 'application/pdf', sizeBytes: pdf.byteLength, sha256: sha(pdf), actorId: 'dona', requestId: 'r1' });
    await fillQuota(quota);
    const session = await repository.findUpload(scope, uploadSession.id);

    await expect(service.uploadContent({ ...scope, uploadSessionId: uploadSession.id, body: pdf, actorId: 'dona', requestId: 'r2' }))
      .rejects.toMatchObject({ code: 'PLAN_LIMIT_REACHED', statusCode: 402 });
    expect(adapter.objects.has(session!.objectKey)).toBe(false);
  });
});

describe('Qwen B: documento confirmado sem registro devolve a reserva', () => {
  async function setup() {
    const adapter = new MemoryStorage();
    const quota = limits();
    const repository = new InMemoryDocumentRepository();
    const service = new DocumentService(repository, storageFor(adapter), 'placeholder-jwt-secret-at-least-32-chars');
    service.storageQuota = port(quota);
    const { uploadSession } = await service.requestUpload({ ...scope, idempotencyKey: 'document-upload-d6d-0002', filename: 'contrato.pdf', mimeType: 'application/pdf', sizeBytes: pdf.byteLength, sha256: sha(pdf), actorId: 'dona', requestId: 'r1' });
    return { quota, repository, service, uploadSession };
  }
  // F0-D6e: agora, não daqui a 1 dia — confirmada conta para sempre; só a devolução zera.
  const later = () => ({ ...scope, now: new Date() });

  it('gravar o documento falhou: a reserva confirmada é devolvida', async () => {
    const { quota, repository, service, uploadSession } = await setup();
    vi.spyOn(repository, 'completeUpload').mockRejectedValueOnce(new Error('banco caiu'));
    await expect(service.uploadContent({ ...scope, uploadSessionId: uploadSession.id, body: pdf, actorId: 'dona', requestId: 'r2' })).rejects.toThrow('banco caiu');
    expect(await quota.storageUsageKib(later())).toBe(0);
  });

  it('conflito de estado sem documento gravado: a reserva é devolvida', async () => {
    const { quota, repository, service, uploadSession } = await setup();
    vi.spyOn(repository, 'completeUpload').mockResolvedValueOnce(undefined);
    await expect(service.uploadContent({ ...scope, uploadSessionId: uploadSession.id, body: pdf, actorId: 'dona', requestId: 'r2' }))
      .rejects.toMatchObject({ code: 'DOCUMENT_UPLOAD_STATE_CONFLICT' });
    expect(await quota.storageUsageKib(later())).toBe(0);
  });
});

describe('Qwen D: excluir de novo devolve a reserva (retry depois da falha)', () => {
  it('asset: a devolução falhou na primeira exclusão; a segunda (já excluído) devolve', async () => {
    const adapter = new MemoryStorage();
    const quota = limits();
    let failRelease = false;
    const service = new AssetService(new InMemoryAssetRepository(), storageFor(adapter));
    service.storageQuota = port(quota, {
      release: async (input) => {
        if (failRelease) { failRelease = false; throw new Error('cota fora'); }
        await quota.releaseStorage(input);
      },
    });
    const { asset } = await service.requestUpload({ ...scope, purpose: 'logo', filename: 'marca.png', mimeType: 'image/png', sizeBytes: png.byteLength, sha256: sha(png), actorId: 'dona', requestId: 'r1' });
    await service.uploadContent({ ...scope, id: asset.id, body: png, actorId: 'dona', requestId: 'r2' });

    failRelease = true;
    await expect(service.remove({ ...scope, id: asset.id, actorId: 'dona', requestId: 'r3' })).rejects.toThrow('cota fora');
    await service.remove({ ...scope, id: asset.id, actorId: 'dona', requestId: 'r4' });
    expect(await quota.storageUsageKib(scope)).toBe(0);
  });

  it('documento: o mesmo vale para a exclusão de documento', async () => {
    const adapter = new MemoryStorage();
    const quota = limits();
    let failRelease = false;
    const service = new DocumentService(new InMemoryDocumentRepository(), storageFor(adapter), 'placeholder-jwt-secret-at-least-32-chars');
    service.storageQuota = port(quota, {
      release: async (input) => {
        if (failRelease) { failRelease = false; throw new Error('cota fora'); }
        await quota.releaseStorage(input);
      },
    });
    const { uploadSession } = await service.requestUpload({ ...scope, idempotencyKey: 'document-upload-d6d-0003', filename: 'contrato.pdf', mimeType: 'application/pdf', sizeBytes: pdf.byteLength, sha256: sha(pdf), actorId: 'dona', requestId: 'r1' });
    const document = await service.uploadContent({ ...scope, uploadSessionId: uploadSession.id, body: pdf, actorId: 'dona', requestId: 'r2' });

    failRelease = true;
    await expect(service.deleteDocument({ ...scope, documentId: document.id, actorId: 'dona', requestId: 'r3' })).rejects.toThrow('cota fora');
    await service.deleteDocument({ ...scope, documentId: document.id, actorId: 'dona', requestId: 'r4' });
    expect(await quota.storageUsageKib(scope)).toBe(0);
  });
});

const credential = { apiKey: 'focus-secret', baseUrl: 'https://homologacao.focusnfe.com.br' };

describe('Qwen E: só devolve a nota quando é certo que o pedido não saiu', () => {
  function connectionError(code: string) {
    return Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });
  }

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])('erro antes de enviar (%s) é FISCAL_PROVIDER_UNREACHABLE', async (code) => {
    const client = new FocusNfeClient({ fetch: vi.fn(async () => { throw connectionError(code); }), timeoutMs: 1_000 });
    await expect(client.issue(credential, 'nfe', 'REF1', {})).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_UNREACHABLE' });
  });

  it.each(['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE', undefined])('conexão caída depois de conectar (%s) é incerta, não UNREACHABLE', async (code) => {
    const error = code ? connectionError(code) : new TypeError('fetch failed');
    const client = new FocusNfeClient({ fetch: vi.fn(async () => { throw error; }), timeoutMs: 1_000 });
    await expect(client.issue(credential, 'nfe', 'REF1', {})).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_CONNECTION_LOST', statusCode: 502 });
  });
});

const fiscalContext = { tenantId: 'tenant-fiscal', companyId: 'company-fiscal', actorId: 'user-1', requestId: 'request-1' };

function fiscalSetup(options: { issue: () => Promise<unknown>; quota?: Partial<{ consume: () => Promise<void>; refund: () => Promise<void> }> }) {
  const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
  const planId = plans.find((plan) => plan.code === 'starter')!.id;
  const now = new Date();
  const planLimits = new PlanLimitService(new InMemoryBillingRepository({
    plans,
    subscriptions: [{
      id: randomUUID(), tenantId: fiscalContext.tenantId, companyId: fiscalContext.companyId, billingCustomerId: randomUUID(),
      planId, status: 'active', interval: 'monthly', currentPeriodEnd: new Date(now.getTime() + 30 * DAY).toISOString(),
      cancelAtPeriodEnd: false, createdAt: now.toISOString(), updatedAt: now.toISOString(),
    }],
  }));
  const repository = new InMemoryFiscalDocumentRepository();
  const logger = { error: vi.fn() };
  const service = new FiscalFocusService({
    repository,
    integrations: { resolveRuntimeCredential: vi.fn(async () => credential) } as unknown as IntegrationConnectionService,
    client: { issue: options.issue } as unknown as FocusNfeClient,
    logger,
    issueQuota: {
      assertAvailable: (quotaScope) => planLimits.assertMonthlyAvailable({ ...quotaScope, key: 'fiscalDocumentsPerMonth' }),
      consume: options.quota?.consume ?? ((quotaScope) => planLimits.consume({ ...quotaScope, key: 'fiscalDocumentsPerMonth' }).then(() => undefined)),
      refund: options.quota?.refund ?? ((quotaScope) => planLimits.refund({ ...quotaScope, key: 'fiscalDocumentsPerMonth' })),
    },
  });
  const used = () => planLimits.monthlyUsage({ ...fiscalContext, key: 'fiscalDocumentsPerMonth' });
  return { logger, repository, service, used };
}

const fiscalRequest = (reference: string, idempotencyKey: string) => ({
  type: 'nfe' as const, reference, payload: { natureza_operacao: 'Venda' }, idempotencyKey,
});

describe('Qwen E/F: cota fiscal com falhas no meio', () => {
  it('conexão caída depois do envio (pode ter emitido) não devolve a nota', async () => {
    const { service, used } = fiscalSetup({ issue: async () => { throw new FiscalFocusError('FISCAL_PROVIDER_CONNECTION_LOST', 'caiu', 502); } });
    await expect(service.issue(fiscalContext, fiscalRequest('NFED6D1', 'fiscal-d6d-key-00001'))).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_CONNECTION_LOST', statusCode: 502 });
    expect(await used()).toBe(1);
  });

  it('pedido nem saiu (UNREACHABLE) devolve a nota', async () => {
    const { service, used } = fiscalSetup({ issue: async () => { throw new FiscalFocusError('FISCAL_PROVIDER_UNREACHABLE', 'fora', 502); } });
    await expect(service.issue(fiscalContext, fiscalRequest('NFED6D2', 'fiscal-d6d-key-00002'))).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_UNREACHABLE', statusCode: 502 });
    expect(await used()).toBe(0);
  });

  it('desfazer a reserva falhou: o 402 original sobe e a falha fica registrada', async () => {
    const limitError = Object.assign(new Error('sem cota'), { code: 'PLAN_LIMIT_REACHED', statusCode: 402 });
    const { logger, repository, service } = fiscalSetup({ issue: async () => ({}), quota: { consume: async () => { throw limitError; } } });
    vi.spyOn(repository, 'deleteSubmittingReservation').mockRejectedValueOnce(new Error('banco caiu'));
    await expect(service.issue(fiscalContext, fiscalRequest('NFED6D3', 'fiscal-d6d-key-00003'))).rejects.toBe(limitError);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'fiscal_reservation_rollback_failed' }), expect.any(String));
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('focus-secret');
  });

  it('devolver a cota falhou: o erro do provedor sobe e a falha fica registrada', async () => {
    const providerError = new FiscalFocusError('FISCAL_PROVIDER_REJECTED', 'recusada', 422);
    const { logger, service } = fiscalSetup({ issue: async () => { throw providerError; }, quota: { refund: async () => { throw new Error('cota fora'); } } });
    await expect(service.issue(fiscalContext, fiscalRequest('NFED6D4', 'fiscal-d6d-key-00004'))).rejects.toBe(providerError);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'fiscal_quota_refund_failed' }), expect.any(String));
  });
});

describe('achado 5 (BAIXO): sem cobrança ligada, a cota fiscal falha fechada', () => {
  it('sem o decorator billing, não monta a emissão sem contar (erro claro)', () => {
    const app = { hasDecorator: () => false } as unknown as FastifyInstance;
    expect(() => fiscalIssueQuota(app)).toThrow(/BILLING_REQUIRED_FOR_FISCAL_QUOTA/u);
  });

  it('com billing, a cota usa os limites do plano', async () => {
    const assertMonthlyAvailable = vi.fn(async () => undefined);
    const app = { hasDecorator: (name: string) => name === 'billing', billing: { limits: { assertMonthlyAvailable } } } as unknown as FastifyInstance;
    await fiscalIssueQuota(app).assertAvailable({ tenantId: 't', companyId: 'c' });
    expect(assertMonthlyAvailable).toHaveBeenCalledWith({ tenantId: 't', companyId: 'c', key: 'fiscalDocumentsPerMonth' });
    expect(PLAN_LIMITS.starter.fiscalDocumentsPerMonth).toBeGreaterThan(0);
  });

  it('F0-D6e: consume e refund do plugin ligam nos limites do plano com a chave fiscal', async () => {
    const consume = vi.fn(async () => ({ used: 1, limit: 50 }));
    const refund = vi.fn(async () => undefined);
    const app = { hasDecorator: (name: string) => name === 'billing', billing: { limits: { assertMonthlyAvailable: vi.fn(), consume, refund } } } as unknown as FastifyInstance;
    const quota = fiscalIssueQuota(app);
    await quota.consume({ tenantId: 't', companyId: 'c' });
    await quota.refund({ tenantId: 't', companyId: 'c' });
    expect(consume).toHaveBeenCalledWith({ tenantId: 't', companyId: 'c', key: 'fiscalDocumentsPerMonth' });
    expect(refund).toHaveBeenCalledWith({ tenantId: 't', companyId: 'c', key: 'fiscalDocumentsPerMonth' });
  });
});

describe('Qwen G: reconvite nunca rebaixa membro ativo', () => {
  it('reinviteMemberships com membro ativo não muda papel nem status', async () => {
    const config = ConfigService.fromEnv(validEnv());
    const membership = new MembershipService(new MembershipRepositoryFactory(config, new DatabaseService(config), {
      fallbackData: {
        tenantMemberships: [{ actorId: 'ativo-1', tenantId: 'tenant_1', role: 'operator', status: 'active' }],
        companyMemberships: [{ actorId: 'ativo-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'company_admin', status: 'active' }],
      },
    }));
    const context = createTenantContext({
      identity: { tenantId: 'tenant_1', companyId: 'company-1' },
      scope: 'company',
      source: 'system_operation',
      policy: { requireTenant: true, requireCompany: true, allowSystemOperation: true, allowedCompanyIds: ['company-1'] },
      systemOperation: true,
    });
    const result = await membership.reinviteMemberships(context, { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'ativo-1', role: 'operator' });
    expect(result.companyMembership).toMatchObject({ status: 'active', role: 'company_admin' });
    expect(result.tenantMembership).toMatchObject({ status: 'active' });
  });

  // F0-D6f (DeepSeek D6e): o caso positivo do reconvite (quem saiu volta a invited com o
  // papel pedido) fica só em d6e-quota-race-membership.test.ts (item 9); aqui era duplicado.
});
