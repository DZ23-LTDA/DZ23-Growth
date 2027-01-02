import { afterEach, describe, expect, it } from 'vitest';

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
  browserSummary,
  createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { STRIPE_TEST_SECRET, avisar } from './helpers/billing-stripe-events.js';

import type { ConsentOrigin, PublicCheckoutSessionInput } from '../api/src/billing/index.js';

/*
 * Um teste por pessoa e por empresa. Tudo pela rota HTTP real; o código chega por um carteiro falso.
 */
const CNPJ = '11.222.333/0001-81';
const FILIAL = '11.222.333/0002-62';
const OUTRO_CNPJ = '11.444.777/0001-61';
const CPF = '529.982.247-25';
const ORIGEM = 'https://app.dz23.com.br';

type Context = Awaited<ReturnType<typeof buildTestApp>>;
let context: Context | undefined;
afterEach(async () => { await context?.close(); context = undefined; });

/** CPFs válidos e diferentes, só para teste. */
function cpf(numero: number): string {
  const base = String(100_000_000 + numero * 7_919).slice(0, 9);
  const digito = (texto: string) => {
    const resto = [...texto].reduce((soma, letra, index) => soma + Number(letra) * (texto.length + 1 - index), 0) * 10 % 11;
    return resto === 10 ? 0 : resto;
  };
  const primeiro = digito(base);
  return `${base}${primeiro}${digito(`${base}${primeiro}`)}`;
}

async function abrir(options: { correio?: boolean; aceiteForaDoAr?: boolean; semLimite?: string[]; env?: Record<string, string> } = {}) {
  const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
  const repository = new InMemoryBillingRepository({ plans, subscriptions: [] });
  const claims = new InMemoryTrialClaimRepository();
  const cartas: Array<{ to: string; code: string }> = [];
  const sessoes: PublicCheckoutSessionInput[] = [];
  const origens: ConsentOrigin[] = [];
  let agora = Date.now();
  const contas = new InMemoryBillingProvisioningRepository();
  const provisioning = new BillingProvisioningService({
    repository: contas, billingRepository: repository, passwordVerifier: {} as never, emailSender: new NullProvisioningEmailSender(), appPublicUrl: ORIGEM,
    consentOrigins: new ConsentOriginRecorder({ save: async (origem) => { if (options.aceiteForaDoAr) throw new Error('sem banco'); origens.push(origem); } }, 'chave-de-teste-com-mais-de-32-caracteres'),
    trialClaims: new TrialClaimService({
      repository: claims, hasher: new TrialHasher('chave-de-teste-com-mais-de-32-caracteres'), now: () => new Date(agora),
      ...(options.semLimite ? { exemptDomains: options.semLimite } : {}),
      sender: { sendTrialCode: async (input) => { if (options.correio === false) return { status: 'skipped' }; cartas.push(input); return { status: 'sent' }; } },
    }),
  });
  const indisponivel = async (): Promise<never> => { throw new Error('não usado no teste'); };
  const billing = new BillingService(repository, {
    stripeWebhookSecret: STRIPE_TEST_SECRET, provisioning,
    checkoutGateway: {
      createCheckoutSession: indisponivel, createPortalSession: indisponivel,
      createPublicCheckoutSession: async (input) => {
        sessoes.push(input);
        return { checkoutSessionId: `cs_${sessoes.length}`, url: 'https://checkout.stripe.test/x', provider: 'stripe' as const };
      },
    },
  });
  context = await buildTestApp({ APP_PUBLIC_URL: ORIGEM, RATE_LIMIT_MAX: '5000', ...options.env }, { billing, billingProvisioning: provisioning });
  const app = context.app;
  const pedirCodigo = (ownerEmail: string, document: string) => app.inject({ method: 'POST', url: '/api/billing/checkout/trial-verification', payload: { ownerEmail, document } });
  const contratar = (ownerEmail: string, extra: Record<string, unknown>, remoteAddress = '127.0.0.1', headers: Record<string, string> = {}) => app.inject({
    method: 'POST', url: '/api/billing/checkout/public-session', remoteAddress, headers,
    payload: {
      ownerEmail, ownerName: 'Pessoa Teste', companyName: 'Empresa Teste', planCode: 'business', interval: 'monthly',
      successUrl: `${ORIGEM}/checkout/success`, cancelUrl: `${ORIGEM}/checkout/cancel`,
      consents: { termsVersion: LEGAL_DOCUMENT_VERSIONS.terms, privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy, acceptedAt: new Date(Date.now() - 60_000).toISOString() },
      ...extra,
    },
  });
  /** O caminho honesto inteiro: pede o código, lê a carta e começa. */
  const testar = async (ownerEmail: string, document: string, remoteAddress?: string, headers?: Record<string, string>) => {
    const pedido = await pedirCodigo(ownerEmail, document);
    expect(pedido.statusCode).toBe(200);
    return contratar(ownerEmail, { document, trialVerification: { id: pedido.json().data.verificationId, code: cartas.at(-1)!.code } }, remoteAddress, headers);
  };
  const confirmar = (indice: number) => {
    const { successUrl: _s, cancelUrl: _c, ...dados } = sessoes[indice]!;
    return avisar(app, {
      id: `evt_cs_${indice}_${Math.random()}`, type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000),
      data: { object: {
        id: `cs_${indice + 1}`, object: 'checkout.session', customer: `cus_${indice}`, subscription: `sub_${indice}`, status: 'complete', payment_status: 'no_payment_required',
        metadata: { checkoutType: 'tenant_provisioning', ...dados, ...(dados.trialClaimId ? {} : { trial: 'none' }) },
      } },
    });
  };
  return { app, claims, cartas, sessoes, origens, contas, repository, pedirCodigo, contratar, testar, confirmar, avancar: (ms: number) => { agora += ms; } };
}

