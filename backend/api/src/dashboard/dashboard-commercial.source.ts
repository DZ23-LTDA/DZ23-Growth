import { DrizzleCrmRepository } from '../crm/crm.repository.js';
import { DrizzlePartiesRepository } from '../parties/parties.repository.js';
import { partyListScope } from '../routes/parties/party-access.js';
import { salesListScope } from '../sales/sales-access.js';
import { DrizzleSalesRepository } from '../sales/sales.repository.js';

import type { EffectiveAccess } from '../access-control/access.types.js';
import type { CrmOpportunityPage, CrmOpportunityQuery, CrmPipeline } from '../crm/crm.types.js';
import type { DatabaseService } from '../database/index.js';
import type { PartyListQuery, PartyListResult } from '../parties/parties.types.js';
import type { SalesListQuery, SalesListResult } from '../sales/sales.types.js';
import type { WorkspaceRecordData } from '../workspace-records/index.js';
import type { DashboardCommercialResource } from './dashboard.types.js';

/**
 * F2-I2: o que o Início lê do domínio comercial NOVO (no lugar de `workspace_records` contacts/deals):
 *   - `customers`: pessoas com papel cliente (`parties`);
 *   - `opportunities`: oportunidades do funil (`crm_opportunities`) com o nome e o tipo da etapa;
 *   - `sales`: vendas CONFIRMADAS emitidas no período (mesma fonte do relatório de vendas, C8),
 *     sem demonstração.
 * Cada linha vira um registro do painel com os campos que o `DashboardService` usa. Valores ficam em
 * CENTAVOS (`valueCents`, `totalCents`); o serviço converte para reais só no fim.
 * "Só os seus" filtra no repositório (lista e total), nunca depois da página.
 */
type Scope = { tenantId: string; companyId: string };

export type DashboardCommercialReaders = {
  parties: { list(scope: Scope, query: PartyListQuery): Promise<PartyListResult> };
  opportunities: {
    listOpportunities(scope: Scope, query: CrmOpportunityQuery): Promise<CrmOpportunityPage>;
    listPipelines(scope: Scope): Promise<CrmPipeline[]>;
  };
  sales: { list(scope: Scope, query: SalesListQuery): Promise<SalesListResult> };
};

export type DashboardCommercialReach = { mode: 'all' } | { mode: 'own'; ownerId: string } | { mode: 'denied' };

export type DashboardCommercialLoadInput = Scope & {
  resource: DashboardCommercialResource;
  reach: Exclude<DashboardCommercialReach, { mode: 'denied' }>;
  from: Date;
  to: Date;
  timezone: string;
};

/** Teto de linhas por dataset (o painel resume; acima disso o dataset fica indisponível, nunca truncado calado). */
export const DASHBOARD_COMMERCIAL_MAX_ROWS = 10_000;
const PAGE_SIZES = { customers: 100, opportunities: 500, sales: 200 } as const;

export class DashboardCommercialTooLargeError extends Error {
  constructor(readonly resource: DashboardCommercialResource) {
    super('DASHBOARD_COMMERCIAL_TOO_LARGE');
    this.name = 'DashboardCommercialTooLargeError';
  }
}

/** Postgres: os repositórios Drizzle dos domínios (RLS por empresa em cada leitura). */
export function postgresDashboardCommercialReaders(database: DatabaseService): DashboardCommercialReaders {
  const crm = new DrizzleCrmRepository(database);
  return {
    parties: new DrizzlePartiesRepository(database),
    opportunities: { listOpportunities: (scope, query) => crm.listOpportunities(scope, query), listPipelines: (scope) => crm.listPipelines(scope) },
    sales: new DrizzleSalesRepository(database),
  };
}

/**
 * Alcance do perfil em cada dataset comercial, pelo MESMO critério das telas: clientes como a lista
 * de clientes (`partyListScope`), funil e vendas como as listas de vendas (`salesListScope`).
 * Perfil malformado nega (falha fechada).
 */
export function dashboardCommercialReach(actorId: string, access: EffectiveAccess, resource: DashboardCommercialResource): DashboardCommercialReach {
  if (typeof access !== 'object' || access === null || !Array.isArray(access.grants)) return { mode: 'denied' };
  try {
    const reach = resource === 'customers' ? partyListScope(actorId, access, 'customer') : salesListScope(actorId, access);
    if (reach.mode === 'denied') return { mode: 'denied' };
    return reach.mode === 'own' ? { mode: 'own', ownerId: reach.ownerId } : { mode: 'all' };
  } catch {
    return { mode: 'denied' };
  }
}

