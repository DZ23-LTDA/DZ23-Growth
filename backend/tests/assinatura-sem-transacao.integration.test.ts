import { randomInt, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { DrizzleBillingPersistenceClient } from '../api/src/billing/repositories/billing.database-client.js';
import { DrizzleBillingRepository } from '../api/src/billing/repositories/billing.persistence.js';
import { StripeCheckoutService } from '../api/src/billing/checkout/stripe-checkout.service.js';
import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';
import { PlanChangeService } from '../api/src/billing/subscriptions/plan-change.service.js';
import { BillingService } from '../api/src/billing/billing.service.js';
import { SubscriptionService } from '../api/src/billing/subscriptions/subscription.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { normalizeError } from '../api/src/core/errors.js';
import { HELD_IDLE_MS } from '../api/src/database/held-connection.js';
import { DatabaseService } from '../api/src/database/index.js';
import { ensureBillingPlansAsMigrator } from './helpers/billing-plans-migrator.js';
import { STRIPE_TEST_SECRET, assinado } from './helpers/billing-stripe-events.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { pontosDeQueda, vigiarComandos, vigiarTransacoes } from './helpers/queda-no-meio.js';
import { StripePlanFake } from './helpers/stripe-plan-fake.js';

const lugar = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return lugar.client; }) }));