const codigo = (response: { json(): unknown }) => {
  const body = response.json() as { code?: string; error?: { code?: string } };
  return body.code ?? body.error?.code;
};

describe('origem do aceite dos termos', () => {
  const AGENTE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

  it('com e sem teste grátis: uma linha por sessão, com o mínimo de dado, e nada dela vai para a Stripe', async () => {
    const t = await abrir();
    expect((await t.testar('dona@exemplo-um.com.br', cpf(900), '198.51.100.23', { 'user-agent': AGENTE })).statusCode).toBe(200);
    expect((await t.contratar('dona@exemplo-dois.com.br', { trial: false }, '198.51.100.23', { 'user-agent': AGENTE })).statusCode).toBe(200);
    expect(t.origens.map((origem) => origem.checkoutSessionId)).toEqual(['cs_1', 'cs_2']);
    for (const origem of t.origens) {
      expect(origem).toMatchObject({ termsVersion: LEGAL_DOCUMENT_VERSIONS.terms, privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy, browser: 'Safari 18 no iOS', ipHmac: expect.stringMatching(/^[0-9a-f]{64}$/u) });
      expect(JSON.stringify(origem)).not.toMatch(/198\.51|Mozilla|@/u);
    }
    expect(JSON.stringify(t.sessoes)).not.toMatch(/198\.51|Mozilla|Safari|ipHmac|browser/u);
  });

  it('sem conseguir guardar a origem, a pessoa não recebe o endereço de pagamento e o teste grátis continua livre', async () => {
    const t = await abrir({ aceiteForaDoAr: true });
    for (const response of [await t.contratar('dona@exemplo-um.com.br', { trial: false }), await t.testar('dona@exemplo-dois.com.br', cpf(901))]) {
      expect(response.statusCode).toBeGreaterThanOrEqual(500);
      expect(response.body).not.toContain('checkout.stripe.test');
    }
  });

  it('o navegador vira palavras de uma lista fechada, seja qual for o texto recebido', () => {
    expect(browserSummary('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0')).toBe('Edge 131 no Windows');
    expect(browserSummary('Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0')).toBe('Firefox 130 no Linux');
    expect(browserSummary(undefined)).toBe('Navegador não identificado');
    for (let i = 0; i < 500; i += 1) {
      const text = Array.from({ length: 1 + (i % 60) }, (_, at) => String.fromCharCode(32 + ((i * 31 + at * 17) % 95))).join('') + ' Chrome/99999999 <b>dona@exemplo.test</b>';
      expect(browserSummary(text)).toMatch(/^(?:Navegador não identificado|[A-Za-z ]{4,20} \d{1,4})(?: no [A-Za-z]{3,10})?$/u);
    }
  });
});

