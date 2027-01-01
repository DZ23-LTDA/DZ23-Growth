import { createHash, createHmac, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { AssetService, InMemoryAssetRepository } from '../api/src/assets/index.js';
import { Argon2PasswordVerifier, CredentialsService } from '../api/src/auth/index.js';
import { InMemoryCredentialRepository } from '../api/src/auth/credentials/in-memory-credential.repository.js';
import {
  BillingProvisioningService,
  InMemoryBillingProvisioningRepository,
  InMemoryBillingRepository,
  NullProvisioningEmailSender,
  PlanLimitService,
  StripeWebhookService,
  SubscriptionService,
  createBillingPlansFromEnv,
  planStorageQuota,
} from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DocumentService, InMemoryDocumentRepository } from '../api/src/documents/index.js';
import { MembershipRepositoryFactory, MembershipService } from '../api/src/membership/index.js';
import { PublicAuthError } from '../api/src/routes/auth/public-auth.errors.js';
import { StorageError, StorageService } from '../api/src/storage/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';
import { validEnv } from './helpers/env.js';

import type { BillingSubscription, StripeSubscriptionSnapshot, SubscriptionStatus } from '../api/src/billing/index.js';
import type { ObjectStorageClient, PutObjectInput, SignedUrlInput, SignedUrlService, StoredObject } from '../api/src/storage/index.js';

/**
 * F0-D6f (auditorias Codex e Qwen da D6e):
 *  1. ALTO (DEC-53 ampliada): nenhuma reativação local, qualquer status: 409 e nada muda.
 *  2. MÉDIO: provisionamento e cancelamento local gravam sob a trava da assinatura; o
 *     deleted que chega antes do provisionamento gravar deixa um marcador (tombstone) que
 *     o provisionamento respeita.
 *  3. MÉDIO: a reconfirmação da cota só reocupa se o recurso continua pronto (checado na trava).
 *  4. MÉDIO: o checkout autenticado lê a Stripe antes de pegar a trava.
 *  5. MÉDIO: o mesmo evento em paralelo é processado uma vez só (reserva atômica);
 *     falha 503 libera a reserva e o reenvio processa.
 *  6. BAIXOS: assinatura que some dentro da trava fica registrada; aceite de convite
 *     distingue convite inválido de acesso revogado.
 */

const SECRET = 'whsec_test';
const DAY = 24 * 60 * 60 * 1000;
const unix = (date: Date) => Math.floor(date.getTime() / 1000);
const scope = { tenantId: 'tenant_d6f', companyId: 'company_d6f' };
const acceptedAt = new Date().toISOString();

function signed(service: StripeWebhookService, event: Record<string, unknown>) {
  const payload = Buffer.from(JSON.stringify(event));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', SECRET).update(`${timestamp}.${payload.toString('utf8')}`).digest('hex');
  return service.process({ rawBody: payload, signatureHeader: `t=${timestamp},v1=${signature}` });
}

function plans() {
  return createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
}

type Reader = { retrieveSubscriptionSnapshot: (id: string) => Promise<StripeSubscriptionSnapshot> };

function trialingSnapshot(): StripeSubscriptionSnapshot {
  const now = Date.now();
  return {
    status: 'trialing',
    trialEndsAt: new Date(now + 14 * DAY).toISOString(),
    currentPeriodStart: new Date(now).toISOString(),
    currentPeriodEnd: new Date(now + 14 * DAY).toISOString(),
  };
}

function setup(reader?: Reader) {
  const billingRepository = new InMemoryBillingRepository({ plans: plans() });
  const provisioning = new BillingProvisioningService({
    repository: new InMemoryBillingProvisioningRepository(),
    billingRepository,
    credentials: new CredentialsService(new InMemoryCredentialRepository()),
    passwordVerifier: new Argon2PasswordVerifier(),
    emailSender: new NullProvisioningEmailSender(),
    appPublicUrl: 'https://app.dz23.com.br',
  });
  const webhooks = new StripeWebhookService(billingRepository, SECRET, provisioning, undefined, undefined, reader);
  return { billingRepository, provisioning, webhooks };
}

