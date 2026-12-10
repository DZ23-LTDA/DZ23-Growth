import { describe, expect, it } from 'vitest';

import { DashboardService } from '../api/src/dashboard/index.js';
import { createDashboardCommercialSource, dashboardCommercialReach } from '../api/src/dashboard/dashboard-commercial.source.js';
import { dashboardResources } from '../api/src/dashboard/dashboard.types.js';
import { InMemoryPartiesRepository } from '../api/src/parties/in-memory-parties.repository.js';
import { dashboardAccessForMembership } from '../api/src/plugins/public-dashboard.js';

import type { DashboardCommercialReaders } from '../api/src/dashboard/dashboard-commercial.source.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { CrmOpportunity, CrmOpportunityQuery, CrmPipeline } from '../api/src/crm/crm.types.js';
import type { PartyListQuery } from '../api/src/parties/parties.types.js';
import type { SalesDocumentSummary, SalesListQuery } from '../api/src/sales/sales.types.js';

/*
 * F2-I2: o Início deixa de ler clientes e negócios de `workspace_records` (contacts, deals).
 *   - clientes = pessoas com papel cliente (`parties`);
 *   - oportunidades = funil (`crm_opportunities`), aberta/ganha/perdida e etapa "Proposta";
 *   - "Vendas" do período = vendas CONFIRMADAS (C8: `kind=venda`, `status=confirmada`), valor =
 *     total do documento em centavos (o mesmo número do relatório de vendas), sem demonstração.
 *   - "só os seus" vale em cada lista (filtrada no repositório, nunca depois da página).
 */

const scope = { tenantId: 'tenant-1', companyId: 'company-1' };
const query = {
  ...scope,
  from: new Date('2026-03-01T03:00:00.000Z'), to: new Date('2026-04-01T02:59:59.999Z'),
  timezone: 'America/Sao_Paulo', page: 1, pageSize: 50,
};
const now = () => new Date('2026-04-01T12:00:00.000Z');

const PIPELINE: CrmPipeline = {
  id: 'pipe-1', name: 'Funil de vendas', isDefault: true, position: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  stages: [
    { id: 'st-novo', pipelineId: 'pipe-1', name: 'Novo lead', position: 0, probabilityBp: 1000, kind: 'aberta', createdAt: '', updatedAt: '' },
    { id: 'st-prop', pipelineId: 'pipe-1', name: 'Proposta', position: 1, probabilityBp: 6000, kind: 'aberta', createdAt: '', updatedAt: '' },
    { id: 'st-ganho', pipelineId: 'pipe-1', name: 'Fechado ganho', position: 2, probabilityBp: 10000, kind: 'ganha', createdAt: '', updatedAt: '' },
    { id: 'st-perdido', pipelineId: 'pipe-1', name: 'Perdido', position: 3, probabilityBp: 0, kind: 'perdida', createdAt: '', updatedAt: '' },
  ],
};

function opportunity(id: string, data: Partial<CrmOpportunity>): CrmOpportunity {
  return {
    id, pipelineId: 'pipe-1', stageId: 'st-novo', title: `Oportunidade ${id}`, valueCents: 0, ownerId: 'user-a', status: 'aberta',
    position: 0, isDemo: false, createdAt: '2026-03-10T12:00:00.000Z', updatedAt: '2026-03-10T12:00:00.000Z', ...data,
  };
}

function sale(id: string, data: Partial<SalesDocumentSummary> & { totalCents: number }): SalesDocumentSummary {
  const { totalCents, ...rest } = data;
  return {
    id, kind: 'venda', number: 1, status: 'confirmada', partyId: 'party-1', issueDate: '2026-03-15', discount: { type: 'valor', value: 0 },
    freightCents: 0, otherCostsCents: 0, totals: { itemsCents: totalCents, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents },
    origin: 'manual', ownerId: 'user-a', isDemo: false, itemCount: 1, createdAt: '2026-03-15T12:00:00.000Z', updatedAt: '2026-03-15T12:00:00.000Z',
    ...rest,
  } as SalesDocumentSummary;
}

type Calls = { parties: PartyListQuery[]; opportunities: CrmOpportunityQuery[]; sales: SalesListQuery[] };

