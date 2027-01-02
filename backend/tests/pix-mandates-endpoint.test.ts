import { afterEach, describe, expect, it } from 'vitest';

import { pixMandatesRouteAccess } from '../api/src/access-control/route-inventory/f3-pix-automatico.js';
import { buildMandatesApp, CONTRATO_DO_COLEGA, CONTRATO_DO_VENDEDOR } from './helpers/pix-mandates-fixtures.js';

import type { FastifyInstance } from 'fastify';

/*
 * F3-E6: API do Pix Automático (sem banco; o Postgres está em pix-mandates.integration.test.ts).
 * Perfis: dono; financeiro (sem contratos); "vendedor de contratos" ("só os seus" em contratos e cobranças);
 * colega (o mesmo perfil, outro dono); perfil vazio; perfil restrito ao centro de custo B.
 */
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

type Body = { data: any; error: { code: string; message: string } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function fixture(options: Parameters<typeof buildMandatesApp>[0] = {}) {
  const built = await buildMandatesApp(options);
  apps.push(built.app);
  const call = async (actor: string | null, method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const response = await built.app.inject({ method, url, ...(actor ? { headers: { 'x-test-actor': actor } } : {}), ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: response.statusCode, body: response.json() as Body };
  };
  return { ...built, call };
}

const url = (contractId = CONTRATO_DO_VENDEDOR) => `/api/sales/contracts/${contractId}/pix-mandate`;

describe('F3-E6: rotas do Pix Automático', () => {
  it('o fragmento de acesso cobre exatamente as rotas registradas', async () => {
    const { routes } = await fixture();
    expect([...routes].sort()).toEqual(Object.keys(pixMandatesRouteAccess.routes).sort());
  });

  it('dono pede → 201 com o BR Code; repetir a chave → 200 o mesmo; GET mostra; trilha gravada', async () => {
    const { call, automatico, auditStore } = await fixture();
    const first = await call('dono', 'POST', url(), { idempotencyKey: 'mandato-0001', maxAmountCents: 50_000 });
    expect(first.status).toBe(201);
    expect(first.body.data.mandate).toMatchObject({ status: 'aguardando_autorizacao', authorizationPayload: expect.stringMatching(/^000201/u), maxAmountCents: 50_000 });
    const again = await call('dono', 'POST', url(), { idempotencyKey: 'mandato-0001', maxAmountCents: 50_000 });
    expect(again.status).toBe(200);
    expect(again.body.data.mandate.id).toBe(first.body.data.mandate.id);
    expect(automatico!.created).toHaveLength(1);
    const read = await call('dono', 'GET', url());
    expect(read.body.data.mandate).toMatchObject({ id: first.body.data.mandate.id, notices: [] });
    const trail = await auditStore.listByRecord({ tenantId: 'tenant-e6', companyId: 'company-a' }, 'pix_mandates', first.body.data.mandate.id);
    expect(trail.map((event) => event.action).sort()).toEqual(['charge.mandate.created', 'charge.mandate.request']);
  });

  it('vendedor pede o Pix Automático do PRÓPRIO contrato e NÃO o do colega (404, como inexistente, nada criado); não cancela', async () => {
    const { call, repository } = await fixture();
    const other = await call('vendedor', 'POST', url(CONTRATO_DO_COLEGA), { idempotencyKey: 'mandato-0002' });
    expect(other.status).toBe(404);
    expect(other.body.error?.code).toMatch(/_NOT_FOUND$/u);
    expect(repository.all()).toHaveLength(0);
    const own = await call('vendedor', 'POST', url(), { idempotencyKey: 'mandato-0001' });
    expect(own.status).toBe(201);
    expect((await call('colega', 'GET', url())).status).toBe(404);
    const cancel = await call('vendedor', 'POST', `/api/finance/pix-mandates/${own.body.data.mandate.id}/cancel`, { reason: 'teste' });
    expect(cancel.status).toBe(403);
  });

  it('sem contratos no perfil (financeiro) ou perfil vazio → 403 antes do corpo; sem sessão → 401', async () => {
    const { call } = await fixture();
    expect((await call('financeiro', 'POST', url(), { lixo: true })).status).toBe(403);
    expect((await call('vazio', 'POST', url(), { lixo: true })).status).toBe(403);
    expect((await call('vazio', 'GET', url())).status).toBe(403);
    expect((await call(null, 'GET', url())).status).toBe(401);
  });

  it('perfil restrito a outro centro de custo: o contrato não existe para ele (404)', async () => {
    const { call, repository } = await fixture();
    const response = await call('centroB', 'POST', url(), { idempotencyKey: 'mandato-0001' });
    expect(response.status).toBe(404);
    expect(response.body.error?.code).toBe('PIX_MANDATE_CONTRACT_NOT_FOUND');
    expect(repository.all()).toHaveLength(0);
  });

  it('sem PSP → 503 "Pronto, aguardando credencial" e nada gravado', async () => {
    const { call, repository } = await fixture({ automatico: null });
    const response = await call('dono', 'POST', url(), { idempotencyKey: 'mandato-0001' });
    expect(response.status).toBe(503);
    expect(response.body.error).toMatchObject({ code: 'PAYMENT_PROVIDER_NOT_CONFIGURED', message: expect.stringMatching(/^Pronto, aguardando credencial/u) });
    expect(repository.all()).toHaveLength(0);
  });

  it('campo desconhecido, teto zero ou id fora do formato → 400/404; cancelar pela API → cancelada', async () => {
    const { call, automatico } = await fixture();
    expect((await call('dono', 'POST', url(), { idempotencyKey: 'mandato-0001', extra: 1 })).status).toBe(400);
    expect((await call('dono', 'POST', url(), { idempotencyKey: 'mandato-0001', maxAmountCents: 0 })).status).toBe(400);
    expect((await call('dono', 'POST', '/api/sales/contracts/nao-e-uuid/pix-mandate', { idempotencyKey: 'mandato-0001' })).status).toBe(404);
    const created = await call('dono', 'POST', url(), { idempotencyKey: 'mandato-0001' });
    const cancelled = await call('dono', 'POST', `/api/finance/pix-mandates/${created.body.data.mandate.id}/cancel`, { reason: 'Cliente pediu boleto' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.mandate).toMatchObject({ status: 'cancelada', cancelReason: 'Cliente pediu boleto' });
    expect(automatico!.cancelled).toHaveLength(1);
  });
});
