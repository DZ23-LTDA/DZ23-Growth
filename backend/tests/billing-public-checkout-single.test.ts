import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BillingProvisioningService,
  BillingService,
  ConsentOriginRecorder,
  InMemoryBillingProvisioningRepository,
  InMemoryBillingRepository,
  InMemoryTrialClaimRepository,
  NullProvisioningEmailSender,
  TrialClaimService,
  TrialHasher,
  createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';
import { buildTestApp } from './helpers/app.js';
import { STRIPE_TEST_SECRET, avisar } from './helpers/billing-stripe-events.js';
import { validEnv } from './helpers/env.js';
import { PRECOS_ENV, StripePlanFake } from './helpers/stripe-plan-fake.js';

/** Contratação pelo site, antes de existir conta: um checkout vivo por e-mail. Stripe simulada; nenhuma chamada externa. */
const lugar = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return lugar.client; }) }));

const ORIGEM = 'https://app.dz23.com.br';
const CNPJ = '11.222.333/0001-81';
let stripe: StripePlanFake;
let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
beforeEach(() => { stripe = new StripePlanFake(); lugar.client = stripe.client; });
afterEach(async () => { await context?.close(); context = undefined; vi.restoreAllMocks(); });

async function abrir() {
  const repository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(ConfigService.fromEnv(validEnv(PRECOS_ENV)).env), subscriptions: [] });
  const contas = new InMemoryBillingProvisioningRepository();
  let codigo = '';
  const reservas = new InMemoryTrialClaimRepository();
  const provisioning = new BillingProvisioningService({
    repository: contas, billingRepository: repository, passwordVerifier: {} as never, emailSender: new NullProvisioningEmailSender(), appPublicUrl: ORIGEM,
    consentOrigins: new ConsentOriginRecorder({ save: async () => undefined }, 'chave-de-teste-com-mais-de-32-caracteres'),
    trialClaims: new TrialClaimService({
      repository: reservas, hasher: new TrialHasher('chave-de-teste-com-mais-de-32-caracteres'),
      sender: { sendTrialCode: async (carta) => { codigo = carta.code; return { status: 'sent' }; } },
    }),
  });
  const billing = new BillingService(repository, {
    stripeWebhookSecret: STRIPE_TEST_SECRET, provisioning, checkoutGateway: new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository }),
  });
  context = await buildTestApp({ ...PRECOS_ENV, APP_PUBLIC_URL: ORIGEM, RATE_LIMIT_MAX: '5000' }, { billing, billingProvisioning: provisioning });
  const { app } = context;
  const contratar = async (ownerEmail: string, extra: Record<string, unknown> = { trial: false }) => {
    const response = await app.inject({
      method: 'POST', url: '/api/billing/checkout/public-session',
      payload: {
        ownerEmail, ownerName: 'Pessoa Teste', companyName: 'Empresa Teste', planCode: 'business', interval: 'monthly',
        successUrl: `${ORIGEM}/checkout/success`, cancelUrl: `${ORIGEM}/checkout/cancel`,
        consents: { termsVersion: LEGAL_DOCUMENT_VERSIONS.terms, privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy, acceptedAt: new Date(Date.now() - 60_000).toISOString() },
        ...extra,
      },
    });
    const body = response.json() as { data?: { checkoutSessionId: string }; error?: { code: string } };
    return { status: response.statusCode, id: body.data?.checkoutSessionId ?? '', code: body.error?.code };
  };
  const pedirCodigo = async (ownerEmail: string) => {
    const pedido = await app.inject({ method: 'POST', url: '/api/billing/checkout/trial-verification', payload: { ownerEmail, document: CNPJ } });
    return { id: (pedido.json() as { data: { verificationId: string } }).data.verificationId, code: codigo };
  };
  const comCodigo = (ownerEmail: string, trialVerification: { id: string; code: string }) => contratar(ownerEmail, { document: CNPJ, trialVerification });
  return {
    contratar, pedirCodigo, comCodigo, repository, reservas, provisioning, contas,
    /** O caminho do teste grátis: pede o código, lê a carta e começa. */
    testar: async (ownerEmail: string) => comCodigo(ownerEmail, await pedirCodigo(ownerEmail)),
    avisar: async (event: Record<string, unknown>) => (await avisar(app, event)).statusCode,
    conta: (email: string) => contas.findUserByEmail(email),
    abertas: () => [...stripe.sessoes.values()].filter((sessao) => sessao.status === 'open').map((sessao) => sessao.id),
  };
}