function readers(data: { opportunities?: CrmOpportunity[]; sales?: SalesDocumentSummary[] } = {}, parties = new InMemoryPartiesRepository()): { readers: DashboardCommercialReaders; calls: Calls } {
  const calls: Calls = { parties: [], opportunities: [], sales: [] };
  return {
    calls,
    readers: {
      parties: { list: async (s, q) => { calls.parties.push(q); return parties.list(s, q); } },
      opportunities: {
        listPipelines: async () => [PIPELINE],
        listOpportunities: async (_s, q) => {
          calls.opportunities.push(q);
          const owned = (data.opportunities ?? []).filter((item) => !q.ownerIds || q.ownerIds.includes(item.ownerId));
          const pageSize = q.pageSize ?? 50;
          const page = q.page ?? 1;
          return { items: owned.slice((page - 1) * pageSize, page * pageSize), total: owned.length };
        },
      },
      sales: {
        list: async (_s, q) => {
          calls.sales.push(q);
          const matching = (data.sales ?? []).filter((item) => (!q.ownerIds || q.ownerIds.includes(item.ownerId))
            && (q.includeDemo !== false || !item.isDemo)
            && (!q.kind || item.kind === q.kind)
            && (!q.status || item.status === q.status)
            && (!q.issuedFrom || item.issueDate >= q.issuedFrom) && (!q.issuedTo || item.issueDate <= q.issuedTo));
          const pageSize = q.pageSize ?? 50;
          const page = q.page ?? 1;
          return { items: matching.slice((page - 1) * pageSize, page * pageSize), total: matching.length };
        },
      },
    },
  };
}

async function seedCustomers(repository: InMemoryPartiesRepository): Promise<void> {
  await repository.transaction(async (tx) => {
    await repository.create(tx, scope, { kind: 'pf', roles: ['customer'], name: 'Ana Cliente', ownerId: 'user-a' }, 'user-a');
    await repository.create(tx, scope, { kind: 'pj', roles: ['customer', 'supplier'], name: 'Beta Ltda', ownerId: 'user-b' }, 'user-b');
    await repository.create(tx, scope, { kind: 'pj', roles: ['supplier'], name: 'Só Fornecedor', ownerId: 'user-a' }, 'user-a');
    await repository.create(tx, scope, { kind: 'pf', roles: ['customer'], name: 'Cliente demonstração', ownerId: 'user-a', isDemo: true }, 'user-a');
  });
}

const OWNER: EffectiveAccess = { profileId: 'p-owner', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: [], costCenterIds: [] } } as unknown as EffectiveAccess;
const SELLER_OWN: EffectiveAccess = {
  profileId: 'p-seller', profileName: 'Vendedor', isOwner: false,
  grants: [
    { resource: 'customers', actions: ['view'], ownOnly: true },
    { resource: 'sales', actions: ['view'], ownOnly: true },
  ],
  scopes: { bankAccountIds: [], costCenterIds: [] },
} as unknown as EffectiveAccess;
const FINANCE_ONLY: EffectiveAccess = {
  profileId: 'p-fin', profileName: 'Financeiro', isOwner: false,
  grants: [{ resource: 'finance_receivables', actions: ['view'], ownOnly: false }],
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
} as unknown as EffectiveAccess;