function events(repository: InMemoryBillingRepository) {
  return [...(repository as unknown as { events: Map<string, { eventType: string; status: string; reasonCode?: string; tenantId: string; metadata: Record<string, unknown> }> }).events.values()];
}

function publicCheckout(sessionId: string, subscriptionId: string) {
  return {
    id: `evt_checkout_${sessionId}`,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId, object: 'checkout.session', customer: `cus_${sessionId}`, subscription: subscriptionId,
        status: 'complete', payment_status: 'no_payment_required',
        metadata: {
          checkoutType: 'tenant_provisioning', ownerEmail: `${sessionId}@example.com`, ownerName: 'Dona Teste',
          companyName: `Empresa ${sessionId}`, tenantSlug: `empresa-${sessionId}`, companySlug: `empresa-${sessionId}`,
          planCode: 'starter', interval: 'monthly',
          termsAcceptedAt: acceptedAt, termsVersion: LEGAL_DOCUMENT_VERSIONS.terms,
          privacyAcceptedAt: acceptedAt, privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
        },
      },
    },
  };
}

function authenticatedCheckout(sessionId: string, subscriptionId: string, eventId = `evt_auth_${sessionId}`) {
  return {
    id: eventId,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId, object: 'checkout.session', customer: `cus_${sessionId}`, subscription: subscriptionId,
        status: 'complete', payment_status: 'paid',
        metadata: { ...scope, planCode: 'business', interval: 'monthly' },
      },
    },
  };
}

function subscriptionEvent(id: string, type: string, subscriptionId: string, status: string, created: Date) {
  return {
    id, type, created: unix(created),
    data: { object: { id: subscriptionId, object: 'subscription', status, metadata: {}, items: { object: 'list', data: [{ current_period_start: unix(created), current_period_end: unix(new Date(created.getTime() + 30 * DAY)) }] } } },
  };
}

async function seeded(status: SubscriptionStatus, repository = new InMemoryBillingRepository({ plans: plans() })) {
  const plan = (await repository.getPlanByCode('business'))!;
  const created = new Date(Date.now() - 10 * DAY).toISOString();
  await repository.saveCustomer({ id: 'bc_d6f', ...scope, status: 'active', metadata: {}, createdAt: created, updatedAt: created });
  await repository.saveSubscription({
    id: 'sub_local_d6f', ...scope, billingCustomerId: 'bc_d6f', planId: plan.id, stripeSubscriptionId: 'sub_d6f',
    status, interval: 'monthly', currentPeriodEnd: new Date(Date.now() + 20 * DAY).toISOString(),
    cancelAtPeriodEnd: false, createdAt: created, updatedAt: created,
  });
  return repository;
}

/** Marca quando o código está dentro de withSubscriptionLock (para conferir o que roda sob a trava). */
function trackLock(repository: InMemoryBillingRepository) {
  const state = { depth: 0, keys: [] as string[] };
  const original = repository.withSubscriptionLock.bind(repository);
  vi.spyOn(repository, 'withSubscriptionLock').mockImplementation(async (key, fn) => original(key, async () => {
    state.depth += 1;
    state.keys.push(key.stripeSubscriptionId);
    try {
      return await fn();
    } finally {
      state.depth -= 1;
    }
  }));
  return state;
}

