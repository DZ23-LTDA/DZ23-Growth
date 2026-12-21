import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { agentToolOperations } from '../api/src/agent-executions/agent-execution.schema.js';
import { crmOpportunities, crmStageHistory } from '../api/src/crm/crm.schema.js';
import { salesContracts } from '../api/src/recurring-contracts/contracts.schema.js';
import { sofiaConversationLog } from '../api/src/ai/sofia/orchestrator/sofia-orchestrator.schema.js';
import { documentAuditEvents } from '../api/src/documents/document.schema.js';
import { OperationalIntelligenceService, operationalVisibilityFor } from '../api/src/operational-intelligence/index.js';
import { workspaceActivityEvents } from '../api/src/operational-intelligence/operational-intelligence.schema.js';
import { workspaceRecords } from '../api/src/workspace-records/workspace-records.schema.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { OperationalOverdueReceivables } from '../api/src/operational-intelligence/operational-intelligence.service.js';

/*
 * F1-FIX14: a linha do tempo e as próximas ações juntam registros de vários recursos. Não há 403
 * geral: cada item aparece (ou entra na contagem) só se o perfil VÊ o recurso daquele item, pelo
 * mesmo decideAccess das telas (vendas "só as suas" do vendedor incluídas).
 * F2-I2: negócios e contratos vêm do domínio novo (funil e contratos recorrentes); eventos e registros
 * dos recursos antigos (contacts, deals, contracts, products) ficam de fora para todo perfil.
 */
const OPP_THEIRS = 'd0000000-0000-4000-8000-0000000000a3';
const OPP_MINE = 'd0000000-0000-4000-8000-0000000000a4';
// FIX-O17C: as próximas ações leem o fuso da empresa para o prazo de data pura; o fuso é injetado (a transação de mentira não tem execute).
const SAO_PAULO = { businessTimeZone: async () => 'America/Sao_Paulo' };

const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const seller = 'vendedor-1';
const old = new Date('2026-01-01T00:00:00Z');

function presetAccess(key: PresetProfileKey): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

function fakeDatabase(rows: Map<unknown, Array<Record<string, unknown>>>): DatabaseService {
  const transaction = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({ orderBy: () => ({ limit: () => ({ execute: async () => rows.get(table) ?? [] }) }) }),
      }),
    }),
  };
  return { withTenantScope: async (_scope: unknown, callback: (tx: unknown) => unknown) => callback(transaction) } as unknown as DatabaseService;
}

function activity(id: string, resource: string, snapshot: Record<string, unknown>, minute: number) {
  return { id, resource, recordId: `${resource}-${id}`, action: 'record.updated', snapshot, actorId: 'dono-1', occurredAt: new Date(Date.UTC(2026, 11, 1, 10, minute)) };
}

const timelineRows = new Map<unknown, Array<Record<string, unknown>>>([
  [workspaceActivityEvents, [
    activity('a1', 'contacts', { name: 'Cliente Alfa' }, 1),
    activity('a2', 'finance', { title: 'Cobrança Sigilosa', direction: 'receivable' }, 2),
    activity('a5', 'contracts', { title: 'Contrato Sigiloso' }, 5),
    activity('a6', 'recurso-desconhecido', { title: 'Sem mapa' }, 6),
  ]],
  [crmStageHistory, [
    { id: 'h3', opportunityId: OPP_THEIRS, toStatus: 'aberta', createdBy: 'outro-vendedor', createdAt: new Date(Date.UTC(2026, 11, 1, 10, 3)) },
    { id: 'h4', opportunityId: OPP_MINE, toStatus: 'aberta', createdBy: seller, createdAt: new Date(Date.UTC(2026, 11, 1, 10, 4)) },
  ]],
  [crmOpportunities, [
    { id: OPP_THEIRS, title: 'Negócio do colega', ownerId: 'outro-vendedor', status: 'aberta', deletedAt: null },
    { id: OPP_MINE, title: 'Meu negócio', ownerId: seller, status: 'aberta', deletedAt: null },
  ]],
  [agentToolOperations, [{ id: 'op1', toolName: 'finance.create_receivable', status: 'pending_approval', requestedBy: 'dono-1', createdAt: new Date(Date.UTC(2026, 11, 1, 10, 7)) }]],
  [documentAuditEvents, [{ id: 'd1', action: 'document.created', targetType: 'document', targetId: 'doc-1', actorId: 'dono-1', occurredAt: new Date(Date.UTC(2026, 11, 1, 10, 8)) }]],
  [sofiaConversationLog, [{ id: 'c1', contactWaId: '5511999990000', direction: 'in', messageType: 'text', provider: 'evolution', status: 'received', createdAt: new Date(Date.UTC(2026, 11, 1, 10, 9)) }]],
]);

/**
 * F3-C4: cobranças vencidas vêm do razão (lista de títulos da B5, com a visão do perfil): aqui, 2 parcelas
 * a receber vencidas de outra pessoa ("só os seus" não vê nenhuma).
 */
const overdueOthers: OperationalOverdueReceivables = async (_transaction, _scope, view) => (view.ownerId === undefined ? 2 : 0);

