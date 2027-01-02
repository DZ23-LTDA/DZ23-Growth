import { createHash, createHmac, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ensureBillingPlansAsMigrator } from './helpers/billing-plans-migrator.js';

import { AssetService, InMemoryAssetRepository } from '../api/src/assets/index.js';
import { Argon2PasswordVerifier, CredentialsService } from '../api/src/auth/index.js';
import { InMemoryCredentialRepository } from '../api/src/auth/credentials/in-memory-credential.repository.js';
import {
  BillingProvisioningService,
  InMemoryBillingProvisioningRepository,
  NullProvisioningEmailSender,
  PlanLimitService,
  StripeWebhookService,
  SubscriptionService,
  planStorageQuota,
} from '../api/src/billing/index.js';
import { DrizzleBillingPersistenceClient, DrizzleBillingRepository } from '../api/src/billing/repositories/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { StorageError, StorageService } from '../api/src/storage/index.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

import type { BillingSubscription, StripeSubscriptionSnapshot } from '../api/src/billing/index.js';
import type { ObjectStorageClient, PutObjectInput, SignedUrlInput, SignedUrlService, StoredObject } from '../api/src/storage/index.js';

/*
 * F0-D6f contra o Postgres real (papel dz23_app com RLS):
 *  2. deleted de assinatura ainda desconhecida durante o provisionamento/checkout: marcador
 *     sob a mesma trava; cancelamento local sob a trava do webhook.
 *  3. reconfirmação de cota só de recurso que continua pronto (exclusão concorrente).
 *  5. reserva atômica do evento: o mesmo evento em paralelo processa uma vez; 503 libera.
 *  Semântica da migração 20261128220000 (RLS do marcador, privilégios, coluna).
 * Cada corrida tem uma "prova de sensibilidade": o mesmo roteiro sem a correção falha.
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const scope = { tenantId: `d6f-tenant-${run}`, companyId: `d6f-company-${run}` };
// F0-D6g: a cota de armazenamento usa o adaptador real (PlanLimitService) numa empresa só dela,
// com assinatura ativa no plano business (o limite vem da licença).
const quotaScope = { tenantId: `d6f-quota-tenant-${run}`, companyId: `d6f-quota-company-${run}` };
const SECRET = 'whsec_d6f_integration';
const DAY = 24 * 60 * 60 * 1000;
const unix = (date: Date) => Math.floor(date.getTime() / 1000);
const acceptedAt = new Date().toISOString();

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
const sha256 = (body: Buffer) => createHash('sha256').update(body).digest('hex');

function trialingSnapshot(): StripeSubscriptionSnapshot {
  const now = Date.now();
  return { status: 'trialing', trialEndsAt: new Date(now + 14 * DAY).toISOString(), currentPeriodStart: new Date(now).toISOString(), currentPeriodEnd: new Date(now + 14 * DAY).toISOString() };
}

describeWithDatabase('cobrança F0-D6f no Postgres real', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let repository: DrizzleBillingRepository;
  let planId: string;
  const admin = new Client({ connectionString: migrationUrl });
  const touchedTenants = new Set<string>([scope.tenantId, quotaScope.tenantId]);
  // F0-B7: empresas provisionadas pelo webhook neste run (para a limpeza com escopo).
  const provisioningRepositories: InMemoryBillingProvisioningRepository[] = [];

  beforeAll(async () => {
    context = await buildTestApp({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '4',
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    });
    repository = new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(context.database));
    await admin.connect();
    for (const code of ['starter', 'business'] as const) {
      // F0-G (B3): o app só lê o catálogo; o plano é semeado pelo migrador.
      if (!(await repository.getPlanByCode(code))) await ensureBillingPlansAsMigrator(migrationUrl!, [code]);
    }
    planId = (await repository.getPlanByCode('business'))!.id;
    await repository.saveCustomer({ id: randomUUID(), ...scope, status: 'active', metadata: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    await repository.saveCustomer({ id: randomUUID(), ...quotaScope, status: 'active', metadata: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    await localSubscription(`sub_d6f_quota_${run}`, {}, quotaScope);
  });

  afterAll(async () => {
    try {
      const tenants = [...touchedTenants];
      await admin.query('DELETE FROM public.storage_quota_reservations WHERE tenant_id = ANY($1)', [tenants]);
      await admin.query("DELETE FROM public.webhook_events WHERE stripe_event_id LIKE '%' || $1 || '%'", [run]);
      await admin.query("DELETE FROM public.billing_subscription_tombstones WHERE stripe_subscription_id LIKE '%' || $1 || '%'", [run]);
      // F0-B7: billing_events e subscriptions só apagam com escopo (abaixo); o DELETE sem escopo era redundante.
      const provisionedScopes = provisioningRepositories.flatMap((item) => [...item.companies.values()]
        .flatMap((company) => (company.tenantId ? [{ tenantId: company.tenantId, companyId: company.id }] : [])));
      for (const owner of [scope, quotaScope, ...provisionedScopes]) {
        await scopedQuery(owner, 'DELETE FROM public.billing_events WHERE tenant_id = $1 AND company_id = $2');
        await scopedQuery(owner, 'DELETE FROM public.subscriptions WHERE tenant_id = $1 AND company_id = $2');
        await scopedQuery(owner, 'DELETE FROM public.billing_customers WHERE tenant_id = $1 AND company_id = $2');
      }
      // F0-B8: a trilha de webhook sem escopo resolvido vai com tenant 'unknown' (e sem empresa).
      // Apaga só a deste run, pelo id do evento Stripe (que leva o sufixo do run), e confere.
      const unknownTrail = [
        "DELETE FROM public.billing_events WHERE tenant_id = 'unknown' AND company_id IS NULL",
        "AND metadata ->> 'stripeEventId' LIKE '%' || $1 || '%'",
      ].join(' ');
      await admin.query(unknownTrail, [run]);
      const left = await admin.query<{ total: string }>(
        "SELECT count(*)::text AS total FROM public.billing_events WHERE tenant_id = 'unknown' AND metadata ->> 'stripeEventId' LIKE '%' || $1 || '%'",
        [run],
      );
      if (left.rows[0]?.total !== '0') throw new Error(`D6F_UNKNOWN_TRAIL_LEFT: ${left.rows[0]?.total}`);
    } finally {
      // F0-D6h: o app fecha mesmo se encerrar a conexão admin falhar (ou se o beforeAll não montou o app).
      try {
        await admin.end();
      } finally {
        await context?.close();
      }
    }
  });

  function signed(service: StripeWebhookService, event: Record<string, unknown>) {
    const payload = Buffer.from(JSON.stringify(event));
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', SECRET).update(`${timestamp}.${payload.toString('utf8')}`).digest('hex');
    return service.process({ rawBody: payload, signatureHeader: `t=${timestamp},v1=${signature}` });
  }

  function subscriptionEvent(id: string, type: string, stripeSubscriptionId: string, status: string, created: Date) {
    return {
      id, type, created: unix(created),
      data: { object: { id: stripeSubscriptionId, object: 'subscription', status, metadata: {}, items: { object: 'list', data: [{ current_period_start: unix(created), current_period_end: unix(new Date(created.getTime() + 30 * DAY)) }] } } },
    };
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

  // F0-B7: billing_customers (e subscriptions/billing_events para escrita) não têm política de
  // escrita para o migrador sem escopo (RLS forçada): um DELETE sem escopo não apaga nada. A
  // limpeza roda no escopo de cada dono (tenant + empresa), como na d6g.
  async function scopedQuery(owner: { tenantId: string; companyId: string }, statement: string) {
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [owner.tenantId, owner.companyId]);
      const result = await admin.query(statement, [owner.tenantId, owner.companyId]);
      await admin.query('COMMIT');
      return result.rows;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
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

  function webhooksWith(reader?: { retrieveSubscriptionSnapshot: (id: string) => Promise<StripeSubscriptionSnapshot> }) {
    const provisioningRepository = new InMemoryBillingProvisioningRepository();
    provisioningRepositories.push(provisioningRepository);
    const provisioning = new BillingProvisioningService({
      repository: provisioningRepository,
      billingRepository: repository,
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: 'https://app.dz23.com.br',
    });
    return new StripeWebhookService(repository, SECRET, provisioning, undefined, undefined, reader);
  }

  async function statusOf(stripeSubscriptionId: string) {
    const found = await repository.getSubscriptionByStripeId(stripeSubscriptionId);
    if (found) touchedTenants.add(found.tenantId);
    return found?.status;
  }

  async function localSubscription(stripeSubscriptionId: string, overrides: Partial<BillingSubscription> = {}, owner = scope) {
    const customer = (await repository.getCustomerByCompany(owner.tenantId, owner.companyId))!;
    const created = new Date(Date.now() - 5 * DAY).toISOString();
    return repository.saveSubscription({
      id: randomUUID(), ...owner, billingCustomerId: customer.id, planId, stripeSubscriptionId,
      status: 'active', interval: 'monthly', currentPeriodEnd: new Date(Date.now() + 20 * DAY).toISOString(),
      cancelAtPeriodEnd: false, createdAt: created, updatedAt: created, ...overrides,
    });
  }

  describe('item 2: deleted antes de o provisionamento/checkout gravar', () => {
    it('provisionamento leu trialing na Stripe; o deleted chega antes de gravar: nasce cancelada', async () => {
      const stripeId = `sub_d6f_prov_${run}`;
      const webhooks: StripeWebhookService = webhooksWith({
        retrieveSubscriptionSnapshot: async () => {
          await signed(webhooks, subscriptionEvent(`evt_d6f_prov_del_${run}`, 'customer.subscription.deleted', stripeId, 'canceled', new Date()));
          return trialingSnapshot();
        },
      });
      await signed(webhooks, publicCheckout(`cs_d6f_prov_${run}`, stripeId));
      expect(await statusOf(stripeId)).toBe('canceled');
    });

    it('prova de sensibilidade: sem o marcador, o mesmo roteiro nasce em teste', async () => {
      const stripeId = `sub_d6f_prov_nomark_${run}`;
      const spy = vi.spyOn(repository, 'getSubscriptionTombstone').mockResolvedValue(undefined);
      try {
        const webhooks: StripeWebhookService = webhooksWith({
          retrieveSubscriptionSnapshot: async () => {
            await signed(webhooks, subscriptionEvent(`evt_d6f_nomark_del_${run}`, 'customer.subscription.deleted', stripeId, 'canceled', new Date()));
            return trialingSnapshot();
          },
        });
        await signed(webhooks, publicCheckout(`cs_d6f_nomark_${run}`, stripeId));
        expect(await statusOf(stripeId)).toBe('trialing');
      } finally {
        spy.mockRestore();
      }
    });

    it('checkout autenticado: deleted antes, checkout depois → cancelada', async () => {
      const stripeId = `sub_d6f_auth_${run}`;
      const webhooks = webhooksWith({ retrieveSubscriptionSnapshot: async () => ({ ...trialingSnapshot(), status: 'active' }) });
      await signed(webhooks, subscriptionEvent(`evt_d6f_auth_del_${run}`, 'customer.subscription.deleted', stripeId, 'canceled', new Date()));
      await signed(webhooks, authenticatedCheckout(`cs_d6f_auth_${run}`, stripeId));
      expect(await statusOf(stripeId)).toBe('canceled');
    });

    it('deleted e checkout público ao mesmo tempo (várias rodadas, tempos variados): sempre cancelada', async () => {
      for (let round = 0; round < 6; round += 1) {
        const stripeId = `sub_d6f_mix_${run}_${round}`;
        const webhooks = webhooksWith({
          retrieveSubscriptionSnapshot: async () => {
            await new Promise((resolve) => setTimeout(resolve, round * 6));
            return trialingSnapshot();
          },
        });
        await Promise.all([
          signed(webhooks, publicCheckout(`cs_d6f_mix_${run}_${round}`, stripeId)),
          (async () => {
            await new Promise((resolve) => setTimeout(resolve, (5 - round) * 6));
            return signed(webhooks, subscriptionEvent(`evt_d6f_mix_del_${run}_${round}`, 'customer.subscription.deleted', stripeId, 'canceled', new Date()));
          })(),
        ]);
        expect(await statusOf(stripeId)).toBe('canceled');
      }
    }, 60_000);

    it('cancelamento local enquanto o webhook grava: espera a trava e termina cancelada', async () => {
      const outcome = await cancelDuringWebhook(`sub_d6f_cancel_${run}`, false);
      expect(outcome).toBe('canceled');
    });

    it('prova de sensibilidade: sem a trava no cancelamento, o webhook regrava o estado antigo', async () => {
      const outcome = await cancelDuringWebhook(`sub_d6f_cancel_nolock_${run}`, true);
      expect(outcome).toBe('past_due');
    });

    /**
     * F0-D6g (sem janela de tempo): o webhook para dentro da gravação (sob a trava) até o
     * cancelamento chegar à trava — com ela, o cancelamento já está na fila do portão da trava
     * (na mesma chamada, sem await) e só anda depois do webhook; sem ela, a barreira espera o
     * cancelamento terminar antes de o webhook gravar o estado antigo por cima.
     */
    async function cancelDuringWebhook(stripeId: string, withoutLock: boolean) {
      const saved = await localSubscription(stripeId);
      const original = repository.saveSubscription.bind(repository);
      const originalLock = repository.withSubscriptionLock.bind(repository);
      let entered!: () => void;
      const inSave = new Promise<void>((resolve) => { entered = resolve; });
      let cancelAtLock!: () => void;
      const cancelReachedLock = new Promise<void>((resolve) => { cancelAtLock = resolve; });
      let cancelDone!: () => void;
      const cancelFinished = new Promise<void>((resolve) => { cancelDone = resolve; });
      let cancelStarted = false;
      const saveSpy = vi.spyOn(repository, 'saveSubscription').mockImplementation(async (subscription) => {
        if (subscription.stripeSubscriptionId === stripeId && subscription.status === 'past_due') {
          entered();
          await (withoutLock ? cancelFinished : cancelReachedLock);
        }
        return original(subscription);
      });
      const lockSpy = vi.spyOn(repository, 'withSubscriptionLock').mockImplementation(async (key, fn) => {
        if (cancelStarted && key.stripeSubscriptionId === stripeId) {
          const result = withoutLock ? fn() : originalLock(key, fn);
          cancelAtLock();
          return result;
        }
        return withoutLock ? fn() : originalLock(key, fn);
      });
      try {
        const webhook = signed(new StripeWebhookService(repository, SECRET), subscriptionEvent(`evt_d6f_upd_${stripeId}`, 'customer.subscription.updated', stripeId, 'past_due', new Date()));
        await inSave;
        cancelStarted = true;
        await new SubscriptionService(repository, { cancelSubscription: async () => ({ ended: true }) }).cancelSubscription({ ...scope, subscriptionId: saved.id }).finally(cancelDone);
        await webhook;
        return statusOf(stripeId);
      } finally {
        saveSpy.mockRestore();
        lockSpy.mockRestore();
      }
    }
  });

  describe('item 5: reserva atômica do evento', () => {
    async function processedTrails(eventId: string) {
      const { rows } = await admin.query<{ total: string }>("SELECT count(*)::text AS total FROM public.billing_events WHERE event_type = 'webhook_processed' AND metadata ->> 'stripeEventId' = $1", [eventId]);
      return Number(rows[0]!.total);
    }

    it('o mesmo evento 4x em paralelo (várias rodadas): uma trilha webhook_processed por evento', async () => {
      const stripeId = `sub_d6f_claim_${run}`;
      await localSubscription(stripeId);
      const webhooks = new StripeWebhookService(repository, SECRET);
      for (let round = 0; round < 5; round += 1) {
        const eventId = `evt_d6f_claim_${run}_${round}`;
        const event = subscriptionEvent(eventId, 'customer.subscription.updated', stripeId, round % 2 ? 'active' : 'past_due', new Date(Date.now() + round * 1000));
        const results = await Promise.allSettled([1, 2, 3, 4].map(() => signed(webhooks, event)));
        expect(await processedTrails(eventId)).toBe(1);
        expect(results.filter((result) => result.status === 'fulfilled' && result.value.processed && !result.value.duplicate)).toHaveLength(1);
        for (const result of results) {
          if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'STRIPE_WEBHOOK_EVENT_IN_PROGRESS', statusCode: 409 });
        }
      }
    }, 60_000);

    it('prova de sensibilidade: sem a reserva (sempre reservado), o mesmo evento processa mais de uma vez', async () => {
      const stripeId = `sub_d6f_noclaim_${run}`;
      await localSubscription(stripeId);
      // F0-D6g: "sem a reserva" = sempre reservado e conclusão sem conferir o token.
      const spy = vi.spyOn(repository, 'claimWebhookEvent').mockImplementation(async () => ({ claimed: true, token: randomUUID() }));
      const completeSpy = vi.spyOn(repository, 'completeWebhookEvent').mockImplementation(async (input) => {
        await repository.recordWebhookEvent(input.record);
        return true;
      });
      try {
        const eventId = `evt_d6f_noclaim_${run}`;
        const event = subscriptionEvent(eventId, 'customer.subscription.updated', stripeId, 'past_due', new Date());
        await Promise.allSettled([1, 2, 3, 4].map(() => signed(new StripeWebhookService(repository, SECRET), event)));
        expect(await processedTrails(eventId)).toBeGreaterThan(1);
      } finally {
        spy.mockRestore();
        completeSpy.mockRestore();
      }
    });

    it('falha 503 libera a reserva (claimed_at nulo) e o reenvio processa', async () => {
      const stripeId = `sub_d6f_retry_${run}`;
      let fail = true;
      const webhooks = webhooksWith({
        retrieveSubscriptionSnapshot: async () => {
          if (fail) throw new Error('stripe fora');
          return { ...trialingSnapshot(), status: 'active' };
        },
      });
      const event = authenticatedCheckout(`cs_d6f_retry_${run}`, stripeId, `evt_d6f_retry_${run}`);
      // Só a sessão vigente da empresa abre assinatura: esta foi aberta depois das outras.
      const anterior = (await repository.getLatestCheckoutEvent(scope.tenantId, scope.companyId))?.metadata.checkoutSessionId;
      expect(await repository.recordCurrentCheckout({
        id: randomUUID(), ...scope, eventType: 'checkout_session_created', status: 'recorded', metadata: { checkoutSessionId: `cs_d6f_retry_${run}` }, createdAt: new Date().toISOString(),
      }, typeof anterior === 'string' ? anterior : undefined)).toBe(true);
      await expect(signed(webhooks, event)).rejects.toMatchObject({ statusCode: 503 });
      const { rows } = await admin.query('SELECT status, claimed_at FROM public.webhook_events WHERE stripe_event_id = $1', [`evt_d6f_retry_${run}`]);
      expect(rows).toEqual([{ status: 'received', claimed_at: null }]);
      fail = false;
      await expect(signed(webhooks, event)).resolves.toMatchObject({ processed: true, duplicate: false });
      expect(await statusOf(stripeId)).toBe('active');
    });

    it('reserva de processo que caiu vence pelo tempo e pode ser retomada', async () => {
      const eventId = `evt_d6f_stale_${run}`;
      const now = new Date();
      const claim = (at: Date) => repository.claimWebhookEvent({ stripeEventId: eventId, eventType: 'invoice.paid', payloadHash: 'h', now: at, staleAfterSeconds: 600 });
      expect(await claim(now)).toEqual({ claimed: true, token: expect.any(String) });
      expect(await claim(new Date(now.getTime() + 1_000))).toMatchObject({ claimed: false, existing: { status: 'received' } });
      expect(await claim(new Date(now.getTime() + 601_000))).toEqual({ claimed: true, token: expect.any(String) });
    });
  });

  describe('item 3: reconfirmação só de recurso que continua pronto', () => {
    const used = () => repository.storageUsage({ ...quotaScope, now: new Date() });

    /**
     * F0-D6g: o adaptador real (planStorageQuota + PlanLimitService) sobre o repositório no
     * Postgres. A prova de sensibilidade tira a guarda no repositório (onde ela roda, na trava).
     */
    async function completeWithConcurrentRemove(round: number, options: { ignoreGuard?: boolean } = {}) {
      const confirmSpy = options.ignoreGuard
        ? vi.spyOn(repository, 'confirmStorage').mockImplementation(async (input) => {
          const { onlyIf: _ignored, ...unguarded } = input;
          return DrizzleBillingRepository.prototype.confirmStorage.call(repository, unguarded);
        })
        : undefined;
      try {
        return await completeAndRemove(round);
      } finally {
        confirmSpy?.mockRestore();
      }
    }

    async function completeAndRemove(round: number) {
      const scope = quotaScope;
      const adapter = new MemoryStorage();
      const assets = new InMemoryAssetRepository();
      const service = new AssetService(assets, new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter));
      service.storageQuota = planStorageQuota(new PlanLimitService(repository));
      const logger = { error: vi.fn() };
      service.logger = logger;
      const before = await used();
      const { asset } = await service.requestUpload({ ...scope, purpose: 'logo', filename: 'marca.png', mimeType: 'image/png', sizeBytes: png.byteLength, sha256: sha256(png), actorId: 'dona', requestId: `r${round}` });
      adapter.objects.set(`${asset.objectKey}.pending-upload`, { key: `${asset.objectKey}.pending-upload`, body: png, contentType: 'image/png' });
      const markReady = assets.markReady.bind(assets);
      let removal: Promise<unknown> = Promise.resolve();
      assets.markReady = async (input) => {
        const ready = await markReady(input);
        // Exclusão concorrente: começa assim que o arquivo fica pronto, em paralelo com a reconfirmação.
        removal = (async () => {
          await new Promise((resolve) => setTimeout(resolve, round * 3));
          await service.remove({ ...scope, id: asset.id, actorId: 'outra', requestId: `rdel${round}` });
        })();
        if (round === 0) await removal; // rodada 0: a exclusão termina antes da reconfirmação
        return ready;
      };
      await service.complete({ ...scope, id: asset.id, actorId: 'dona', requestId: `rc${round}` });
      await removal;
      expect((await assets.findById(scope, asset.id))?.status).toBe('deleted');
      return { before, after: await used(), cleanupFailures: logger.error.mock.calls.map((call) => (call[0] as { event?: string; errorName?: string; errorCode?: string })) };
    }

    it('excluído enquanto conclui (várias rodadas): a cota volta ao que era, sem fantasma', async () => {
      for (let round = 0; round < 6; round += 1) {
        const { before, after, cleanupFailures } = await completeWithConcurrentRemove(round);
        expect(cleanupFailures).toEqual([]);
        expect(after).toBe(before);
      }
    }, 60_000);

    it('prova de sensibilidade: sem a guarda, a exclusão antes da reconfirmação deixa cota fantasma', async () => {
      const { before, after, cleanupFailures } = await completeWithConcurrentRemove(0, { ignoreGuard: true });
      expect(cleanupFailures).toEqual([]);
      expect(after).toBeGreaterThan(before);
      // Desfaz a cota fantasma desta prova (só deste run) para não afetar o resto.
      await admin.query("UPDATE public.storage_quota_reservations SET status = 'released', released_at = now() WHERE tenant_id = $1 AND status <> 'released'", [quotaScope.tenantId]);
    });
  });

  describe('migração 20261128220000 no banco', () => {
    it('webhook_events.claimed_at existe, timestamptz e opcional', async () => {
      const { rows } = await admin.query(`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'webhook_events' AND column_name = 'claimed_at'`);
      expect(rows).toEqual([{ data_type: 'timestamp with time zone', is_nullable: 'YES' }]);
    });

    // F0-D6g: a 20261128240000 dá UPDATE só por coluna (status), nunca na tabela inteira.
    it('marcador: RLS forçada; dz23_app sem UPDATE da tabela nem DELETE; PUBLIC sem nada', async () => {
      const { rows } = await admin.query(`
        SELECT rel.relrowsecurity AS rls, rel.relforcerowsecurity AS forced,
               pg_catalog.has_table_privilege('dz23_app', rel.oid, 'SELECT') AS app_select,
               pg_catalog.has_table_privilege('dz23_app', rel.oid, 'INSERT') AS app_insert,
               pg_catalog.has_table_privilege('dz23_app', rel.oid, 'UPDATE') AS app_update,
               pg_catalog.has_table_privilege('dz23_app', rel.oid, 'DELETE') AS app_delete,
               (rel.relacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(rel.relacl) acl WHERE acl.grantee = 0)) AS public_grant
        FROM pg_catalog.pg_class rel WHERE rel.oid = 'public.billing_subscription_tombstones'::regclass`);
      expect(rows).toEqual([{ rls: true, forced: true, app_select: true, app_insert: true, app_update: false, app_delete: false, public_grant: false }]);
    });

    it('dz23_app só vê o marcador com o id Stripe na transação', async () => {
      const stripeId = `sub_d6f_rls_${run}`;
      await repository.recordSubscriptionTombstone({ stripeSubscriptionId: stripeId, status: 'canceled', stripeEventId: `evt_d6f_rls_${run}`, createdAt: new Date().toISOString() });
      expect(await repository.getSubscriptionTombstone(stripeId)).toMatchObject({ status: 'canceled' });
      const visible = await context.database.withRlsContext({}, (transaction) => transaction.execute(sql`SELECT count(*)::int AS total FROM public.billing_subscription_tombstones`));
      expect(visible.rows).toEqual([{ total: 0 }]);
      await expect(context.database.withRlsContext({ keys: { 'dz23.stripe_subscription_id': 'outra' } }, (transaction) => transaction.execute(sql`
        INSERT INTO public.billing_subscription_tombstones (stripe_subscription_id, status, stripe_event_id) VALUES (${stripeId + '_x'}, 'canceled', 'evt')
      `))).rejects.toMatchObject({ cause: { code: '42501' } });
    });
  });
});