const LIMITE = [409, 'BILLING_TRIAL_LIMIT_REACHED'];
const HORA_MS = 3_600_000;

describe('muitos testes grátis do mesmo domínio próprio ou da mesma rede', () => {
  it('caixas inventadas num domínio próprio, também com subdomínio: o 4º teste em 30 dias é recusado, com saída para contratar', async () => {
    const t = await abrir();
    const caixas = ['a@empresa-teste.com.br', 'b@empresa-teste.com.br', 'c@x1.empresa-teste.com.br', 'd@x2.empresa-teste.com.br'];
    for (const [i, email] of caixas.slice(0, 3).entries()) {
      expect((await t.testar(email, cpf(i))).statusCode, email).toBe(200);
      await t.confirmar(i);
    }
    const quarta = await t.testar(caixas[3]!, cpf(3));
    expect([quarta.statusCode, codigo(quarta)]).toEqual(LIMITE);
    expect((quarta.json() as { error?: { message?: string } }).error?.message).toMatch(/contrate|suporte/iu);
    expect(t.sessoes).toHaveLength(3);
    // A saída: contratar sem teste continua aberto, outro domínio não é afetado e a janela passa.
    expect((await t.contratar(caixas[3]!, { trial: false })).statusCode).toBe(200);
    expect((await t.testar('dona@outra-empresa.com.br', cpf(4))).statusCode).toBe(200);
    t.avancar(31 * 24 * HORA_MS);
    expect((await t.testar(caixas[3]!, cpf(3))).statusCode).toBe(200);
  });

  it('dois pedidos ao mesmo tempo não passam do limite; o domínio liberado pelo suporte passa', async () => {
    for (const semLimite of [undefined, ['empresa-teste.com.br']]) {
      const t = await abrir(semLimite ? { semLimite } : {});
      const pedidos = [];
      for (let i = 0; i < 5; i += 1) {
        const pedido = await t.pedirCodigo(`p${i}@empresa-teste.com.br`, cpf(i));
        pedidos.push({ email: `p${i}@empresa-teste.com.br`, corpo: { document: cpf(i), trialVerification: { id: pedido.json().data.verificationId, code: t.cartas.at(-1)!.code } } });
      }
      const respostas = await Promise.all(pedidos.map((item) => t.contratar(item.email, item.corpo)));
      expect(respostas.filter((item) => item.statusCode === 200)).toHaveLength(semLimite ? 5 : 3);
      await context?.close(); context = undefined;
    }
  });

  it('provedor comum de e-mail não conta por domínio; a mesma rede para no 11º teste do dia, e no dia seguinte volta', async () => {
    const t = await abrir();
    const rede = '177.10.10.7';
    for (let i = 0; i < 10; i += 1) expect((await t.testar(`dz23-teste-${i}@gmail.com`, cpf(i), rede)).statusCode, String(i)).toBe(200);
    const demais = await t.testar('dz23-teste-10@gmail.com', cpf(10), rede);
    expect([demais.statusCode, codigo(demais)]).toEqual(LIMITE);
    // Outra rede não é afetada; endereço interno (servidor atrás de proxy sem configuração) não conta para ninguém.
    expect((await t.testar('dz23-teste-11@gmail.com', cpf(11), '177.10.11.9')).statusCode).toBe(200);
    for (let i = 20; i < 32; i += 1) expect((await t.testar(`pessoa${i}@hotmail.com`, cpf(i), '10.0.0.5')).statusCode, String(i)).toBe(200);
    t.avancar(25 * HORA_MS);
    expect((await t.testar('dz23-teste-10@gmail.com', cpf(10), rede)).statusCode).toBe(200);
  });

  it('com a camada de proteção na frente, cada cliente conta no próprio endereço', async () => {
    const t = await abrir({ env: { TRUST_PROXY_HOPS: '1', TRUST_PROXY_ADDRESSES: '10.0.2.19', TRUST_CDN_RANGES: '104.16.0.0/13' } });
    const borda = { 'x-forwarded-for': '104.16.3.7' };
    for (let i = 0; i < 12; i += 1) {
      expect((await t.testar(`dz23-teste-${i}@gmail.com`, cpf(i), '10.0.2.19', { ...borda, 'cf-connecting-ip': `177.10.${i}.7` })).statusCode, String(i)).toBe(200);
    }
    const mesmo = { ...borda, 'cf-connecting-ip': '177.20.1.7' };
    for (let i = 20; i < 30; i += 1) expect((await t.testar(`dz23-teste-${i}@gmail.com`, cpf(i), '10.0.2.19', mesmo)).statusCode, String(i)).toBe(200);
    expect(codigo(await t.testar('dz23-teste-30@gmail.com', cpf(30), '10.0.2.19', mesmo))).toBe('BILLING_TRIAL_LIMIT_REACHED');
  });

  it('no IPv6 a rede é o bloco /64 do cliente: trocar o fim do endereço não zera a conta', async () => {
    const t = await abrir();
    for (let i = 0; i < 10; i += 1) expect((await t.testar(`dz23-teste-${i}@gmail.com`, cpf(i), `2804:14c:1:2::${i + 1}`)).statusCode).toBe(200);
    expect(codigo(await t.testar('dz23-teste-10@gmail.com', cpf(10), '2804:14c:1:2:ffff::9'))).toBe('BILLING_TRIAL_LIMIT_REACHED');
    expect((await t.testar('dz23-teste-11@gmail.com', cpf(11), '2804:14c:1:3::1')).statusCode).toBe(200);
  });
});