describe('item 1 (ALTO, DEC-53 ampliada): nenhuma reativação local', () => {
  const statuses: SubscriptionStatus[] = ['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused', 'canceled', 'incomplete_expired'];
  it.each(statuses)('%s → 409 BILLING_SUBSCRIPTION_REACTIVATION_REQUIRES_CHECKOUT, nada muda no banco', async (status) => {
    const repository = await seeded(status);
    const before = await repository.getSubscriptionByStripeId('sub_d6f');
    await expect(new SubscriptionService(repository).reactivateSubscription({ ...scope, subscriptionId: 'sub_local_d6f' }))
      .rejects.toMatchObject({ code: 'BILLING_SUBSCRIPTION_REACTIVATION_REQUIRES_CHECKOUT', statusCode: 409 });
    expect(await repository.getSubscriptionByStripeId('sub_d6f')).toEqual(before);
    expect(events(repository).some((event) => event.eventType === 'subscription_reactivated')).toBe(false);
  });

  it('assinatura inexistente ou de outra empresa: 404', async () => {
    const repository = await seeded('past_due');
    await expect(new SubscriptionService(repository).reactivateSubscription({ tenantId: scope.tenantId, companyId: 'outra', subscriptionId: 'sub_local_d6f' }))
      .rejects.toMatchObject({ code: 'BILLING_SUBSCRIPTION_NOT_FOUND', statusCode: 404 });
  });
});

describe('item 2 (MÉDIO): provisionamento e cancelamento sob a trava; deleted antes do provisionamento', () => {
  it('deleted de assinatura ainda desconhecida e depois o checkout público: nasce cancelada (não em teste)', async () => {
    const { billingRepository, webhooks } = setup({ retrieveSubscriptionSnapshot: async () => trialingSnapshot() });
    const deleted = await signed(webhooks, subscriptionEvent('evt_del_early', 'customer.subscription.deleted', 'sub_early', 'canceled', new Date()));
    expect(deleted).toMatchObject({ processed: true });
    await signed(webhooks, publicCheckout('cs_early', 'sub_early'));
    expect(await billingRepository.getSubscriptionByStripeId('sub_early')).toMatchObject({ status: 'canceled' });
  });

  it('a leitura da Stripe acontece antes do deleted, a gravação depois: o marcador vence o snapshot antigo', async () => {
    const reader: Reader = {
      retrieveSubscriptionSnapshot: async () => {
        // A Stripe respondeu 'trialing'; antes de o provisionamento gravar, chega o deleted.
        await signed(built.webhooks, subscriptionEvent('evt_del_mid', 'customer.subscription.deleted', 'sub_mid', 'canceled', new Date()));
        return trialingSnapshot();
      },
    };
    const built = setup(reader);
    await signed(built.webhooks, publicCheckout('cs_mid', 'sub_mid'));
    expect(await built.billingRepository.getSubscriptionByStripeId('sub_mid')).toMatchObject({ status: 'canceled' });
  });

  it('checkout autenticado também respeita o marcador do deleted', async () => {
    const { billingRepository, webhooks } = setup({ retrieveSubscriptionSnapshot: async () => ({ ...trialingSnapshot(), status: 'active' }) });
    await seededCustomerOnly(billingRepository);
    await signed(webhooks, subscriptionEvent('evt_del_auth', 'customer.subscription.deleted', 'sub_auth_early', 'canceled', new Date()));
    await signed(webhooks, authenticatedCheckout('cs_auth_early', 'sub_auth_early'));
    expect(await billingRepository.getSubscriptionByStripeId('sub_auth_early')).toMatchObject({ status: 'canceled' });
  });

  it.each([true, false])('a assinatura nasce com o término que a Stripe informou (%s), no checkout público e no autenticado', async (cancelAtPeriodEnd) => {
    const { billingRepository, webhooks } = setup({ retrieveSubscriptionSnapshot: async () => ({ ...trialingSnapshot(), cancelAtPeriodEnd }) });
    await seededCustomerOnly(billingRepository);
    await signed(webhooks, publicCheckout('cs_fim', 'sub_fim'));
    await signed(webhooks, authenticatedCheckout('cs_auth_fim', 'sub_auth_fim'));
    for (const id of ['sub_fim', 'sub_auth_fim']) expect(await billingRepository.getSubscriptionByStripeId(id)).toMatchObject({ status: 'trialing', cancelAtPeriodEnd });
  });

  it('o provisionamento grava a assinatura dentro da trava do id Stripe', async () => {
    const { billingRepository, webhooks } = setup({ retrieveSubscriptionSnapshot: async () => trialingSnapshot() });
    const lock = trackLock(billingRepository);
    const save = billingRepository.saveSubscription.bind(billingRepository);
    const savedInLock: boolean[] = [];
    vi.spyOn(billingRepository, 'saveSubscription').mockImplementation(async (subscription) => {
      savedInLock.push(lock.depth > 0);
      return save(subscription);
    });
    await signed(webhooks, publicCheckout('cs_lock', 'sub_lock'));
    expect(lock.keys).toContain('sub_lock');
    expect(savedInLock).toEqual([true]);
  });

  it('cancelamento local grava dentro da trava da assinatura Stripe', async () => {
    const repository = await seeded('active');
    const lock = trackLock(repository);
    const update = repository.updateSubscriptionStatus.bind(repository);
    const updatedInLock: boolean[] = [];
    vi.spyOn(repository, 'updateSubscriptionStatus').mockImplementation(async (input) => {
      updatedInLock.push(lock.depth > 0);
      return update(input);
    });
    await expect(new SubscriptionService(repository, { cancelSubscription: async () => ({ ended: true }) }).cancelSubscription({ ...scope, subscriptionId: 'sub_local_d6f' }))
      .resolves.toEqual({ canceled: true, subscriptionId: 'sub_local_d6f', cancelAtPeriodEnd: false, message: expect.stringMatching(/assinatura/u) });
    expect(lock.keys).toEqual(['sub_d6f']);
    expect(updatedInLock).toEqual([true]);
    expect(await repository.getSubscriptionByStripeId('sub_d6f')).toMatchObject({ status: 'canceled' });
  });

  it('cancelamento local de assinatura de outra empresa: 404, sem trava', async () => {
    const repository = await seeded('active');
    const lock = trackLock(repository);
    await expect(new SubscriptionService(repository).cancelSubscription({ tenantId: scope.tenantId, companyId: 'outra', subscriptionId: 'sub_local_d6f' }))
      .rejects.toMatchObject({ code: 'BILLING_SUBSCRIPTION_NOT_FOUND', statusCode: 404 });
    expect(lock.keys).toEqual([]);
  });
});

