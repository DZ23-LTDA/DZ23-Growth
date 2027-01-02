import { createHash, randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DrizzleTrialClaimRepository, PlanLimitService, SubscriptionService } from '../api/src/billing/index.js';
import { PostgresGenerationPauses } from '../api/src/billing/generation-gate/postgres-generation-gate.js';
import { DrizzleBillingPersistenceClient } from '../api/src/billing/repositories/billing.database-client.js';
import { DrizzleBillingRepository } from '../api/src/billing/repositories/billing.persistence.js';
import { StripeCheckoutService } from '../api/src/billing/checkout/stripe-checkout.service.js';
import { listCompaniesForPaymentCheck, workerPaymentCheck } from '../api/src/billing/payments/payment-check.job.js';
import { listDuplicateSubscriptions, listPaidTimeLeft, listPendingBillingNotices, listUnreleasedPayments, readPaymentCheckDelay } from '../api/src/billing/webhooks/pending-billing-notices.js';
import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PLAN_LIMITS, PLAN_PRICES_CENTS } from '../shared/src/plan-matrix.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { ensureBillingPlansAsMigrator } from './helpers/billing-plans-migrator.js';
import { DIA, HORA, avisar, estorno as avisoDeEstorno, faturaPaga, segBilling } from './helpers/billing-stripe-events.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { PRECOS_ENV, StripePlanFake } from './helpers/stripe-plan-fake.js';

import { movementReplaces, type PaymentMovement } from '../api/src/billing/payment-movements.js';
import type { BillingRepository, PaymentReleaseTrail } from '../api/src/billing/repositories/billing.repository.js';

const lugar = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return lugar.client; }) }));