describe('a chave que protege quem já usou o teste', () => {
  it.each([['ausente', ''], ['curta', 'curta'], ['de exemplo', 'placeholder-billing-trial-hmac-key-32-characters'], ['repetida', 'a'.repeat(40)]])('%s em produção: o servidor não sobe', async (_nome, chave) => {
    await expect(buildTestApp({ NODE_ENV: 'production', BILLING_TRIAL_HMAC_KEY: chave })).rejects.toThrow(/BILLING_TRIAL_HMAC_KEY/u);
  });

  it('forte em produção sobe; fora de produção pode faltar', async () => {
    await (await buildTestApp({ NODE_ENV: 'production', BILLING_TRIAL_HMAC_KEY: '9f2c71d05be84a36b1c7e0d95a4f683217ce' })).close();
    await (await buildTestApp({ BILLING_TRIAL_HMAC_KEY: '' })).close();
  });
});

describe('um teste grátis por pessoa e por empresa, decidido no servidor', () => {
  it('pedir o teste sem confirmar o e-mail e sem documento', async () => {
    const t = await abrir();
    const response = await t.contratar('dona@example.com', {});
    expect([response.statusCode, codigo(response)]).toEqual([400, 'BILLING_TRIAL_VERIFICATION_REQUIRED']);
    expect(t.sessoes).toHaveLength(0);
  });

  it('caminho honesto: código do e-mail + CNPJ → começa o teste e a conta nasce', async () => {
    const t = await abrir();
    expect((await t.testar('dona@example.com', CNPJ)).statusCode).toBe(200);
    expect(t.sessoes[0]!.trialClaimId).toBeTruthy();
    expect((await t.confirmar(0)).json()).toMatchObject({ data: { status: 'processed' } });
    expect((await t.repository.getSubscriptionByStripeId('sub_0'))?.status).toBe('trialing');
  });

  it.each([
    // O endereço da própria conta: quem provou que é dele lê que o cadastro já existe.
    ['maiúsculas', 'Teste.Dz23@GMAIL.com', 'BILLING_ONBOARDING_EMAIL_PENDING'],
    ['ponto a menos', 'testedz23@gmail.com', 'BILLING_TRIAL_NOT_AVAILABLE'],
    ['+apelido', 'teste.dz23+dois@gmail.com', 'BILLING_TRIAL_NOT_AVAILABLE'],
    ['googlemail', 'testedz23@googlemail.com', 'BILLING_TRIAL_NOT_AVAILABLE'],
    ['letras largas', 'ｔeste.dz23@gmail.com', 'BILLING_TRIAL_NOT_AVAILABLE'],
  ])('o mesmo e-mail escrito com %s, com outro CNPJ', async (_nome, email, recusa) => {
    const t = await abrir();
    expect((await t.testar('teste.dz23@gmail.com', CNPJ)).statusCode).toBe(200);
    await t.confirmar(0);
    const pedido = await t.pedirCodigo(email, OUTRO_CNPJ);
    // O e-mail com letra larga pode ser recusado já no formato; os outros recebem o código e caem no servidor.
    if (pedido.statusCode === 200) {
      const response = await t.contratar(email, { document: OUTRO_CNPJ, trialVerification: { id: pedido.json().data.verificationId, code: t.cartas.at(-1)!.code } });
      expect([response.statusCode, codigo(response)]).toEqual([409, recusa]);
    } else {
      expect(pedido.statusCode).toBe(400);
    }
    expect(t.sessoes).toHaveLength(1);
  });

  it.each([['CNPJ', CNPJ, '11222333000181'], ['CPF', CPF, '52998224725']])('mesmo %s com outro e-mail e outra máscara', async (_nome, documento, semMascara) => {
    const t = await abrir();
    await t.testar('dona@example.com', documento);
    await t.confirmar(0);
    const response = await t.testar('outra@example.org', semMascara);
    expect([response.statusCode, codigo(response)]).toEqual([409, 'BILLING_TRIAL_NOT_AVAILABLE']);
  });

  it('apagar a conta, limpar cookie e localStorage e recomeçar', async () => {
    const t = await abrir();
    await t.testar('dona@example.com', CNPJ);
    await t.confirmar(0);
    // Conta apagada: nenhum cadastro com este e-mail existe mais (o pior caso); o pedido nem leva cookie.
    t.contas.findUserByEmail = async () => undefined;
    t.contas.getOpenOnboardingByOwnerEmail = async () => undefined;
    t.avancar(400 * 86_400_000);
    const response = await t.testar('dona@example.com', CNPJ);
    expect([response.statusCode, codigo(response)]).toEqual([409, 'BILLING_TRIAL_NOT_AVAILABLE']);
  });

  it('dois pedidos ao mesmo tempo com o mesmo CNPJ → um só passa', async () => {
    const t = await abrir();
    const a = await t.pedirCodigo('a@example.com', CNPJ);
    const b = await t.pedirCodigo('b@example.com', CNPJ);
    const respostas = await Promise.all([
      t.contratar('a@example.com', { document: CNPJ, trialVerification: { id: a.json().data.verificationId, code: t.cartas[0]!.code } }),
      t.contratar('b@example.com', { document: CNPJ, trialVerification: { id: b.json().data.verificationId, code: t.cartas[1]!.code } }),
    ]);
    expect(respostas.map((item) => item.statusCode).sort()).toEqual([200, 409]);
    expect(t.sessoes).toHaveLength(1);
  });

  it('abrir dois checkouts e concluir os dois → só o último vale', async () => {
    const t = await abrir();
    expect((await t.testar('dona@example.com', CNPJ)).statusCode).toBe(200);
    expect((await t.testar('dona@example.com', CNPJ)).statusCode).toBe(200);
    expect((await t.confirmar(0)).json()).toMatchObject({ data: { status: 'failed' } });
    expect(await t.repository.getSubscriptionByStripeId('sub_0')).toBeUndefined();
    expect((await t.confirmar(1)).json()).toMatchObject({ data: { status: 'processed' } });
  });

  it('adivinhar o código, usar vencido, usar duas vezes, usar para outro e-mail ou documento', async () => {
    const t = await abrir();
    const usar = (email: string, document: string, id: string, code: string) => t.contratar(email, { document, trialVerification: { id, code } });
    const primeiro = (await t.pedirCodigo('dona@example.com', CNPJ)).json().data.verificationId as string;
    const certo = t.cartas[0]!.code;
    expect(codigo(await usar('outra@example.com', CNPJ, primeiro, certo))).toBe('BILLING_TRIAL_CODE_INVALID');
    expect(codigo(await usar('dona@example.com', OUTRO_CNPJ, primeiro, certo))).toBe('BILLING_TRIAL_CODE_INVALID');
    const errado = certo === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i += 1) expect(codigo(await usar('dona@example.com', CNPJ, primeiro, errado))).toBe('BILLING_TRIAL_CODE_INVALID');
    expect(codigo(await usar('dona@example.com', CNPJ, primeiro, certo))).toBe('BILLING_TRIAL_CODE_INVALID');

    const vencido = (await t.pedirCodigo('dona@example.com', CNPJ)).json().data.verificationId as string;
    const codigoVencido = t.cartas.at(-1)!.code;
    t.avancar(16 * 60_000);
    expect(codigo(await usar('dona@example.com', CNPJ, vencido, codigoVencido))).toBe('BILLING_TRIAL_CODE_INVALID');

    const bom = (await t.pedirCodigo('dona@example.com', CNPJ)).json().data.verificationId as string;
    const codigoBom = t.cartas.at(-1)!.code;
    expect((await usar('dona@example.com', CNPJ, bom, codigoBom)).statusCode).toBe(200);
    expect(codigo(await usar('dona@example.com', CNPJ, bom, codigoBom))).toBe('BILLING_TRIAL_CODE_INVALID');
  });

  it('muitos códigos para o mesmo e-mail: para de enviar e a resposta continua igual', async () => {
    const t = await abrir();
    for (let i = 0; i < 8; i += 1) expect((await t.pedirCodigo('alvo@example.com', CNPJ)).statusCode).toBe(200);
    expect(t.cartas).toHaveLength(5);
  });

  it('documento inválido → 400; sem provedor de e-mail → 503, nunca teste sem confirmação', async () => {
    const t = await abrir({ correio: false });
    expect(codigo(await t.pedirCodigo('dona@example.com', '11.222.333/0001-82'))).toBe('BILLING_TRIAL_DOCUMENT_INVALID');
    const response = await t.pedirCodigo('dona@example.com', CNPJ);
    expect([response.statusCode, codigo(response)]).toEqual([503, 'BILLING_TRIAL_EMAIL_UNAVAILABLE']);
  });

  it('não bloqueia quem é legítimo: clientes do mesmo contador e filial com CNPJ próprio', async () => {
    const t = await abrir();
    expect((await t.testar('cliente1@example.com', CNPJ)).statusCode).toBe(200);
    expect((await t.testar('cliente2@example.com', OUTRO_CNPJ)).statusCode).toBe(200);
    expect((await t.testar('filial@example.com', FILIAL)).statusCode).toBe(200);
  });

  it('quem já usou contrata sem teste: a sessão não dá dias grátis e, sem a leitura da Stripe, não nasce em teste', async () => {
    const t = await abrir();
    expect((await t.contratar('dona@example.com', { trial: false })).statusCode).toBe(200);
    expect(t.sessoes[0]!.trialClaimId).toBeUndefined();
    await t.confirmar(0);
    expect((await t.repository.getSubscriptionByStripeId('sub_0'))?.status).toBe('incomplete');
  });

  it('LGPD: a tabela não guarda e-mail, documento nem código, e o HMAC muda com a chave', async () => {
    const t = await abrir();
    await t.testar('dona@example.com', CNPJ);
    const guardado = JSON.stringify([...t.claims.claims.values()]);
    for (const claro of ['dona', 'example.com', '11222333', '11.222.333', t.cartas[0]!.code + '"']) expect(guardado).not.toContain(claro);
    expect(new TrialHasher('a'.repeat(32)).email('dona@example.com')).not.toBe(new TrialHasher('b'.repeat(32)).email('dona@example.com'));
  });
});
