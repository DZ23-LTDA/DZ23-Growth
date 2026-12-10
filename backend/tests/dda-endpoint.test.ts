import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { ddaRouteAccess } from '../api/src/access-control/route-inventory/f3-dda.js';
import { startPartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { buildDdaApp, COMPANY_CNPJ } from './helpers/dda-fixtures.js';

import type { FastifyInstance } from 'fastify';
import type { PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';

/*
 * F3-D6: rotas do DDA com perfis reais do preset (app de teste em memória, parceiro = simulador local).
 * Ordem: sessão (401) → empresa → RBAC → `payment_batches.<ação>` (403) ANTES do corpo → zod (400) → serviço.
 * Sem parceiro: 503 PAYMENT_PARTNER_NOT_CONFIGURED com "Pronto, aguardando credencial".
 */
let simulator: PartnerSimulator;
const apps: FastifyInstance[] = [];

beforeAll(async () => {
  simulator = await startPartnerSimulator();
});

afterAll(async () => {
  await simulator.close();
});

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close();
});

async function build(withPartner = true) {
  const built = await buildDdaApp({ simulator: withPartner ? simulator : null });
  apps.push(built.app);
  return built;
}

type Body = { success: boolean; data: Record<string, unknown> & { items?: Array<Record<string, unknown>> }; error?: { code: string; message: string } };
const json = (response: { body: string }) => JSON.parse(response.body) as Body;