/*
 * Assinatura do DZ23 no PostgreSQL, com a Stripe simulada: nenhuma chamada à Stripe com transação aberta; e a queda em CADA comando do banco e em
 * CADA chamada à Stripe, antes e depois de ela fazer, seguida da repetição do pedido, termina com uma cobrança só.
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const comBanco = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);
const DIA = 86_400_000;
type Escopo = { tenantId: string; companyId: string };
type Queda = { onde: 'banco' | 'stripe'; numero: number; quando: 'antes' | 'depois' };

comBanco('assinatura: a Stripe fora da transação', () => {
  const usuario = decodeURIComponent(new URL(appUrl ?? 'postgresql://ninguem@localhost/x').username);
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let repository: DrizzleBillingRepository;
  let gateway: StripeNodeBillingGateway;
  let stripe: StripePlanFake;
  let transacoes: ReturnType<typeof vigiarTransacoes>;
  const comTransacao: string[] = [];

  const novaStripe = (): void => {
    stripe = new StripePlanFake(randomInt(1e12));
    const { chamadas } = stripe;
    const anotar = chamadas.push.bind(chamadas);
    chamadas.push = (...novas) => { if (transacoes.abertas() > 0) comTransacao.push(novas[0]!.metodo); return anotar(...novas); };
    lugar.client = stripe.client;
    gateway = new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository });
  };

  beforeAll(async () => {
    await admin.connect();
    await ensureBillingPlansAsMigrator(migrationUrl!, ['starter', 'business']);
    await admin.query("UPDATE public.plans SET stripe_price_monthly_id = 'price_' || code || '_monthly' WHERE code IN ('starter', 'business')");
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl!, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    repository = new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(database));
  }, 60_000);
  beforeEach(() => { transacoes = vigiarTransacoes(usuario); comTransacao.length = 0; novaStripe(); });
  afterEach(() => { transacoes.parar(); });
  afterAll(async () => { await database?.shutdown(); await admin.end(); });

  async function assinante(): Promise<Escopo & { id: string; subscriptionId: string }> {
    const escopo = { tenantId: `sem-t-${randomUUID()}`, companyId: `sem-c-${randomUUID()}` };
    const id = `sub_sem_${randomUUID()}`;
    const inicio = Date.now() - 5 * DIA;
    const now = new Date(inicio).toISOString();
    stripe.criar({ id, price: 'price_starter_monthly', inicio: Math.floor(inicio / 1000) });
    const cliente = await repository.saveCustomer({ id: randomUUID(), ...escopo, status: 'active', metadata: {}, createdAt: now, updatedAt: now });
    const subscriptionId = randomUUID();
    await repository.saveSubscription({
      id: subscriptionId, ...escopo, billingCustomerId: cliente.id, planId: (await repository.getPlanByCode('starter'))!.id, stripeSubscriptionId: id, status: 'active', interval: 'monthly',
      currentPeriodStart: now, currentPeriodEnd: new Date(stripe.assinaturas.get(id)!.items.data[0]!.current_period_end * 1000).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    });
    return { ...escopo, id, subscriptionId };
  }

  /** Cada ponto de queda de uma operação: todo comando do banco e toda chamada à Stripe. */
  async function emCadaQueda<I>(preparar: () => Promise<I>, fazer: (input: I) => Promise<unknown>, conferir: (input: I, ponto: string) => Promise<void>): Promise<number> {
    const modelo = await preparar();
    const antes = stripe.chamadas.length;
    const leitura = vigiarComandos(usuario, null);
    try { await fazer(modelo); } finally { leitura.parar(); }
    const comandos = leitura.comandos();
    const chamadas = stripe.chamadas.length - antes;
    await conferir(modelo, 'sem queda');
    const pontos: Queda[] = [
      ...pontosDeQueda(comandos).map(({ comando, quando }): Queda => ({ onde: 'banco', numero: comando, quando })),
      ...Array.from({ length: chamadas }, (_, indice): Queda[] => [{ onde: 'stripe', numero: indice + 1, quando: 'antes' }, { onde: 'stripe', numero: indice + 1, quando: 'depois' }]).flat(),
    ];
    for (const queda of pontos) {
      const ponto = JSON.stringify(queda);
      novaStripe();
      const input = await preparar();
      if (queda.onde === 'stripe') stripe.falhaNa = { chamada: stripe.chamadas.length + queda.numero, quando: queda.quando };
      const vigia = vigiarComandos(usuario, queda.onde === 'banco' ? { comando: queda.numero, quando: queda.quando } : null);
      const erro = await fazer(input).then(() => null, (falha: unknown) => falha).finally(() => vigia.parar());
      if (queda.onde === 'banco') expect(vigia.houve(), ponto).toBe(true);
      if (erro) expect(normalizeError(erro).message, ponto).not.toMatch(/query|select|connection/iu);
      await fazer(input);
      await conferir(input, ponto);
    }
    return pontos.length;
  }

  it('troca de plano: uma cobrança da diferença, com queda em qualquer ponto', { timeout: 280_000 }, async () => {
    const troca = { planCode: 'business', interval: 'monthly' } as const;
    const servico = () => new PlanChangeService(repository, gateway);
    const pontos = await emCadaQueda(async () => {
      const quem = await assinante();
      const previa = await servico().preview({ tenantId: quem.tenantId, companyId: quem.companyId, ...troca });
      return { quem, pedido: { tenantId: quem.tenantId, companyId: quem.companyId, ...troca, amountNowCents: previa.amountNowCents, prorationDate: previa.prorationDate! } };
    }, ({ pedido }) => servico().change(pedido), async ({ quem, pedido }, ponto) => {
      expect(stripe.pagas().filter((fatura) => fatura.motivo === 'subscription_update'), ponto).toEqual([{ motivo: 'subscription_update', cents: pedido.amountNowCents }]);
      expect(stripe.cobrando(), ponto).toEqual(['price_business_monthly']);
      expect((await repository.getActiveSubscription(quem))?.planId, ponto).toBe((await repository.getPlanByCode('business'))!.id);
      expect((await repository.getPlanIntent(quem.id))?.open, ponto).toBe(false);
    });
    expect(pontos).toBeGreaterThan(30);
    expect(comTransacao).toEqual([]);
  });

  it('contratação: só um endereço de pagamento entregue continua valendo, com queda em qualquer ponto', { timeout: 200_000 }, async () => {
    const entregues = new Map<string, string[]>();
    const pontos = await emCadaQueda(async () => {
      const empresa = { tenantId: `sem-t-${randomUUID()}`, companyId: `sem-c-${randomUUID()}` };
      const pedir = async () => {
        const { checkoutSessionId } = await new StripeCheckoutService(repository, gateway, new PlanChangeService(repository, gateway))
          .createCheckoutSession({ ...empresa, planCode: 'business', interval: 'monthly', successUrl: 'http://localhost:5173/ok', cancelUrl: 'http://localhost:5173/nao' });
        entregues.set(empresa.companyId, [...(entregues.get(empresa.companyId) ?? []), checkoutSessionId]);
      };
      // Já havia uma sessão aberta: a nova precisa encerrá-la.
      await pedir();
      return { empresa, pedir };
    }, ({ pedir }) => pedir(), async ({ empresa }, ponto) => {
      const dela = entregues.get(empresa.companyId)!;
      expect(dela.filter((id) => stripe.sessoes.get(id)?.status === 'open'), ponto).toEqual([dela.at(-1)]);
    });
    expect(pontos).toBeGreaterThan(8);
    expect(comTransacao).toEqual([]);
  });

  it('cancelamento e conferência também falam com a Stripe sem transação aberta', { timeout: 60_000 }, async () => {
    const quem = await assinante();
    const planos = new PlanChangeService(repository, gateway);
    await planos.refresh(quem, { withStatus: true });
    await planos.status(quem);
    await new SubscriptionService(repository, gateway, planos).cancelSubscription({ tenantId: quem.tenantId, companyId: quem.companyId, subscriptionId: quem.subscriptionId, cancelAtPeriodEnd: true });
    expect(stripe.assinaturas.get(quem.id)!.cancel_at_period_end).toBe(true);
    expect(stripe.chamadas.length).toBeGreaterThanOrEqual(4);
    expect(comTransacao).toEqual([]);
  });

  it('a trava continua valendo entre servidores, e cai com a conexão', { timeout: 30_000 }, async () => {
    const outro = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl!, DATABASE_POOL_MAX: '2' })));
    try {
      const chave = `teste:${randomUUID()}`;
      const passos: string[] = [];
      let abrir = (): void => undefined;
      const porta = new Promise<void>((resolve) => { abrir = resolve; });
      let entrou = (): void => undefined;
      const dentro = new Promise<void>((resolve) => { entrou = resolve; });
      const primeiro = database.withSessionLock(chave, async () => { passos.push('entrou 1'); entrou(); await porta; passos.push('saiu 1'); });
      await dentro;
      const segundo = outro.withSessionLock(chave, async () => { passos.push('entrou 2'); });
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      expect(passos).toEqual(['entrou 1']);
      abrir();
      await Promise.all([primeiro, segundo]);
      expect(passos).toEqual(['entrou 1', 'saiu 1', 'entrou 2']);
      const falha = new Error('caiu no meio');
      await expect(database.withSessionLock(chave, async () => { throw falha; })).rejects.toBe(falha);
      await outro.withSessionLock(chave, async () => undefined);
    } finally {
      await outro.shutdown();
    }
  });

  /** Outra máquina: pool próprio, portão próprio. */
  const outraMaquina = (extra: Record<string, string> = {}) => new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl!, DATABASE_POOL_MAX: '4', ...extra })));
  const pausa = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
  const porta = () => { let abrir = (): void => undefined; const aberta = new Promise<void>((resolve) => { abrir = resolve; }); return { aberta, abrir }; };
  /** As conexões que pediram uma trava de sessão, na ordem. */
  function vigiarTravas() {
    const original = Client.prototype.query;
    const travas: Client[] = [];
    Client.prototype.query = function (this: Client, ...args: unknown[]) {
      if (/pg_advisory_lock\(/u.test(String((args[0] as { text?: string })?.text ?? args[0]))) travas.push(this);
      return (original as unknown as (...rest: unknown[]) => unknown).apply(this, args);
    } as never;
    return { travas, parar: () => { Client.prototype.query = original; } };
  }

  it.each([2, 3].flatMap((pedidos) => [false, true].map((semEncerrar) => [pedidos, semEncerrar] as const)))(
    '%i pedidos, e quem tem a trava perde a conexão do banco no meio (encerrar falha: %s): um endereço vale, e uma assinatura cobra', { timeout: 60_000 }, async (pedidos, semEncerrar) => {
      const outro = outraMaquina();
      const vigia = vigiarTravas();
      try {
        stripe.cliente = `cus_${randomUUID()}`;
        const empresa = { tenantId: `sem-t-${randomUUID()}`, companyId: `sem-c-${randomUUID()}` };
        const repositorios = [repository, new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(outro))];
        const maquinas = repositorios.map((item) => new BillingService(item, { stripeWebhookSecret: STRIPE_TEST_SECRET, checkoutGateway: new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: item }) }));
        const entregues: string[] = [];
        const pedir = (maquina: 0 | 1) => maquinas[maquina]!
          .createCheckoutSession({ ...empresa, planCode: 'business', interval: 'monthly', successUrl: 'http://localhost:5173/ok', cancelUrl: 'http://localhost:5173/nao' })
          .then((aberta) => { entregues.push(aberta.checkoutSessionId); return 'entregue'; }, (falha: { code?: string }) => falha.code);
        const { create } = stripe.client.checkout.sessions;
        const [feita, responder] = [porta(), porta()];
        let primeira = true;
        stripe.client.checkout.sessions.create = (async (...args: Parameters<typeof create>) => {
          const daPrimeira = primeira;
          primeira = false;
          const sessao = await create(...args);
          if (daPrimeira) { feita.abrir(); await responder.aberta; }
          return sessao;
        }) as typeof create;
        if (semEncerrar) stripe.client.checkout.sessions.expire = (async () => { throw Object.assign(new Error('sem resposta'), { type: 'StripeConnectionError' }); }) as typeof stripe.client.checkout.sessions.expire;
        const atrasada = pedir(0);
        await feita.aberta;
        (vigia.travas[0] as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
        expect(await pedir(1)).toBe('entregue');
        responder.abrir();
        expect(await atrasada).toBe('BILLING_CHECKOUT_REPLACED');
        // O terceiro encerra a vigente e abre a dele; se encerrar não funciona, ele não abre nada.
        if (pedidos === 3) expect(await pedir(1)).toBe(semEncerrar ? 'BILLING_CHECKOUT_NOT_CONFIRMED' : 'entregue');
        const abertas = [...stripe.sessoes.values()].filter((sessao) => sessao.status === 'open').map((sessao) => String(sessao.id));
        expect(abertas.filter((id) => entregues.includes(id))).toEqual([entregues.at(-1)]);
        expect(abertas).toHaveLength(semEncerrar ? 2 : 1);
        // Todas as que ainda aceitam são pagas, e o aviso de cada uma chega pela outra máquina.
        const fins: Array<string | undefined> = [];
        for (const id of abertas) {
          const { payload, signature } = assinado(stripe.pagarCheckout(id));
          const fim = await maquinas[1]!.webhooks.process({ rawBody: payload, signatureHeader: signature });
          fins.push(fim.reasonCode ?? fim.status);
        }
        expect(fins.sort()).toEqual(semEncerrar ? ['BILLING_CHECKOUT_NOT_CURRENT', 'processed'] : ['processed']);
        expect(stripe.cobrando()).toEqual(['price_business_monthly']);
        expect(stripe.assinaturas.get(`sub_${entregues.at(-1)!}`)!.status).toBe('active');
        expect([...stripe.faturas.values()].filter((fatura) => fatura.estornada)).toHaveLength(semEncerrar ? 1 : 0);
        expect(comTransacao).toEqual([]);
      } finally {
        vigia.parar();
        await outro.shutdown();
      }
    });

  it('dois pedidos do site gravam ao mesmo tempo sobre a mesma sessão anterior: um só fica vigente', { timeout: 30_000 }, async () => {
    const email = `vigente-${randomUUID()}@loja.com.br`;
    const gravar = (checkoutSessionId: string, anterior?: string, atraso = 0) => repository.recordCurrentCheckout({
      id: randomUUID(), tenantId: 'public_checkout', eventType: 'public_checkout_session_created', status: 'recorded', metadata: { checkoutSessionId, ownerEmail: email }, createdAt: new Date(Date.now() + atraso).toISOString(),
    }, anterior);
    const ids = [1, 2, 3, 4].map((n) => `cs_${n}_${randomUUID()}`);
    const primeiros = await Promise.all(ids.map((id) => gravar(id)));
    expect(primeiros.filter(Boolean)).toHaveLength(1);
    const vigente = ids[primeiros.indexOf(true)]!;
    expect((await repository.getLatestPublicCheckout(email.toUpperCase()))?.checkoutSessionId).toBe(vigente);
    const novos = [5, 6, 7].map((n) => `cs_${n}_${randomUUID()}`);
    const segundos = await Promise.all(novos.map((id) => gravar(id, vigente, 1_000)));
    expect(segundos.filter(Boolean)).toHaveLength(1);
    expect((await repository.getLatestPublicCheckout(email))?.checkoutSessionId).toBe(novos[segundos.indexOf(true)]);
  });

  it.each(['trava da assinatura', 'decidir e agir depois'])('máquina congelada não prende a trava: %s', { timeout: 60_000 }, async (modo) => {
    const outro = outraMaquina();
    const vigia = vigiarTravas();
    const sair = porta();
    try {
      const chave = `teste:${randomUUID()}`;
      const entrou = porta();
      const dentro = async () => { entrou.abrir(); await sair.aberta; };
      const presa = (modo === 'trava da assinatura' ? database.withSessionLock(chave, dentro)
        : database.withTenantScopeThen({ tenantId: 't', companyId: 'c' }, async (_tx, hold) => hold(chave, 'exclusive'), dentro)).catch(() => undefined);
      await entrou.aberta;
      // Congelada: a conexão continua aberta, e dela não sai mais nada.
      const congelada = vigia.travas[0]! as unknown as { query: unknown };
      congelada.query = () => new Promise(() => undefined);
      const inicio = Date.now();
      await outro.withSessionLock(chave, async () => undefined);
      const espera = Date.now() - inicio;
      console.info(`trava de máquina congelada (${modo}): a outra entrou em ${espera} ms`);
      expect(espera).toBeGreaterThan(5_000);
      expect(espera).toBeLessThan(12_000);
      // Ao descongelar, a conexão perdida sai do pool sem prender quem a devolve.
      sair.abrir();
      await Promise.race([presa, pausa(8_000).then(() => { throw new Error('a devolução ficou presa'); })]);
      await database.withSessionLock(chave, async () => undefined);
    } finally {
      sair.abrir();
      vigia.parar();
      await outro.shutdown();
    }
  });

  it('trabalho mais demorado que o prazo não perde a trava, e a conexão volta ao pool como veio', { timeout: 60_000 }, async () => {
    const outro = outraMaquina({ DATABASE_LOCK_TIMEOUT: '1000' });
    const um = outraMaquina({ DATABASE_POOL_MAX: '2' });
    try {
      const chave = `teste:${randomUUID()}`;
      await um.withSessionLock(chave, async () => {
        await pausa(HELD_IDLE_MS + 2_500);
        await expect(outro.withSessionLock(chave, async () => undefined)).rejects.toMatchObject({ code: '55P03' });
      });
      const { rows } = await um.withTenantScope({ tenantId: 't', companyId: 'c' }, (tx) => tx.execute(sql`SELECT pg_catalog.current_setting('idle_session_timeout') AS prazo`));
      expect(rows).toEqual([{ prazo: '0' }]);
      await outro.withSessionLock(chave, async () => undefined);
    } finally {
      await um.shutdown();
      await outro.shutdown();
    }
  });
});