/** Movimentos de pagamento, testes grátis usados e empresas com assinatura no Postgres real (papel dz23_app, RLS). */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const schedulerUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL']);
const DAY = 86_400_000;
const hmac = (value: string) => createHash('sha256').update(`${run}:${value}`).digest('hex');
const run = randomUUID().slice(0, 8);
const now0 = Date.now();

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
    context = await buildTestApp({ DATABASE_URL: appUrl, DATABASE_SCHEDULER_URL: schedulerUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' });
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
  /** Empresas do simulador: o tempo pago delas acaba com a suíte, para o banco servir de novo. */
  const simuladas: Array<{ tenantId: string; companyId: string }> = [];
  afterAll(async () => {
    await encerrarAssinaturas();
    for (const { tenantId, companyId } of simuladas) {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [tenantId, companyId]);
      await admin.query('UPDATE public.subscriptions SET paid_until = NULL WHERE tenant_id = $1 AND company_id = $2 AND paid_until IS NOT NULL', [tenantId, companyId]);
    }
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
    // Só conferir: o certo não gasta nada, o errado gasta; na última tentativa ainda dá para reservar.
    const conferido = await pedir('e6', 'doc-6');
    for (let i = 0; i < 4; i += 1) expect(await claims.confirm({ ...conferido, codeHash: hmac('errado') })).toBe(false);
    for (let i = 0; i < 3; i += 1) expect(await claims.confirm(conferido)).toBe(true);
    expect(await claims.confirm({ ...conferido, emailHmac: hmac('outro') })).toBe(false);
    expect(await claims.reserve(conferido)).toBe('reserved');
    expect(await claims.confirm(conferido)).toBe(false);
    const esgotado = await pedir('e7', 'doc-7');
    for (let i = 0; i < 5; i += 1) expect(await claims.confirm({ ...esgotado, codeHash: hmac('errado') })).toBe(false);
    expect(await claims.confirm(esgotado)).toBe(false);

    const bom = await pedir('e1', 'doc-2');
    expect(await claims.reserve(bom)).toBe('reserved');
    expect(await claims.reserve(bom)).toBe('invalid');
    const checkoutSessionId = `cs_${run}`;
    expect(await claims.bindCheckout({ id: bom.id, checkoutSessionId })).toBe(true);
    expect(await claims.heldCheckouts(hmac('e1'))).toEqual([checkoutSessionId]);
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
    expect(await claims.bindCheckout({ id: primeiro.id, checkoutSessionId: `cs_a_${run}` })).toBe(true);
    expect(await claims.reserve(await pedir('e4', 'doc-4'))).toBe('reserved');
    // A reserva que perdeu o lugar não se liga a sessão nenhuma, e quem chamou fica sabendo.
    expect(await claims.bindCheckout({ id: primeiro.id, checkoutSessionId: `cs_b_${run}` })).toBe(false);
    expect(await claims.heldCheckouts(hmac('e4'))).toEqual([]);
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
    expect(await privilegios('dz23_app', 'billing_plan_intents')).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    expect(await privilegios('dz23_app', 'billing_payment_checks')).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    for (const table of ['billing_payment_movements', 'billing_trial_claims', 'billing_generation_pauses', 'billing_plan_intents', 'billing_payment_checks']) {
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
    const aviso = avisoDeEstorno({ id: `evt_pen_${run}`, charge: `ch_pen_${run}`, intent: 'pi_sem_ligacao' });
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
      const concluidos = await context.database.withPlatformScope('master', (tx) => tx.execute("SELECT id FROM public.webhook_events WHERE status <> 'received' AND NOT (status = 'failed' AND event_type = 'checkout.session.completed')"));
      expect(concluidos.rows).toEqual([]);
    } finally {
      await s.close();
    }
  }, 60_000);

  describe('pagamento sem acesso', () => {
    const sessao = `cs_falhou_${run}`;
    const reserva = (id: string, checkoutSessionId?: string) => ({
      stripeEventId: `${id}_${run}`, eventType: 'checkout.session.completed', payloadHash: 'x', now: new Date(), staleAfterSeconds: 600, ...(checkoutSessionId ? { checkoutSessionId } : {}),
    });
    const concluir = async (stripeEventId: string, token: string, status: 'failed' | 'processed' = 'failed') => repository.completeWebhookEvent({ token, record: {
      id: randomUUID(), stripeEventId, eventType: 'checkout.session.completed', payloadHash: 'x', status, ...(status === 'failed' ? { errorCode: 'FALHA_DE_TESTE' } : {}),
      processedAt: new Date().toISOString(), createdAt: new Date().toISOString(),
    } });
    const falhar = async (id: string, checkoutSessionId?: string) => {
      const input = reserva(id, checkoutSessionId);
      const claim = await repository.claimWebhookEvent(input);
      expect(claim.claimed && await concluir(input.stripeEventId, claim.token)).toBe(true);
      return input.stripeEventId;
    };
    const pagina = (page = 1, pageSize = 100) => listUnreleasedPayments(context.database, 'master', { page, pageSize });
    const minhas = async () => (await pagina()).items.filter((item) => item.id.endsWith(run)).map((item) => item.id);
    const envelhecer = (id: string, dias: number) => admin.query('UPDATE public.webhook_events SET created_at = now() - make_interval(days => $2) WHERE stripe_event_id = $1', [id, dias]);

    const trilha = (stripeEventId: string, outcome: string): PaymentReleaseTrail => ({
      id: randomUUID(), tenantId: 'unknown', eventType: 'payment_release_requested', status: 'recorded', metadata: { stripeEventId, outcome }, createdAt: new Date().toISOString(),
    });
    const trilhas = async (stripeEventId: string) => (await admin.query(
      "SELECT tenant_id, company_id, metadata ->> 'outcome' AS outcome FROM public.billing_events WHERE event_type LIKE 'payment_release_%' AND metadata ->> 'stripeEventId' = $1 ORDER BY created_at, id", [stripeEventId])).rows;

    beforeEach(() => admin.query("DELETE FROM public.webhook_events WHERE event_type = 'checkout.session.completed'"));

    it('só um pedido por vez reserva para liberar de novo; liberado, sai da lista', async () => {
      const id = await falhar('evt_a', sessao);
      expect((await pagina()).items).toMatchObject([{ id, reason: 'FALHA_DE_TESTE' }]);
      expect(await repository.getWebhookEvent(id)).toMatchObject({ checkoutSessionId: sessao });
      expect(await repository.claimWebhookEvent(reserva('evt_a'))).toMatchObject({ claimed: false, existing: { status: 'failed' } });
      const juntas = await Promise.all([1, 2, 3].map(() => repository.claimWebhookEvent({ ...reserva('evt_a'), retryFailed: true })));
      const ganhou = juntas.filter((item) => item.claimed);
      expect(ganhou).toHaveLength(1);
      expect(ganhou[0]!.claimed && await concluir(id, ganhou[0]!.token, 'processed')).toBe(true);
      expect(await repository.getWebhookEvent(id)).toMatchObject({ checkoutSessionId: sessao, status: 'processed' });
      expect(await minhas()).toEqual([]);
    });

    it('fica na lista sem prazo, do mais antigo ao mais novo, com o total em qualquer página', async () => {
      const ids = [];
      for (const [nome, dias] of [['evt_b', 5], ['evt_c', 400], ['evt_d', 40]] as const) {
        ids.push(await falhar(nome));
        await envelhecer(ids.at(-1)!, dias);
      }
      expect(await minhas()).toEqual([ids[1], ids[2], ids[0]]);
      expect(await pagina(2, 2)).toMatchObject({ items: [{ id: ids[0] }], total: 3 });
      expect(await pagina(9, 2)).toEqual({ items: [], total: 3, page: 9, pageSize: 2 });
    });

    it('a mesma sessão aparece uma vez, e nenhuma se outro aviso dela liberou; o de outra conta não entra', async () => {
      const primeiro = await falhar('evt_e', sessao);
      await envelhecer(primeiro, 2);
      await falhar('evt_f', sessao);
      expect(await minhas()).toEqual([primeiro]);
      const outra = await falhar('evt_g');
      await admin.query("UPDATE public.webhook_events SET error_code = 'STRIPE_WEBHOOK_OTHER_ACCOUNT' WHERE stripe_event_id = $1", [outra]);
      const terceiro = await repository.claimWebhookEvent(reserva('evt_h', sessao));
      expect(terceiro.claimed && await concluir(`evt_h_${run}`, terceiro.token, 'processed')).toBe(true);
      expect(await pagina()).toMatchObject({ items: [], total: 0 });
    });

    it('encerrar grava desfecho, motivo, quem e quando, para a sessão toda, uma vez só', async () => {
      const [um, dois] = [await falhar('evt_i', sessao), await falhar('evt_j', sessao)];
      const encerrar = () => repository.closeUnreleasedPayment({ stripeEventId: um, resolution: 'closed', reason: 'cliente desistiu', actorId: 'master', trail: trilha(um, 'closed') });
      expect((await Promise.all([encerrar(), encerrar()])).filter(Boolean)).toHaveLength(1);
      expect(await minhas()).toEqual([]);
      for (const id of [um, dois]) expect(await repository.getWebhookEvent(id)).toMatchObject({ resolution: 'closed' });
      const { rows } = await admin.query('SELECT resolution_reason, resolved_by, resolved_at IS NOT NULL AS quando FROM public.webhook_events WHERE stripe_event_id = $1', [um]);
      expect(rows).toEqual([{ resolution_reason: 'cliente desistiu', resolved_by: 'master', quando: true }]);
      await admin.query('BEGIN');
      const down = readFileSync(path.resolve(__dirname, '../api/src/database/migration/scripts/down/20261229000350_billing_desfecho_do_pagamento_e_conferencia.sql'), 'utf8');
      await expect(admin.query(down)).rejects.toThrow(/DOWN_HAS_RESOLUTIONS/u);
      await admin.query('ROLLBACK');
    });

    it('encerrado sem sessão guardada sai da lista; parado em "recebido" aparece depois de uma hora; liberado não encerra; encerrado não é reservado', async () => {
      const encerrar = (id: string) => repository.closeUnreleasedPayment({ stripeEventId: id, resolution: 'closed', reason: 'motivo', actorId: 'master', trail: trilha(id, 'closed') });
      const semSessao = await falhar('evt_l');
      expect([await encerrar(semSessao), await minhas()]).toEqual([true, []]);
      expect(await repository.claimWebhookEvent({ ...reserva('evt_l'), retryFailed: true })).toMatchObject({ claimed: false, existing: { resolution: 'closed' } });
      const parado = reserva('evt_m');
      await repository.claimWebhookEvent(parado);
      expect(await minhas()).toEqual([]);
      await envelhecer(parado.stripeEventId, 1);
      expect(await minhas()).toEqual([parado.stripeEventId]);
      const pago = await repository.claimWebhookEvent(reserva('evt_n'));
      expect(pago.claimed && await concluir(`evt_n_${run}`, pago.token, 'processed')).toBe(true);
      expect(await encerrar(`evt_n_${run}`)).toBe(false);
      expect(await repository.getWebhookEvent(`evt_n_${run}`)).not.toHaveProperty('resolution');
      expect(await trilhas(`evt_n_${run}`)).toEqual([]);
    });

    it('a trilha entra junto com o efeito, também sem empresa; sem ela, nada muda', async () => {
      const id = await falhar('evt_o');
      const recusada = { ...trilha(id, 'closed'), metadata: { stripeEventId: id } };
      const encerrar = (trail: PaymentReleaseTrail) => repository.closeUnreleasedPayment({ stripeEventId: id, resolution: 'closed', reason: 'motivo', actorId: 'master', trail });
      await expect(encerrar(recusada)).rejects.toThrow();
      expect(await repository.getWebhookEvent(id)).not.toHaveProperty('resolution');
      await expect(repository.claimWebhookEvent({ ...reserva('evt_o'), retryFailed: true, trail: recusada })).rejects.toThrow();
      expect(await repository.getWebhookEvent(id)).toMatchObject({ status: 'failed' });
      const claim = await repository.claimWebhookEvent({ ...reserva('evt_o'), retryFailed: true, trail: { ...trilha(id, 'started'), eventType: 'payment_release_started' } });
      const record = { id: randomUUID(), stripeEventId: id, eventType: 'checkout.session.completed', payloadHash: 'x', status: 'failed' as const, createdAt: new Date().toISOString() };
      await expect(repository.completeWebhookEvent({ token: claim.claimed ? claim.token : '', record: { ...record, status: 'processed' }, trail: recusada })).rejects.toThrow();
      expect(await repository.getWebhookEvent(id)).toMatchObject({ status: 'received' });
      expect(await repository.completeWebhookEvent({ token: claim.claimed ? claim.token : '', record, trail: trilha(id, 'FALHA_DE_TESTE') })).toBe(true);
      expect(await encerrar(trilha(id, 'closed'))).toBe(true);
      expect(await trilhas(id)).toEqual(['started', 'FALHA_DE_TESTE', 'closed'].map((outcome) => ({ tenant_id: 'unknown', company_id: null, outcome })));
    });

    it('fora do escopo da administração, nem lista nem encerra', async () => {
      const id = await falhar('evt_k');
      expect((await context.database.withTenantScope(grupo, (tx) => tx.execute('SELECT id FROM public.webhook_events'))).rows).toEqual([]);
      await expect(context.database.withTenantScope(grupo, (tx) => tx.execute('SELECT * FROM public.billing_unreleased_payments(10, 0)'))).rejects.toThrow();
      await expect(context.database.withTenantScope(grupo, (tx) => tx.execute("SELECT public.billing_close_unreleased_payment('x', 'closed', 'motivo')"))).rejects.toThrow();
      expect(await minhas()).toEqual([id]);
    });
  });

  it('a rotina recebe só as empresas com pagamento a conferir, e só o agendador pode perguntar', async () => {
    const empresa = (nome: string) => ({ tenantId: `conf-t-${run}`, companyId: `conf-${nome}-${run}` });
    const evento = async (nome: string, eventType: string, dias: number, metadata: object = {}) => {
      const id = randomUUID();
      await repository.recordBillingEvent({ id, ...empresa(nome), eventType: eventType as never, status: 'recorded', metadata: metadata as never, createdAt: new Date().toISOString() });
      await admin.query('UPDATE public.billing_events SET created_at = now() - make_interval(days => $2) WHERE id = $1', [id, dias]);
    };
    await evento('checkout', 'checkout_session_created', 1);
    await evento('antigo', 'checkout_session_created', 5);
    await evento('troca', 'plan_changed', 1, { outcome: 'payment_required' });
    await evento('trocou', 'plan_changed', 1, { outcome: 'applied' });
    await evento('pago', 'checkout_session_created', 1);
    const now = new Date().toISOString();
    const planId = (await repository.getPlanByCode('starter'))!.id;
    for (const [nome, fim] of [['pago', 20], ['vencida', -1], ['abandonada', -30]] as const) {
      const customer = await repository.saveCustomer({ id: randomUUID(), ...empresa(nome), status: 'active', metadata: {}, createdAt: now, updatedAt: now });
      await repository.saveSubscription({
        id: randomUUID(), ...empresa(nome), billingCustomerId: customer.id, planId, stripeSubscriptionId: `sub_conf_${nome}_${run}`, status: 'active', interval: 'monthly',
        currentPeriodStart: new Date(Date.now() - 40 * DAY).toISOString(), currentPeriodEnd: new Date(Date.now() + fim * DAY).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
      });
    }
    const lista = (await listCompaniesForPaymentCheck(context.database.getSchedulerClient(), 1000)).filter((item) => item.tenantId === `conf-t-${run}`);
    // Toda assinatura que cobra entra uma vez por dia, para achar a devolução cujo aviso se perdeu.
    expect(lista.map((item) => item.companyId).toSorted()).toEqual(['abandonada', 'checkout', 'pago', 'troca', 'vencida'].map((nome) => empresa(nome).companyId));
    for (const nome of ['abandonada', 'pago', 'vencida']) await repository.markPaymentChecked(empresa(nome));
    const depois = (await listCompaniesForPaymentCheck(context.database.getSchedulerClient(), 1000)).filter((item) => item.tenantId === `conf-t-${run}`);
    expect(depois.map((item) => item.companyId).toSorted()).toEqual(['checkout', 'troca', 'vencida'].map((nome) => empresa(nome).companyId));
    await expect(context.database.withTenantScope(grupo, (tx) => tx.execute('SELECT * FROM dz23_private.list_companies_for_payment_check(10)'))).rejects.toThrow();
  });

  it('a fila da rotina reveza: um motivo de cada vez, e quem foi conferido vai para o fim', async () => {
    const empresa = (n: number) => ({ tenantId: `fila-t-${run}`, companyId: `fila-${n}-${run}` });
    const now = new Date().toISOString();
    const planId = (await repository.getPlanByCode('starter'))!.id;
    for (const n of [1, 2, 3]) await repository.recordBillingEvent({ id: randomUUID(), ...empresa(n), eventType: 'checkout_session_created', status: 'recorded', metadata: {}, createdAt: new Date(Date.now() - n * HORA).toISOString() });
    const customer = await repository.saveCustomer({ id: randomUUID(), ...empresa(4), status: 'active', metadata: {}, createdAt: now, updatedAt: now });
    const assinatura = {
      id: randomUUID(), ...empresa(4), billingCustomerId: customer.id, planId, stripeSubscriptionId: `sub_fila_${run}`, status: 'active' as const, interval: 'monthly' as const,
      currentPeriodStart: now, currentPeriodEnd: new Date(Date.now() + 25 * DAY).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    };
    await repository.saveSubscription(assinatura);
    const fila = async (limite = 1_000) => (await listCompaniesForPaymentCheck(context.database.getSchedulerClient(), limite)).filter((item) => item.tenantId === `fila-t-${run}`).map((item) => item.companyId);
    // Conferida hoje: a vez diária dela já passou.
    await repository.markPaymentChecked(empresa(4));
    expect(await fila()).toEqual([3, 2, 1].map((n) => empresa(n).companyId));
    await repository.savePlanIntent({ stripeSubscriptionId: `sub_fila_${run}`, next: { priceId: 'price_starter_monthly', interval: 'monthly', markedAt: now }, open: true });
    // A troca pela metade entra na vez, mesmo com mais checkouts abandonados do que cabem numa rodada.
    expect((await fila()).slice(0, 2)).toContain(empresa(4).companyId);
    await repository.markPaymentChecked(empresa(3));
    expect((await fila()).filter((id) => id !== empresa(4).companyId)).toEqual([2, 1, 3].map((n) => empresa(n).companyId));
    await repository.markPaymentChecked(empresa(2));
    await repository.markPaymentChecked(empresa(1));
    expect((await fila()).filter((id) => id !== empresa(4).companyId)).toEqual([3, 2, 1].map((n) => empresa(n).companyId));
    await repository.savePlanIntent({ stripeSubscriptionId: `sub_fila_${run}`, open: false });
    expect(await fila()).not.toContain(empresa(4).companyId);
    // Assinatura encerrada não tem pedido a terminar.
    await repository.savePlanIntent({ stripeSubscriptionId: `sub_fila_${run}`, open: true });
    expect(await fila()).toContain(empresa(4).companyId);
    await repository.saveSubscription({ ...assinatura, status: 'canceled', canceledAt: now });
    expect(await fila()).not.toContain(empresa(4).companyId);
  });

  it('tempo pago com a assinatura parada: aparece para a administração, dá a vez diária, e só ela vê', async () => {
    const empresa = { tenantId: `pago-t-${run}`, companyId: `pago-c-${run}` };
    const now = new Date().toISOString();
    const paidUntil = new Date(Date.now() + 90 * DAY).toISOString();
    const customer = await repository.saveCustomer({ id: randomUUID(), ...empresa, status: 'active', metadata: {}, createdAt: now, updatedAt: now });
    const encerrada = {
      id: randomUUID(), ...empresa, billingCustomerId: customer.id, planId: (await repository.getPlanByCode('starter'))!.id, stripeSubscriptionId: `sub_pago_${run}`, status: 'canceled' as const, interval: 'yearly' as const,
      currentPeriodStart: now, currentPeriodEnd: now, canceledAt: now, cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    };
    const vista = async () => (await listPaidTimeLeft(context.database, 'master')).filter((item) => item.companyId === empresa.companyId);
    const naFila = async () => (await listCompaniesForPaymentCheck(context.database.getSchedulerClient(), 1000)).some((item) => item.companyId === empresa.companyId);
    await repository.saveSubscription(encerrada);
    expect([await vista(), await naFila()]).toEqual([[], false]);
    // Contestação em aberto na que terminou: ainda pode ser ganha, então continua sendo conferida.
    await repository.recordPaymentMovement({ ...estorno({ stripeSubscriptionId: encerrada.stripeSubscriptionId, reference: `dp_pago_${run}`, billingReason: 'subscription_update' }), kind: 'dispute' });
    expect(await naFila()).toBe(true);
    await repository.saveSubscription({ ...encerrada, paidUntil });
    expect((await repository.getActiveSubscription(empresa))?.paidUntil).toBe(paidUntil);
    expect(await vista()).toEqual([{ companyId: empresa.companyId, companyName: null, stripeSubscriptionId: encerrada.stripeSubscriptionId, status: 'canceled', paidUntil }]);
    await repository.markPaymentChecked(empresa);
    expect(await naFila()).toBe(false);
    await expect(context.database.withTenantScope(empresa, (tx) => tx.execute('SELECT * FROM public.billing_paid_time_left()'))).rejects.toThrow();
    // Em dia, ou com o tempo acabado, sai da lista.
    await repository.saveSubscription({ ...encerrada, paidUntil: new Date(Date.now() - HORA).toISOString() });
    expect(await vista()).toEqual([]);
  });

  it('conferência diária parada há mais de 2 dias: aparece para a administração com a data; a que não terminou não conta como feita', async () => {
    const empresa = { tenantId: `parada-t-${run}`, companyId: `parada-c-${run}` };
    const now = new Date().toISOString();
    const ha = (dias: number) => new Date(Date.now() - dias * DAY).toISOString();
    const customer = await repository.saveCustomer({ id: randomUUID(), ...empresa, status: 'active', metadata: {}, createdAt: now, updatedAt: now });
    const assinatura = {
      id: randomUUID(), ...empresa, billingCustomerId: customer.id, planId: (await repository.getPlanByCode('starter'))!.id, stripeSubscriptionId: `sub_parada_${run}`, status: 'active' as const, interval: 'yearly' as const,
      currentPeriodStart: now, currentPeriodEnd: new Date(Date.now() + 90 * DAY).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    };
    await repository.saveSubscription(assinatura);
    // Outros arquivos dividem o banco: a empresa daqui é a mais antiga de todas, e a conta é a diferença.
    const nasceu = async (quando: string) => {
      await admin.query('BEGIN');
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [empresa.tenantId, empresa.companyId]);
      const { rowCount } = await admin.query('UPDATE public.subscriptions SET created_at = $2 WHERE stripe_subscription_id = $1', [assinatura.stripeSubscriptionId, quando]);
      await admin.query('COMMIT');
      expect(rowCount).toBe(1);
    };
    const conferida = (quando: string | null) => admin.query('UPDATE public.billing_payment_checks SET confirmed_at = $2 WHERE company_id = $1', [empresa.companyId, quando]);
    const visto = () => readPaymentCheckDelay(context.database, 'master');
    const outras = (await visto()).companies;
    // Contratada hoje: ainda está no prazo.
    expect((await visto()).companies).toBe(outras);
    // Assinatura antiga e ainda sem conferência: o prazo começa na publicação da rotina, que foi agora.
    await nasceu(ha(4_000));
    expect((await visto()).companies).toBe(outras);
    // Publicada há muito tempo e a rotina nunca conferiu: aparece, desde a publicação. Vale só nesta transação.
    await admin.query('BEGIN');
    try {
      await admin.query("UPDATE public.schema_migrations SET applied_at = $1 WHERE filename = '20261229000810_billing_conferencia_parada.sql'", [ha(3_000)]);
      await admin.query("SELECT set_config('dz23.platform_actor_id', 'master', true)");
      const { rows: [row] } = await admin.query('SELECT companies, since FROM public.billing_payment_check_delay(2)');
      expect(row.companies).toBeGreaterThan(outras);
      expect(Math.round((Date.now() - new Date(row.since).getTime()) / DAY)).toBe(3_000);
    } finally {
      await admin.query('ROLLBACK');
    }
    // Conferida uma vez, há muito tempo: aparece com a data da última conferência.
    await repository.markPaymentChecked({ ...empresa, confirmed: true });
    await conferida(ha(4_000));
    expect(await visto()).toEqual({ companies: outras + 1, since: expect.any(String) });
    expect(Math.round((Date.now() - Date.parse((await visto()).since!)) / DAY)).toBe(4_000);
    // A vez passou, mas a Stripe não respondeu: continua sem conferência.
    await repository.markPaymentChecked({ ...empresa, confirmed: false });
    expect((await visto()).companies).toBe(outras + 1);
    await repository.markPaymentChecked({ ...empresa, confirmed: true });
    expect((await visto()).companies).toBe(outras);
    await repository.markPaymentChecked({ ...empresa, confirmed: false });
    expect((await visto()).companies).toBe(outras);
    await conferida(ha(1.9));
    expect((await visto()).companies).toBe(outras);
    await conferida(ha(2.1));
    expect((await visto()).companies).toBe(outras + 1);
    // Encerrada, sem tempo pago, não há o que conferir.
    await repository.saveSubscription({ ...assinatura, status: 'canceled', canceledAt: now });
    expect((await visto()).companies).toBe(outras);
    await expect(context.database.withTenantScope(empresa, (tx) => tx.execute('SELECT * FROM public.billing_payment_check_delay(2)'))).rejects.toThrow();
  });

  it('a migração da conferência parada desce e sobe de novo', async () => {
    const scripts = path.resolve(__dirname, '../api/src/database/migration/scripts');
    const nome = '20261229000810_billing_conferencia_parada.sql';
    const [up, down] = [readFileSync(path.join(scripts, nome), 'utf8'), readFileSync(path.join(scripts, 'down', nome), 'utf8')];
    const tem = async () => (await admin.query("SELECT to_regprocedure('public.billing_payment_check_delay(integer)') IS NOT NULL AS f, (SELECT count(*)::int FROM pg_attribute WHERE attrelid = 'public.billing_payment_checks'::regclass AND attname = 'confirmed_at' AND NOT attisdropped) AS c")).rows[0];
    await admin.query('BEGIN');
    try {
      expect(await tem()).toEqual({ f: true, c: 1 });
      // Com uma empresa sem conferência, o down recusa: o alerta aberto sumiria.
      const escopo = (tenant: string, company: string) => admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenant, company]);
      const conferida = (quando: string) => admin.query(`UPDATE public.billing_payment_checks SET confirmed_at = ${quando} WHERE company_id = $1`, [`parada-c-${run}`]);
      await escopo(`parada-t-${run}`, `parada-c-${run}`);
      expect((await admin.query("UPDATE public.subscriptions SET status = 'active' WHERE stripe_subscription_id = $1", [`sub_parada_${run}`])).rowCount).toBe(1);
      expect((await conferida("now() - interval '3 days'")).rowCount).toBe(1);
      await escopo('', '');
      await admin.query('SAVEPOINT s');
      await expect(admin.query(down)).rejects.toThrow(/DOWN_IN_USE/u);
      await admin.query('ROLLBACK TO SAVEPOINT s');
      await conferida('now()');
      await admin.query(down);
      expect(await tem()).toEqual({ f: false, c: 0 });
      await admin.query(up);
      expect(await tem()).toEqual({ f: true, c: 1 });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('contratar pelo site: acha só o último checkout do mesmo e-mail, sem mostrar quem contratou', async () => {
    const email = `site-${run}@loja.com.br`;
    const abrir = (ownerEmail: string, checkoutSessionId: string, createdAt: number) => repository.recordBillingEvent({
      id: randomUUID(), tenantId: 'public_checkout', eventType: 'public_checkout_session_created', status: 'recorded',
      metadata: { ownerEmail, checkoutSessionId, ownerName: 'Pessoa Teste' }, createdAt: new Date(createdAt).toISOString(),
    });
    expect(await repository.getLatestPublicCheckout(email)).toBeUndefined();
    await abrir(email, `cs_site_2_${run}`, now0 + 1);
    await abrir(email, `cs_site_1_${run}`, now0);
    await abrir(`outro-${email}`, `cs_site_3_${run}`, now0 + 2);
    expect(await repository.getLatestPublicCheckout(email)).toEqual({ checkoutSessionId: `cs_site_2_${run}`, createdAt: new Date(now0 + 1).toISOString() });
    const { rows } = await admin.query(`SELECT has_function_privilege('dz23_app', f, 'EXECUTE') AS app, proacl::text LIKE '{=X%' OR proacl::text LIKE '%,=X%' AS todos,
      prosecdef, proconfig FROM (SELECT 'public.get_latest_public_billing_checkout(text)'::regprocedure AS f) x JOIN pg_proc ON pg_proc.oid = f`);
    expect(rows).toEqual([{ app: true, todos: false, prosecdef: true, proconfig: ['search_path=pg_catalog'] }]);
  });

  it('contratar pelo site: com a trava no banco, pedidos simultâneos do mesmo e-mail deixam um checkout vivo', async () => {
    const stripe = new StripePlanFake();
    lugar.client = stripe.client;
    const checkout = new StripeCheckoutService(repository, new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: {
      getPlanByCode: async (code) => ({ ...(await repository.getPlanByCode(code))!, stripeMonthlyPriceId: 'price_starter_monthly' }),
    } as BillingRepository }));
    const aceite = new Date().toISOString();
    const contratar = (slug: string) => checkout.createPublicCheckoutSession({
      ownerEmail: `junto-${run}@loja.com.br`, ownerName: 'Pessoa Teste', companyName: 'Empresa Teste', tenantSlug: slug, companySlug: slug, planCode: 'starter', interval: 'monthly',
      successUrl: 'https://app.dz23.com.br/ok', cancelUrl: 'https://app.dz23.com.br/nao', termsAcceptedAt: aceite, termsVersion: '1', privacyAcceptedAt: aceite, privacyVersion: '1',
    });
    await Promise.all([contratar('a'), contratar('b'), contratar('c'), contratar('d')]);
    const abertas = [...stripe.sessoes.values()].filter((sessao) => sessao.status === 'open').map((sessao) => sessao.id);
    expect(stripe.sessoes.size).toBe(4);
    expect(abertas).toEqual([(await repository.getLatestPublicCheckout(`junto-${run}@loja.com.br`))!.checkoutSessionId]);
  });

  it('a migração do checkout do site desce e sobe de novo', async () => {
    const scripts = path.resolve(__dirname, '../api/src/database/migration/scripts');
    const nome = '20261229000820_billing_checkout_publico_unico.sql';
    const [up, down] = [readFileSync(path.join(scripts, nome), 'utf8'), readFileSync(path.join(scripts, 'down', nome), 'utf8')];
    const tem = async () => (await admin.query("SELECT to_regprocedure('public.get_latest_public_billing_checkout(text)') IS NOT NULL AS f, to_regclass('public.idx_billing_events_public_checkout_email') IS NOT NULL AS i")).rows[0];
    await admin.query('BEGIN');
    try {
      await admin.query(down);
      expect(await tem()).toEqual({ f: false, i: false });
      await admin.query(up);
      expect(await tem()).toEqual({ f: true, i: true });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('a migração do tempo pago desce e sobe de novo', async () => {
    const scripts = path.resolve(__dirname, '../api/src/database/migration/scripts');
    const nome = '20261229000370_billing_tempo_pago_e_conferencia_diaria.sql';
    const [up, down] = [readFileSync(path.join(scripts, nome), 'utf8'), readFileSync(path.join(scripts, 'down', nome), 'utf8')];
    const tem = async () => (await admin.query("SELECT to_regprocedure('public.billing_paid_time_left()') IS NOT NULL AS f, (SELECT count(*)::int FROM pg_attribute WHERE attrelid = 'public.subscriptions'::regclass AND attname = 'paid_until' AND NOT attisdropped) AS c")).rows[0];
    await admin.query('BEGIN');
    try {
      expect(await tem()).toEqual({ f: true, c: 1 });
      const escopo = (tenant: string, company: string) => admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenant, company]);
      const pagar = (ate: string) => admin.query(`UPDATE public.subscriptions SET paid_until = ${ate} WHERE stripe_subscription_id = $1`, [`sub_pago_${run}`]);
      // Com alguém usando tempo pago, o down recusa, mesmo sem dizer a empresa.
      await escopo(`pago-t-${run}`, `pago-c-${run}`);
      expect((await pagar("now() + interval '1 day'")).rowCount).toBe(1);
      await escopo('', '');
      await admin.query('SAVEPOINT s');
      await expect(admin.query(down)).rejects.toThrow(/DOWN_IN_USE/u);
      await admin.query('ROLLBACK TO SAVEPOINT s');
      await escopo(`pago-t-${run}`, `pago-c-${run}`);
      await pagar('NULL');
      await escopo('', '');
      await admin.query(down);
      expect(await tem()).toEqual({ f: false, c: 0 });
      await admin.query('SELECT * FROM dz23_private.list_companies_for_payment_check(10)');
      await admin.query(up);
      expect(await tem()).toEqual({ f: true, c: 1 });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('contestação encerrada guarda quando abriu e quando terminou: outro aviso do mesmo desfecho não adia, na ordem que for; o desfecho contrário vale', async () => {
    const id = `sub_aberta_${run}`;
    const fato = (extra: Partial<PaymentMovement> = {}) => estorno({
      kind: 'dispute', stripeSubscriptionId: id, reference: `dp_aberta_${run}`, blocks: false, settled: true, openedAt: '2026-12-01T10:00:00.000Z', occurredAt: '2026-12-20T10:00:00.000Z', stripeEventId: 'evt_g', ...extra,
    });
    const depois = fato({ occurredAt: '2026-12-22T10:00:00.000Z', stripeEventId: 'evt_h' });
    const guardado = async () => await repository.listPaymentMovements(id);
    for (const aviso of [depois, fato(), depois]) {
      const antes = (await guardado())[0];
      await repository.recordPaymentMovement(aviso);
      // O banco e a memória decidem igual.
      expect(await guardado()).toEqual([movementReplaces(antes, aviso) ? aviso : antes]);
    }
    expect(await guardado()).toEqual([fato()]);
    // Achada já ganha pela conferência, com a data da abertura: o aviso de verdade vale, e o de uma perda anterior chega tarde.
    const achada = fato({ reference: `dp_achada_${run}`, occurredAt: '2026-12-01T10:00:00.000Z', stripeEventId: 'evt_dz23' });
    const real = { ...achada, occurredAt: '2026-12-20T10:00:00.000Z', stripeEventId: 'evt_j' };
    for (const aviso of [achada, real, { ...achada, blocks: true, occurredAt: '2026-12-10T10:00:00.000Z', stripeEventId: 'evt_k' }, achada]) await repository.recordPaymentMovement(aviso);
    expect((await guardado()).filter((item) => item.reference === achada.reference)).toEqual([real]);
    const perdida = fato({ blocks: true, occurredAt: '2026-12-23T10:00:00.000Z', stripeEventId: 'evt_i' });
    await repository.recordPaymentMovement(perdida);
    expect((await guardado()).filter((item) => item.reference === perdida.reference)).toEqual([perdida]);
  });

  it('a migração da abertura da contestação: o down recusa com data guardada; sem nenhuma, desce e sobe de novo', async () => {
    const scripts = path.resolve(__dirname, '../api/src/database/migration/scripts');
    const nome = '20261229000380_billing_abertura_da_contestacao.sql';
    const [up, down] = [readFileSync(path.join(scripts, nome), 'utf8'), readFileSync(path.join(scripts, 'down', nome), 'utf8')];
    const tem = async () => (await admin.query("SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = 'public.billing_payment_movements'::regclass AND attname = 'opened_at' AND NOT attisdropped")).rows[0].n;
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT s');
      await expect(admin.query(down)).rejects.toThrow(/DOWN_IN_USE/u);
      await admin.query('ROLLBACK TO SAVEPOINT s');
      expect(await tem()).toBe(1);
      await admin.query('UPDATE public.billing_payment_movements SET opened_at = NULL');
      await admin.query(down);
      expect(await tem()).toBe(0);
      await admin.query(up);
      expect(await tem()).toBe(1);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('a intenção e a diferença devolvida voltam como foram gravadas; outra chave não vê', async () => {
    const id = `sub_int_${run}`;
    expect(await repository.getPlanIntent(id)).toBeUndefined();
    const cheia = {
      stripeSubscriptionId: id, next: { priceId: 'price_a', interval: 'sixMonth' as const, markedAt: '2026-12-20T10:00:00.000Z' }, now: { priceId: 'price_b', requestedAt: '2026-12-20T11:00:00.000Z' },
      open: true,
    };
    await repository.savePlanIntent(cheia);
    expect(await repository.getPlanIntent(id)).toEqual(cheia);
    await repository.savePlanIntent({ stripeSubscriptionId: id, open: false });
    expect(await repository.getPlanIntent(id)).toEqual({ stripeSubscriptionId: id, open: false });
    expect((await context.database.withTenantScope(grupo, (tx) => tx.execute('SELECT 1 FROM public.billing_plan_intents'))).rows).toEqual([]);
    const devolvida = estorno({ stripeSubscriptionId: id, reference: `ch_int_${run}`, billingReason: 'subscription_update', previousPeriodEnd: '2027-01-10T00:00:00.000Z', periodEnd: '2027-12-20T00:00:00.000Z' });
    await repository.recordPaymentMovement(devolvida);
    expect(await repository.listPaymentMovements(id)).toEqual([devolvida]);
  });

  describe('com a Stripe simulada', () => {
    let stripe: StripePlanFake;
    const configuracao = { ...PRECOS_ENV, STRIPE_SECRET_KEY: 'sk_test_redacted' };
    const cobranca = (repo: DrizzleBillingRepository) => segBilling({
      repository: repo, semAssinatura: true, precos: PRECOS_ENV, gateway: (r) => new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: r }),
    }).billing;
    const contratar = (billing: ReturnType<typeof cobranca>, scope: { tenantId: string; companyId: string }) => billing.createCheckoutSession({
      ...scope, planCode: 'business', interval: 'monthly', successUrl: 'http://localhost:5173/ok', cancelUrl: 'http://localhost:5173/nao',
    });
    const nova = () => { const empresa = { tenantId: `sim-t-${randomUUID()}`, companyId: `sim-c-${randomUUID()}` }; simuladas.push(empresa); return empresa; };

    beforeAll(async () => {
      await ensureBillingPlansAsMigrator(migrationUrl!, ['starter', 'business']);
      await admin.query("UPDATE public.plans SET stripe_price_monthly_id = 'price_' || code || '_monthly', stripe_price_yearly_id = 'price_' || code || '_yearly' WHERE code IN ('starter', 'business')");
    });
    beforeEach(() => { stripe = new StripePlanFake(randomInt(1e12)); lugar.client = stripe.client; });

    it('duas pessoas da mesma empresa contratando em servidores diferentes: uma sessão aberta', async () => {
      const outroServidor = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
      try {
        const servidores = [cobranca(repository), cobranca(new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(outroServidor)))];
        const empresa = nova();
        const pedidos = await Promise.allSettled([0, 1, 0, 1].map((n) => contratar(servidores[n]!, empresa)));
        expect(pedidos.map((pedido) => pedido.status)).toEqual(Array(4).fill('fulfilled'));
        expect([...stripe.sessoes.values()].filter((sessao) => sessao.status === 'open')).toHaveLength(1);
      } finally {
        await outroServidor.shutdown();
      }
    }, 60_000);

    /** Pagou, e gravar a assinatura falhou de vez: o acesso não saiu. */
    const pagoSemAcesso = async () => {
      const empresa = nova();
      let falhar = true;
      const repo = new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(context.database));
      const gravar = repo.saveSubscription.bind(repo);
      vi.spyOn(repo, 'saveSubscription').mockImplementation(async (item) => {
        if (falhar) throw Object.assign(new Error('falha de teste'), { code: 'FALHA_DE_TESTE', statusCode: 409 });
        return gravar(item);
      });
      const billing = cobranca(repo);
      const { app, close } = await buildTestApp(configuracao, { billing });
      const { checkoutSessionId } = await contratar(billing, empresa);
      const customer = `cus_${randomUUID()}`;
      const { data } = stripe.pagarCheckout(checkoutSessionId) as { data: { object: Record<string, unknown> } };
      Object.assign(stripe.sessoes.get(checkoutSessionId)!, { customer });
      const id = `evt_sim${randomUUID().replaceAll('-', '')}`;
      expect((await avisar(app, stripe.evento('checkout.session.completed', { ...data.object, customer }, Date.now() - HORA, id))).json()).toMatchObject({ data: { processed: false } });
      falhar = false;
      const pedir = async (url: string, payload: object = {}) => {
        const now = Math.floor(Date.now() / 1000);
        const token = await new SignJWT({ tenantId: 'tenant_1', role: 'platform_owner', allowedRoles: ['platform_owner'], allowedCompanyIds: [], isPlatformActor: true, amr: ['webauthn'], auth_time: now })
          .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('platform_owner-1').setIssuedAt(now).setExpirationTime(now + 3_600)
          .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
        const response = await app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${token}` }, payload });
        return { status: response.statusCode, code: (response.json() as { error?: { code: string } }).error?.code };
      };
      return {
        empresa, billing, close, assinatura: stripe.assinaturas.get(`sub_${checkoutSessionId}`)!,
        encerrar: () => pedir(`/api/platform/unreleased-payments/${id}/close`, { outcome: 'closed', reason: 'cliente desistiu' }),
        liberar: () => pedir(`/api/platform/webhooks/${id}/retry`),
        trilha: async () => (await admin.query("SELECT tenant_id, company_id, metadata ->> 'outcome' AS outcome, metadata ->> 'actorId' AS quem FROM public.billing_events WHERE event_type = 'payment_release_requested' AND metadata ->> 'stripeEventId' = $1 ORDER BY created_at", [id])).rows,
      };
    };

    it('encerrar pela tela: responde 200 e a trilha diz quem; de novo, já encerrado', async () => {
      const t = await pagoSemAcesso();
      try {
        expect(await t.encerrar()).toEqual({ status: 409, code: 'BILLING_CLOSE_STILL_CHARGING' });
        t.assinatura.cancel_at_period_end = true;
        expect(await t.encerrar()).toEqual({ status: 200, code: undefined });
        expect(await t.trilha()).toEqual([{ tenant_id: t.empresa.tenantId, company_id: t.empresa.companyId, outcome: 'closed', quem: 'platform_owner-1' }]);
        expect(await t.encerrar()).toEqual({ status: 409, code: 'BILLING_RELEASE_ALREADY_CLOSED' });
      } finally { await t.close(); }
    }, 60_000);

    it('liberar: a recusa diz o motivo e fica na trilha; liberado, o acesso sai', async () => {
      const t = await pagoSemAcesso();
      try {
        t.assinatura.status = 'canceled';
        expect(await t.liberar()).toEqual({ status: 409, code: 'BILLING_RELEASE_SUBSCRIPTION_ENDED' });
        t.assinatura.status = 'active';
        expect(await t.liberar()).toEqual({ status: 200, code: undefined });
        expect(await repository.getActiveSubscription(t.empresa)).toMatchObject({ status: 'active' });
        expect((await t.trilha()).map((item) => item.outcome)).toEqual(['BILLING_RELEASE_SUBSCRIPTION_ENDED', 'released']);
      } finally { await t.close(); }
    }, 60_000);

    it('aviso, "Conferir pagamento" e rotina juntos: um acesso, e nenhuma resposta de banco fora', async () => {
      for (let rodada = 0; rodada < 4; rodada += 1) {
        const t = await pagoSemAcesso();
        try {
          const respostas = await Promise.all([t.liberar(), t.billing.reconcilePayment(t.empresa).catch((error: { code: string }) => error.code), t.billing.reconcilePayment(t.empresa).catch((error: { code: string }) => error.code)]);
          expect(JSON.stringify(respostas)).not.toMatch(/BILLING_UNAVAILABLE/u);
          expect(await repository.getActiveSubscription(t.empresa)).toMatchObject({ status: 'active' });
          await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [t.empresa.tenantId, t.empresa.companyId]);
          expect((await admin.query('SELECT count(*)::int AS n FROM public.subscriptions WHERE company_id = $1', [t.empresa.companyId])).rows).toEqual([{ n: 1 }]);
        } finally { await t.close(); }
      }
    }, 90_000);

    it('contestação ganha com um mensal contratado no meio, em dois servidores ao mesmo tempo: o plano longo volta, e uma assinatura só cobra', async () => {
      const outroServidor = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
      const servidores = [repository, new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(outroServidor))].map((repo) => cobranca(repo));
      const apps = await Promise.all(servidores.map((billing) => buildTestApp(configuracao, { billing })));
      try {
        for (let rodada = 0; rodada < 4; rodada += 1) {
          const empresa = nova();
          const longo = `sub_sim_${randomUUID()}`;
          const inicio = Math.floor((Date.now() - 5 * DAY) / 1000);
          const assinatura = stripe.criar({ id: longo, price: 'price_business_yearly', inicio });
          const now = new Date().toISOString();
          const customer = await repository.saveCustomer({ id: randomUUID(), ...empresa, status: 'active', stripeCustomerId: `cus_${randomUUID()}`, metadata: {}, createdAt: now, updatedAt: now });
          await repository.saveSubscription({
            id: randomUUID(), ...empresa, billingCustomerId: customer.id, planId: (await repository.getPlanByCode('business'))!.id, stripeSubscriptionId: longo, status: 'active', interval: 'yearly',
            currentPeriodStart: new Date(inicio * 1000).toISOString(), currentPeriodEnd: new Date(assinatura.items.data[0]!.current_period_end * 1000).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
          });
          const paga = (id: string) => stripe.evento('invoice.paid', { ...stripe.faturas.get(id)!, object: 'invoice', status_transitions: { paid_at: Math.floor(Date.now() / 1000) } });
          /** Reenvia enquanto a resposta não for 200, como a Stripe. */
          const entregar = async (servidor: number, aviso: Record<string, unknown>) => {
            let resposta = '';
            for (let vez = 0; vez < 100; vez += 1) {
              const { statusCode, body } = await avisar(apps[servidor]!.app, aviso);
              if (statusCode === 200) return;
              resposta = `${statusCode} ${body}`;
              // Vez ocupada ou Stripe ainda sem confirmar: reenvia. Falha do banco, não.
              expect(resposta).not.toMatch(/BILLING_UNAVAILABLE/u);
              await new Promise((seguir) => setTimeout(seguir, 100));
            }
            throw new Error(`aviso ${String(aviso.type)} recusado: ${resposta}`);
          };
          const primeira = assinatura.latest_invoice!;
          await entregar(0, paga(primeira));
          await entregar(0, stripe.contestar(primeira, 'charge.dispute.created', 'needs_response'));
          const { checkoutSessionId } = await servidores[1]!.createCheckoutSession({ ...empresa, planCode: 'starter', interval: 'monthly', successUrl: 'http://localhost:5173/ok', cancelUrl: 'http://localhost:5173/nao' });
          const pago = stripe.pagarCheckout(checkoutSessionId) as { data: { object: Record<string, unknown> } };
          pago.data.object.customer = customer.stripeCustomerId;
          Object.assign(stripe.sessoes.get(checkoutSessionId)!, { customer: customer.stripeCustomerId });
          await entregar(1, pago);
          const mensal = stripe.assinaturas.get(`sub_${checkoutSessionId}`)!;
          expect(await repository.getActiveSubscription(empresa)).toMatchObject({ stripeSubscriptionId: mensal.id, interval: 'monthly' });
          const ganha = stripe.contestar(primeira, 'charge.dispute.closed', 'won');
          const conferir = (servidor: number) => servidores[servidor]!.reconcilePayment(empresa).catch((error: { statusCode?: number }) => { if (error.statusCode !== 503 && error.statusCode !== 409) throw error; });
          await Promise.all([entregar(0, ganha), entregar(1, ganha), entregar(1, paga(mensal.latest_invoice!)), conferir(0), conferir(1)]);
          await conferir(0);
          expect(await repository.getActiveSubscription(empresa)).toMatchObject({ stripeSubscriptionId: longo, interval: 'yearly', paidUntil: expect.any(String), cancelAtPeriodEnd: false });
          expect([assinatura.cancel_at_period_end, mensal.cancel_at_period_end]).toEqual([false, true]);
          expect((await repository.listSubscriptions(empresa)).filter((item) => item.paidUntil)).toHaveLength(1);
        }
      } finally {
        for (const { close } of apps) await close();
        await outroServidor.shutdown();
      }
    }, 120_000);
    it('a rotina do worker termina a descida que ficou pela metade e guarda quando conferiu', async () => {
      const empresa = nova();
      const id = `sub_sim_${randomUUID()}`;
      const inicio = Math.floor((Date.now() - 5 * DAY) / 1000);
      const assinatura = stripe.criar({ id, price: 'price_business_monthly', inicio });
      const now = new Date().toISOString();
      const customer = await repository.saveCustomer({ id: randomUUID(), ...empresa, status: 'active', metadata: {}, createdAt: now, updatedAt: now });
      await repository.saveSubscription({
        id: randomUUID(), ...empresa, billingCustomerId: customer.id, planId: (await repository.getPlanByCode('business'))!.id, stripeSubscriptionId: id, status: 'active', interval: 'monthly',
        currentPeriodStart: new Date(inicio * 1000).toISOString(), currentPeriodEnd: new Date(assinatura.items.data[0]!.current_period_end * 1000).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
      });
      await repository.savePlanIntent({ stripeSubscriptionId: id, next: { priceId: 'price_starter_monthly', interval: 'monthly', markedAt: now }, now: { priceId: 'price_enterprise_monthly', requestedAt: new Date(Date.now() - HORA).toISOString() }, open: true });
      const conferir = workerPaymentCheck(ConfigService.fromEnv(validEnv(configuracao)), context.database, () => {});
      expect((await conferir!()).companies).toBeGreaterThan(0);
      expect(await repository.getPlanIntent(id)).toMatchObject({ next: { priceId: 'price_starter_monthly' }, open: false });
      expect((await admin.query('SELECT count(*)::int AS n FROM public.billing_payment_checks WHERE company_id = $1', [empresa.companyId])).rows).toEqual([{ n: 1 }]);
      stripe.virarPeriodo(id);
      expect(stripe.pagas().at(-1)).toEqual({ motivo: 'subscription_cycle', cents: PLAN_PRICES_CENTS.starter.monthly });
      expect(workerPaymentCheck(ConfigService.fromEnv(validEnv({})), context.database, () => {})).toBeUndefined();
    }, 60_000);
  });

  it('a migração da intenção: o down recusa com pedido em curso ou diferença devolvida; vazia, desce e sobe de novo', async () => {
    const scripts = path.resolve(__dirname, '../api/src/database/migration/scripts');
    const nome = '20261229000360_billing_intencao_do_plano_e_conferencia.sql';
    const [up, down] = [readFileSync(path.join(scripts, nome), 'utf8'), readFileSync(path.join(scripts, 'down', nome), 'utf8')];
    const recusa = async (motivo: RegExp) => { await admin.query('SAVEPOINT s'); await expect(admin.query(down)).rejects.toThrow(motivo); await admin.query('ROLLBACK TO SAVEPOINT s'); };
    await admin.query('BEGIN');
    try {
      await admin.query("INSERT INTO public.billing_plan_intents (stripe_subscription_id, open) VALUES ('sub_down', true)");
      await recusa(/DOWN_HAS_INTENTS/u);
      await admin.query('DELETE FROM public.billing_plan_intents');
      await recusa(/DOWN_HAS_DIFFERENCES/u);
      await admin.query('UPDATE public.billing_payment_movements SET previous_period_end = NULL');
      await admin.query(down);
      expect((await admin.query("SELECT to_regclass('public.billing_plan_intents') AS a, to_regclass('public.billing_payment_checks') AS b")).rows).toEqual([{ a: null, b: null }]);
      await admin.query('SELECT * FROM dz23_private.list_companies_for_payment_check(10)');
      await admin.query(up);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('duas assinaturas cobrando na mesma empresa aparecem para a administração, e só para ela', async () => {
    const dupla = { tenantId: `mov-d-${run}`, companyId: `mov-e-${run}` };
    const now = new Date().toISOString();
    const customer = await repository.saveCustomer({ id: randomUUID(), ...dupla, status: 'active', metadata: {}, createdAt: now, updatedAt: now });
    const planId = (await repository.getPlanByCode('starter'))!.id;
    const [um, dois] = ['1', '2'].map((n) => ({
      id: randomUUID(), ...dupla, billingCustomerId: customer.id, planId, stripeSubscriptionId: `sub_dup${n}_${run}`, status: 'active' as const, interval: 'monthly' as const,
      currentPeriodStart: now, currentPeriodEnd: new Date(Date.now() + 25 * DAY).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    }));
    const vistas = async () => (await listDuplicateSubscriptions(context.database, 'master')).filter((item) => item.companyId === dupla.companyId);
    await repository.saveSubscription(um!);
    expect(await vistas()).toEqual([]);
    await repository.saveSubscription(dois!);
    const [achada] = await vistas();
    expect(achada?.stripeSubscriptionIds.toSorted()).toEqual([um!.stripeSubscriptionId, dois!.stripeSubscriptionId]);
    await expect(context.database.withTenantScope(dupla, (tx) => tx.execute('SELECT * FROM public.billing_duplicate_subscriptions()'))).rejects.toThrow();
    // Com o término marcado numa delas, não há mais cobrança em dobro.
    await repository.saveSubscription({ ...dois!, cancelAtPeriodEnd: true });
    expect(await vistas()).toEqual([]);
  });

  it.each([
    ['20261229000330_billing_avisos_pendentes_na_administracao.sql', 'webhook_events_platform_pending_select'],
    ['20261229000340_billing_pagamento_sem_acesso_e_assinatura_dupla.sql', 'webhook_events_platform_failed_checkout_select'],
  ])('a migração %s desce e sobe de novo', async (nome, politica) => {
    const scripts = path.resolve(__dirname, '../api/src/database/migration/scripts');
    const [up, down] = [readFileSync(path.join(scripts, nome), 'utf8'), readFileSync(path.join(scripts, 'down', nome), 'utf8')];
    const tem = async () => (await admin.query('SELECT count(*)::int AS n FROM pg_policy WHERE polname = $1', [politica])).rows[0].n;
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
