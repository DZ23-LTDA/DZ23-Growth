import { afterEach, describe, expect, it } from 'vitest';

import { chargesRouteAccess } from '../api/src/access-control/route-inventory/f3-cobrancas.js';
import {
  buildChargesApp,
  FakePaymentProvider,
  PARCELA_CENTRO_B,
  PARCELA_DO_COLEGA,
  PARCELA_DO_VENDEDOR,
} from './helpers/charges-fixtures.js';

import type { FastifyInstance } from 'fastify';
import type { AuditSink } from '../api/src/audit-trail/index.js';

/*
 * F3-E1: API das cobranças (sem banco; o Postgres está em charges.integration.test.ts).
 * Perfis: dono; financeiro (charges ALL); contador (só ver); vendedor ("só os seus", ver e criar); colega
 * (vendedor de outra venda); perfil vazio; "cobrança do centro B" (escopo de centro de custo).
 */
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function fixture(options: Parameters<typeof buildChargesApp>[0] = {}) {
  const built = await buildChargesApp(options);
  apps.push(built.app);
  const call = async (actor: string | null, method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const response = await built.app.inject({ method, url, ...(actor ? { headers: { 'x-test-actor': actor } } : {}), ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: response.statusCode, body: response.json() as Body, headers: response.headers };
  };
  return { ...built, call };
}

const create = (installmentId: string, key: string, kind = 'boleto_pix') => ({ url: `/api/finance/installments/${installmentId}/charges`, body: { kind, idempotencyKey: key } });

describe('F3-E1: rotas das cobranças', () => {
  it('o fragmento de acesso cobre exatamente as rotas registradas', async () => {
    const { routes } = await fixture();
    const registered = routes.filter((route) => /\/(finance\/(installments\/:id\/charges|charges)|public\/charges)/u.test(route)).sort();
    expect(registered).toEqual(Object.keys(chargesRouteAccess.routes).sort());
  });

  it('gerar boleto híbrido para a parcela 2 → 201 ativa com linha e Pix; repetir a chave → 200 a mesma', async () => {
    const { call, provider } = await fixture();
    const request = create(PARCELA_DO_VENDEDOR, 'cobranca-0001');
    const first = await call('financeiro', 'POST', request.url, request.body);
    expect(first.status).toBe(201);
    expect(first.body.data.charge).toMatchObject({ status: 'ativa', linhaDigitavel: expect.any(String), pixCopiaECola: '00020126BRCODE', amountCents: 40_000 });
    const again = await call('financeiro', 'POST', request.url, request.body);
    expect(again.status).toBe(200);
    expect(again.body.data.charge.id).toBe(first.body.data.charge.id);
    expect(provider!.calls).toHaveLength(1);
  });

  it('segunda cobrança ativa para a mesma parcela → 409 CHARGE_ALREADY_ACTIVE', async () => {
    const { call } = await fixture();
    await call('financeiro', 'POST', create(PARCELA_DO_VENDEDOR, 'cobranca-0001').url, create(PARCELA_DO_VENDEDOR, 'cobranca-0001').body);
    const second = await call('financeiro', 'POST', create(PARCELA_DO_VENDEDOR, 'cobranca-0002').url, { kind: 'pix', idempotencyKey: 'cobranca-0002' });
    expect(second.status).toBe(409);
    expect(second.body.error?.code).toBe('CHARGE_ALREADY_ACTIVE');
  });

  it('provedor fora do ar → 201 com status falhou e a mensagem; nova tentativa com outra chave funciona', async () => {
    const provider = new FakePaymentProvider();
    provider.failNext('PAYMENT_PROVIDER_UNAVAILABLE');
    const { call } = await fixture({ provider });
    const failed = await call('financeiro', 'POST', create(PARCELA_DO_VENDEDOR, 'cobranca-0001').url, create(PARCELA_DO_VENDEDOR, 'cobranca-0001').body);
    expect(failed.status).toBe(201);
    expect(failed.body.data.charge).toMatchObject({ status: 'falhou', failureMessage: 'O parceiro está fora do ar agora.' });
    const next = await call('financeiro', 'POST', create(PARCELA_DO_VENDEDOR, 'cobranca-0002').url, create(PARCELA_DO_VENDEDOR, 'cobranca-0002').body);
    expect(next.status).toBe(201);
    expect(next.body.data.charge.status).toBe('ativa');
  });

  it('sem provedor → 503 com "Pronto, aguardando credencial"', async () => {
    const { call, repository } = await fixture({ provider: null });
    const response = await call('financeiro', 'POST', create(PARCELA_DO_VENDEDOR, 'cobranca-0001').url, create(PARCELA_DO_VENDEDOR, 'cobranca-0001').body);
    expect(response.status).toBe(503);
    expect(response.body.error).toMatchObject({ code: 'PAYMENT_PROVIDER_NOT_CONFIGURED', message: expect.stringMatching(/^Pronto, aguardando credencial/u) });
    expect(repository.all()).toHaveLength(0);
  });

  it('vendedor gera cobrança da própria venda e NÃO da do colega (404, como inexistente, nada criado); não cancela', async () => {
    const { call, repository } = await fixture();
    const own = await call('vendedor', 'POST', create(PARCELA_DO_VENDEDOR, 'cobranca-0001').url, create(PARCELA_DO_VENDEDOR, 'cobranca-0001').body);
    expect(own.status).toBe(201);
    const other = await call('vendedor', 'POST', create(PARCELA_DO_COLEGA, 'cobranca-0002').url, create(PARCELA_DO_COLEGA, 'cobranca-0002').body);
    expect(other.status).toBe(404);
    expect(other.body.error?.code).toMatch(/_NOT_FOUND$/u);
    expect(repository.all().map((charge) => charge.installmentId)).toEqual([PARCELA_DO_VENDEDOR]);
    const cancel = await call('vendedor', 'POST', `/api/finance/charges/${own.body.data.charge.id}/cancel`, { reason: 'teste' });
    expect(cancel.status).toBe(403);
    // A lista do vendedor traz só as cobranças das parcelas dele; o colega não vê a dele.
    expect((await call('vendedor', 'GET', '/api/finance/charges')).body.data.items).toHaveLength(1);
    expect((await call('colega', 'GET', '/api/finance/charges')).body.data.items).toHaveLength(0);
    expect((await call('colega', 'GET', `/api/finance/charges/${own.body.data.charge.id}`)).status).toBe(404);
  });

  it('perfil vazio → 403 antes do corpo; sem sessão → 401; contador vê mas não gera', async () => {
    const { call } = await fixture();
    expect((await call('vazio', 'POST', create(PARCELA_DO_VENDEDOR, 'x').url, { lixo: true })).status).toBe(403);
    expect((await call(null, 'GET', '/api/finance/charges')).status).toBe(401);
    expect((await call('contador', 'POST', create(PARCELA_DO_VENDEDOR, 'cobranca-0001').url, create(PARCELA_DO_VENDEDOR, 'cobranca-0001').body)).status).toBe(403);
    expect((await call('contador', 'GET', '/api/finance/charges')).status).toBe(200);
  });

  it('escopo de centro de custo: parcela de outro centro não existe para o perfil (404) e some da lista', async () => {
    const { call } = await fixture();
    const fromA = await call('financeiro', 'POST', create(PARCELA_DO_VENDEDOR, 'cobranca-0001').url, create(PARCELA_DO_VENDEDOR, 'cobranca-0001').body);
    expect((await call('centroB', 'GET', `/api/finance/charges/${fromA.body.data.charge.id}`)).status).toBe(404);
    expect((await call('centroB', 'POST', create(PARCELA_DO_VENDEDOR, 'cobranca-0002').url, create(PARCELA_DO_VENDEDOR, 'cobranca-0002').body)).status).toBe(404);
    const ownCenter = await call('centroB', 'POST', create(PARCELA_CENTRO_B, 'cobranca-0003').url, create(PARCELA_CENTRO_B, 'cobranca-0003').body);
    expect(ownCenter.status).toBe(201);
    const list = await call('centroB', 'GET', '/api/finance/charges');
    expect(list.body.data.items.map((item: { id: string }) => item.id)).toEqual([ownCenter.body.data.charge.id]);
  });

  it('campo desconhecido → 400; parcelas no boleto → 422; Pix Automático por aqui → 422', async () => {
    const { call } = await fixture();
    const url = create(PARCELA_DO_VENDEDOR, 'x').url;
    expect((await call('financeiro', 'POST', url, { kind: 'pix', idempotencyKey: 'cobranca-0001', extra: 1 })).status).toBe(400);
    expect((await call('financeiro', 'POST', url, { kind: 'boleto_pix', maxInstallments: 3, idempotencyKey: 'cobranca-0001' })).body.error?.code).toBe('CHARGE_MAX_INSTALLMENTS_INVALID');
    expect((await call('financeiro', 'POST', url, { kind: 'pix_automatico', idempotencyKey: 'cobranca-0002' })).body.error?.code).toBe('CHARGE_KIND_NOT_SUPPORTED');
  });

  it('cancelar, reemitir e atualizar pela API (financeiro)', async () => {
    const { call, provider } = await fixture();
    const created = await call('financeiro', 'POST', create(PARCELA_DO_VENDEDOR, 'cobranca-0001').url, create(PARCELA_DO_VENDEDOR, 'cobranca-0001').body);
    const id = created.body.data.charge.id;
    const reissued = await call('financeiro', 'POST', `/api/finance/charges/${id}/reissue`, { dueDate: '2026-12-15', idempotencyKey: 'reemissao-0001' });
    expect(reissued.status).toBe(201);
    expect(reissued.body.data.charge).toMatchObject({ replacesChargeId: id, dueDate: '2026-12-15' });
    expect((await call('financeiro', 'GET', `/api/finance/charges/${id}`)).body.data.charge.status).toBe('cancelada');
    const refreshed = await call('financeiro', 'POST', `/api/finance/charges/${reissued.body.data.charge.id}/refresh`, {});
    expect(refreshed.body.data.charge).toMatchObject({ status: 'ativa', providerStatus: 'ativa' });
    const cancelled = await call('financeiro', 'POST', `/api/finance/charges/${reissued.body.data.charge.id}/cancel`, { reason: 'Pago em dinheiro' });
    expect(cancelled.body.data.charge).toMatchObject({ status: 'cancelada', cancelReason: 'Pago em dinheiro' });
    expect(provider!.cancelled).toHaveLength(2);
  });

  it('a trilha não grava → 503 e a cobrança não é criada', async () => {
    const failing: AuditSink = { record: async () => { throw new Error('fora'); }, recordInTransaction: async () => { throw new Error('fora'); } } as unknown as AuditSink;
    const { call, repository, provider } = await fixture({ audit: failing });
    const response = await call('financeiro', 'POST', create(PARCELA_DO_VENDEDOR, 'cobranca-0001').url, create(PARCELA_DO_VENDEDOR, 'cobranca-0001').body);
    expect(response.status).toBe(503);
    expect(response.body.error?.code).toBe('AUDIT_WRITE_FAILED');
    expect(provider!.calls).toHaveLength(0);
    expect(repository.all()).toHaveLength(0);
  });
});