describe('contratar pelo site: um checkout vivo por e-mail', () => {
  it('recomeçar encerra o anterior: só o último pode ser pago, e a conta nasce com uma assinatura', async () => {
    const t = await abrir();
    const primeira = await t.contratar('dona@loja.com.br');
    const segunda = await t.contratar(' Dona@Loja.com.br ');
    expect([primeira.status, segunda.status]).toEqual([200, 200]);
    expect(t.abertas()).toEqual([segunda.id]);
    expect(() => stripe.pagarCheckout(primeira.id)).toThrow();
    expect(await t.avisar(stripe.pagarCheckout(segunda.id))).toBe(200);
    expect(await t.conta('dona@loja.com.br')).toBeDefined();
    expect(stripe.cobrando()).toEqual(['price_business_monthly']);
  });

  it('dois cliques ao mesmo tempo: sobra uma sessão aberta', async () => {
    const t = await abrir();
    await Promise.all([t.contratar('dona@loja.com.br'), t.contratar('dona@loja.com.br'), t.contratar('dona@loja.com.br')]);
    expect(t.abertas()).toHaveLength(1);
  });

  it('o checkout de outro e-mail continua aberto', async () => {
    const t = await abrir();
    const [uma, outra] = [await t.contratar('dona@loja.com.br'), await t.contratar('dono@oficina.com.br')];
    expect(t.abertas()).toEqual([uma.id, outra.id]);
  });

  it('já pago, com a conta ainda por nascer: não abre outro, e o aviso da Stripe cria a conta', async () => {
    const t = await abrir();
    const primeira = await t.contratar('dona@loja.com.br');
    const aviso = stripe.pagarCheckout(primeira.id);
    expect(await t.contratar('dona@loja.com.br')).toMatchObject({ status: 409, code: 'BILLING_CHECKOUT_ALREADY_PAID' });
    expect(t.abertas()).toEqual([]);
    expect(await t.avisar(aviso)).toBe(200);
    expect(await t.conta('dona@loja.com.br')).toBeDefined();
    expect(stripe.cobrando()).toHaveLength(1);
  });

  it('teste grátis já confirmado: pedir outro não tira a reserva de quem confirmou', async () => {
    const t = await abrir();
    const aviso = stripe.pagarCheckout((await t.testar('dona@loja.com.br')).id);
    expect(await t.testar('dona@loja.com.br')).toMatchObject({ status: 409, code: 'BILLING_CHECKOUT_ALREADY_PAID' });
    expect(await t.avisar(aviso)).toBe(200);
    expect(await t.conta('dona@loja.com.br')).toBeDefined();
  });

  it('pago no instante em que ia ser encerrado: vale o pagamento', async () => {
    const t = await abrir();
    const primeira = await t.contratar('dona@loja.com.br');
    const { expire } = stripe.client.checkout.sessions;
    stripe.client.checkout.sessions.expire = (async (...args: Parameters<typeof expire>) => { stripe.pagarCheckout(primeira.id); return expire(...args); }) as typeof expire;
    expect(await t.contratar('dona@loja.com.br')).toMatchObject({ status: 409, code: 'BILLING_CHECKOUT_ALREADY_PAID' });
    expect(t.abertas()).toEqual([]);
  });

  it.each(['checkout.sessions.retrieve', 'checkout.sessions.expire'])('Stripe sem resposta em %s: 503, e nenhuma outra sessão abre', async (metodo) => {
    const t = await abrir();
    const primeira = await t.contratar('dona@loja.com.br');
    stripe.falha = { metodo, quando: 'antes' };
    expect(await t.contratar('dona@loja.com.br')).toMatchObject({ status: 503, code: 'BILLING_CHECKOUT_NOT_CONFIRMED' });
    expect(t.abertas()).toEqual([primeira.id]);
    expect((await t.contratar('dona@loja.com.br')).status).toBe(200);
    expect(t.abertas()).toHaveLength(1);
  });

  it('abrir o checkout tem prazo e não repete sozinho; sem resposta, diz que nada foi cobrado', async () => {
    const t = await abrir();
    stripe.falha = { metodo: 'checkout.sessions.create', quando: 'antes' };
    expect(await t.contratar('dona@loja.com.br')).toMatchObject({ status: 503, code: 'BILLING_CHECKOUT_NOT_CONFIRMED' });
    const criar = stripe.chamadas.find((chamada) => chamada.metodo === 'checkout.sessions.create')!;
    expect(criar.options?.maxNetworkRetries).toBe(0);
    expect(criar.options?.timeout).toBeGreaterThan(0);
    expect(criar.options?.timeout).toBeLessThanOrEqual(10_000);
  });
});

