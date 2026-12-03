import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { partyReceivablesRouteAccess } from '../api/src/access-control/route-inventory/f2-recebiveis-pessoa.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerSalesReportsRoutes } from '../api/src/plugins/sales-reports.js';
import { inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessGrant, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { SalesDocument } from '../shared/src/sales.js';
import '../api/src/plugins/auth.js';

/*
 * F2-FIX7 item 2: títulos a receber de uma pessoa (`GET /api/parties/:id/receivables`), para a ficha
 * do cliente (G1). Mesmo critério de visão do resumo da C8: só quem vê TODAS as contas a receber
 * (`finance_receivables.view` sem "só os seus" e sem limite de conta/centro de custo) ou o dono; o
 * resto recebe 403 sem nada da pessoa (nem se ela existe). Além disso, quem pede precisa ver a pessoa
 * (senão 404, como a inexistente). Lista paginada, ordenada por vencimento, com filtro de situação.
 */
const tenant = 'tenant-fix7';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());

type Preset = PresetProfileKey | 'vazio' | 'restrito' | 'proprios' | 'financeiro-clientes-proprios';
const actors: Record<string, { id: string; companyRole: string; tenantRole: string; preset: Preset }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  financeiro: { id: 'user-financeiro', companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro' },
  contador: { id: 'user-contador', companyRole: 'operator', tenantRole: 'operator', preset: 'contador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  restrito: { id: 'user-restrito', companyRole: 'operator', tenantRole: 'operator', preset: 'restrito' },
  proprios: { id: 'user-proprios', companyRole: 'operator', tenantRole: 'operator', preset: 'proprios' },
  clientesProprios: { id: 'user-cli-proprios', companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro-clientes-proprios' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
};

const restrictedGrants: AccessGrant[] = [
  { resource: 'finance_receivables', actions: ['view'], ownOnly: false },
  { resource: 'customers', actions: ['view'], ownOnly: false },
];
const ownReceivables: AccessGrant[] = [
  { resource: 'finance_receivables', actions: ['view'], ownOnly: true },
  { resource: 'customers', actions: ['view'], ownOnly: false },
];
const ownCustomersAllReceivables: AccessGrant[] = [
  { resource: 'finance_receivables', actions: ['view'], ownOnly: false },
  { resource: 'customers', actions: ['view'], ownOnly: true },
];

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

function sale(id: string, partyId: string, installments: Array<{ number: number; dueDate: string; amountCents: number }>): SalesDocument {
  return { id, partyId, installments: installments.map((installment) => ({ ...installment, method: 'boleto' })) } as unknown as SalesDocument;
}

async function buildApi() {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const profiles: Record<string, string> = {
    vazio: access.addProfile(scopeA, { name: 'Sem nada', grants: [] }),
    restrito: access.addProfile(scopeA, { name: 'Financeiro de uma conta', grants: restrictedGrants, scopes: { bankAccountIds: ['conta-1'], costCenterIds: 'all' } }),
    proprios: access.addProfile(scopeA, { name: 'Recebíveis só os seus', grants: ownReceivables }),
    'financeiro-clientes-proprios': access.addProfile(scopeA, { name: 'Clientes só os seus', grants: ownCustomersAllReceivables }),
  };
  for (const actor of Object.values(actors)) {
    const profile = profiles[actor.preset] ?? presets[actor.preset as PresetProfileKey];
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const parties = new InMemoryPartiesRepository();
  const receivables = new RecordingReceivablesPort(scopeA);
  const cliente = await parties.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Cliente Bom Ltda' }, 'user-dono');
  const outro = await parties.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Outro Cliente' }, 'user-dono');

  // Cliente: venda A (2 parcelas: 10/01 e 10/12, a de dezembro paga), venda B (05/01, vencida no registro),
  // um título de outra origem (31/12) e uma venda cancelada (20/12). Outro cliente: uma parcela que não pode aparecer.
  await receivables.createForSale(undefined, { sale: sale('venda-a', cliente.id, [{ number: 1, dueDate: '2027-01-10', amountCents: 4750 }, { number: 2, dueDate: '2026-12-10', amountCents: 4750 }]), party: cliente, effectKey: 'sale:a' });
  receivables.markPaid('venda-a', 2);
  await receivables.createForSale(undefined, { sale: sale('venda-b', cliente.id, [{ number: 1, dueDate: '2026-12-05', amountCents: 5001 }]), party: cliente, effectKey: 'sale:b' });
  receivables.markOverdue('venda-b', 1);
  receivables.addOpen(cliente.id, 1234);
  await receivables.createForSale(undefined, { sale: sale('venda-c', cliente.id, [{ number: 1, dueDate: '2026-12-20', amountCents: 7000 }]), party: cliente, effectKey: 'sale:c' });
  await receivables.cancelForSale(undefined, { saleId: 'venda-c', reason: 'desistiu' });
  await receivables.createForSale(undefined, { sale: sale('venda-x', outro.id, [{ number: 1, dueDate: '2026-12-01', amountCents: 999 }]), party: outro, effectKey: 'sale:x' });

  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id, tenantId: tenant, companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active',
      allowedCompanyIds: [companyA], allowedBusinessUnitIds: [], roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerSalesReportsRoutes(app, {
    receivables,
    sales: inMemorySalesStore().repository,
    parties,
    salespeople: { getSalesperson: async () => null },
    creditChecks: { list: async () => [] },
    today: () => '2026-12-20',
  });
  await app.ready();
  return { app, cliente, outro };
}

type Body = { data: any; error: { code: string; message: string } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function call(app: FastifyInstance, actor: string | null, url: string) {
  const response = await app.inject({ method: 'GET', url, headers: actor ? { 'x-test-actor': actor } : {} });
  return { status: response.statusCode, raw: response.body, body: response.json() as Body };
}

describe('F2-FIX7 item 2: GET /api/parties/:id/receivables', () => {
  it('financeiro: todos os títulos da pessoa (todas as situações), por vencimento, com valores em centavos', async () => {
    const api = await buildApi();
    const response = await call(api.app, 'financeiro', `/api/parties/${api.cliente.id}/receivables`);
    expect(response.status, response.raw).toBe(200);
    expect(response.body.data).toMatchObject({ total: 5, page: 1, pageSize: 20 });
    const items = response.body.data.items as Array<Record<string, unknown>>;
    expect(items.map((item) => [item.dueDate, item.status, item.amountCents, item.paidCents, item.openCents])).toEqual([
      ['2026-12-05', 'vencida', 5001, 0, 5001],
      ['2026-12-10', 'paga', 4750, 4750, 0],
      ['2026-12-20', 'cancelada', 7000, 0, 0],
      ['2026-12-31', 'aberta', 1234, 0, 1234],
      ['2027-01-10', 'aberta', 4750, 0, 4750],
    ]);
    expect(JSON.stringify(response.body)).not.toContain('venda-x');
  });

  it('filtro de situação (aberta, vencida, paga, cancelada, em_aberto) e paginação', async () => {
    const api = await buildApi();
    const url = (query: string) => `/api/parties/${api.cliente.id}/receivables?${query}`;
    const statuses = async (query: string) => ((await call(api.app, 'dono', url(query))).body.data.items as Array<{ status: string; dueDate: string }>).map((item) => `${item.status}:${item.dueDate}`);
    expect(await statuses('status=aberta')).toEqual(['aberta:2026-12-31', 'aberta:2027-01-10']);
    expect(await statuses('status=vencida')).toEqual(['vencida:2026-12-05']);
    expect(await statuses('status=paga')).toEqual(['paga:2026-12-10']);
    expect(await statuses('status=cancelada')).toEqual(['cancelada:2026-12-20']);
    expect(await statuses('status=em_aberto')).toEqual(['vencida:2026-12-05', 'aberta:2026-12-31', 'aberta:2027-01-10']);

    const second = await call(api.app, 'dono', url('page=2&pageSize=2'));
    expect(second.status).toBe(200);
    expect(second.body.data).toMatchObject({ total: 5, page: 2, pageSize: 2 });
    expect((second.body.data.items as Array<{ dueDate: string }>).map((item) => item.dueDate)).toEqual(['2026-12-20', '2026-12-31']);
    const beyond = await call(api.app, 'dono', url('page=9&pageSize=2'));
    expect(beyond.body.data).toMatchObject({ total: 5, items: [] });
  });

  it('sem ver TODAS as contas a receber (vendedor, conta restrita, "só os seus") → 403 sem nada da pessoa, exista ela ou não', async () => {
    const api = await buildApi();
    // F3-A1: o vendedor pronto vê contas a receber "só as suas" → ACCESS_OWN_ONLY (antes: sem a ação).
    const expected: Record<string, string> = { vendedor: 'ACCESS_OWN_ONLY', restrito: 'ACCESS_SCOPE_DENIED', proprios: 'ACCESS_OWN_ONLY' };
    for (const [actor, code] of Object.entries(expected)) {
      for (const id of [api.cliente.id, '00000000-0000-4000-8000-000000009999']) {
        const response = await call(api.app, actor, `/api/parties/${id}/receivables`);
        expect(response.status, `${actor} ${id}: ${response.raw}`).toBe(403);
        expect(response.body.error?.code).toBe(code);
        expect(response.raw).not.toContain('Cliente Bom');
        expect(response.raw).not.toContain('4750');
      }
    }
  });

  it('perfil vazio → 403 ACCESS_*; sem sessão → 401', async () => {
    const api = await buildApi();
    const empty = await call(api.app, 'vazio', `/api/parties/${api.cliente.id}/receivables`);
    expect(empty.status).toBe(403);
    expect(empty.body.error?.code).toMatch(/^ACCESS_/u);
    expect((await call(api.app, null, `/api/parties/${api.cliente.id}/receivables`)).status).toBe(401);
  });

  it('pessoa que não se vê (cliente de outro dono para "clientes só os seus"), inexistente ou id inválido → 404 PARTY_NOT_FOUND', async () => {
    const api = await buildApi();
    for (const [actor, id] of [['clientesProprios', api.cliente.id], ['contador', '00000000-0000-4000-8000-000000009999'], ['contador', 'nao-e-uuid']] as const) {
      const response = await call(api.app, actor, `/api/parties/${id}/receivables`);
      expect(response.status, `${actor} ${id}: ${response.raw}`).toBe(404);
      expect(response.body.error?.code).toBe('PARTY_NOT_FOUND');
    }
    const contador = await call(api.app, 'contador', `/api/parties/${api.cliente.id}/receivables?status=em_aberto`);
    expect(contador.status, contador.raw).toBe(200);
    expect(contador.body.data.total).toBe(3);
  });

  it('consulta inválida → 400 (situação desconhecida, página 0, página grande demais)', async () => {
    const api = await buildApi();
    for (const query of ['status=quitada', 'page=0', 'pageSize=500', 'extra=1']) {
      const response = await call(api.app, 'dono', `/api/parties/${api.cliente.id}/receivables?${query}`);
      expect(response.status, query).toBe(400);
    }
  });

  it('o fragmento f2-recebiveis-pessoa declara exatamente a rota registrada', async () => {
    const api = await buildApi();
    const routes = Object.keys(partyReceivablesRouteAccess.routes).sort();
    expect(routes).toEqual(['GET /api/parties/:id/receivables']);
    expect(api.app.hasRoute({ method: 'GET', url: '/api/parties/:id/receivables' })).toBe(true);
  });
});
