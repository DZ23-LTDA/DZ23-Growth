import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { SofiaEnterpriseActionsService, SOFIA_CONTEXT_ACCESS } from '../api/src/ai/sofia/enterprise/sofia-enterprise.actions.js';
import { searchWorkspaceContext } from '../api/src/plugins/public-inbox.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { InMemoryAccessStore } from './helpers/in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceRecordData, WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';

/*
 * F1-FIX3 item 7 (risco 2 do foco de revisão): quem não pode ver um registro não o vê em lugar
 * nenhum, nem na contagem. As listagens que ainda listavam sem o perfil: contexto da Sofia, busca de
 * contexto da caixa de entrada, API de desenvolvedor e PDV. Em todas, falha FECHADA.
 */

const tenant = 'tenant_1';
const company = 'company-1';

function record(resource: string, data: Record<string, unknown>): WorkspaceRecordData {
  return { id: randomUUID(), tenantId: tenant, companyId: company, resource, ...data } as WorkspaceRecordData;
}

const recordsByResource: Record<string, WorkspaceRecordData[]> = {
  contacts: [record('contacts', { name: 'Cliente Alfa' })],
  deals: [record('deals', { name: 'Oportunidade Alfa', ownerId: 'outra-pessoa' })],
  finance: [record('finance', { description: 'Lançamento secreto', direction: 'receber', amount: 999 })],
  'financial-documents': [record('financial-documents', { name: 'Boleto secreto' })],
  contracts: [record('contracts', { name: 'Contrato secreto' })],
  products: [record('products', { name: 'Produto Alfa' })],
  knowledge: [record('knowledge', { title: 'Política de trocas' })],
  tasks: [record('tasks', { title: 'Tarefa Alfa' })],
  projects: [record('projects', { title: 'Projeto Alfa' })],
  reports: [record('reports', { name: 'Relatório secreto' })],
};

function fakeWorkspaceRecords(): WorkspaceRecordsRepository {
  return {
    list: vi.fn(async (input: { resource: string; page: number; pageSize: number }) => {
      const items = recordsByResource[input.resource] ?? [];
      return { items, total: items.length, page: input.page, pageSize: input.pageSize };
    }),
  } as unknown as WorkspaceRecordsRepository;
}

/** Requisição de um membro com o perfil pronto do papel da empresa (mesmo AccessService do app). */
function requestFor(companyRole: string, options: { withAccess?: boolean } = {}): FastifyRequest {
  const store = new InMemoryAccessStore();
  store.seedPresets({ tenantId: tenant, companyId: company });
  const server = options.withAccess === false ? {} : { access: new AccessService(store) };
  return {
    authenticated: true,
    actor: { id: `user-${companyRole}`, role: 'operator', tenantId: tenant, companyId: company, companyIds: [company] },
    membershipContext: {
      actorId: `user-${companyRole}`, tenantId: tenant, companyId: company,
      tenantMembership: { tenantId: tenant, actorId: `user-${companyRole}`, role: 'operator', status: 'active' },
      companyMembership: { tenantId: tenant, companyId: company, actorId: `user-${companyRole}`, role: companyRole, status: 'active' },
      tenantRole: 'operator', companyRole, status: 'active', allowedCompanyIds: [company], roles: ['operator', companyRole],
    },
    server,
  } as unknown as FastifyRequest;
}

