import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { agentToolOperations } from '../api/src/agent-executions/agent-execution.schema.js';
import { crmOpportunities } from '../api/src/crm/crm.schema.js';
import { OperationalIntelligenceService, operationalVisibilityFor } from '../api/src/operational-intelligence/index.js';
import { workspaceActivityEvents } from '../api/src/operational-intelligence/operational-intelligence.schema.js';
import { salesContracts } from '../api/src/recurring-contracts/contracts.schema.js';
import { workspaceRecords } from '../api/src/workspace-records/workspace-records.schema.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { OperationalOverdueReceivables } from '../api/src/operational-intelligence/operational-intelligence.service.js';
import type { SQL } from 'drizzle-orm';

/*
 * F2-I2: a inteligência operacional não lê mais clientes, produtos, negócios nem contratos de
 * `workspace_records`.
 *   - Linha do tempo: eventos de registro dos recursos antigos (contacts, products, deals, contracts,
 *     pos-*) ficam de fora da consulta E do resultado (o registro de origem também não é lido); as
 *     vendas e o funil (H6) continuam.
 *   - Próximas ações: "negócios sem avanço" = oportunidades ABERTAS do funil sem atualização há 3 dias;
 *     "contratos" = contratos recorrentes em rascunho aguardando ativação; cada um contado só se o
 *     perfil vê aquele registro (dono). Estoque mínimo sai (o catálogo não guarda saldo; volta na F5).
 */
// FIX-O17C: as próximas ações leem o fuso da empresa para o prazo de data pura; o fuso é injetado (a transação de mentira não tem execute).
const SAO_PAULO = { businessTimeZone: async () => 'America/Sao_Paulo' };

const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const seller = 'vendedor-1';
const colleague = 'vendedor-2';
const old = new Date('2026-01-01T00:00:00Z');
const recent = new Date();

function presetAccess(key: PresetProfileKey): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

type Captured = { table: unknown; condition: unknown };

function fakeDatabase(rows: Map<unknown, Array<Record<string, unknown>>>, captured: Captured[] = []): DatabaseService {
  const transaction = {
    select: () => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          captured.push({ table, condition });
          return { orderBy: () => ({ limit: () => ({ execute: async () => rows.get(table) ?? [] }) }) };
        },
      }),
    }),
  };
  return { withTenantScope: async (_scope: unknown, callback: (tx: unknown) => unknown) => callback(transaction) } as unknown as DatabaseService;
}

const at = (minute: number) => new Date(Date.UTC(2026, 11, 2, 10, minute));
const LEGACY_IDS = ['c0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000004'];
const TASK_ID = 'c0000000-0000-4000-8000-000000000005';

const timelineRows = new Map<unknown, Array<Record<string, unknown>>>([
  [workspaceActivityEvents, [
    { id: 'l1', resource: 'contacts', recordId: LEGACY_IDS[0], action: 'updated', snapshot: { name: 'Cliente antigo' }, actorId: 'dono-1', occurredAt: at(1) },
    { id: 'l2', resource: 'products', recordId: LEGACY_IDS[1], action: 'updated', snapshot: { name: 'Produto antigo' }, actorId: 'dono-1', occurredAt: at(2) },
    { id: 'l3', resource: 'deals', recordId: LEGACY_IDS[2], action: 'updated', snapshot: { title: 'Negócio antigo' }, actorId: 'dono-1', occurredAt: at(3) },
    { id: 'l4', resource: 'contracts', recordId: LEGACY_IDS[3], action: 'updated', snapshot: { title: 'Contrato antigo' }, actorId: 'dono-1', occurredAt: at(4) },
    { id: 't1', resource: 'tasks', recordId: TASK_ID, action: 'updated', snapshot: { title: 'Ligar para o cliente' }, actorId: 'dono-1', occurredAt: at(5) },
  ]],
  [workspaceRecords, [
    { id: LEGACY_IDS[0], resource: 'contacts', data: { name: 'Cliente antigo' } },
    { id: TASK_ID, resource: 'tasks', data: { title: 'Ligar para o cliente' } },
  ]],
]);

