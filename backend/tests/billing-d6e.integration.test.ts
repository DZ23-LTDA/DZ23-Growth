import { createHash, createHmac, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ensureBillingPlansAsMigrator } from './helpers/billing-plans-migrator.js';

import {
  DrizzleBillingPersistenceClient,
  DrizzleBillingRepository,
} from '../api/src/billing/repositories/index.js';
import { StripeWebhookService, databaseSnapshotFailureSource, findStaleSnapshotFailures } from '../api/src/billing/index.js';
import { AssetService, InMemoryAssetRepository } from '../api/src/assets/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DocumentService, InMemoryDocumentRepository } from '../api/src/documents/index.js';
import { StorageError, StorageService } from '../api/src/storage/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

import type { BillingSubscription } from '../api/src/billing/index.js';
import type { ObjectStorageClient, PutObjectInput, SignedUrlInput, SignedUrlService, StorageQuotaPort, StoredObject } from '../api/src/storage/index.js';

class MemoryStorage implements ObjectStorageClient, SignedUrlService {
  readonly objects = new Map<string, StoredObject>();
  async connect() {} async disconnect() {} async bucketExists() { return true; }
  async putObject(input: PutObjectInput) { this.objects.set(input.key, { key: input.key, body: Buffer.from(input.body), ...(input.contentType ? { contentType: input.contentType } : {}) }); }
  async getObject(_bucket: string, key: string) { const value = this.objects.get(key); if (!value) throw new StorageError('OBJECT_NOT_FOUND', 'missing'); return value; }
  async deleteObject() {}
  async listObjects() { return [...this.objects.keys()]; }
  async createSignedUploadUrl(input: SignedUrlInput) { return `https://storage.example/upload/${encodeURIComponent(input.key)}`; }
  async createSignedDownloadUrl(input: SignedUrlInput) { return `https://storage.example/download/${encodeURIComponent(input.key)}`; }
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const pdf = Buffer.from('%PDF-1.7\ndocument bytes\n%%EOF');
const sha256 = (body: Buffer) => createHash('sha256').update(body).digest('hex');

/*
 * F0-D6e contra o Postgres real (papel dz23_app com RLS; dz23_scheduler para a reconciliação):
 *  1. trava por assinatura Stripe: deleted + updated antigo ao mesmo tempo não reabrem;
 *     a gravação nunca zera nem volta last_stripe_event_at (GREATEST).
 *  4. reconciliação: falha de leitura antiga sem assinatura local aparece; só o scheduler executa.
 *  6. devolução de armazenamento com guarda dentro da trava.
 * 10. semântica das migrações (coluna, privilégios, função definer), não só o texto.
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const schedulerUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const scope = { tenantId: `d6e-tenant-${run}`, companyId: `d6e-company-${run}` };
const SECRET = 'whsec_d6e_integration';
const DAY = 24 * 60 * 60 * 1000;
const unix = (date: Date) => Math.floor(date.getTime() / 1000);

describeWithDatabase('cobrança F0-D6e no Postgres real', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let repository: DrizzleBillingRepository;
  let planId: string;
  const admin = new Client({ connectionString: migrationUrl });

  beforeAll(async () => {
    context = await buildTestApp({
      DATABASE_URL: appUrl,
      DATABASE_SCHEDULER_URL: schedulerUrl,
      DATABASE_POOL_MAX: '4',
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    });
    repository = new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(context.database));
    await admin.connect();
    // subscriptions.plan_id tem FK para plans: usa o plano do banco (ou grava o do catálogo).
    const existing = await repository.getPlanByCode('starter');
    // F0-G (B3): o app só lê o catálogo; o plano é semeado pelo migrador.
    if (!existing) await ensureBillingPlansAsMigrator(migrationUrl!, ['starter']);
    planId = (existing ?? (await repository.getPlanByCode('starter'))!).id;
    await repository.saveCustomer({ id: randomUUID(), ...scope, status: 'active', metadata: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  });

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

  // F0-D6f (Qwen D6e): limpa o que o run gravou (assinaturas, eventos, reservas) e não engole
  // erro — se a limpeza falhar, o teste falha. A conexão e o app fecham mesmo assim.
  afterAll(async () => {
    try {
      await admin.query('DELETE FROM public.storage_quota_reservations WHERE tenant_id = $1', [scope.tenantId]);
      await admin.query("DELETE FROM public.webhook_events WHERE stripe_event_id LIKE '%' || $1 || '%'", [run]);
      // F0-B7: billing_events e subscriptions só apagam com escopo (abaixo); o DELETE sem escopo era redundante.
      await scopedQuery(scope, 'DELETE FROM public.billing_events WHERE tenant_id = $1 AND company_id = $2');
      await scopedQuery(scope, 'DELETE FROM public.subscriptions WHERE tenant_id = $1 AND company_id = $2');
      await scopedQuery(scope, 'DELETE FROM public.billing_customers WHERE tenant_id = $1 AND company_id = $2');
    } finally {
      // F0-D6h: o app fecha mesmo se encerrar a conexão admin falhar (ou se o beforeAll não montou o app).
      try {
        await admin.end();
      } finally {
        await context?.close();
      }
    }
  });

  async function subscription(stripeSubscriptionId: string, overrides: Partial<BillingSubscription> = {}) {
    const customer = (await repository.getCustomerByCompany(scope.tenantId, scope.companyId))!;
    const created = new Date(Date.now() - 5 * DAY).toISOString();
    return repository.saveSubscription({
      id: randomUUID(), ...scope, billingCustomerId: customer.id, planId, stripeSubscriptionId,
      status: 'active', interval: 'monthly', currentPeriodEnd: new Date(Date.now() + 20 * DAY).toISOString(),
      cancelAtPeriodEnd: false, createdAt: created, updatedAt: created, ...overrides,
    });
  }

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

  describe('item 1: trava por assinatura e ordem dos eventos', () => {
    it('deleted e updated(active) antigo ao mesmo tempo (várias rodadas): sempre termina cancelada', async () => {
      const webhooks = new StripeWebhookService(repository, SECRET);
      for (let round = 0; round < 5; round += 1) {
        const stripeId = `sub_d6e_race_${run}_${round}`;
        await subscription(stripeId);
        const now = new Date();
        await Promise.all([
          signed(webhooks, subscriptionEvent(`evt_d6e_del_${run}_${round}`, 'customer.subscription.deleted', stripeId, 'canceled', now)),
          signed(webhooks, subscriptionEvent(`evt_d6e_old_${run}_${round}`, 'customer.subscription.updated', stripeId, 'active', new Date(now.getTime() - 60_000))),
        ]);
        expect(await repository.getSubscriptionByStripeId(stripeId)).toMatchObject({ status: 'canceled' });
      }
    }, 30_000);

    it('withSubscriptionLock serializa a mesma assinatura (os corpos não intercalam)', async () => {
      const stripeId = `sub_d6e_lock_${run}`;
      await subscription(stripeId);
      const order: string[] = [];
      const body = (label: string) => repository.withSubscriptionLock({ ...scope, stripeSubscriptionId: stripeId }, async () => {
        order.push(`start:${label}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
        order.push(`end:${label}`);
      });
      await Promise.all([body('a'), body('b')]);
      expect(order[1]).toMatch(/^end:/u);
    });

    it('gravar sem last_stripe_event_at ou com instante mais antigo não zera nem volta o campo', async () => {
      const stripeId = `sub_d6e_greatest_${run}`;
      const t2 = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
      const saved = await subscription(stripeId, { lastStripeEventAt: t2 });
      const { lastStripeEventAt: _ignored, ...withoutTimestamp } = saved;
      await repository.saveSubscription({ ...withoutTimestamp, status: 'past_due', updatedAt: new Date().toISOString() });
      expect((await repository.getSubscriptionByStripeId(stripeId))?.lastStripeEventAt).toBe(t2);
      await repository.saveSubscription({ ...saved, lastStripeEventAt: new Date(Date.parse(t2) - 60_000).toISOString(), updatedAt: new Date().toISOString() });
      expect((await repository.getSubscriptionByStripeId(stripeId))?.lastStripeEventAt).toBe(t2);
    });
  });

  describe('item 4: reconciliação de falhas de leitura da Stripe', () => {
    it('lista a falha antiga sem assinatura local; não lista a que já tem assinatura nem a recente', async () => {
      // F0-D6f (DeepSeek D6e): a lista sai das mais antigas para as mais novas, com LIMIT.
      // F0-D6h: a asserção não depende de restos de execuções anteriores. As falhas deste run
      // ficam antes de 2000 e cada run novo fica MAIS no passado que os anteriores (o recuo
      // cresce com o relógio): com LIMIT próprio de 1, a primeira linha da lista é a deste run.
      // A recuperada fica ainda mais antiga: se a função não a excluísse, ela sairia no lugar.
      const anchor = Date.UTC(2000, 0, 1) - (Date.now() - Date.UTC(2026, 0, 1));
      const failure = (stripeSubscriptionId: string, createdAt: number) => repository.recordBillingEvent({
        id: randomUUID(), ...scope, eventType: 'subscription_snapshot_failed', status: 'failed', reasonCode: 'STRIPE_SUBSCRIPTION_SNAPSHOT_FAILED',
        metadata: { stripeSubscriptionId, errorName: 'Error' }, createdAt: new Date(createdAt).toISOString(),
      });
      await failure(`sub_d6e_lost_${run}`, anchor - DAY);
      await failure(`sub_d6e_lost_${run}`, anchor);
      await failure(`sub_d6e_recent_${run}`, Date.now());
      await subscription(`sub_d6e_recovered_${run}`);
      await failure(`sub_d6e_recovered_${run}`, anchor - 2 * DAY);

      const source = databaseSnapshotFailureSource(context.database.getSchedulerClient());
      const found = await findStaleSnapshotFailures(source, { olderThanHours: 24, limit: 1 });
      expect(found).toEqual([expect.objectContaining({ ...scope, stripeSubscriptionId: `sub_d6e_lost_${run}`, failures: 2 })]);
      // A recente (dentro da janela) não sai em lista nenhuma deste run.
      const all = await findStaleSnapshotFailures(source, { olderThanHours: 24, limit: 1000 });
      expect(all.filter((item) => item.tenantId === scope.tenantId).map((item) => item.stripeSubscriptionId)).not.toContain(`sub_d6e_recent_${run}`);
    });

    it('dz23_app não executa a função (só o scheduler)', async () => {
      await expect(context.database.getClient().execute(sql`SELECT * FROM dz23_private.list_billing_snapshot_failures_without_subscription(now(), 10)`))
        .rejects.toMatchObject({ cause: { code: '42501' } });
    });
  });

  describe('item 6: devolução de armazenamento com guarda dentro da trava', () => {
    it('guarda verdadeira não devolve; falsa devolve', async () => {
      const now = new Date();
      const resource = { ...scope, resourceKey: `asset:d6e-${run}` };
      await repository.reserveStorage({ ...resource, kib: 10, limitKib: 100, expiresAt: new Date(now.getTime() + 60_000), now });
      await repository.confirmStorage({ ...resource, kib: 10, limitKib: 100, now });
      expect(await repository.releaseStorage({ ...resource, now, unless: async () => true })).toEqual({ usedKib: 10 });
      expect(await repository.releaseStorage({ ...resource, now, unless: async () => false })).toEqual({ usedKib: 0 });
    });

    it('confirmação forçada (recurso já pronto) reocupa mesmo acima do limite', async () => {
      const now = new Date();
      const resource = { ...scope, resourceKey: `asset:d6e-force-${run}` };
      await repository.reserveStorage({ ...resource, kib: 10, limitKib: 100, expiresAt: new Date(now.getTime() + 60_000), now });
      await repository.releaseStorage({ ...resource, now });
      expect(await repository.confirmStorage({ ...resource, kib: 10, limitKib: -1, now })).toMatchObject({ allowed: true });
      await repository.releaseStorage({ ...resource, now });
    });
  });

  describe('item 6: corrida de cota com a cota no Postgres (A falha e devolve, B conclui)', () => {
    /**
     * Cota direto no repositório real: limite folgado; `force` reconfirma sem limite (com a
     * guarda). F0-D6f (Qwen D6e): o dublê respeita `allowed`, como o PlanLimitService (402).
     */
    function quotaPort(): StorageQuotaPort {
      const ensure = (result: { allowed: boolean }) => { if (!result.allowed) throw Object.assign(new Error('PLAN_LIMIT_REACHED'), { statusCode: 402 }); };
      return {
        reserve: async (input) => { ensure(await repository.reserveStorage({ ...input, kib: Math.ceil(input.bytes / 1024), limitKib: 1_000_000, now: new Date() })); },
        confirm: async (input) => {
          const { onlyIf, force, bytes, ...resource } = input;
          ensure(await repository.confirmStorage({
            ...resource, kib: Math.ceil(bytes / 1024), limitKib: force ? -1 : 1_000_000, now: new Date(),
            ...(onlyIf ? { onlyIf } : {}),
          }));
        },
        release: async (input) => { await repository.releaseStorage({ ...input, now: new Date() }); },
      };
    }
    const used = () => repository.storageUsage({ ...scope, now: new Date() });