async function seededCustomerOnly(repository: InMemoryBillingRepository) {
  const created = new Date().toISOString();
  await repository.saveCustomer({ id: 'bc_d6f_auth', ...scope, status: 'active', metadata: {}, createdAt: created, updatedAt: created });
}

describe('item 4 (MÉDIO): checkout autenticado lê a Stripe fora da trava', () => {
  it('a leitura da assinatura acontece sem a trava; a gravação, com ela', async () => {
    const lockedReads: boolean[] = [];
    const { billingRepository, webhooks } = setup({
      retrieveSubscriptionSnapshot: async () => {
        lockedReads.push(lock.depth > 0);
        return { ...trialingSnapshot(), status: 'active' };
      },
    });
    const lock = trackLock(billingRepository);
    await seededCustomerOnly(billingRepository);
    await signed(webhooks, authenticatedCheckout('cs_read', 'sub_read'));
    expect(lockedReads).toEqual([false]);
    expect(lock.keys).toContain('sub_read');
    expect(await billingRepository.getSubscriptionByStripeId('sub_read')).toMatchObject({ status: 'active' });
  });
});

describe('item 5 (MÉDIO): reserva atômica do evento', () => {
  it('o mesmo evento em paralelo: processa uma vez, uma trilha webhook_processed', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    let reading!: () => void;
    const inRead = new Promise<void>((resolve) => { reading = resolve; });
    const { billingRepository, webhooks } = setup({
      retrieveSubscriptionSnapshot: async () => {
        reads += 1;
        reading();
        await gate;
        return { ...trialingSnapshot(), status: 'active' };
      },
    });
    await seededCustomerOnly(billingRepository);
    const event = authenticatedCheckout('cs_twice', 'sub_twice', 'evt_twice');
    const calls = [signed(webhooks, event), signed(webhooks, event)];
    const settled = Promise.allSettled(calls);
    // F0-D6g (barreira explícita, sem setImmediate): uma entrega está na leitura da Stripe
    // segurando a reserva e a outra já respondeu (409) antes de a leitura terminar.
    await inRead;
    // F0-D6h: a primeira a terminar é a rejeitada, e a rejeição é o 409 de evento em processamento.
    const first = await Promise.race(calls.map((call) => call.then(
      (value) => ({ settled: 'fulfilled' as const, value }),
      (reason: unknown) => ({ settled: 'rejected' as const, reason }),
    )));
    expect(first).toMatchObject({ settled: 'rejected', reason: { code: 'STRIPE_WEBHOOK_EVENT_IN_PROGRESS', statusCode: 409 } });
    release();
    const results = await settled;
    const processedTrails = events(billingRepository).filter((item) => item.eventType === 'webhook_processed' && item.metadata.stripeEventId === 'evt_twice');
    expect(processedTrails).toHaveLength(1);
    expect(reads).toBe(1);
    expect(results.filter((result) => result.status === 'fulfilled' && result.value.processed && !result.value.duplicate)).toHaveLength(1);
    const other = results.find((result) => result.status === 'rejected');
    expect(other).toMatchObject({ reason: { code: 'STRIPE_WEBHOOK_EVENT_IN_PROGRESS', statusCode: 409 } });
    // Reenvio depois de concluído: duplicata, sem nova trilha de processado.
    await expect(signed(webhooks, event)).resolves.toMatchObject({ duplicate: true });
    expect(events(billingRepository).filter((item) => item.eventType === 'webhook_processed' && item.metadata.stripeEventId === 'evt_twice')).toHaveLength(1);
  });

  it('falha 503 (Stripe fora) libera a reserva: o reenvio processa', async () => {
    let fail = true;
    const { billingRepository, webhooks } = setup({
      retrieveSubscriptionSnapshot: async () => {
        if (fail) throw new Error('stripe fora');
        return { ...trialingSnapshot(), status: 'active' };
      },
    });
    await seededCustomerOnly(billingRepository);
    const event = authenticatedCheckout('cs_retry', 'sub_retry', 'evt_retry');
    await expect(signed(webhooks, event)).rejects.toMatchObject({ code: 'STRIPE_SUBSCRIPTION_SNAPSHOT_UNAVAILABLE', statusCode: 503 });
    fail = false;
    await expect(signed(webhooks, event)).resolves.toMatchObject({ processed: true, duplicate: false });
    expect(await billingRepository.getSubscriptionByStripeId('sub_retry')).toMatchObject({ status: 'active' });
  });

  it('reserva abandonada (processo caiu) vence e pode ser retomada', async () => {
    const repository = new InMemoryBillingRepository({ plans: plans() });
    const now = new Date();
    expect(await repository.claimWebhookEvent({ stripeEventId: 'evt_stale', eventType: 'invoice.paid', payloadHash: 'h', now, staleAfterSeconds: 600 })).toMatchObject({ claimed: true });
    expect(await repository.claimWebhookEvent({ stripeEventId: 'evt_stale', eventType: 'invoice.paid', payloadHash: 'h', now, staleAfterSeconds: 600 })).toMatchObject({ claimed: false });
    const later = new Date(now.getTime() + 601_000);
    expect(await repository.claimWebhookEvent({ stripeEventId: 'evt_stale', eventType: 'invoice.paid', payloadHash: 'h', now: later, staleAfterSeconds: 600 })).toMatchObject({ claimed: true });
  });
});