describe('F3-D6: rotas do DDA', () => {
  it('o fragmento de acesso cobre exatamente as rotas registradas', async () => {
    const { routes } = await build();
    const registered = routes.filter((route) => route.includes('/api/finance/dda')).sort();
    expect(registered).toEqual(Object.keys(ddaRouteAccess.routes).sort());
    for (const decision of Object.values(ddaRouteAccess.routes)) {
      expect(decision.kind).toBe('profile');
      if (decision.kind === 'profile') expect(decision.checks.every(([resource]) => resource === 'payment_batches')).toBe(true);
    }
  });

  it('sem sessão → 401; perfil sem payment_batches → 403 antes do corpo; contador vê e não lança', async () => {
    const { app } = await build();
    expect((await app.inject({ method: 'GET', url: '/api/finance/dda' })).statusCode).toBe(401);
    const empty = await app.inject({ method: 'GET', url: '/api/finance/dda', headers: { 'x-test-actor': 'vazio' } });
    expect(empty.statusCode).toBe(403);
    const sellerSync = await app.inject({ method: 'POST', url: '/api/finance/dda/sync', headers: { 'x-test-actor': 'vendedor' } });
    expect(sellerSync.statusCode).toBe(403);
    // Corpo inválido de quem não pode: 403 (acesso antes do corpo), nunca 400.
    const denied = await app.inject({ method: 'POST', url: '/api/finance/dda/x/launch', headers: { 'x-test-actor': 'contador' }, payload: { lixo: true } });
    expect(denied.statusCode).toBe(403);
    const view = await app.inject({ method: 'GET', url: '/api/finance/dda', headers: { 'x-test-actor': 'contador' } });
    expect(view.statusCode).toBe(200);
  });

  it('financeiro sincroniza, lista, lança (201 → título), repete (200) e ignora; corpo inválido → 400', async () => {
    const { app, category, centerA, payablesCount } = await build();
    const created = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 2 });
    const sync = await app.inject({ method: 'POST', url: '/api/finance/dda/sync', headers: { 'x-test-actor': 'financeiro' } });
    expect(sync.statusCode).toBe(200);
    expect(json(sync).data.created).toBeGreaterThanOrEqual(2);
    const again = await app.inject({ method: 'POST', url: '/api/finance/dda/sync', headers: { 'x-test-actor': 'financeiro' } });
    expect(json(again).data.created).toBe(0);

    const list = json(await app.inject({ method: 'GET', url: '/api/finance/dda?status=novo&pageSize=200', headers: { 'x-test-actor': 'financeiro' } }));
    const [first, second] = created.map((item) => list.data.items!.find((row) => row.providerBoletoId === item.providerBoletoId)!);
    expect(first).toBeDefined();

    const bad = await app.inject({ method: 'POST', url: `/api/finance/dda/${first!.id as string}/launch`, headers: { 'x-test-actor': 'financeiro' }, payload: { categoryId: 'x' } });
    expect(bad.statusCode).toBe(400);

    const before = await payablesCount();
    const launch = await app.inject({ method: 'POST', url: `/api/finance/dda/${first!.id as string}/launch`, headers: { 'x-test-actor': 'financeiro' },
      payload: { categoryId: category, costCenterId: centerA } });
    expect(launch.statusCode).toBe(201);
    expect(json(launch).data.documentId).toEqual(expect.any(String));
    expect(await payablesCount()).toBe(before + 1);
    const repeat = await app.inject({ method: 'POST', url: `/api/finance/dda/${first!.id as string}/launch`, headers: { 'x-test-actor': 'financeiro' },
      payload: { categoryId: category, costCenterId: centerA } });
    expect(repeat.statusCode).toBe(200);
    expect(json(repeat).data.replayed).toBe(true);
    expect(await payablesCount()).toBe(before + 1);

    const ignore = await app.inject({ method: 'POST', url: `/api/finance/dda/${second!.id as string}/ignore`, headers: { 'x-test-actor': 'financeiro' },
      payload: { reason: 'Cobrança indevida, contestada com o fornecedor' } });
    expect(ignore.statusCode).toBe(200);
    expect((json(ignore).data.boleto as { status: string }).status).toBe('ignorado');
    const link = await app.inject({ method: 'POST', url: `/api/finance/dda/${second!.id as string}/link`, headers: { 'x-test-actor': 'financeiro' },
      payload: { installmentId: '0f0e0d0c-0b0a-4000-8000-000000000009' } });
    expect(link.statusCode).toBe(409);
  });

  it('sem parceiro configurado: buscar (sync) → 503 PAYMENT_PARTNER_NOT_CONFIGURED "Pronto, aguardando credencial"', async () => {
    const { app } = await build(false);
    const response = await app.inject({ method: 'POST', url: '/api/finance/dda/sync', headers: { 'x-test-actor': 'dono' } });
    expect(response.statusCode).toBe(503);
    expect(json(response).error?.code).toBe('PAYMENT_PARTNER_NOT_CONFIGURED');
    expect(json(response).error?.message).toMatch(/Pronto, aguardando credencial/u);
  });

  it('F3-FIX11: sem parceiro, GET /api/finance/dda → 200 com lista vazia e o motivo (a tela mostra a caixa, não um erro)', async () => {
    const { app } = await build(false);
    const response = await app.inject({ method: 'GET', url: '/api/finance/dda', headers: { 'x-test-actor': 'dono' } });
    expect(response.statusCode).toBe(200);
    expect(json(response).data).toMatchObject({ items: [], total: 0, partner: { configured: false } });
    expect((json(response).data.partner as { message: string }).message).toMatch(/Pronto, aguardando credencial/u);
    // Sem perfil continua 403 antes de tudo.
    expect((await app.inject({ method: 'GET', url: '/api/finance/dda', headers: { 'x-test-actor': 'vazio' } })).statusCode).toBe(403);
  });

  it('boleto inexistente → 404', async () => {
    const { app } = await build();
    const response = await app.inject({ method: 'POST', url: '/api/finance/dda/0f0e0d0c-0b0a-4000-8000-0000000000aa/ignore', headers: { 'x-test-actor': 'dono' },
      payload: { reason: 'Não reconheço' } });
    expect(response.statusCode).toBe(404);
    expect(json(response).error?.code).toBe('DDA_BOLETO_NOT_FOUND');
  });
});