describe('F1-FIX3 item 7: busca de contexto da caixa de entrada (public-inbox)', () => {
  const domains = ['sales', 'finance', 'operations'];

  it('contador (sem vendas e sem tarefas) não recebe oportunidade nem tarefa; administrador recebe tudo', async () => {
    const app = { workspaceRecords: fakeWorkspaceRecords() } as unknown as FastifyInstance;
    const contador = await searchWorkspaceContext(app, requestFor('accountant'), { tenantId: tenant, companyId: company }, 'alfa', domains);
    const labels = contador.map((item) => item.label);
    expect(labels).toContain('Cliente Alfa');
    expect(labels).toContain('Lançamento secreto');
    expect(labels).not.toContain('Oportunidade Alfa');
    expect(labels).not.toContain('Tarefa Alfa');
    expect(labels).not.toContain('Projeto Alfa');

    const admin = await searchWorkspaceContext(app, requestFor('manager'), { tenantId: tenant, companyId: company }, 'alfa', domains);
    expect(admin.map((item) => item.label)).toEqual(expect.arrayContaining(['Oportunidade Alfa', 'Tarefa Alfa', 'Lançamento secreto']));
  });

  it('vendedor (vendas só as dele) não vê oportunidade de colega nem o financeiro; a contagem é a do filtro', async () => {
    const app = { workspaceRecords: fakeWorkspaceRecords() } as unknown as FastifyInstance;
    const result = await searchWorkspaceContext(app, requestFor('sales'), { tenantId: tenant, companyId: company }, 'alfa', domains);
    expect(result.map((item) => item.label).sort()).toEqual(['Cliente Alfa', 'Projeto Alfa', 'Tarefa Alfa']);
    expect(result).toHaveLength(3);
  });

  it('sem controle de acesso na requisição: nada (falha fechada)', async () => {
    const app = { workspaceRecords: fakeWorkspaceRecords() } as unknown as FastifyInstance;
    expect(await searchWorkspaceContext(app, requestFor('manager', { withAccess: false }), { tenantId: tenant, companyId: company }, 'alfa', domains)).toEqual([]);
  });
});

describe('F1-FIX3 item 7: contexto das ações da Sofia (sofia-enterprise.actions)', () => {
  const route = { tenantId: tenant, companyId: company } as never;

  it('a Sofia responde cliente no WhatsApp com o acesso de atendimento: nunca financeiro, contrato nem relatório', async () => {
    const service = new SofiaEnterpriseActionsService(fakeWorkspaceRecords(), undefined, async () => SOFIA_CONTEXT_ACCESS);
    for (const intent of ['billing', 'finance', 'contract', 'document'] as const) {
      const items = await service.collectContext({ route, intent, query: 'alfa' });
      const text = JSON.stringify(items);
      expect(text, intent).not.toContain('secreto');
    }
    const sales = await service.collectContext({ route, intent: 'sales', query: 'alfa' });
    expect(JSON.stringify(sales)).toContain('Produto Alfa');
    expect(JSON.stringify(sales)).toContain('Cliente Alfa');
    const support = await service.collectContext({ route, intent: 'support', query: 'alfa' });
    expect(JSON.stringify(support)).toContain('Política de trocas');
  });

  it('sem acesso definido (ou erro ao obter): nenhum registro no contexto (falha fechada)', async () => {
    const withoutPort = new SofiaEnterpriseActionsService(fakeWorkspaceRecords());
    expect(await withoutPort.collectContext({ route, intent: 'sales', query: 'alfa' })).toEqual([]);
    const failing = new SofiaEnterpriseActionsService(fakeWorkspaceRecords(), undefined, async () => { throw new Error('fora do ar'); });
    expect(await failing.collectContext({ route, intent: 'sales', query: 'alfa' })).toEqual([]);
  });
});

// --- Rotas HTTP: API de desenvolvedor e PDV ------------------------------------------------