describe('F2-I2: linha do tempo sem os recursos antigos', () => {
  it('a consulta de atividade exclui os recursos antigos e o resultado também (defesa em profundidade)', async () => {
    const captured: Captured[] = [];
    const service = new OperationalIntelligenceService(fakeDatabase(timelineRows, captured));
    const events = await service.timeline(scope, 100, {}, operationalVisibilityFor('dono-1', presetAccess('dono')));
    expect(events.map((event) => event.resource)).toEqual(['tasks']);
    const dialect = new PgDialect();
    const activity = dialect.sqlToQuery(captured.find((entry) => entry.table === workspaceActivityEvents)!.condition as SQL);
    expect(activity.sql).toMatch(/not in/iu);
    expect(activity.params).toEqual(expect.arrayContaining(['contacts', 'products', 'deals', 'contracts', 'pos-quotes', 'pos-commission-rules', 'pos-commissions']));
    // O registro de origem só é lido para os eventos que entram (nenhum id antigo na consulta).
    const sources = dialect.sqlToQuery(captured.find((entry) => entry.table === workspaceRecords)!.condition as SQL);
    expect(sources.params).toEqual(expect.arrayContaining([TASK_ID]));
    for (const id of LEGACY_IDS) expect(sources.params).not.toContain(id);
  });

  it('filtrar por um recurso antigo não consulta a atividade (nem devolve nada)', async () => {
    const captured: Captured[] = [];
    const service = new OperationalIntelligenceService(fakeDatabase(timelineRows, captured));
    for (const resource of ['contacts', 'products', 'deals', 'contracts']) {
      expect(await service.timeline(scope, 100, { resource }, operationalVisibilityFor('dono-1', presetAccess('dono')))).toEqual([]);
    }
    expect(captured.some((entry) => entry.table === workspaceActivityEvents)).toBe(false);
  });
});

const OPP = (n: number) => `d0000000-0000-4000-8000-00000000000${n}`;
const CONTRACT = (n: number) => `e0000000-0000-4000-8000-00000000000${n}`;

/** F3-C4: uma parcela a receber vencida no razão, de outra pessoa ("só os seus" não vê). */
const overdueOne: OperationalOverdueReceivables = async (_transaction, _scope, view) => (view.ownerId === undefined ? 1 : 0);

const recommendationRows = new Map<unknown, Array<Record<string, unknown>>>([
  [workspaceRecords, [
    { resource: 'tasks', data: { status: 'open', dueDate: '2026-01-02' }, updatedAt: old },
    // Antigos (F3-C4: inclusive o financeiro antigo): o serviço não pode contá-los mesmo que o banco os devolva.
    { resource: 'finance', data: { status: 'overdue', direction: 'receivable' }, updatedAt: old },
    { resource: 'deals', data: { status: 'open', ownerId: seller }, updatedAt: old },
    { resource: 'contracts', data: { status: 'pending' }, updatedAt: old },
    { resource: 'products', data: { stock: 0, minStock: 5 }, updatedAt: old },
  ]],
  [crmOpportunities, [
    { id: OPP(1), ownerId: seller, status: 'aberta', isDemo: false, deletedAt: null, updatedAt: old },
    { id: OPP(2), ownerId: colleague, status: 'aberta', isDemo: false, deletedAt: null, updatedAt: old },
    { id: OPP(3), ownerId: colleague, status: 'aberta', isDemo: false, deletedAt: null, updatedAt: old },
    // Recente, fechada, demonstração ou apagada: não conta (o Postgres já filtra; o serviço confere).
    { id: OPP(4), ownerId: seller, status: 'aberta', isDemo: false, deletedAt: null, updatedAt: recent },
    { id: OPP(5), ownerId: seller, status: 'ganha', isDemo: false, deletedAt: null, updatedAt: old },
    { id: OPP(6), ownerId: seller, status: 'aberta', isDemo: true, deletedAt: null, updatedAt: old },
    { id: OPP(7), ownerId: seller, status: 'aberta', isDemo: false, deletedAt: old, updatedAt: old },
  ]],
  [salesContracts, [
    { id: CONTRACT(1), ownerId: seller, status: 'rascunho', deletedAt: null },
    { id: CONTRACT(2), ownerId: colleague, status: 'rascunho', deletedAt: null },
    { id: CONTRACT(3), ownerId: seller, status: 'ativo', deletedAt: null },
  ]],
  [agentToolOperations, [{ status: 'pending_approval', requestedBy: 'dono-1' }]],
]);