    it('asset, rodadas simultâneas com tempos variados: recurso pronto sempre fica na conta', async () => {
      for (let round = 0; round < 6; round += 1) {
        const adapter = new MemoryStorage();
        const assets = new InMemoryAssetRepository();
        const service = new AssetService(assets, new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter));
        service.storageQuota = quotaPort();
        const { asset } = await service.requestUpload({ ...scope, purpose: 'logo', filename: 'marca.png', mimeType: 'image/png', sizeBytes: png.byteLength, sha256: sha256(png), actorId: 'dona', requestId: `r${round}` });
        adapter.objects.set(`${asset.objectKey}.pending-upload`, { key: `${asset.objectKey}.pending-upload`, body: png, contentType: 'image/png' });
        const before = await used();
        const markReady = assets.markReady.bind(assets);
        // A (ator 'a') cai no markReady depois de uma espera variável; B conclui de verdade.
        assets.markReady = async (input) => {
          if (input.audit.actorId === 'a') { await new Promise((resolve) => setTimeout(resolve, round * 7)); throw new Error('A caiu'); }
          await new Promise((resolve) => setTimeout(resolve, (5 - round) * 7));
          return markReady(input);
        };
        const results = await Promise.allSettled([
          service.complete({ ...scope, id: asset.id, actorId: 'a', requestId: `ra${round}` }),
          service.complete({ ...scope, id: asset.id, actorId: 'b', requestId: `rb${round}` }),
        ]);
        const ready = (await assets.findById(scope, asset.id))?.status === 'ready';
        expect(ready).toBe(true);
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect(await used()).toBe(before);
        await repository.releaseStorage({ ...scope, resourceKey: `asset:${asset.id}`, now: new Date() });
      }
    }, 30_000);

    it('documento, A devolve antes de B gravar: B reconfirma e a cota volta a contar', async () => {
      const adapter = new MemoryStorage();
      const documents = new InMemoryDocumentRepository();
      const service = new DocumentService(documents, new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter), 'placeholder-jwt-secret-at-least-32-chars');
      service.storageQuota = quotaPort();
      const { uploadSession } = await service.requestUpload({ ...scope, idempotencyKey: `document-upload-d6e-${run}`, filename: 'contrato.pdf', mimeType: 'application/pdf', sizeBytes: pdf.byteLength, sha256: sha256(pdf), actorId: 'dona', requestId: 'r1' });
      const session = (await documents.findUpload(scope, uploadSession.id))!;
      const stage = () => adapter.objects.set(`${session.objectKey}.pending-upload`, { key: `${session.objectKey}.pending-upload`, body: pdf, contentType: 'application/pdf' });
      stage();
      const before = await used();
      const original = documents.completeUpload.bind(documents);
      let arrived!: () => void;
      const bArrived = new Promise<void>((resolve) => { arrived = resolve; });
      let go!: () => void;
      const released = new Promise<void>((resolve) => { go = resolve; });
      documents.completeUpload = async (input) => {
        if (input.audit.actorId === 'b') { arrived(); await released; return original(input); }
        throw new Error('A caiu');
      };
      const b = service.completeUpload({ ...scope, uploadSessionId: uploadSession.id, actorId: 'b', requestId: 'rb' });
      await bArrived;
      stage();
      await expect(service.completeUpload({ ...scope, uploadSessionId: uploadSession.id, actorId: 'a', requestId: 'ra' })).rejects.toThrow('A caiu');
      expect(await used()).toBeLessThan(before); // A devolveu no Postgres
      go();
      await expect(b).resolves.toMatchObject({ status: 'ready' });
      expect(await used()).toBe(before);
    });
  });

  describe('item 10: semântica das migrações no banco', () => {
    it('subscriptions.last_stripe_event_at existe, timestamptz e opcional', async () => {
      const { rows } = await admin.query(`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscriptions' AND column_name = 'last_stripe_event_at'`);
      expect(rows).toEqual([{ data_type: 'timestamp with time zone', is_nullable: 'YES' }]);
    });

    it('dz23_app não apaga reserva de armazenamento; RLS forçada', async () => {
      const { rows } = await admin.query(`SELECT pg_catalog.has_table_privilege('dz23_app', 'public.storage_quota_reservations', 'DELETE') AS can_delete, relforcerowsecurity AS forced FROM pg_catalog.pg_class WHERE oid = 'public.storage_quota_reservations'::regclass`);
      expect(rows).toEqual([{ can_delete: false, forced: true }]);
    });

    it('a função de reconciliação é definer, com search_path fixo, sem PUBLIC/dz23_app e com dz23_scheduler', async () => {
      const { rows } = await admin.query(`
        SELECT proc.prosecdef AS definer, proc.proconfig AS config,
               pg_catalog.has_function_privilege('dz23_app', proc.oid, 'EXECUTE') AS app,
               pg_catalog.has_function_privilege('dz23_scheduler', proc.oid, 'EXECUTE') AS scheduler,
               -- F0-D6f (DeepSeek D6e): proacl nulo = privilégio padrão, e o padrão de função
               -- dá EXECUTE a PUBLIC; aclexplode(NULL) não devolve nada e passaria vazio.
               (proc.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(proc.proacl) acl WHERE acl.grantee = 0)) AS public_grant
        FROM pg_catalog.pg_proc proc
        WHERE proc.oid = 'dz23_private.list_billing_snapshot_failures_without_subscription(timestamp with time zone, integer)'::regprocedure`);
      expect(rows).toEqual([{ definer: true, config: ['search_path=pg_catalog'], app: false, scheduler: true, public_grant: false }]);
    });
  });
});