describe('teste grátis: toda sessão que alguém recebeu e ainda aceita conclusão vira conta', () => {
  const EMAIL = 'dona@loja.com.br';
  type Bancada = Awaited<ReturnType<typeof abrir>>;
  const concluir = async (t: Bancada, id: string) => {
    expect(await t.avisar(stripe.pagarCheckout(id))).toBe(200);
    expect(await t.conta(EMAIL)).toBeDefined();
    expect(stripe.cobrando()).toHaveLength(1);
  };
  /** Sem conta e sem cobrança; ou uma conta e uma assinatura. */
  const emDia = async (t: Bancada) => expect([0, 1].includes(stripe.cobrando().length) && Boolean(await t.conta(EMAIL)) === (stripe.cobrando().length === 1)).toBe(true);

  const PASSOS = ['checkout.sessions.retrieve', 'checkout.sessions.expire', 'checkout.sessions.create', 'confirm', 'reserve', 'recordCurrentCheckout', 'bindCheckout'] as const;
  /** O passo não responde: antes de acontecer, ou depois de já ter acontecido. */
  const semResposta = (t: Bancada, passo: (typeof PASSOS)[number], quando: 'antes' | 'depois') => {
    if (passo.startsWith('checkout.')) { stripe.falha = { metodo: passo, quando }; return; }
    const alvo = (passo === 'recordCurrentCheckout' ? t.repository : t.reservas) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const real = alvo[passo]!.bind(alvo);
    vi.spyOn(alvo, passo).mockImplementationOnce(async (...args) => {
      if (quando === 'depois') await real(...args);
      throw new Error('sem resposta do banco');
    });
  };

  it.each(PASSOS.flatMap((passo) => (['antes', 'depois'] as const).map((quando) => [passo, quando] as const)))('recomeçar com %s sem resposta (%s): o que ficou aberto com a pessoa ainda vira conta', async (passo, quando) => {
    const t = await abrir();
    const primeira = await t.testar(EMAIL);
    semResposta(t, passo, quando);
    const segunda = await t.testar(EMAIL);
    const entregues = [primeira.id, segunda.id].filter((id) => id && t.abertas().includes(id));
    expect(entregues.length).toBeLessThanOrEqual(1);
    if (entregues[0]) return concluir(t, entregues[0]);
    const terceira = await t.testar(EMAIL);
    expect(terceira.status).toBe(200);
    return concluir(t, terceira.id);
  });

  it.each(PASSOS)('concluído por outra aba logo antes de %s: a conta nasce, e nada cobra a mais', async (passo) => {
    const t = await abrir();
    const primeira = await t.testar(EMAIL);
    const pedido = await t.pedirCodigo(EMAIL);
    let aviso: Record<string, unknown> | undefined;
    const tentar = () => { try { aviso ??= stripe.pagarCheckout(primeira.id); } catch { /* já encerrado: ninguém conclui */ } };
    const [alvo, nome] = passo.startsWith('checkout.') ? [stripe.client.checkout.sessions, passo.split('.')[2]!] : [passo === 'recordCurrentCheckout' ? t.repository : t.reservas, passo];
    const metodos = alvo as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const real = metodos[nome]!.bind(metodos);
    vi.spyOn(metodos, nome).mockImplementationOnce(async (...args) => { tentar(); return real(...args); });
    const segunda = await t.comCodigo(EMAIL, pedido);
    if (!aviso) { expect(segunda.status).toBe(200); return concluir(t, segunda.id); }
    expect(segunda).toMatchObject({ status: 409, code: 'BILLING_CHECKOUT_ALREADY_PAID' });
    expect(await t.avisar(aviso)).toBe(200);
    expect(await t.conta(EMAIL)).toBeDefined();
    return emDia(t);
  });

  it('duas abas, cada uma com o seu código, e a primeira demora: sobra uma sessão aberta, e ela vira conta', async () => {
    const t = await abrir();
    const [primeiro, segundo] = [await t.pedirCodigo(EMAIL), await t.pedirCodigo(EMAIL)];
    const real = t.provisioning.ensurePublicCheckoutAllowed.bind(t.provisioning);
    let seguir = () => {}; const espera = new Promise<void>((resolve) => { seguir = resolve; });
    let chegar = () => {}; const naPorta = new Promise<void>((resolve) => { chegar = resolve; });
    vi.spyOn(t.provisioning, 'ensurePublicCheckoutAllowed').mockImplementationOnce(async (input) => { chegar(); await espera; return real(input); });
    const abaLenta = t.comCodigo(EMAIL, primeiro);
    await naPorta;
    const abaRapida = t.comCodigo(EMAIL, segundo);
    await Promise.race([abaRapida, new Promise((resolve) => { setTimeout(resolve, 1_000); })]);
    seguir();
    await Promise.all([abaLenta, abaRapida]);
    const abertas = t.abertas();
    expect(abertas).toHaveLength(1);
    await concluir(t, abertas[0] as string);
  });

  it('o mesmo e-mail escrito de outro jeito: o checkout que perdeu a reserva é encerrado', async () => {
    const t = await abrir();
    const primeira = await t.testar(EMAIL);
    const segunda = await t.testar('dona+loja@loja.com.br');
    expect(segunda.status).toBe(200);
    expect(t.abertas()).toEqual([segunda.id]);
    expect(() => stripe.pagarCheckout(primeira.id)).toThrow();
  });

  it('a reserva que não ficou ligada à sessão: nada é entregue, e a sessão é encerrada', async () => {
    const t = await abrir();
    const ligar = t.reservas.bindCheckout.bind(t.reservas);
    vi.spyOn(t.reservas, 'bindCheckout').mockImplementationOnce(async (input) => { await t.reservas.release(input.id); return ligar(input); });
    expect(await t.testar(EMAIL)).toMatchObject({ status: 503, id: '', code: 'BILLING_TRIAL_RESERVATION_LOST' });
    expect(t.abertas()).toEqual([]);
    await concluir(t, (await t.testar(EMAIL)).id);
  });

  it('código errado não mexe no checkout aberto', async () => {
    const t = await abrir();
    const primeira = await t.testar(EMAIL);
    const { id, code } = await t.pedirCodigo(EMAIL);
    expect(await t.comCodigo(EMAIL, { id, code: code === '000000' ? '000001' : '000000' })).toMatchObject({ status: 400, code: 'BILLING_TRIAL_CODE_INVALID' });
    expect(t.abertas()).toEqual([primeira.id]);
    await concluir(t, primeira.id);
  });

  it('quem já é cliente: com o e-mail provado, lê que já tem acesso; sem provar, a resposta é a mesma de qualquer código errado', async () => {
    const t = await abrir();
    await t.avisar(stripe.pagarCheckout((await t.contratar(EMAIL)).id));
    // A pessoa criou a senha pelo convite.
    (await t.conta(EMAIL) as { status: string }).status = 'active';
    const convite = await t.contas.getOpenOnboardingByOwnerEmail(EMAIL);
    await t.contas.markOnboardingCompleted({ id: convite!.id, tenantId: convite!.tenantId!, companyId: convite!.companyId!, consumedAt: new Date() });
    const { id, code } = await t.pedirCodigo(EMAIL);
    expect(await t.comCodigo(EMAIL, { id, code: code === '000000' ? '000001' : '000000' })).toMatchObject({ status: 400, code: 'BILLING_TRIAL_CODE_INVALID' });
    expect(await t.comCodigo(EMAIL, { id, code })).toMatchObject({ status: 409, code: 'BILLING_ONBOARDING_EMAIL_ALREADY_REGISTERED' });
  });
});