describe('item 6 (BAIXO): assinatura que some dentro da trava fica registrada', () => {
  it('registra webhook_out_of_order_ignored com STRIPE_SUBSCRIPTION_VANISHED_UNDER_LOCK', async () => {
    const repository = await seeded('active');
    const original = repository.getSubscriptionByStripeId.bind(repository);
    let calls = 0;
    vi.spyOn(repository, 'getSubscriptionByStripeId').mockImplementation(async (id) => {
      calls += 1;
      return calls === 1 ? original(id) : undefined;
    });
    await signed(new StripeWebhookService(repository, SECRET), subscriptionEvent('evt_vanish', 'customer.subscription.updated', 'sub_d6f', 'past_due', new Date()));
    const recorded = events(repository).find((event) => event.reasonCode === 'STRIPE_SUBSCRIPTION_VANISHED_UNDER_LOCK');
    expect(recorded).toMatchObject({ eventType: 'webhook_out_of_order_ignored', tenantId: scope.tenantId, status: 'recorded' });
    expect(recorded?.metadata).toEqual({ stripeEventId: 'evt_vanish', eventType: 'customer.subscription.updated', stripeSubscriptionId: 'sub_d6f' });
  });
});

// ---- item 3: cota de armazenamento ----

class MemoryStorage implements ObjectStorageClient, SignedUrlService {
  readonly objects = new Map<string, StoredObject>();
  async connect() {} async disconnect() {} async bucketExists() { return true; }
  async putObject(input: PutObjectInput) { this.objects.set(input.key, { key: input.key, body: Buffer.from(input.body), ...(input.contentType ? { contentType: input.contentType } : {}) }); }
  async getObject(_bucket: string, key: string) { const value = this.objects.get(key); if (!value) throw new StorageError('OBJECT_NOT_FOUND', 'missing'); return value; }
  async deleteObject(_bucket: string, key: string) { this.objects.delete(key); }
  async listObjects() { return [...this.objects.keys()]; }
  async createSignedUploadUrl(input: SignedUrlInput) { return `https://storage.example/upload/${encodeURIComponent(input.key)}`; }
  async createSignedDownloadUrl(input: SignedUrlInput) { return `https://storage.example/download/${encodeURIComponent(input.key)}`; }
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const pdf = Buffer.from('%PDF-1.7\ndocument bytes\n%%EOF');
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');

function limits() {
  const catalog = plans();
  const planId = catalog.find((item) => item.code === 'starter')!.id;
  const now = new Date();
  const subscription: BillingSubscription = {
    id: randomUUID(), ...scope, billingCustomerId: randomUUID(), planId, status: 'active', interval: 'monthly',
    currentPeriodEnd: new Date(now.getTime() + 30 * DAY).toISOString(), cancelAtPeriodEnd: false,
    createdAt: now.toISOString(), updatedAt: now.toISOString(),
  };
  return new PlanLimitService(new InMemoryBillingRepository({ plans: catalog, subscriptions: [subscription] }));
}

describe('item 3 (MÉDIO): reconfirmação só de recurso que continua pronto', () => {
  it('asset: excluído entre o markReady e a reconfirmação não volta para a conta (sem cota fantasma)', async () => {
    const adapter = new MemoryStorage();
    const quota = limits();
    const assets = new InMemoryAssetRepository();
    const service = new AssetService(assets, new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter));
    service.storageQuota = planStorageQuota(quota);
    const { asset } = await service.requestUpload({ ...scope, purpose: 'logo', filename: 'marca.png', mimeType: 'image/png', sizeBytes: png.byteLength, sha256: sha(png), actorId: 'dona', requestId: 'r1' });
    adapter.objects.set(`${asset.objectKey}.pending-upload`, { key: `${asset.objectKey}.pending-upload`, body: png, contentType: 'image/png' });
    const markReady = assets.markReady.bind(assets);
    assets.markReady = async (input) => {
      const ready = await markReady(input);
      // Exclusão concorrente logo depois de ficar pronto, antes da reconfirmação.
      await service.remove({ ...scope, id: asset.id, actorId: 'outra', requestId: 'rdel' });
      return ready;
    };
    await service.complete({ ...scope, id: asset.id, actorId: 'dona', requestId: 'r2' });
    expect((await assets.findById(scope, asset.id))?.status).toBe('deleted');
    expect(await quota.storageUsageKib({ ...scope, now: new Date() })).toBe(0);
  });

  it('documento: excluído entre a gravação e a reconfirmação não volta para a conta', async () => {
    const adapter = new MemoryStorage();
    const quota = limits();
    const documents = new InMemoryDocumentRepository();
    const service = new DocumentService(documents, new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter), 'placeholder-jwt-secret-at-least-32-chars');
    service.storageQuota = planStorageQuota(quota);
    const { uploadSession } = await service.requestUpload({ ...scope, idempotencyKey: `document-upload-d6f-${randomUUID()}`, filename: 'contrato.pdf', mimeType: 'application/pdf', sizeBytes: pdf.byteLength, sha256: sha(pdf), actorId: 'dona', requestId: 'r1' });
    const session = (await documents.findUpload(scope, uploadSession.id))!;
    adapter.objects.set(`${session.objectKey}.pending-upload`, { key: `${session.objectKey}.pending-upload`, body: pdf, contentType: 'application/pdf' });
    const completeUpload = documents.completeUpload.bind(documents);
    documents.completeUpload = async (input) => {
      const created = await completeUpload(input);
      if (created) await service.deleteDocument({ ...scope, documentId: created.id, actorId: 'outra', requestId: 'rdel' });
      return created;
    };
    await service.completeUpload({ ...scope, uploadSessionId: uploadSession.id, actorId: 'dona', requestId: 'r2' });
    expect(await quota.storageUsageKib({ ...scope, now: new Date() })).toBe(0);
  });

