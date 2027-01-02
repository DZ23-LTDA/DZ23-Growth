import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ensureBillingPlansAsMigrator } from './helpers/billing-plans-migrator.js';

import { Argon2PasswordVerifier, CredentialsService } from '../api/src/auth/index.js';
import { InMemoryCredentialRepository } from '../api/src/auth/credentials/in-memory-credential.repository.js';
import {
  BillingProvisioningService,
  InMemoryBillingProvisioningRepository,
  NullProvisioningEmailSender,
  StripeWebhookService,
} from '../api/src/billing/index.js';
import { DrizzleBillingPersistenceClient, DrizzleBillingRepository } from '../api/src/billing/repositories/index.js';
import { buildTestApp } from './helpers/app.js';
import {
  DAY, authenticatedCheckout as authenticatedCheckoutFor, invoiceEvent, publicCheckout as publicCheckoutAt, signedDelivery, snapshot, subscriptionEvent,
} from './helpers/billing-d6-fixtures.js';

import type { BillingSubscription, StripeSubscriptionSnapshot } from '../api/src/billing/index.js';
import type { SubscriptionTombstone } from '../api/src/billing/repositories/index.js';

/*
 * F0-D6g contra o Postgres real (papel dz23_app com RLS):
 *  1. reserva do evento: conclusão só com o token da reserva; falha ao concluir libera.
 *  3. id Stripe de outra empresa: índice único vira 409 próprio, registrado sem dados da outra.
 *  4. reconfirmação barrada pela guarda: skipped.
 *  5. marcador com status que restringe o acesso; o mais novo vence; RLS do UPDATE.
 *  Semântica da migração 20261128240000 (coluna, CHECK, privilégios por coluna e de coluna para PUBLIC).
 * F0-D6h (auditorias da D6g), também aqui: nascer sem leitura com marcador active; empate de
 *  segundo no marcador (SQL); conflito no provisionamento sem criar nada; trilha do conflito no
 *  tenant da sessão.
 * Cada corrida tem uma "prova de sensibilidade": o mesmo roteiro sem a correção falha.
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const scope = { tenantId: `d6g-tenant-${run}`, companyId: `d6g-company-${run}` };
const other = { tenantId: `d6g-other-${run}`, companyId: `d6g-other-company-${run}` };
const SECRET = 'whsec_d6g_integration';
const acceptedAt = new Date().toISOString();
const publicCheckout = (sessionId: string, subscriptionId: string) => publicCheckoutAt(sessionId, subscriptionId, acceptedAt);
const authenticatedCheckout = (sessionId: string, subscriptionId: string) => authenticatedCheckoutFor(sessionId, subscriptionId, scope);

describeWithDatabase('cobrança F0-D6g no Postgres real', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let repository: DrizzleBillingRepository;
  let planId: string;
  const admin = new Client({ connectionString: migrationUrl });
  const touchedTenants = new Set<string>([scope.tenantId, other.tenantId]);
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
    for (const owner of [scope, other]) {
      await repository.saveCustomer({ id: randomUUID(), ...owner, status: 'active', metadata: {}, createdAt: acceptedAt, updatedAt: acceptedAt });
    }
  });

  afterAll(async () => {
    try {
      const tenants = [...touchedTenants];
      await admin.query('DELETE FROM public.storage_quota_reservations WHERE tenant_id = ANY($1)', [tenants]);
      await admin.query("DELETE FROM public.webhook_events WHERE stripe_event_id LIKE '%' || $1 || '%'", [run]);
      await admin.query("DELETE FROM public.billing_subscription_tombstones WHERE stripe_subscription_id LIKE '%' || $1 || '%'", [run]);
      // F0-B7: billing_events e subscriptions só apagam com escopo (abaixo); o DELETE sem escopo era redundante.
      // F0-D6h: billing_customers não tem política para o migrador (RLS forçada): um DELETE sem
      // escopo não apaga nada. Apaga por escopo (tenant + empresa), inclusive os provisionados
      // neste run e o customer que o conflito deixava órfão antes da correção.
      const provisionedScopes = provisioningRepositories.flatMap((item) => [...item.companies.values()]
        .flatMap((company) => (company.tenantId ? [{ tenantId: company.tenantId, companyId: company.id }] : [])));
      for (const owner of [scope, other, ...provisionedScopes]) {
        // subscriptions também precisa do escopo (a política do migrador é só de leitura).
        await scopedQuery(owner, 'DELETE FROM public.billing_events WHERE tenant_id = $1 AND company_id = $2');
        await scopedQuery(owner, 'DELETE FROM public.subscriptions WHERE tenant_id = $1 AND company_id = $2');
        await scopedQuery(owner, 'DELETE FROM public.billing_customers WHERE tenant_id = $1 AND company_id = $2');
      }
    } finally {
      // F0-D6h: o app fecha mesmo se encerrar a conexão admin falhar (ou se o beforeAll não montou o app).
      try {
        await admin.end();
      } finally {
        await context?.close();
      }
    }
  });

  const signed = (service: StripeWebhookService, event: Record<string, unknown>) => signedDelivery(service, SECRET, event);

  /** F0-D6h: billing_customers e subscriptions só aparecem ao migrador com o escopo da transação (RLS forçada). */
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

  function webhooksWith(
    reader?: { retrieveSubscriptionSnapshot: (id: string) => Promise<StripeSubscriptionSnapshot> },
    provisioningRepository = new InMemoryBillingProvisioningRepository(),
  ) {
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

  async function subscriptionOf(stripeSubscriptionId: string) {
    const found = await repository.getSubscriptionByStripeId(stripeSubscriptionId);
    if (found) touchedTenants.add(found.tenantId);
    return found;
  }

  async function localSubscription(owner: typeof scope, stripeSubscriptionId: string, overrides: Partial<BillingSubscription> = {}) {
    const customer = (await repository.getCustomerByCompany(owner.tenantId, owner.companyId))!;
    const created = new Date(Date.now() - 5 * DAY).toISOString();
    return repository.saveSubscription({
      id: randomUUID(), ...owner, billingCustomerId: customer.id, planId, stripeSubscriptionId,
      status: 'active', interval: 'monthly', currentPeriodEnd: new Date(Date.now() + 20 * DAY).toISOString(),
      cancelAtPeriodEnd: false, createdAt: created, updatedAt: created, ...overrides,
    });
  }

  async function webhookRow(eventId: string) {
    const { rows } = await admin.query('SELECT status, error_code, claimed_at, claim_token FROM public.webhook_events WHERE stripe_event_id = $1', [eventId]);
    return rows[0] as { status: string; error_code: string | null; claimed_at: Date | null; claim_token: string | null } | undefined;
  }

  async function processedTrails(eventId: string) {
    const { rows } = await admin.query<{ total: string }>("SELECT count(*)::text AS total FROM public.billing_events WHERE event_type = 'webhook_processed' AND metadata ->> 'stripeEventId' = $1", [eventId]);
    return Number(rows[0]!.total);
  }

  describe('item 1: conclusão da reserva pelo token', () => {
    /** Durante a aplicação, a reserva deste processo vence (no banco) e outro processo retoma e conclui. */
    async function staleTakeover(eventId: string, options: { unconditionalCompletion?: boolean } = {}) {
      const event = invoiceEvent(eventId, `sub_d6g_unknown_${run}`);
      const original = repository.getSubscriptionByStripeId.bind(repository);
      let takeover: Promise<unknown> | undefined;
      const readSpy = vi.spyOn(repository, 'getSubscriptionByStripeId').mockImplementation(async (id) => {
        if (!takeover) {
          await admin.query("UPDATE public.webhook_events SET claimed_at = now() - interval '11 minutes' WHERE stripe_event_id = $1", [eventId]);
          takeover = signed(new StripeWebhookService(repository, SECRET), event);
          await takeover;
        }
        return original(id);
      });
      const completeSpy = options.unconditionalCompletion
        ? vi.spyOn(repository, 'completeWebhookEvent').mockImplementation(async (input) => { await repository.recordWebhookEvent(input.record); return true; })
        : undefined;
      try {
        const first = await signed(new StripeWebhookService(repository, SECRET), event);
        return { first, second: await takeover };
      } finally {
        readSpy.mockRestore();
        completeSpy?.mockRestore();
      }
    }

    it('reserva vencida e retomada: o processo lento não conclui de novo (uma trilha webhook_processed)', async () => {
      const eventId = `evt_d6g_takeover_${run}`;
      const { first, second } = await staleTakeover(eventId);
      expect(second).toMatchObject({ processed: true, duplicate: false });
      expect(first).toMatchObject({ processed: false, duplicate: true, reasonCode: 'STRIPE_WEBHOOK_CLAIM_LOST' });
      expect(await processedTrails(eventId)).toBe(1);
      expect(await webhookRow(eventId)).toMatchObject({ status: 'processed', claimed_at: null, claim_token: null });
    });

    it('prova de sensibilidade: concluindo sem conferir o token, o mesmo roteiro registra duas vezes', async () => {
      const eventId = `evt_d6g_takeover_nocheck_${run}`;
      await staleTakeover(eventId, { unconditionalCompletion: true });
      expect(await processedTrails(eventId)).toBe(2);
    });

    it('falha ao gravar a conclusão libera a reserva na hora (claimed_at e token nulos) e o reenvio processa', async () => {
      const stripeId = `sub_d6g_conclude_${run}`;
      await localSubscription(scope, stripeId);
      const eventId = `evt_d6g_conclude_${run}`;
      const event = subscriptionEvent(eventId, 'customer.subscription.updated', stripeId, 'past_due', new Date());
      const spy = vi.spyOn(repository, 'completeWebhookEvent').mockRejectedValueOnce(new Error('banco caiu ao concluir'));
      try {
        await expect(signed(new StripeWebhookService(repository, SECRET), event)).rejects.toThrow(/banco caiu/u);
      } finally {
        spy.mockRestore();
      }
      expect(await webhookRow(eventId)).toMatchObject({ status: 'received', claimed_at: null, claim_token: null });
      await expect(signed(new StripeWebhookService(repository, SECRET), event)).resolves.toMatchObject({ processed: true, duplicate: false });
      expect(await processedTrails(eventId)).toBe(1);
    });

    it('liberar com token de outra reserva não mexe na reserva atual', async () => {
      const eventId = `evt_d6g_release_${run}`;
      const claim = await repository.claimWebhookEvent({ stripeEventId: eventId, eventType: 'invoice.paid', payloadHash: 'h', now: new Date(), staleAfterSeconds: 600 });
      if (!claim.claimed) throw new Error('reserva esperada');
      expect(claim.token).toEqual(expect.any(String));
      await repository.releaseWebhookEventClaim(eventId, randomUUID());
      expect((await webhookRow(eventId))?.claim_token).toBe(claim.token);
      await repository.releaseWebhookEventClaim(eventId, claim.token);
      expect(await webhookRow(eventId)).toMatchObject({ claimed_at: null, claim_token: null });
    });
  });

  describe('item 3: id Stripe de assinatura de outra empresa', () => {
    it('checkout autenticado que bate no índice único: 409 próprio, trilha no tenant da sessão, sem dados da outra empresa', async () => {
      const stripeId = `sub_d6g_conflict_${run}`;
      await localSubscription(other, stripeId);
      const webhooks = webhooksWith({ retrieveSubscriptionSnapshot: async () => snapshot('active') });
      // A assinatura da outra empresa fica invisível para as releituras: a gravação bate no índice único.
      const original = repository.getSubscriptionByStripeId.bind(repository);
      const spy = vi.spyOn(repository, 'getSubscriptionByStripeId').mockImplementation(async (id) => (id === stripeId ? undefined : original(id)));
      let result;
      try {
        result = await signed(webhooks, authenticatedCheckout(`cs_d6g_conflict_${run}`, stripeId));
      } finally {
        spy.mockRestore();
      }
      expect(result).toMatchObject({ processed: false, status: 'failed', reasonCode: 'BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT' });
      expect(await webhookRow(`evt_auth_cs_d6g_conflict_${run}`)).toMatchObject({ status: 'failed', error_code: 'BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT', claim_token: null });
      expect(await subscriptionOf(stripeId)).toMatchObject({ ...other, status: 'active' });
      const { rows } = await admin.query("SELECT tenant_id, company_id, metadata::text AS metadata FROM public.billing_events WHERE reason_code = 'BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT' AND metadata ->> 'stripeEventId' = $1", [`evt_auth_cs_d6g_conflict_${run}`]);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows as Array<{ tenant_id: string; company_id: string | null; metadata: string }>) {
        // F0-D6h: a trilha vai para quem tentou (tenant/empresa do metadata da sessão).
        expect(row).toMatchObject({ tenant_id: scope.tenantId, company_id: scope.companyId });
        expect(`${row.company_id ?? ''}${row.metadata}`).not.toContain(other.companyId);
        expect(`${row.company_id ?? ''}${row.metadata}`).not.toContain(other.tenantId);
      }
    });

    it('provisionamento com id já de outra empresa: 409 próprio, nada muda na assinatura da outra', async () => {
      const stripeId = `sub_d6g_prov_conflict_${run}`;
      await localSubscription(other, stripeId);
      const provisioningRepository = new InMemoryBillingProvisioningRepository();
      const webhooks = webhooksWith({ retrieveSubscriptionSnapshot: async () => snapshot('trialing') }, provisioningRepository);
      await expect(signed(webhooks, publicCheckout(`cs_d6g_prov_conflict_${run}`, stripeId)))
        .resolves.toMatchObject({ processed: false, status: 'failed', reasonCode: 'BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT' });
      expect(await subscriptionOf(stripeId)).toMatchObject({ ...other, status: 'active' });
      // F0-D6h: o conflito é detectado antes de criar qualquer coisa: nem tenant/empresa nem
      // billing_customer órfão (consulta com o escopo de cada empresa que tivesse sido criada).
      const created = [...provisioningRepository.companies.values()];
      for (const company of created) {
        expect(await scopedQuery({ tenantId: company.tenantId!, companyId: company.id }, 'SELECT id FROM public.billing_customers WHERE tenant_id = $1 AND company_id = $2')).toEqual([]);
      }
      expect(provisioningRepository.tenants.size).toBe(0);
      expect(created).toEqual([]);
    });
  });

  describe('item 4: reconfirmação barrada pela guarda', () => {
    it('devolve skipped e não ocupa cota', async () => {
      const resource = { ...scope, resourceKey: `asset:d6g-${run}` };
      const before = await repository.storageUsage({ ...scope, now: new Date() });
      const result = await repository.confirmStorage({ ...resource, kib: 10, limitKib: -1, now: new Date(), onlyIf: async () => false });
      expect(result).toMatchObject({ allowed: false, skipped: true });
      expect(await repository.storageUsage({ ...scope, now: new Date() })).toBe(before);
    });
  });

  describe('item 5: marcador com status que restringe o acesso', () => {
    it('updated past_due chega enquanto o provisionamento lê "trialing": nasce past_due', async () => {
      const stripeId = `sub_d6g_prov_pd_${run}`;
      const webhooks: StripeWebhookService = webhooksWith({
        retrieveSubscriptionSnapshot: async () => {
          await signed(webhooks, subscriptionEvent(`evt_d6g_prov_pd_${run}`, 'customer.subscription.updated', stripeId, 'past_due', new Date()));
          return snapshot('trialing');
        },
      });
      await signed(webhooks, publicCheckout(`cs_d6g_prov_pd_${run}`, stripeId));
      const saved = await subscriptionOf(stripeId);
      expect(saved).toMatchObject({ status: 'past_due' });
      expect(saved?.lastStripeEventAt).toBeDefined();
    });

    it('prova de sensibilidade: sem o marcador, o mesmo roteiro nasce em teste', async () => {
      const stripeId = `sub_d6g_prov_pd_nomark_${run}`;
      const spy = vi.spyOn(repository, 'getSubscriptionTombstone').mockResolvedValue(undefined);
      try {
        const webhooks: StripeWebhookService = webhooksWith({
          retrieveSubscriptionSnapshot: async () => {
            await signed(webhooks, subscriptionEvent(`evt_d6g_nomark_pd_${run}`, 'customer.subscription.updated', stripeId, 'past_due', new Date()));
            return snapshot('trialing');
          },
        });
        await signed(webhooks, publicCheckout(`cs_d6g_nomark_pd_${run}`, stripeId));
        expect(await subscriptionOf(stripeId)).toMatchObject({ status: 'trialing' });
      } finally {
        spy.mockRestore();
      }
    });

    it('checkout autenticado: unpaid chega durante a leitura de "active" → nasce unpaid', async () => {
      const stripeId = `sub_d6g_auth_unpaid_${run}`;
      const webhooks: StripeWebhookService = webhooksWith({
        retrieveSubscriptionSnapshot: async () => {
          await signed(webhooks, subscriptionEvent(`evt_d6g_auth_unpaid_${run}`, 'customer.subscription.updated', stripeId, 'unpaid', new Date()));
          return snapshot('active');
        },
      });
      // Só a sessão vigente da empresa abre assinatura: esta foi aberta depois das outras, e o checkout a grava antes de entregar o endereço.
      const anterior = (await repository.getLatestCheckoutEvent(scope.tenantId, scope.companyId))?.metadata.checkoutSessionId;
      expect(await repository.recordCurrentCheckout({
        id: randomUUID(), ...scope, eventType: 'checkout_session_created', status: 'recorded', metadata: { checkoutSessionId: `cs_d6g_auth_unpaid_${run}` }, createdAt: new Date().toISOString(),
      }, typeof anterior === 'string' ? anterior : undefined)).toBe(true);
      await signed(webhooks, authenticatedCheckout(`cs_d6g_auth_unpaid_${run}`, stripeId));
      expect(await subscriptionOf(stripeId)).toMatchObject({ ...scope, status: 'unpaid' });
    });

    it('marcador no banco: o mais novo vence; encerrado não sai; active só atualiza o que já existe', async () => {
      const stripeId = `sub_d6g_marker_${run}`;
      const webhooks = new StripeWebhookService(repository, SECRET);
      const t = Date.now();
      const send = (id: string, type: string, status: string, offsetSeconds: number) =>
        signed(webhooks, subscriptionEvent(`${id}_${run}`, type, stripeId, status, new Date(t + offsetSeconds * 1000)));
      const marker = () => repository.getSubscriptionTombstone(stripeId);

      await send('evt_m_active_first', 'customer.subscription.updated', 'active', -100);
      expect(await marker()).toBeUndefined();
      await send('evt_m_pd', 'customer.subscription.updated', 'past_due', -50);
      expect(await marker()).toMatchObject({ status: 'past_due', stripeEventId: `evt_m_pd_${run}` });
      await send('evt_m_unpaid', 'customer.subscription.updated', 'unpaid', -40);
      expect(await marker()).toMatchObject({ status: 'unpaid' });
      await send('evt_m_older', 'customer.subscription.updated', 'past_due', -45);
      expect(await marker()).toMatchObject({ status: 'unpaid' });
      await send('evt_m_active', 'customer.subscription.updated', 'active', -30);
      expect(await marker()).toMatchObject({ status: 'active', stripeEventId: `evt_m_active_${run}` });
      await send('evt_m_deleted', 'customer.subscription.deleted', 'canceled', -60);
      expect(await marker()).toMatchObject({ status: 'canceled' });
      await send('evt_m_after', 'customer.subscription.updated', 'past_due', 10);
      expect(await marker()).toMatchObject({ status: 'canceled', stripeEventId: `evt_m_deleted_${run}` });
    });

    it('RLS do UPDATE: dz23_app não atualiza marcador de outra chave nem troca a chave', async () => {
      const stripeId = `sub_d6g_rls_${run}`;
      await repository.recordSubscriptionTombstone({ stripeSubscriptionId: stripeId, status: 'past_due', stripeEventId: `evt_d6g_rls_${run}`, stripeEventCreatedAt: new Date().toISOString(), createdAt: new Date().toISOString() });
      const updated = await context.database.withRlsContext({ keys: { 'dz23.stripe_subscription_id': 'outra' } }, (transaction) => transaction.execute(sql`
        UPDATE public.billing_subscription_tombstones SET status = 'active' WHERE stripe_subscription_id = ${stripeId}
      `));
      expect(updated.rowCount ?? 0).toBe(0);
      expect(await repository.getSubscriptionTombstone(stripeId)).toMatchObject({ status: 'past_due' });
      await expect(context.database.withRlsContext({ keys: { 'dz23.stripe_subscription_id': stripeId } }, (transaction) => transaction.execute(sql`
        UPDATE public.billing_subscription_tombstones SET stripe_subscription_id = ${stripeId + '_x'} WHERE stripe_subscription_id = ${stripeId}
      `))).rejects.toMatchObject({ cause: { code: '42501' } });
      await expect(context.database.withRlsContext({ keys: { 'dz23.stripe_subscription_id': stripeId } }, (transaction) => transaction.execute(sql`
        DELETE FROM public.billing_subscription_tombstones WHERE stripe_subscription_id = ${stripeId}
      `))).rejects.toMatchObject({ cause: { code: '42501' } });
    });
  });

  describe('F0-D6h no banco', () => {
    it('item 1: provisionamento sem leitura da Stripe e marcador active: nasce trialing com prazo (não active sem período)', async () => {
      const stripeId = `sub_d6h_prov_active_${run}`;
      const webhooks = webhooksWith({ retrieveSubscriptionSnapshot: async () => { throw new Error('Stripe fora'); } });
      const t = Date.now();
      await signed(webhooks, subscriptionEvent(`evt_d6h_pa_pd_${run}`, 'customer.subscription.updated', stripeId, 'past_due', new Date(t - 60_000)));
      await signed(webhooks, subscriptionEvent(`evt_d6h_pa_ok_${run}`, 'customer.subscription.updated', stripeId, 'active', new Date(t - 30_000)));
      expect(await repository.getSubscriptionTombstone(stripeId)).toMatchObject({ status: 'active' });
      await expect(signed(webhooks, publicCheckout(`cs_d6h_prov_active_${run}`, stripeId))).resolves.toMatchObject({ processed: true });
      const saved = await subscriptionOf(stripeId);
      expect(saved).toMatchObject({ status: 'trialing' });
      expect(Date.parse(saved!.trialEndsAt!)).toBeGreaterThan(Date.now() + 6 * DAY);
    });

    it('item 2: empate de segundo no marcador (SQL): active não tira past_due; past_due tira active; encerrado não sai', async () => {
      const second = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
      const tombstone = (stripeSubscriptionId: string, status: SubscriptionTombstone['status'], id: string): SubscriptionTombstone => ({
        stripeSubscriptionId, status, stripeEventId: `${id}_${run}`, stripeEventCreatedAt: second, createdAt: new Date().toISOString(),
      });
      const keep = `sub_d6h_tie_keep_${run}`;
      await repository.recordSubscriptionTombstone(tombstone(keep, 'past_due', 'evt_tie_pd'));
      await repository.recordSubscriptionTombstone(tombstone(keep, 'active', 'evt_tie_active'));
      await repository.recordSubscriptionTombstone(tombstone(keep, 'trialing', 'evt_tie_trialing'));
      expect(await repository.getSubscriptionTombstone(keep)).toMatchObject({ status: 'past_due', stripeEventId: `evt_tie_pd_${run}` });
      await repository.recordSubscriptionTombstone(tombstone(keep, 'unpaid', 'evt_tie_unpaid'));
      await repository.recordSubscriptionTombstone(tombstone(keep, 'past_due', 'evt_tie_pd_again'));
      expect(await repository.getSubscriptionTombstone(keep)).toMatchObject({ status: 'unpaid', stripeEventId: `evt_tie_unpaid_${run}` });
      await repository.recordSubscriptionTombstone(tombstone(keep, 'unpaid', 'evt_tie_unpaid_2'));
      expect(await repository.getSubscriptionTombstone(keep)).toMatchObject({ status: 'unpaid', stripeEventId: `evt_tie_unpaid_2_${run}` });

      const raise = `sub_d6h_tie_raise_${run}`;
      await repository.recordSubscriptionTombstone({ ...tombstone(raise, 'past_due', 'evt_tie_r_open'), stripeEventCreatedAt: new Date(Date.parse(second) - 60_000).toISOString() });
      await repository.recordSubscriptionTombstone(tombstone(raise, 'active', 'evt_tie_r_active'));
      await repository.recordSubscriptionTombstone(tombstone(raise, 'past_due', 'evt_tie_r_pd'));
      expect(await repository.getSubscriptionTombstone(raise)).toMatchObject({ status: 'past_due', stripeEventId: `evt_tie_r_pd_${run}` });
      await repository.recordSubscriptionTombstone(tombstone(raise, 'canceled', 'evt_tie_r_canceled'));
      await repository.recordSubscriptionTombstone({ ...tombstone(raise, 'past_due', 'evt_tie_r_later'), stripeEventCreatedAt: new Date(Date.parse(second) + 5000).toISOString() });
      expect(await repository.getSubscriptionTombstone(raise)).toMatchObject({ status: 'canceled' });
    });
  });

  describe('migração 20261128240000 no banco', () => {
    it('webhook_events.claim_token existe, uuid e opcional', async () => {
      const { rows } = await admin.query(`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'webhook_events' AND column_name = 'claim_token'`);
      expect(rows).toEqual([{ data_type: 'uuid', is_nullable: 'YES' }]);
    });

    it('marcador: RLS forçada; dz23_app lê, insere e atualiza só as colunas do status; sem DELETE; PUBLIC sem nada', async () => {
      const { rows } = await admin.query(`
        SELECT rel.relrowsecurity AS rls, rel.relforcerowsecurity AS forced,
               pg_catalog.has_table_privilege('dz23_app', rel.oid, 'SELECT') AS app_select,
               pg_catalog.has_table_privilege('dz23_app', rel.oid, 'INSERT') AS app_insert,
               pg_catalog.has_table_privilege('dz23_app', rel.oid, 'UPDATE') AS app_update_table,
               pg_catalog.has_column_privilege('dz23_app', rel.oid, 'status', 'UPDATE') AS app_update_status,
               pg_catalog.has_column_privilege('dz23_app', rel.oid, 'stripe_subscription_id', 'UPDATE') AS app_update_key,
               pg_catalog.has_table_privilege('dz23_app', rel.oid, 'DELETE') AS app_delete,
               (rel.relacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(rel.relacl) acl WHERE acl.grantee = 0)) AS public_grant,
               EXISTS (
                 SELECT 1 FROM pg_catalog.pg_attribute att, pg_catalog.aclexplode(att.attacl) acl
                 WHERE att.attrelid = rel.oid AND att.attnum > 0 AND NOT att.attisdropped AND att.attacl IS NOT NULL AND acl.grantee = 0
               ) AS public_column_grant
        FROM pg_catalog.pg_class rel WHERE rel.oid = 'public.billing_subscription_tombstones'::regclass`);
      // F0-D6h: privilégio de COLUNA para PUBLIC (pg_attribute.attacl) também conta; relacl não o mostra.
      expect(rows).toEqual([{
        rls: true, forced: true, app_select: true, app_insert: true, app_update_table: false,
        app_update_status: true, app_update_key: false, app_delete: false, public_grant: false, public_column_grant: false,
      }]);
    });

    it('CHECK aceita status que restringe o acesso e recusa valor fora da lista', async () => {
      await expect(admin.query("INSERT INTO public.billing_subscription_tombstones (stripe_subscription_id, status, stripe_event_id) VALUES ($1, 'bogus', 'evt')", [`sub_d6g_check_${run}`]))
        .rejects.toMatchObject({ code: '23514' });
      await admin.query("INSERT INTO public.billing_subscription_tombstones (stripe_subscription_id, status, stripe_event_id) VALUES ($1, 'paused', 'evt')", [`sub_d6g_check_${run}`]);
    });
  });
});