export type DashboardCommercialSource = { load(input: DashboardCommercialLoadInput): Promise<WorkspaceRecordData[]> };

export function createDashboardCommercialSource(readers: DashboardCommercialReaders): DashboardCommercialSource {
  return {
    async load(input) {
      const scope = { tenantId: input.tenantId, companyId: input.companyId };
      if (input.resource === 'customers') return loadCustomers(readers, scope, input);
      if (input.resource === 'opportunities') return loadOpportunities(readers, scope, input);
      return loadSales(readers, scope, input);
    },
  };
}

async function pages<T>(resource: DashboardCommercialResource, read: (page: number, pageSize: number) => Promise<{ items: T[]; total: number }>): Promise<T[]> {
  const pageSize = PAGE_SIZES[resource];
  const rows: T[] = [];
  for (let page = 1; ; page += 1) {
    const result = await read(page, pageSize);
    if (result.total > DASHBOARD_COMMERCIAL_MAX_ROWS) throw new DashboardCommercialTooLargeError(resource);
    rows.push(...result.items);
    if (result.items.length < pageSize || page * pageSize >= result.total) break;
  }
  return rows;
}

function demo(isDemo: boolean): Record<string, unknown> {
  return isDemo ? { __demo: true } : {};
}

async function loadCustomers(readers: DashboardCommercialReaders, scope: Scope, input: DashboardCommercialLoadInput): Promise<WorkspaceRecordData[]> {
  const parties = await pages('customers', (page, pageSize) => readers.parties.list(scope, {
    roles: ['customer'],
    ...(input.reach.mode === 'own' ? { ownerId: input.reach.ownerId } : {}),
    page, pageSize,
  }));
  return parties
    .filter((party) => party.roles.includes('customer'))
    .map((party) => ({
      id: party.id, recordType: 'customer', name: party.name, ownerId: party.ownerId,
      status: party.active ? 'active' : 'inactive', createdAt: party.createdAt, updatedAt: party.updatedAt,
      ...demo(party.isDemo),
    }));
}

async function loadOpportunities(readers: DashboardCommercialReaders, scope: Scope, input: DashboardCommercialLoadInput): Promise<WorkspaceRecordData[]> {
  const [pipelines, opportunities] = await Promise.all([
    readers.opportunities.listPipelines(scope),
    pages('opportunities', (page, pageSize) => readers.opportunities.listOpportunities(scope, {
      ...(input.reach.mode === 'own' ? { ownerIds: [input.reach.ownerId] } : {}),
      page, pageSize,
    })),
  ]);
  const stages = new Map(pipelines.flatMap((pipeline) => pipeline.stages.map((stage) => [stage.id, stage] as const)));
  return opportunities.map((opportunity) => {
    const stage = stages.get(opportunity.stageId);
    return {
      id: opportunity.id, recordType: 'opportunity', title: opportunity.title, ownerId: opportunity.ownerId,
      status: opportunity.status, stageName: stage?.name ?? '', stageKind: stage?.kind ?? opportunity.status,
      valueCents: opportunity.valueCents,
      ...(opportunity.wonAt ? { wonAt: opportunity.wonAt } : {}),
      createdAt: opportunity.createdAt, updatedAt: opportunity.updatedAt,
      ...demo(opportunity.isDemo),
    };
  });
}

async function loadSales(readers: DashboardCommercialReaders, scope: Scope, input: DashboardCommercialLoadInput): Promise<WorkspaceRecordData[]> {
  const sales = await pages('sales', (page, pageSize) => readers.sales.list(scope, {
    kind: 'venda', status: 'confirmada', includeDemo: false,
    issuedFrom: zonedDate(input.from, input.timezone), issuedTo: zonedDate(input.to, input.timezone),
    ...(input.reach.mode === 'own' ? { ownerIds: [input.reach.ownerId] } : {}),
    page, pageSize,
  }));
  return sales
    .filter((sale) => sale.kind === 'venda' && sale.status === 'confirmada' && !sale.isDemo)
    .map((sale) => ({
      id: sale.id, recordType: 'sale', title: `Venda nº ${sale.number}`, ownerId: sale.ownerId,
      status: sale.status, issueDate: sale.issueDate, totalCents: sale.totals.totalCents,
      createdAt: sale.createdAt, updatedAt: sale.updatedAt,
    }));
}

/** AAAA-MM-DD do instante no fuso informado (o período do painel vem em instantes; a venda, em data). */
export function zonedDate(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '00';
  return `${part('year')}-${part('month')}-${part('day')}`;
}