async function token(actorId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Partial<JwtClaimsPayload> = { tenantId: tenant, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: company, tenantId: tenant }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

async function appWithMembers() {
  const context = await buildTestApp({}, {
    billing: cobrancaComPlano('business', tenant, company),
    usersFallbackData: {
      users: ['manager-1', 'contador-1'].map((id) => ({
        id, email: `${id}@dz23.com.br`, status: 'active' as const, profile: { displayName: id },
        createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z',
      })),
    },
    membershipFallbackData: {
      tenantMemberships: [
        { actorId: 'manager-1', tenantId: tenant, role: 'manager', status: 'active' },
        { actorId: 'contador-1', tenantId: tenant, role: 'accountant', status: 'active' },
      ],
      companyMemberships: [
        { actorId: 'manager-1', tenantId: tenant, companyId: company, role: 'manager', status: 'active' },
        { actorId: 'contador-1', tenantId: tenant, companyId: company, role: 'accountant', status: 'active' },
      ],
    },
  });
  const stored: WorkspaceRecordData[] = [
    record('modules', { recordType: 'developer_webhook', name: 'Webhook do ERP', url: 'https://93.184.216.34/hook', events: ['contact.created'], active: true, environment: 'sandbox', retryPolicy: 'none', timeoutMs: 2000, headers: {} }),
    record('modules', { recordType: 'developer_webhook_delivery', webhookId: 'w1', status: 202, ok: true, event: 'contact.created', environment: 'sandbox', createdAt: '2026-12-01T00:00:00.000Z' }),
    record('pos-quotes', { customer: 'Cliente do orçamento', total: 10, status: 'aberto' }),
    record('pos-operators', { name: 'Operador do caixa', role: 'operador', pinHash: 'x' }),
    record('pos-commission-rules', { name: 'Comissão 5%', percent: 5 }),
  ];
  context.app.workspaceRecords.list = vi.fn(async (input) => {
    const items = stored.filter((item) => item.resource === input.resource && (!input.recordTypes?.length || input.recordTypes.includes(String(item.recordType))));
    return { items, total: items.length, page: input.page, pageSize: input.pageSize };
  });
  context.app.workspaceRecords.listAll = vi.fn(async (input) => stored.filter((item) => item.resource === input.resource));
  return context;
}

async function get(app: FastifyInstance, actorId: string, url: string) {
  return app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${await token(actorId)}` } });
}

describe('F1-FIX3 item 7: API de desenvolvedor', () => {
  it('quem não vê as configurações (contador) não vê webhooks, entregas nem chaves; o administrador vê', async () => {
    const context = await appWithMembers();
    try {
      for (const url of ['/api/developer/webhooks', '/api/developer/logs', '/api/developer/api-keys']) {
        const denied = await get(context.app, 'contador-1', url);
        expect(denied.statusCode, `${url}: ${denied.body}`).toBe(200);
        expect(denied.json().data, url).toEqual([]);
      }
      const webhooks = await get(context.app, 'manager-1', '/api/developer/webhooks');
      expect(webhooks.json().data, webhooks.body).toHaveLength(1);
      const logs = await get(context.app, 'manager-1', '/api/developer/logs');
      expect(logs.json().data).toHaveLength(1);
    } finally {
      await context.close();
    }
  });
});

describe('F1-FIX3 item 7: PDV', () => {
  it('quem não vê o PDV nem vendas (contador) recebe listas vazias no avançado e 403 nas listas do caixa; o administrador vê', async () => {
    const context = await appWithMembers();
    const listSales = vi.spyOn(context.app.pos, 'listSales').mockResolvedValue([{ id: 'sale-1', total: 50 }] as never);
    const listMovements = vi.spyOn(context.app.pos, 'listCashMovements').mockResolvedValue([{ id: 'mov-1', amount: 5 }] as never);
    try {
      const advanced = await get(context.app, 'contador-1', '/api/pos/advanced');
      expect(advanced.statusCode, advanced.body).toBe(200);
      for (const [key, value] of Object.entries(advanced.json().data as Record<string, unknown[]>)) {
        expect(value, key).toEqual([]);
      }
      expect(advanced.body).not.toContain('Cliente do orçamento');
      // F2-F1 (dívida da F1): sem `pos.view` as listas do PDV respondem 403 (eram lista vazia), sem dado.
      for (const url of ['/api/pos/sales', '/api/pos/cash-movements']) {
        const denied = await get(context.app, 'contador-1', url);
        expect(denied.statusCode, `${url}: ${denied.body}`).toBe(403);
        expect(denied.json().error.code, url).toBe('ACCESS_ACTION_DENIED');
        expect(denied.body, url).not.toContain('sale-1');
        expect(denied.body, url).not.toContain('mov-1');
      }

      const adminAdvanced = await get(context.app, 'manager-1', '/api/pos/advanced');
      expect(adminAdvanced.body).toContain('Cliente do orçamento');
      expect((await get(context.app, 'manager-1', '/api/pos/sales')).json().data).toHaveLength(1);
      expect((await get(context.app, 'manager-1', '/api/pos/cash-movements')).json().data).toHaveLength(1);
      expect(listSales).toHaveBeenCalled();
      expect(listMovements).toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });
});