const recordRows = new Map<unknown, Array<Record<string, unknown>>>([
  [workspaceRecords, [
    { resource: 'tasks', data: { status: 'open', dueDate: '2026-01-02' }, updatedAt: old },
    // Recursos antigos (inclusive o financeiro antigo, F3-C4): nunca contam, nem se o banco os devolver.
    { resource: 'finance', data: { status: 'overdue', direction: 'receivable' }, updatedAt: old },
    { resource: 'finance', data: { status: 'overdue', direction: 'receivable' }, updatedAt: old },
    { resource: 'finance', data: { status: 'overdue', direction: 'receivable' }, updatedAt: old },
    { resource: 'deals', data: { status: 'open', ownerId: seller }, updatedAt: old },
    { resource: 'contracts', data: { status: 'pending' }, updatedAt: old },
    { resource: 'products', data: { stock: 0, minStock: 5 }, updatedAt: old },
  ]],
  [crmOpportunities, [
    { id: 'o1', status: 'aberta', isDemo: false, deletedAt: null, ownerId: seller, updatedAt: old },
    { id: 'o2', status: 'aberta', isDemo: false, deletedAt: null, ownerId: 'outro-vendedor', updatedAt: old },
    { id: 'o3', status: 'aberta', isDemo: false, deletedAt: null, ownerId: 'outro-vendedor', updatedAt: old },
  ]],
  [salesContracts, [{ id: 'k1', status: 'rascunho', deletedAt: null, ownerId: 'dono-1' }]],
  [agentToolOperations, [{ status: 'pending_approval' }]],
]);

describe('F1-FIX14: inteligência operacional filtra item a item pelo perfil (sem 403 geral)', () => {
  it('linha do tempo do vendedor: sem financeiro, contrato, negócio do colega, documento nem ação da Sofia', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(timelineRows));
    const events = await service.timeline(scope, 100, {}, operationalVisibilityFor(seller, presetAccess('vendedor')));
    expect(events.map((event) => event.title)).toEqual([
      expect.stringContaining('WhatsApp'),
      'Meu negócio',
    ]);
    expect(JSON.stringify(events)).not.toMatch(/Sigilos|colega|finance\.create_receivable|Documento|Cliente Alfa/u);
  });

  it('linha do tempo do financeiro: vê a cobrança e o documento; não vê conversa, negócio nem ação da Sofia', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(timelineRows));
    const events = await service.timeline(scope, 100, {}, operationalVisibilityFor('financeiro-1', presetAccess('financeiro')));
    // F2-I2: o evento do cliente antigo (contacts) não entra mais na linha do tempo.
    expect(events.map((event) => event.resource).sort()).toEqual(['documents', 'finance']);
  });

  it('o dono vê tudo o que o serviço juntou (menos recurso sem mapa de acesso: falha fechada)', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(timelineRows));
    const events = await service.timeline(scope, 100, {}, operationalVisibilityFor('dono-1', presetAccess('dono')));
    // a2 (financeiro), as 2 oportunidades, a ação da Sofia, o documento e a conversa; sem antigos nem desconhecido.
    expect(events).toHaveLength(6);
    expect(events.map((event) => event.resource)).not.toContain('recurso-desconhecido');
    expect(events.map((event) => event.resource)).not.toEqual(expect.arrayContaining(['contacts']));
    expect(events.map((event) => event.resource)).not.toEqual(expect.arrayContaining(['contracts']));
  });

  it('evento do financeiro sem direção no retrato (como grava o gatilho): só quem vê as duas direções', async () => {
    const rows = new Map<unknown, Array<Record<string, unknown>>>([[workspaceActivityEvents, [activity('f1', 'finance', { title: 'Título a pagar' }, 1)]]]);
    const service = new OperationalIntelligenceService(fakeDatabase(rows));
    const receivablesOnly: EffectiveAccess = {
      profileId: 'p', profileName: 'Só a receber', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
      grants: [{ resource: 'finance_receivables', actions: ['view'], ownOnly: false }],
    };
    expect(await service.timeline(scope, 100, {}, operationalVisibilityFor('x', receivablesOnly))).toEqual([]);
    expect(await service.timeline(scope, 100, {}, operationalVisibilityFor('financeiro-1', presetAccess('financeiro')))).toHaveLength(1);
  });

  it('próximas ações do vendedor contam só o que ele vê', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(recordRows), overdueOthers, SAO_PAULO);
    const actions = await service.recommendations(scope, operationalVisibilityFor(seller, presetAccess('vendedor')));
    // F2-I2: estoque mínimo sai (o catálogo não guarda saldo; volta com a F5).
    expect(actions.map((action) => [action.kind, action.count])).toEqual([['task', 1], ['follow_up', 1]]);
  });

  it('próximas ações do contador: cobranças sim; tarefas, negócios, contratos, estoque e aprovações não', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(recordRows), overdueOthers, SAO_PAULO);
    const actions = await service.recommendations(scope, operationalVisibilityFor('contador-1', presetAccess('contador')));
    expect(actions.map((action) => [action.kind, action.count])).toEqual([['collection', 2]]);
  });

  it('o administrador vê todas as próximas ações', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(recordRows), overdueOthers, SAO_PAULO);
    const actions = await service.recommendations(scope, operationalVisibilityFor('admin-1', presetAccess('administrador')));
    expect(actions.map((action) => [action.kind, action.count])).toEqual([
      ['approval', 1], ['task', 1], ['collection', 2], ['follow_up', 3], ['contract', 1],
    ]);
  });
});