  it('asset: devolução concorrente (A falhou) com o recurso ainda pronto: a reconfirmação reocupa', async () => {
    const adapter = new MemoryStorage();
    const quota = limits();
    const assets = new InMemoryAssetRepository();
    const service = new AssetService(assets, new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter));
    service.storageQuota = planStorageQuota(quota);
    const { asset } = await service.requestUpload({ ...scope, purpose: 'logo', filename: 'marca.png', mimeType: 'image/png', sizeBytes: png.byteLength, sha256: sha(png), actorId: 'dona', requestId: 'r1' });
    adapter.objects.set(`${asset.objectKey}.pending-upload`, { key: `${asset.objectKey}.pending-upload`, body: png, contentType: 'image/png' });
    const markReady = assets.markReady.bind(assets);
    assets.markReady = async (input) => {
      const ready = await markReady(input);
      // Devolução sem guarda (a de A, que caiu antes de ver o pronto).
      await quota.releaseStorage({ ...scope, resourceKey: `asset:${asset.id}` });
      return ready;
    };
    await service.complete({ ...scope, id: asset.id, actorId: 'dona', requestId: 'r2' });
    expect(await quota.storageUsageKib({ ...scope, now: new Date() })).toBe(Math.ceil(png.byteLength / 1024));
  });

  it('falha da reconfirmação vira evento reconciliável em billing_events (só ids e código)', async () => {
    const adapter = new MemoryStorage();
    const catalog = plans();
    const now = new Date();
    const billing = new InMemoryBillingRepository({
      plans: catalog,
      subscriptions: [{
        id: randomUUID(), ...scope, billingCustomerId: randomUUID(), planId: catalog.find((item) => item.code === 'starter')!.id,
        status: 'active', interval: 'monthly', currentPeriodEnd: new Date(now.getTime() + 30 * DAY).toISOString(),
        cancelAtPeriodEnd: false, createdAt: now.toISOString(), updatedAt: now.toISOString(),
      }],
    });
    const quota = planStorageQuota(new PlanLimitService(billing));
    const assets = new InMemoryAssetRepository();
    const service = new AssetService(assets, new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter));
    service.storageQuota = { ...quota, confirm: async (input) => { if (input.force) throw Object.assign(new Error('banco fora'), { code: 'BILLING_UNAVAILABLE' }); await quota.confirm(input); } };
    service.logger = { error: vi.fn() };
    const { asset } = await service.requestUpload({ ...scope, purpose: 'logo', filename: 'marca.png', mimeType: 'image/png', sizeBytes: png.byteLength, sha256: sha(png), actorId: 'dona', requestId: 'r1' });
    adapter.objects.set(`${asset.objectKey}.pending-upload`, { key: `${asset.objectKey}.pending-upload`, body: png, contentType: 'image/png' });
    await expect(service.complete({ ...scope, id: asset.id, actorId: 'dona', requestId: 'r2' })).resolves.toMatchObject({ status: 'ready' });
    const recorded = events(billing).find((event) => event.eventType === 'storage_quota_reconcile_needed');
    expect(recorded).toMatchObject({ tenantId: scope.tenantId, status: 'failed', reasonCode: 'STORAGE_QUOTA_RECONFIRM_FAILED' });
    expect(recorded?.metadata).toEqual({ resourceKey: `asset:${asset.id}` });
  });

  it('force sem guarda é recusado (a guarda é obrigatória)', async () => {
    const quota = limits();
    await expect(quota.confirmStorage({ ...scope, resourceKey: 'asset:x', bytes: 10, force: true } as never)).rejects.toThrow(/STORAGE_FORCE_REQUIRES_GUARD/u);
  });
});

