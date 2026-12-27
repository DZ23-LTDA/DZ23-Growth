import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleTrialClaimRepository, PlanLimitService, SubscriptionService } from '../api/src/billing/index.js';
import { PostgresGenerationPauses } from '../api/src/billing/generation-gate/postgres-generation-gate.js';
import { DrizzleBillingPersistenceClient } from '../api/src/billing/repositories/billing.database-client.js';
import { DrizzleBillingRepository } from '../api/src/billing/repositories/billing.persistence.js';
import { listPendingBillingNotices } from '../api/src/billing/webhooks/pending-billing-notices.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PLAN_LIMITS } from '../shared/src/plan-matrix.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { ensureBillingPlansAsMigrator } from './helpers/billing-plans-migrator.js';
import { DIA, HORA, avisar, estorno as avisoDeEstorno, faturaPaga, segBilling } from './helpers/billing-stripe-events.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { PaymentMovement } from '../api/src/billing/payment-movements.js';

/** Movimentos de pagamento, testes grátis usados e empresas com assinatura no Postgres real (papel dz23_app, RLS). */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);
const DAY = 86_400_000;
const hmac = (value: string) => createHash('sha256').update(`${run}:${value}`).digest('hex');
const run = randomUUID().slice(0, 8);

describeWithDatabase('movimentos e teste grátis no Postgres real', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let repository: DrizzleBillingRepository;
  let claims: DrizzleTrialClaimRepository;
  const admin = new Client({ connectionString: migrationUrl });
  const grupo = { tenantId: `mov-t-${run}`, companyId: `mov-a-${run}` };
  const filial = { tenantId: grupo.tenantId, companyId: `mov-b-${run}` };
  const outro = { tenantId: `mov-o-${run}`, companyId: `mov-c-${run}` };
  const sub = `sub_mov_${run}`;

  /** Tira só as assinaturas que esta suíte pôs na empresa de teste. */
  const encerrarAssinaturas = async () => {
    await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY]);
    await admin.query('DELETE FROM public.subscriptions WHERE stripe_subscription_id LIKE $1 OR stripe_subscription_id LIKE $2', [`sub_par_${run}%`, `sub_rei_${run}%`]);
  };

  beforeAll(async () => {
    context = await buildTestApp({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' });
    repository = new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(context.database));
    claims = new DrizzleTrialClaimRepository(context.database);
    await admin.connect();
    if (!await repository.getPlanByCode('starter')) await ensureBillingPlansAsMigrator(migrationUrl!, ['starter']);
    const planId = (await repository.getPlanByCode('starter'))!.id;
    const now = new Date().toISOString();
    const customer = await repository.saveCustomer({ id: randomUUID(), ...grupo, status: 'active', metadata: {}, createdAt: now, updatedAt: now });
    await repository.saveSubscription({
      id: randomUUID(), ...grupo, billingCustomerId: customer.id, planId, stripeSubscriptionId: sub, status: 'active', interval: 'monthly',
      currentPeriodStart: now, currentPeriodEnd: new Date(Date.now() + 25 * DAY).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    });
  });
  afterAll(async () => {
    await encerrarAssinaturas();
    await context?.close();
    await admin.end();
  });

  const estorno = (extra: Partial<PaymentMovement> = {}): PaymentMovement => ({
    stripeSubscriptionId: sub, kind: 'refund', reference: `ch_${run}`, blocks: true, amountCents: 7_990, chargeAmountCents: 7_990, invoiceId: 'in_0',
    occurredAt: '2026-12-20T10:00:00.000Z', stripeEventId: 'evt_1', ...extra,
  });

  it('o estorno tira o acesso; o mais antigo e o repetido não mudam o fato; no empate vence o que bloqueia', async () => {
    expect((await repository.getActiveSubscription(grupo))?.paymentReversedAt).toBeUndefined();
    await repository.recordPaymentMovement(estorno());
    expect((await repository.getActiveSubscription(grupo))?.paymentReversedAt).toBe('2026-12-20T10:00:00.000Z');
    await repository.recordPaymentMovement(estorno({ blocks: false, amountCents: 100, occurredAt: '2026-12-19T10:00:00.000Z', stripeEventId: 'evt_velho' }));
    await repository.recordPaymentMovement(estorno({ blocks: false, amountCents: 100, stripeEventId: 'evt_empate' }));
    await repository.recordPaymentMovement(estorno());
    expect(await repository.listPaymentMovements(sub)).toEqual([estorno()]);
    await repository.recordPaymentMovement(estorno({ kind: 'payment', reference: `in_novo_${run}`, blocks: false, invoiceId: undefined as never, billingReason: 'subscription_cycle', occurredAt: '2026-12-21T10:00:00.000Z' }));
    expect((await repository.getActiveSubscription(grupo))?.paymentReversedAt).toBeUndefined();
  });

  it('RLS: outra empresa não vê os movimentos; sem a chave o app não grava nem apaga', async () => {
    const ler = (scope: { tenantId: string; companyId: string }) => context.database.withTenantScope(scope, async (tx) => (await tx.execute('SELECT reference FROM public.billing_payment_movements')).rows.length);
    expect(await ler(grupo)).toBe(2);
    expect(await ler(outro)).toBe(0);
    await expect(context.database.withTenantScope(grupo, (tx) => tx.execute(`UPDATE public.billing_payment_movements SET blocks = false`)))
      .resolves.toMatchObject({ rowCount: 0 });
    await expect(context.database.withTenantScope(grupo, (tx) => tx.execute(`DELETE FROM public.billing_payment_movements`))).rejects.toThrow();
  });

  it('a empresa adicional enxerga só os ids do próprio grupo', async () => {
    expect(await repository.listSubscribedCompanyIds(filial)).toEqual([grupo.companyId]);
    expect(await repository.listSubscribedCompanyIds(outro)).toEqual([]);
  });

  it('cota do grupo: duas empresas no último lugar ao mesmo tempo, só uma emite; a de outro grupo não entra na conta', async () => {
    const terceira = { tenantId: grupo.tenantId, companyId: `mov-d-${run}` };
    const limits = new PlanLimitService(repository);
    const key = 'fiscalDocumentsPerMonth' as const;
    const limite = PLAN_LIMITS.starter[key];
    // O mês é do teste (longe do corrente), para cada rodada começar do zero.
    for (let rodada = 0; rodada < 6; rodada += 1) {
      const now = new Date(Date.UTC(2020, rodada, 10));
      await limits.consume({ ...grupo, key, amount: limite - 1, now });
      const saidas = await Promise.allSettled([filial, terceira].map((scope) => limits.consume({ ...scope, key, now })));
      expect(saidas.map((item) => item.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect((saidas.find((item) => item.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
      for (const scope of [grupo, filial, terceira]) expect(await limits.monthlyUsage({ ...scope, key, now })).toBe(limite);
    }
  });

  it('cancelamento confirmado: no fim do período grava só a marca; na hora encerra; outra empresa não alcança', async () => {
    const escopo = { tenantId: `mov-x-${run}`, companyId: `mov-e-${run}` };
    const now = new Date().toISOString();
    const fim = new Date(Date.now() + 25 * DAY).toISOString();
    const customer = await repository.saveCustomer({ id: randomUUID(), ...escopo, status: 'active', metadata: {}, createdAt: now, updatedAt: now });
    const { id: subscriptionId } = await repository.saveSubscription({
      id: randomUUID(), ...escopo, billingCustomerId: customer.id, planId: (await repository.getPlanByCode('starter'))!.id, stripeSubscriptionId: `sub_can_${run}`, status: 'active', interval: 'monthly',
      currentPeriodStart: now, currentPeriodEnd: fim, cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    });
    const service = new SubscriptionService(repository, { cancelSubscription: async (_id, { atPeriodEnd }) => ({ ended: !atPeriodEnd }) });
    await expect(service.cancelSubscription({ ...outro, subscriptionId })).rejects.toMatchObject({ statusCode: 404 });
    expect(await service.cancelSubscription({ ...escopo, subscriptionId, cancelAtPeriodEnd: true })).toMatchObject({ cancelAtPeriodEnd: true, accessEndsAt: fim });
    const marcada = await repository.getSubscriptionById({ ...escopo, subscriptionId });
    expect(marcada).toMatchObject({ status: 'active', cancelAtPeriodEnd: true, currentPeriodEnd: fim });
    expect(marcada?.canceledAt).toBeUndefined();
    await service.cancelSubscription({ ...escopo, subscriptionId, cancelAtPeriodEnd: false });
    expect(await repository.getSubscriptionById({ ...escopo, subscriptionId })).toMatchObject({ status: 'canceled', cancelAtPeriodEnd: false, canceledAt: expect.any(String) });
  });
  it('usuários do grupo: conta pessoas diferentes das outras empresas da mesma assinatura, sem contador, sem saídos e sem outro grupo', async () => {
    const tenantId = randomUUID();
    const [paga, adicional, propria] = [randomUUID(), randomUUID(), randomUUID()];
    const alheio = { tenantId: randomUUID(), companyId: randomUUID() };
    const no = (scope: { tenantId: string; companyId: string }) => admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [scope.tenantId, scope.companyId]);
    const now = new Date().toISOString();
    for (const scope of [{ tenantId, companyId: paga }, { tenantId, companyId: adicional }, { tenantId, companyId: propria }, alheio]) {
      await no(scope);
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Teste', 'active')", [scope.companyId, scope.tenantId, `mov-${scope.companyId}`]);
    }
    for (const companyId of [paga, propria]) {
      const customer = await repository.saveCustomer({ id: randomUUID(), tenantId, companyId, status: 'active', metadata: {}, createdAt: now, updatedAt: now });
      await repository.saveSubscription({
        id: randomUUID(), tenantId, companyId, billingCustomerId: customer.id, planId: (await repository.getPlanByCode('starter'))!.id, stripeSubscriptionId: `sub_grp_${companyId}`, status: 'active', interval: 'monthly',
        currentPeriodStart: now, currentPeriodEnd: new Date(Date.now() + 25 * DAY).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
      });
    }
    const pessoa = async (scope: { tenantId: string; companyId: string }, userId: string, role = 'member', status = 'active') => {
      await no(scope);
      await admin.query('INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, $6)', [randomUUID(), scope.tenantId, scope.companyId, `${userId}-${run}`, role, status]);
    };
    await pessoa({ tenantId, companyId: paga }, 'dona', 'owner');
    await pessoa({ tenantId, companyId: paga }, 'vendedor');
    await pessoa({ tenantId, companyId: paga }, 'convidado', 'member', 'invited');
    await pessoa({ tenantId, companyId: paga }, 'contador', 'accountant');
    await pessoa({ tenantId, companyId: paga }, 'saiu', 'member', 'suspended');
    await pessoa({ tenantId, companyId: adicional }, 'dona', 'owner');
    await pessoa({ tenantId, companyId: propria }, 'outra-assinatura');
    await pessoa(alheio, 'de-outro-grupo');
    const usadas = (companyId: string, payerCompanyId: string) => repository.groupUsage({ tenantId, companyId, payerCompanyId, kind: 'users', exemptRoles: ['accountant'] });
    expect(await usadas(adicional, paga)).toBe(2); // vendedor e convidado; a dona já ocupa a vaga dela na adicional
    expect(await usadas(paga, paga)).toBe(0); // a única pessoa da adicional é a dona, que já conta aqui
    // Dizer que quem paga é a empresa de outro grupo não traz ninguém dele.
    expect(await usadas(adicional, alheio.companyId)).toBe(0);
    expect(await repository.groupUsage({ tenantId, companyId: adicional, payerCompanyId: paga, kind: 'whatsappNumbers', exemptRoles: [] })).toBe(0);
    await no({ tenantId, companyId: paga });
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Teste', 'active')", [tenantId, `mov-${tenantId}`]);
    await admin.query("INSERT INTO public.evolution_tenant_instances (tenant_id, company_id, instance_name) VALUES ($1, $2, $3)", [tenantId, paga, `mov-${run}`]);
    expect(await repository.groupUsage({ tenantId, companyId: adicional, payerCompanyId: paga, kind: 'whatsappNumbers', exemptRoles: [] })).toBe(1);
  });

  it('as funções do grupo são só do app: PUBLIC não executa, e o caminho de busca é fixo', async () => {
    const { rows } = await admin.query(`SELECT p.proname AS nome, has_function_privilege('dz23_app', p.oid, 'EXECUTE') AS app, has_function_privilege('dz23_scheduler', p.oid, 'EXECUTE') AS agendador,
      EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS publico, p.proconfig::text AS config
      FROM pg_proc p WHERE p.proname IN ('billing_group_usage', 'billing_subscribed_company_ids') ORDER BY 1`);
    expect(rows).toEqual(['billing_group_usage', 'billing_subscribed_company_ids'].map((nome) => ({ nome, app: true, agendador: false, publico: false, config: '{search_path=pg_catalog}' })));
  });

  const pedir = async (email: string, documento: string) => {
    const id = randomUUID();
    expect(await claims.start({ id, emailHmac: hmac(email), documentHmac: hmac(documento), codeHash: hmac(id), now: new Date(), expiresAt: new Date(Date.now() + 900_000) })).toBe(true);
    return { id, emailHmac: hmac(email), documentHmac: hmac(documento), codeHash: hmac(id), now: new Date(), reservedUntil: new Date(Date.now() + DAY) };
  };

  it('dez pedidos ao mesmo tempo para o mesmo documento: um só reserva', async () => {
    const pedidos = await Promise.all(Array.from({ length: 10 }, (_, i) => pedir(`p${i}`, 'doc-1')));
    const respostas = await Promise.all(pedidos.map((item) => claims.reserve(item)));
    expect(respostas.filter((item) => item === 'reserved')).toHaveLength(1);
    expect(respostas.filter((item) => item === 'used')).toHaveLength(9);
  });

  it('o código vale uma vez e tem 5 tentativas; o teste dado não volta atrás, e a reentrega do mesmo checkout passa', async () => {
    const pedido = await pedir('e1', 'doc-2');
    for (let i = 0; i < 5; i += 1) expect(await claims.reserve({ ...pedido, codeHash: hmac('errado') })).toBe('invalid');
    expect(await claims.reserve(pedido)).toBe('invalid');

    const bom = await pedir('e1', 'doc-2');
    expect(await claims.reserve(bom)).toBe('reserved');
    expect(await claims.reserve(bom)).toBe('invalid');
    const checkoutSessionId = `cs_${run}`;
    await claims.bindCheckout({ id: bom.id, checkoutSessionId });
    expect(await claims.grant({ id: bom.id, checkoutSessionId: 'cs_outra', now: new Date() })).toBe(false);
    expect(await claims.grant({ id: bom.id, checkoutSessionId, now: new Date() })).toBe(true);
    expect(await claims.grant({ id: bom.id, checkoutSessionId, now: new Date() })).toBe(true);
    await claims.release(bom.id);
    expect(await claims.reserve(await pedir('e1', 'doc-3'))).toBe('used');
    expect(await claims.reserve(await pedir('e2', 'doc-2'))).toBe('used');
  });

  it('refazer o pedido troca a reserva: o checkout antigo não dá mais teste', async () => {
    const primeiro = await pedir('e4', 'doc-4');
    await claims.reserve(primeiro);
    await claims.bindCheckout({ id: primeiro.id, checkoutSessionId: `cs_a_${run}` });
    expect(await claims.reserve(await pedir('e4', 'doc-4'))).toBe('reserved');
    expect(await claims.grant({ id: primeiro.id, checkoutSessionId: `cs_a_${run}`, now: new Date() })).toBe(false);
  });

  it('a contestação encerrada no mesmo segundo vale mais que o aviso de abertura, em qualquer ordem', async () => {
    const aberta = estorno({ kind: 'dispute', reference: `dp_${run}`, occurredAt: '2026-12-19T10:00:00.000Z', stripeEventId: 'evt_a' });
    const ganha = { ...aberta, blocks: false, settled: true, stripeEventId: 'evt_b' };
    for (const aviso of [aberta, ganha, aberta]) await repository.recordPaymentMovement(aviso);
    expect((await repository.listPaymentMovements(sub)).filter((item) => item.kind === 'dispute')).toMatchObject([{ blocks: false, settled: true }]);
  });

  it('teto por domínio: seis pedidos ao mesmo tempo, três entram; o app só enxerga teste começado', async () => {
    const domainHmac = hmac('dominio-1');
    const pedidos = await Promise.all(Array.from({ length: 6 }, (_, i) => pedir(`d${i}`, `doc-d${i}`)));
    const respostas = await Promise.all(pedidos.map((item) => claims.reserve({ ...item, domainHmac })));
    expect(respostas.filter((item) => item === 'reserved')).toHaveLength(3);
    expect(respostas.filter((item) => item === 'limited')).toHaveLength(3);
    const daqui40dias = new Date(Date.now() + 40 * DAY);
    const depois = await pedir('d9', 'doc-d9');
    await admin.query("UPDATE public.billing_trial_claims SET expires_at = now() + interval '50 days' WHERE id = $1", [depois.id]);
    expect(await claims.reserve({ ...depois, domainHmac, now: daqui40dias, reservedUntil: new Date(daqui40dias.getTime() + DAY) })).toBe('reserved');
  });

  it('pausa da geração: uma aberta por empresa, invisível para outra, o app não apaga, e a confirmação acumula', async () => {
    const pauses = new PostgresGenerationPauses(context.database);
    const now = new Date('2027-01-10T15:00:00.000Z');
    const [a, b] = await Promise.all([pauses.open(grupo, now), pauses.open(grupo, now)]);
    expect(a.id).toBe(b.id);
    expect(await pauses.latest(filial)).toBeUndefined();
    expect(await pauses.hasSources(grupo)).toBe(false);
    await pauses.confirm(grupo, a.id, ['contrato:x'], 'dona');
    expect((await pauses.latest(grupo))?.confirmedItems).toEqual([]); // ainda parada: não há o que confirmar
    expect(await pauses.resume(grupo, a.id, { now, today: '2027-01-10' })).toMatchObject({ resumedOn: '2027-01-10' });
    await pauses.confirm(grupo, a.id, ['contrato:x', 'contrato:y'], 'dona');
    await pauses.confirm(grupo, a.id, ['contrato:y', 'contrato:z'], 'dona');
    expect((await pauses.latest(grupo))?.confirmedItems).toEqual(['contrato:x', 'contrato:y', 'contrato:z']);
    await expect(context.database.withTenantScope(grupo, (tx) => tx.execute('DELETE FROM public.billing_generation_pauses'))).rejects.toThrow();
  });

  it('a migração dos limites e da pausa: o down recusa com pausa registrada; vazia, desce e sobe de novo', async () => {
    const scripts = path.resolve(__dirname, '../api/src/database/migration/scripts');
    const nome = '20261229000320_billing_limites_e_pausa_da_geracao.sql';
    const [up, down] = [readFileSync(path.join(scripts, nome), 'utf8'), readFileSync(path.join(scripts, 'down', nome), 'utf8')];
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT s');
      await expect(admin.query(down)).rejects.toThrow(/DOWN_HAS_PAUSES/u);
      await admin.query('ROLLBACK TO SAVEPOINT s');
      await admin.query('DELETE FROM public.billing_generation_pauses');
      await admin.query(down);
      expect((await admin.query("SELECT to_regclass('public.billing_generation_pauses') AS t")).rows[0].t).toBeNull();
      await admin.query(up);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('RLS forçada, nada para PUBLIC e só o necessário para o app; o agendador não lê', async () => {
    const privilegios = async (role: string, table: string) => (await admin.query(
      `SELECT array_agg(p ORDER BY p) FILTER (WHERE has_table_privilege($1, $2, p)) AS p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p`, [role, `public.${table}`])).rows[0].p;
    expect(await privilegios('dz23_app', 'billing_payment_movements')).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    expect(await privilegios('dz23_app', 'billing_trial_claims')).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);
    expect(await privilegios('dz23_app', 'billing_generation_pauses')).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    for (const table of ['billing_payment_movements', 'billing_trial_claims', 'billing_generation_pauses']) {
      expect(await privilegios('dz23_scheduler', table)).toBeNull();
      expect((await admin.query('SELECT relrowsecurity AND relforcerowsecurity AS ok FROM pg_class WHERE oid = $1::regclass', [`public.${table}`])).rows[0].ok).toBe(true);
    }
  });

  /** Um "servidor": app HTTP, repositório e conexões próprios sobre o mesmo banco. */
  const servidor = async (stripeSubscriptionId: string) => {
    const database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    const { billing } = segBilling({
      repository: new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(database)),
      payments: { [`pi_${stripeSubscriptionId}`]: { stripeSubscriptionId, invoiceId: `in_0_${stripeSubscriptionId}`, periodEnd: new Date(Date.now() + 25 * DAY).toISOString() } },
    });
    const { app, close } = await buildTestApp({}, { billing, licenseGate: 'real', ...accessTestMemberData() });
    return { app, close: async () => { await close(); await database.shutdown(); } };
  };
  const gravar = async (app: Awaited<ReturnType<typeof servidor>>['app']) =>
    (await sendAs(app, 'dono-1', { method: 'POST', url: '/api/parties', payload: { kind: 'person', name: 'Teste' } })).statusCode;
  const assinar = async (id: string) => {
    const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
    const now = new Date().toISOString();
    await encerrarAssinaturas();
    const customer = await repository.getCustomerByCompany(scope.tenantId, scope.companyId)
      ?? await repository.saveCustomer({ id: randomUUID(), ...scope, status: 'active', metadata: {}, createdAt: now, updatedAt: now });
    await repository.saveSubscription({
      id: randomUUID(), ...scope, billingCustomerId: customer.id, planId: (await repository.getPlanByCode('starter'))!.id, stripeSubscriptionId: id, status: 'active', interval: 'monthly',
      currentPeriodStart: now, currentPeriodEnd: new Date(Date.now() + 25 * DAY).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    });
  };

  it('dois avisos do mesmo pagamento ao mesmo tempo, em servidores e conexões diferentes: um fato só, sem acesso', async () => {
    const rodadas = 6;
    for (let rodada = 0; rodada < rodadas; rodada += 1) {
      const id = `sub_par_${run}_${rodada}`;
      await assinar(id);
      const [a, b] = await Promise.all([servidor(id), servidor(id)]);
      try {
        const at = Date.now() - HORA;
        const dados = { charge: `ch_${id}`, intent: `pi_${id}` };
        const total = avisoDeEstorno({ ...dados, at });
        // O mesmo aviso nos dois, o parcial mais antigo da mesma cobrança e o pagamento original atrasado, tudo junto.
        const respostas = await Promise.all([
          avisar(a.app, total), avisar(b.app, total),
          avisar(a.app, avisoDeEstorno({ ...dados, at: at - 60_000, refunded: 100 })),
          avisar(b.app, faturaPaga({ invoice: `in_0_${id}`, at: at - DIA, stripeSubscriptionId: id })),
        ]);
        expect(respostas.filter((item) => ![200, 409].includes(item.statusCode)).map((item) => item.body)).toEqual([]);
        expect(respostas.slice(0, 2).some((item) => item.statusCode === 200)).toBe(true);
        const movimentos = await repository.listPaymentMovements(id);
        expect(movimentos.filter((item) => item.kind === 'refund')).toMatchObject([{ blocks: true, amountCents: 7_990 }]);
        const trilha = await admin.query("SELECT count(*)::int AS n FROM public.webhook_events WHERE stripe_event_id = $1 AND status = 'processed'", [total.id]);
        expect(trilha.rows[0].n).toBe(1);
        expect([await gravar(a.app), await gravar(b.app)]).toEqual([402, 402]);
      } finally {
        await Promise.all([a.close(), b.close()]);
      }
    }
  }, 120_000);

  it('o servidor reinicia entre o estorno e o pedido seguinte: continua sem gravar, e lendo; o pagamento novo devolve', async () => {
    const id = `sub_rei_${run}`;
    await assinar(id);
    const antes = await servidor(id);
    try {
      expect(await gravar(antes.app)).not.toBe(402);
      expect((await avisar(antes.app, avisoDeEstorno({ charge: `ch_${id}`, intent: `pi_${id}`, at: Date.now() - HORA }))).statusCode).toBe(200);
    } finally {
      await antes.close();
    }
    const depois = await servidor(id);
    try {
      expect(await gravar(depois.app)).toBe(402);
      expect((await sendAs(depois.app, 'dono-1', { method: 'GET', url: '/api/parties?role=customer' })).statusCode).toBe(200);
      expect((await avisar(depois.app, faturaPaga({ invoice: `in_1_${id}`, stripeSubscriptionId: id }))).statusCode).toBe(200);
      expect(await gravar(depois.app)).not.toBe(402);
    } finally {
      await depois.close();
    }
  }, 60_000);

  it('estorno sem ligação aparece para a administração até o reenvio concluir; assinatura desconhecida não trava o aviso', async () => {
    const id = `sub_pen_${run}`;
    const s = await servidor(id);
    const pendentes = async () => (await listPendingBillingNotices(context.database, 'master')).filter((item) => item.id.endsWith(run));
    const aviso = avisoDeEstorno({ id: `evt_pen_${run}`, intent: 'pi_sem_ligacao' });
    try {
      expect((await avisar(s.app, aviso)).json()).toMatchObject({ data: { processed: false, reasonCode: 'STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION' } });
      expect(await pendentes()).toMatchObject([{ id: aviso.id, type: 'charge.refunded', reason: 'STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION' }]);
      // O mesmo aviso reenviado, agora com a ligação; a assinatura ainda não existe no DZ23.
      expect((await avisar(s.app, { ...aviso, data: { object: { ...aviso.data.object, payment_intent: `pi_${id}` } } })).statusCode).toBe(200);
      expect(await pendentes()).toEqual([]);
      expect(await repository.listPaymentMovements(id)).toMatchObject([{ kind: 'refund', blocks: true }]);
      // Um aviso que ficou sem conclusão só vira pendência depois de uma hora; fora do escopo da administração, nada aparece.
      const parado = async (evento: string, horas: number) => admin.query(
        "INSERT INTO public.webhook_events (id, stripe_event_id, event_type, status, payload_hash, created_at) VALUES (gen_random_uuid(), $1, 'invoice.paid', 'received', 'x', now() - make_interval(hours => $2))", [evento, horas]);
      await parado(`evt_velho_${run}`, 2);
      await parado(`evt_novo_${run}`, 0);
      expect((await pendentes()).map((item) => item.id)).toEqual([`evt_velho_${run}`]);
      expect((await context.database.withTenantScope(grupo, (tx) => tx.execute('SELECT id FROM public.webhook_events'))).rows).toEqual([]);
      const concluidos = await context.database.withPlatformScope('master', (tx) => tx.execute("SELECT id FROM public.webhook_events WHERE status <> 'received'"));
      expect(concluidos.rows).toEqual([]);
    } finally {
      await s.close();
    }
  }, 60_000);

  it('a migração dos avisos pendentes desce e sobe de novo', async () => {
    const scripts = path.resolve(__dirname, '../api/src/database/migration/scripts');
    const nome = '20261229000330_billing_avisos_pendentes_na_administracao.sql';
    const [up, down] = [readFileSync(path.join(scripts, nome), 'utf8'), readFileSync(path.join(scripts, 'down', nome), 'utf8')];
    const tem = async () => (await admin.query("SELECT count(*)::int AS n FROM pg_policy WHERE polname = 'webhook_events_platform_pending_select'")).rows[0].n;
    await admin.query('BEGIN');
    try {
      await admin.query(down);
      expect(await tem()).toBe(0);
      await admin.query(up);
      expect(await tem()).toBe(1);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('o down recusa enquanto houver registro; vazio, desce e sobe de novo', async () => {
    const scripts = path.resolve(__dirname, '../api/src/database/migration/scripts');
    const nome = '20261229000310_billing_movimentos_e_teste_gratis.sql';
    const up = readFileSync(path.join(scripts, nome), 'utf8');
    const down = readFileSync(path.join(scripts, 'down', nome), 'utf8');
    await admin.query('BEGIN');
    await expect(admin.query(down)).rejects.toThrow(/DOWN_HAS_MOVEMENTS/u);
    await admin.query('ROLLBACK');
    await admin.query('BEGIN');
    try {
      await admin.query('DELETE FROM public.billing_payment_movements');
      await expect((async () => { await admin.query('SAVEPOINT s'); await admin.query(down); })()).rejects.toThrow(/DOWN_HAS_TRIALS/u);
      await admin.query('ROLLBACK TO SAVEPOINT s');
      await admin.query('DELETE FROM public.billing_trial_claims');
      await admin.query(down);
      expect((await admin.query("SELECT to_regclass('public.billing_trial_claims') AS t")).rows[0].t).toBeNull();
      await admin.query(up);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
