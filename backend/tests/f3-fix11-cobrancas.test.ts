import { afterEach, describe, expect, it } from 'vitest';

import { ChargesService, InMemoryChargesRepository } from '../api/src/payments/charges/index.js';
import { chargePublicToken } from '../api/src/payments/charges/public-charge.js';
import { isLikelyHumanBrowser } from '../api/src/plugins/public-charges.js';
import {
  buildChargesApp,
  CHARGES_NOW,
  CHARGES_SCOPE,
  CHARGES_SECRET,
  chargeInstallment,
  FakePaymentProvider,
  fakePaymentRouter,
  PARCELA_DO_VENDEDOR,
} from './helpers/charges-fixtures.js';

import type { FastifyInstance } from 'fastify';
import type { ChargeContext, ChargeProviderFeeReader } from '../api/src/payments/charges/index.js';

/*
 * F3-FIX11 item 3 (pedidos da tela de cobranças, F3-I4 §6 e FIX10 §6.3), sem banco (o Postgres está em
 * charges.integration.test.ts):
 *   (a) cobrança PAGA traz `providerFeeCents` e `netCents` (tarifa da F3-TARIFA; devolvida → 0; sem tarifa → null);
 *   (b) `viewedAt`: primeira abertura da página pública por um NAVEGADOR (robô de pré-visualização não marca), uma vez;
 *   (c) `GET /api/finance/charges/availability` com `charges.view`: o que dá para gerar, por tipo, sem nome de provedor.
 */
type Body = { data: any; error: { code: string; message: string } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

const BROWSER = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
const WHATSAPP = 'WhatsApp/2.24.1 A';
const FACEBOOK = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

async function fixture(provider: FakePaymentProvider | null = new FakePaymentProvider()) {
  const built = await buildChargesApp({ provider });
  apps.push(built.app);
  const call = async (actor: string | null, method: 'GET' | 'POST', url: string, payload?: unknown, userAgent?: string) => {
    const headers: Record<string, string> = {};
    if (actor) headers['x-test-actor'] = actor;
    if (userAgent) headers['user-agent'] = userAgent;
    const response = await built.app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: response.statusCode, body: response.json() as Body };
  };
  return { ...built, call };
}

describe('F3-FIX11 (c): disponibilidade do provedor por tipo', () => {
  it('com provedor: os três tipos true; sem provedor: os três false ("Pronto, aguardando credencial")', async () => {
    const withProvider = await fixture();
    const on = await withProvider.call('financeiro', 'GET', '/api/finance/charges/availability');
    expect(on.status).toBe(200);
    expect(on.body.data).toEqual({ boleto_pix: true, pix: true, cartao_link: true });
    const without = await fixture(null);
    const off = await without.call('financeiro', 'GET', '/api/finance/charges/availability');
    expect(off.status).toBe(200);
    expect(off.body.data).toEqual({ boleto_pix: false, pix: false, cartao_link: false });
  });

  it('exige só charges.view (contador e vendedor leem; sem settings.view); perfil vazio → 403; sem sessão → 401', async () => {
    const { call } = await fixture();
    expect((await call('contador', 'GET', '/api/finance/charges/availability')).status).toBe(200);
    expect((await call('vendedor', 'GET', '/api/finance/charges/availability')).status).toBe(200);
    const empty = await call('vazio', 'GET', '/api/finance/charges/availability');
    expect(empty.status).toBe(403);
    expect(empty.body.error?.code).toMatch(/^ACCESS_/u);
    expect((await call(null, 'GET', '/api/finance/charges/availability')).status).toBe(401);
  });

  it('não expõe nome de provedor nem credencial', async () => {
    const { call } = await fixture();
    const text = JSON.stringify((await call('financeiro', 'GET', '/api/finance/charges/availability')).body.data);
    expect(text).not.toMatch(/asaas|stripe|bcb|parceiro|acct_|sk_/iu);
  });
});