describe('F2-I2: próximas ações no domínio novo', () => {
  it('administrador: funil parado e contratos em rascunho vêm das tabelas novas; nada de estoque nem do recurso antigo', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(recommendationRows), overdueOne, SAO_PAULO);
    const actions = await service.recommendations(scope, operationalVisibilityFor('admin-1', presetAccess('administrador')));
    expect(actions.map((action) => [action.kind, action.count])).toEqual([
      ['approval', 1], ['task', 1], ['collection', 1], ['follow_up', 3], ['contract', 2],
    ]);
    expect(actions.find((action) => action.kind === 'follow_up')).toMatchObject({ href: '/dashboard/funil', title: '3 oportunidades estão sem avanço' });
    expect(actions.find((action) => action.kind === 'contract')).toMatchObject({ href: '/dashboard/vendas?aba=contratos', title: '2 contratos em rascunho aguardam ativação' });
  });

  it('vendedor "só os seus": conta só as próprias oportunidades; contrato não (sem acesso a contratos)', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(recommendationRows), overdueOne, SAO_PAULO);
    const actions = await service.recommendations(scope, operationalVisibilityFor(seller, presetAccess('vendedor')));
    expect(actions.map((action) => [action.kind, action.count])).toEqual([['task', 1], ['follow_up', 1]]);
  });

  it('contador: nem a consulta do funil nem a de contratos rodam', async () => {
    const captured: Captured[] = [];
    const service = new OperationalIntelligenceService(fakeDatabase(recommendationRows, captured), overdueOne, SAO_PAULO);
    const actions = await service.recommendations(scope, operationalVisibilityFor('contador-1', presetAccess('contador')));
    expect(actions.map((action) => [action.kind, action.count])).toEqual([['collection', 1]]);
    expect(captured.some((entry) => entry.table === crmOpportunities || entry.table === salesContracts)).toBe(false);
  });

  it('a leitura de registros se limita a tarefas (F3-C4: o financeiro vem do razão); funil e contratos presos à empresa e sem apagados', async () => {
    const captured: Captured[] = [];
    const service = new OperationalIntelligenceService(fakeDatabase(recommendationRows, captured), overdueOne, SAO_PAULO);
    await service.recommendations(scope, operationalVisibilityFor('dono-1', presetAccess('dono')));
    const dialect = new PgDialect();
    const query = (table: unknown) => dialect.sqlToQuery(captured.find((entry) => entry.table === table)!.condition as SQL);
    expect(query(workspaceRecords).params).toEqual(expect.arrayContaining(['tasks']));
    expect(query(workspaceRecords).params).not.toContain('finance');
    expect(query(workspaceRecords).params).not.toEqual(expect.arrayContaining(['deals']));
    for (const table of [crmOpportunities, salesContracts]) {
      expect(query(table).sql).toMatch(/tenant_id.*company_id/u);
      expect(query(table).sql).toMatch(/deleted_at.*is null/iu);
      expect(query(table).params).toEqual(expect.arrayContaining([scope.tenantId, scope.companyId]));
    }
    expect(query(crmOpportunities).params).toEqual(expect.arrayContaining(['aberta']));
    expect(query(salesContracts).params).toEqual(expect.arrayContaining(['rascunho']));
  });
});