describe('F2-I2: Início lê clientes, funil e vendas do domínio novo', () => {
  it('os datasets do Início não citam mais recurso antigo de workspace_records', () => {
    expect(dashboardResources).toEqual(expect.arrayContaining(['customers', 'opportunities', 'sales']));
    for (const legacy of ['contacts', 'deals', 'products', 'contracts']) expect(dashboardResources).not.toContain(legacy);
  });

  it('clientes = pessoas com papel cliente (fornecedor puro e demonstração ficam de fora)', async () => {
    const repository = new InMemoryPartiesRepository();
    await seedCustomers(repository);
    const { readers: commercial, calls } = readers({}, repository);
    const rows = await createDashboardCommercialSource(commercial).load({ ...query, resource: 'customers', reach: { mode: 'all' } });
    expect(calls.parties[0]).toMatchObject({ roles: ['customer'] });
    expect(rows.filter((row) => row.__demo !== true).map((row) => row.name).sort()).toEqual(['Ana Cliente', 'Beta Ltda']);
    expect(rows.find((row) => row.name === 'Cliente demonstração')?.__demo).toBe(true);
  });

  it('"só os seus" filtra clientes, oportunidades e vendas no repositório pelo dono', async () => {
    const repository = new InMemoryPartiesRepository();
    await seedCustomers(repository);
    const { readers: commercial, calls } = readers({
      opportunities: [opportunity('o-a', { ownerId: 'user-a' }), opportunity('o-b', { ownerId: 'user-b' })],
      sales: [sale('s-a', { totalCents: 1000, ownerId: 'user-a' }), sale('s-b', { totalCents: 2000, ownerId: 'user-b' })],
    }, repository);
    const source = createDashboardCommercialSource(commercial);
    const reach = { mode: 'own', ownerId: 'user-a' } as const;
    const customers = await source.load({ ...query, resource: 'customers', reach });
    const opportunities = await source.load({ ...query, resource: 'opportunities', reach });
    const sales = await source.load({ ...query, resource: 'sales', reach });
    expect(calls.parties[0]?.ownerId).toBe('user-a');
    expect(calls.opportunities[0]?.ownerIds).toEqual(['user-a']);
    expect(calls.sales[0]?.ownerIds).toEqual(['user-a']);
    expect(customers.map((row) => row.name).sort()).toEqual(['Ana Cliente', 'Cliente demonstração']);
    expect(opportunities.map((row) => row.id)).toEqual(['o-a']);
    expect(sales.map((row) => row.id)).toEqual(['s-a']);
  });

  it('vendas do período = vendas confirmadas emitidas no período (datas no fuso), sem demonstração, lidas em páginas', async () => {
    const many = Array.from({ length: 205 }, (_, index) => sale(`s-${index}`, { totalCents: 100, number: index + 1 }));
    const { readers: commercial, calls } = readers({ sales: many });
    const rows = await createDashboardCommercialSource(commercial).load({ ...query, resource: 'sales', reach: { mode: 'all' } });
    expect(rows).toHaveLength(205);
    expect(calls.sales.length).toBeGreaterThan(1);
    expect(calls.sales[0]).toMatchObject({ kind: 'venda', status: 'confirmada', includeDemo: false, issuedFrom: '2026-03-01', issuedTo: '2026-03-31' });
  });

  it('o resumo conta clientes novos, oportunidades abertas, propostas e vendas confirmadas ao centavo', async () => {
    const repository = new InMemoryPartiesRepository();
    await seedCustomers(repository);
    const { readers: commercial } = readers({
      opportunities: [
        opportunity('aberta-1', { valueCents: 10_050 }),
        opportunity('proposta', { stageId: 'st-prop', valueCents: 20_025 }),
        opportunity('ganha', { stageId: 'st-ganho', status: 'ganha', valueCents: 30_000, wonAt: '2026-03-20T12:00:00.000Z' }),
        opportunity('ganha-antes', { stageId: 'st-ganho', status: 'ganha', valueCents: 99_900, wonAt: '2025-12-20T12:00:00.000Z' }),
        opportunity('perdida', { stageId: 'st-perdido', status: 'perdida', valueCents: 5_000 }),
      ],
      sales: [
        sale('v1', { totalCents: 10_001, number: 1 }),
        sale('v2', { totalCents: 20_002, number: 2 }),
        sale('cancelada', { totalCents: 50_000, status: 'cancelada' }),
        sale('orcamento', { totalCents: 70_000, kind: 'orcamento' }),
        sale('demo', { totalCents: 80_000, isDemo: true }),
        sale('fora', { totalCents: 90_000, issueDate: '2026-02-28' }),
      ],
    }, repository);
    const source = createDashboardCommercialSource(commercial);
    const service = new DashboardService({
      listAll: async (input) => input.resource === 'customers' || input.resource === 'opportunities' || input.resource === 'sales'
        ? source.load({ ...input, reach: { mode: 'all' } })
        : [],
    }, now);
    const summary = await service.summary(query);

    // Os clientes da semente foram criados "agora" (fora do período): contam no total, não como novos.
    expect(summary.metrics.find((metric) => metric.key === 'contacts_created')).toMatchObject({ source: 'customers', status: 'available' });
    expect(summary.metrics.find((metric) => metric.key === 'open_deals')).toMatchObject({ source: 'opportunities', value: 2 });
    const stage = (key: string) => summary.commercialJourney.find((item) => item.key === key);
    expect(stage('opportunities')).toMatchObject({ source: 'opportunities', count: 5 });
    expect(stage('proposals')).toMatchObject({ source: 'opportunities', count: 1, value: 200.25, basis: 'current' });
    expect(stage('sales')).toMatchObject({ source: 'sales', count: 2, value: 300.03, basis: 'period', href: '/dashboard/vendas' });
    expect(stage('contacts')).toMatchObject({ source: 'customers', href: '/dashboard/contatos' });
    expect(summary.datasets.map((dataset) => dataset.resource)).toEqual(expect.arrayContaining(['customers', 'opportunities', 'sales']));
    expect(summary.recentActivity.items.find((item) => item.id === 'sales:v1')).toMatchObject({ resource: 'sales', title: 'Venda nº 1' });
  });

  it('sem permissão: o dataset fica PERMISSION_DENIED e não é lido (nunca zero falso)', async () => {
    const loaded: string[] = [];
    // F3-C4: o financeiro é lido do razão (pela fonte do razão, não pelos registros).
    const service = new DashboardService({ listAll: async (input) => { loaded.push(input.resource); return []; } }, now, undefined, {
      load: async () => {
        loaded.push('finance');
        return { titleCount: 0, receivedCents: 0, previousReceivedCents: 0, receiptsCount: 0, paidCents: 0, monthly: [], receivablesOpenCents: 0,
          receivableOverdueCents: 0, receivableForecastCents: 0, payablesOpenCents: 0, payableForecastCents: 0, overdueReceivables: [], overdueReceivablesTotal: 0 };
      },
    });
    const summary = await service.summary(query, new Set(['finance'] as const));
    expect(loaded).toEqual(['finance']);
    expect(summary.datasets).toContainEqual({ resource: 'sales', status: 'unavailable', recordCount: 0, reasonCode: 'PERMISSION_DENIED' });
    expect(summary.commercialJourney.find((item) => item.key === 'sales')).toMatchObject({ count: null, value: null, status: 'unavailable' });
  });

  it('alcance de cada dataset comercial pelo perfil: dono vê tudo, vendedor só os seus, financeiro nada', () => {
    expect(dashboardCommercialReach('owner', OWNER, 'customers')).toEqual({ mode: 'all' });
    expect(dashboardCommercialReach('seller', SELLER_OWN, 'customers')).toEqual({ mode: 'own', ownerId: 'seller' });
    expect(dashboardCommercialReach('seller', SELLER_OWN, 'opportunities')).toEqual({ mode: 'own', ownerId: 'seller' });
    expect(dashboardCommercialReach('seller', SELLER_OWN, 'sales')).toEqual({ mode: 'own', ownerId: 'seller' });
    expect(dashboardCommercialReach('fin', FINANCE_ONLY, 'sales')).toEqual({ mode: 'denied' });
    expect(dashboardCommercialReach('fin', FINANCE_ONLY, 'customers')).toEqual({ mode: 'denied' });
  });

  it('o mapa antigo por papel usa os nomes novos (contador não vê funil nem vendas)', () => {
    const accountant = {
      actorId: 'a', tenantId: 'tenant-1', companyId: 'company-1', status: 'active' as const,
      tenantMembership: { actorId: 'a', tenantId: 'tenant-1', role: 'accountant' as const, status: 'active' as const },
      companyMembership: { actorId: 'a', tenantId: 'tenant-1', companyId: 'company-1', role: 'accountant' as const, status: 'active' as const },
      tenantRole: 'accountant' as const, companyRole: 'accountant' as const, allowedCompanyIds: ['company-1'], roles: ['accountant' as const],
    };
    const visible = [...dashboardAccessForMembership(accountant, 'operator')];
    expect(visible).not.toContain('opportunities');
    expect(visible).not.toContain('sales');
  });
});