describe('F3-FIX11 (b): primeira abertura da página pública (viewedAt)', () => {
  async function created() {
    const built = await fixture();
    const response = await built.call('financeiro', 'POST', `/api/finance/installments/${PARCELA_DO_VENDEDOR}/charges`, { kind: 'pix', idempotencyKey: 'vista-0001' });
    expect(response.status).toBe(201);
    const charge = response.body.data.charge as { id: string; viewedAt: string | null };
    return { ...built, charge, token: chargePublicToken(CHARGES_SECRET, charge.id) };
  }

  it('nasce sem abertura; robô de pré-visualização (WhatsApp, Facebook) e pedido sem navegador não marcam', async () => {
    const { call, charge, token } = await created();
    expect(charge.viewedAt).toBeNull();
    for (const agent of [WHATSAPP, FACEBOOK, 'curl/8.4.0', undefined]) {
      expect((await call(null, 'GET', `/api/public/charges/${token}`, undefined, agent)).status).toBe(200);
    }
    expect((await call('financeiro', 'GET', `/api/finance/charges/${charge.id}`)).body.data.charge.viewedAt).toBeNull();
  });

  it('navegador marca a PRIMEIRA abertura (uma vez); a página pública não mostra a marca; updatedAt não muda', async () => {
    const { call, charge, token, repository } = await created();
    const before = repository.all().find((row) => row.id === charge.id)!;
    const opened = await call(null, 'GET', `/api/public/charges/${token}`, undefined, BROWSER);
    expect(opened.status).toBe(200);
    expect(JSON.stringify(opened.body.data)).not.toMatch(/viewed/iu);
    const detail = (await call('financeiro', 'GET', `/api/finance/charges/${charge.id}`)).body.data.charge;
    expect(detail.viewedAt).toBe(CHARGES_NOW.toISOString());
    const after = repository.all().find((row) => row.id === charge.id)!;
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.updatedBy).toBe(before.updatedBy);
    // Abrir de novo não muda a primeira abertura; a lista também traz o campo.
    await call(null, 'GET', `/api/public/charges/${token}`, undefined, BROWSER);
    expect(repository.all().find((row) => row.id === charge.id)!.viewedAt).toBe(CHARGES_NOW.toISOString());
    const list = (await call('financeiro', 'GET', '/api/finance/charges')).body.data.items as Array<{ id: string; viewedAt: string | null }>;
    expect(list.find((item) => item.id === charge.id)?.viewedAt).toBe(CHARGES_NOW.toISOString());
  });

  it('token errado → 404 e nada marcado', async () => {
    const { call, repository } = await created();
    expect((await call(null, 'GET', `/api/public/charges/${'x'.repeat(43)}`, undefined, BROWSER)).status).toBe(404);
    expect(repository.all().every((row) => row.viewedAt === null)).toBe(true);
  });

  it('quem é navegador: Mozilla sem marca de robô', () => {
    expect(isLikelyHumanBrowser(BROWSER)).toBe(true);
    expect(isLikelyHumanBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1')).toBe(true);
    for (const agent of [WHATSAPP, FACEBOOK, 'Mozilla/5.0 (compatible; Googlebot/2.1)', 'Mozilla/5.0 (compatible; Discordbot/2.0)', 'Mozilla/5.0 (compatible; bingbot/2.0)',
      'Slackbot-LinkExpanding 1.0', 'Mozilla/5.0 HeadlessChrome/120.0', '', null, undefined, 42]) {
      expect(isLikelyHumanBrowser(agent), String(agent)).toBe(false);
    }
  });
});

describe('F3-FIX11 (a): tarifa e líquido da cobrança paga', () => {
  const context: ChargeContext = { actorId: 'user-fin', audit: async () => undefined, authorize: () => undefined };

  async function world(fees: Map<string, { feeCents: number; refunded: boolean }>) {
    const repository = new InMemoryChargesRepository({ now: () => CHARGES_NOW });
    repository.seedCompany(CHARGES_SCOPE, 'Empresa A Ltda');
    repository.seedInstallment(CHARGES_SCOPE, chargeInstallment());
    const lookups: string[] = [];
    const providerFees: ChargeProviderFeeReader<unknown> = {
      async find(_tx, _scope, charges) {
        return charges.map(({ provider, providerChargeId }) => {
          lookups.push(`${provider}:${providerChargeId}`);
          return fees.get(`${provider}:${providerChargeId}`) ?? null;
        });
      },
    };
    const service = new ChargesService<unknown>({
      backend: { repository, publicScope: repository, transaction: (_scope, work) => repository.atomically(() => work(undefined)), providerFees },
      router: fakePaymentRouter(new FakePaymentProvider()), tokenSecret: CHARGES_SECRET, publicBaseUrl: 'https://app.dz23.test', now: () => CHARGES_NOW,
    });
    const { charge } = await service.create(context, CHARGES_SCOPE, { installmentId: PARCELA_DO_VENDEDOR, kind: 'pix', idempotencyKey: 'tarifa-0001' });
    return { repository, service, charge, lookups };
  }
  const pay = (repository: InMemoryChargesRepository, id: string) => repository.update(undefined, CHARGES_SCOPE, id, 'ativa',
    { status: 'paga', paidAt: CHARGES_NOW.toISOString(), paidCents: 40_000, updatedBy: 'sistema:cobranca' });

  it('não paga: null (nem consulta a tarifa); paga com tarifa: tarifa e líquido na lista e no detalhe', async () => {
    const fees = new Map<string, { feeCents: number; refunded: boolean }>();
    const { repository, service, charge, lookups } = await world(fees);
    expect(await service.get(context, CHARGES_SCOPE, charge.id)).toMatchObject({ providerFeeCents: null, netCents: null });
    expect(lookups).toEqual([]);
    fees.set(`parceiro_asaas:${charge.providerChargeId!}`, { feeCents: 199, refunded: false });
    await pay(repository, charge.id);
    expect(await service.get(context, CHARGES_SCOPE, charge.id)).toMatchObject({ status: 'paga', paidCents: 40_000, providerFeeCents: 199, netCents: 39_801 });
    const list = await service.list(CHARGES_SCOPE, { page: 1, pageSize: 50 }, { costCenterIds: 'all', bankAccountIds: 'all' } as never);
    expect(list.items[0]).toMatchObject({ providerFeeCents: 199, netCents: 39_801 });
  });

  it('paga sem tarifa informada: null (a tela mostra só o pago); tarifa devolvida pelo provedor: 0 e líquido = pago', async () => {
    const fees = new Map<string, { feeCents: number; refunded: boolean }>();
    const { repository, service, charge } = await world(fees);
    await pay(repository, charge.id);
    expect(await service.get(context, CHARGES_SCOPE, charge.id)).toMatchObject({ providerFeeCents: null, netCents: null });
    fees.set(`parceiro_asaas:${charge.providerChargeId!}`, { feeCents: 199, refunded: true });
    expect(await service.get(context, CHARGES_SCOPE, charge.id)).toMatchObject({ providerFeeCents: 0, netCents: 40_000 });
  });
});