// ---- item 6: aceite de convite ----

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

describe('item 6 (BAIXO): aceite de convite distingue convite inválido de acesso revogado', () => {
  it('empresa revogada: reason company_membership_inactive', async () => {
    const { context, service } = membershipFor({
      fallbackData: {
        tenantMemberships: [{ actorId: 'conv-1', tenantId: 'tenant_1', role: 'operator', status: 'invited' }],
        companyMemberships: [{ actorId: 'conv-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'operator', status: 'revoked' }],
      },
    });
    const result = await service.activateInvitedMemberships(context, { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'conv-1' });
    expect(result).toMatchObject({ companyMembership: undefined, tenantMembership: undefined, reason: 'company_membership_inactive' });
  });

  it('sem associação na empresa: reason company_membership_not_found', async () => {
    const { context, service } = membershipFor({ fallbackData: { tenantMemberships: [], companyMemberships: [] } });
    const result = await service.activateInvitedMemberships(context, { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'ninguem' });
    expect(result).toMatchObject({ reason: 'company_membership_not_found' });
  });

  it('aceite normal não traz reason', async () => {
    const { context, service } = membershipFor({
      fallbackData: {
        tenantMemberships: [{ actorId: 'conv-2', tenantId: 'tenant_1', role: 'operator', status: 'invited' }],
        companyMemberships: [{ actorId: 'conv-2', tenantId: 'tenant_1', companyId: 'company-1', role: 'operator', status: 'invited' }],
      },
    });
    const result = await service.activateInvitedMemberships(context, { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'conv-2' });
    expect(result.reason).toBeUndefined();
    expect(result.companyMembership).toMatchObject({ status: 'active' });
  });

  it('códigos públicos: acesso revogado é 403 (não 503 para tentar de novo); convite inválido segue 404', () => {
    expect(new PublicAuthError('TEAM_INVITATION_COMPANY_ACCESS_REVOKED', 'x').statusCode).toBe(403);
    expect(new PublicAuthError('TEAM_INVITATION_INVALID', 'x').statusCode).toBe(404);
  });
});
