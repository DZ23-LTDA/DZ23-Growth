import { describe, expect, it } from 'vitest';

import { agentToolOperations } from '../api/src/agent-executions/agent-execution.schema.js';
import { sofiaConversationLog } from '../api/src/ai/sofia/orchestrator/sofia-orchestrator.schema.js';
import { documentAuditEvents, tenantDocuments } from '../api/src/documents/document.schema.js';
import { OperationalIntelligenceService, operationalVisibilityFor } from '../api/src/operational-intelligence/index.js';
import { workspaceActivityEvents } from '../api/src/operational-intelligence/operational-intelligence.schema.js';
import { workspaceRecords } from '../api/src/workspace-records/workspace-records.schema.js';

import type { AccessResource, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseService } from '../api/src/database/index.js';

/*
 * F1-FIX17 item 3 (auditoria DeepSeek do FIX14-16): na linha do tempo e nas próximas ações,
 * conversas, documentos e ações da Sofia não respeitavam "só os seus", e o evento de conversa
 * levava `recordId: contactWaId` (o telefone do contato, em claro). Agora:
 *   - conversa: o registro de conversa não tem dono; só quem vê TODAS as conversas vê o evento
 *     (perfil "só as suas" não vê nenhuma: falha fechada);
 *   - documento: "só os seus" vê só os eventos dos próprios documentos (F1-FIX18 item 4: pelo
 *     dono do documento, não por quem agiu; ver operational-intelligence-document-owner-fix18);
 *   - ação da Sofia: "só as suas" vê e conta só as que ele pediu;
 *   - o evento de conversa usa o id da conversa; o telefone nunca sai, e filtrar por telefone não
 *     devolve nada (não vira oráculo de número).
 */
const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const me = 'usuario-1';
const phone = '5511999990000';
const conversationId = '0f8fad5b-d9cb-469f-a165-70867728950e';

function access(grants: Array<[AccessResource, boolean]>): EffectiveAccess {
  return {
    profileId: 'p', profileName: 'Personalizado', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    grants: grants.map(([resource, ownOnly]) => ({ resource, actions: ['view'], ownOnly })),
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

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));
const rows = new Map<unknown, Array<Record<string, unknown>>>([
  [sofiaConversationLog, [{ id: conversationId, contactWaId: phone, direction: 'inbound', messageType: 'text', provider: 'evolution', status: 'received', createdAt: at(1) }]],
  [documentAuditEvents, [
    { id: 'd-meu', action: 'document.created', targetType: 'document', targetId: '7c123da0-8552-4f2e-97fb-d7ed0d37c455', actorId: me, occurredAt: at(2) },
    { id: 'd-colega', action: 'document.created', targetType: 'document', targetId: '8c123da0-8552-4f2e-97fb-d7ed0d37c455', actorId: 'colega-1', occurredAt: at(3) },
  ]],
  // F1-FIX18 item 4: o dono do documento (quem o criou) decide, não quem agiu no evento.
  [tenantDocuments, [
    { id: '7c123da0-8552-4f2e-97fb-d7ed0d37c455', createdBy: me },
    { id: '8c123da0-8552-4f2e-97fb-d7ed0d37c455', createdBy: 'colega-1' },
  ]],
  [agentToolOperations, [
    { id: 'op-meu', toolName: 'tasks.create', status: 'pending_approval', requestedBy: me, createdAt: at(4) },
    { id: 'op-colega', toolName: 'deals.apply_discount', status: 'pending_approval', requestedBy: 'colega-1', createdAt: at(5) },
  ]],
  [workspaceRecords, []],
]);

describe('F1-FIX17 item 3: inteligência operacional filtra conversas, documentos e ações da Sofia pelo dono', () => {
  it('"só os seus" em conversas, documentos e Sofia: nenhuma conversa, só o próprio documento e a própria ação', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(rows));
    const visibility = operationalVisibilityFor(me, access([['inbox', true], ['documents', true], ['sofia', true]]));
    const events = await service.timeline(scope, 100, {}, visibility);
    expect(events.map((event) => event.id).sort()).toEqual(['document:d-meu', 'sofia:op-meu']);
    const actions = await service.recommendations(scope, visibility);
    expect(actions.map((action) => [action.kind, action.count])).toEqual([['approval', 1]]);
  });

  it('quem vê todas as conversas vê o evento pelo id da conversa; o telefone nunca sai', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase(rows));
    const events = await service.timeline(scope, 100, { resource: 'conversations' }, operationalVisibilityFor(me, access([['inbox', false]])));
    expect(events).toEqual([expect.objectContaining({ id: `conversation:${conversationId}`, resource: 'conversations', recordId: conversationId })]);
    expect(JSON.stringify(events)).not.toContain(phone);
  });

  it('filtrar a linha do tempo pelo telefone não consulta conversas (sem oráculo); pelo id da conversa, sim', async () => {
    const captured: Captured[] = [];
    const service = new OperationalIntelligenceService(fakeDatabase(rows, captured));
    const visibility = operationalVisibilityFor(me, access([['inbox', false]]));
    expect(await service.timeline(scope, 100, { resource: 'conversations', recordId: phone }, visibility)).toEqual([]);
    expect(captured.some((entry) => entry.table === sofiaConversationLog)).toBe(false);
    const byId = await service.timeline(scope, 100, { resource: 'conversations', recordId: conversationId }, visibility);
    expect(byId.map((event) => event.recordId)).toEqual([conversationId]);
  });

  it('atividade de registro excluído ou que não existe mais aparece sem o título; a do registro vivo, com ele', async () => {
    const [alive, removed, gone] = ['1c123da0-8552-4f2e-97fb-d7ed0d37c455', '2c123da0-8552-4f2e-97fb-d7ed0d37c455', '3c123da0-8552-4f2e-97fb-d7ed0d37c455'];
    const activity = (recordId: string, minute: number, action: string, title: string) => ({
      id: `a-${recordId.slice(0, 2)}-${action}`, resource: 'tasks', recordId, action, actorId: me, snapshot: { title, status: 'open' }, occurredAt: at(minute),
    });
    const service = new OperationalIntelligenceService(fakeDatabase(new Map<unknown, Array<Record<string, unknown>>>([
      [workspaceActivityEvents, [activity(alive, 1, 'created', 'Tarefa viva'), activity(removed, 2, 'created', 'Ligar para Marina'), activity(removed, 3, 'deleted', 'Ligar para Marina'), activity(gone, 4, 'updated', 'Cobrar Rosa')]],
      [workspaceRecords, [{ id: alive, resource: 'tasks', data: { ownerId: me }, deletedAt: null }, { id: removed, resource: 'tasks', data: { ownerId: me }, deletedAt: at(3) }]],
    ])));
    const events = await service.timeline(scope, 100, {}, operationalVisibilityFor(me, access([['tasks', false]])));
    expect(events.map((event) => event.title).sort()).toEqual(['Registro excluído', 'Registro excluído', 'Registro excluído', 'Tarefa viva']);
    expect(JSON.stringify(events)).not.toMatch(/Marina|Rosa/u);
  });

  it('sem ver conversas, a consulta de conversas nem roda', async () => {
    const captured: Captured[] = [];
    const service = new OperationalIntelligenceService(fakeDatabase(rows, captured));
    await service.timeline(scope, 100, {}, operationalVisibilityFor(me, access([['documents', false]])));
    expect(captured.some((entry) => entry.table === sofiaConversationLog)).toBe(false);
  });
});

describe('linha do tempo e próximas ações seguem a unidade do registro', () => {
  it('tarefa de outra unidade fica de fora; a da própria unidade e a da empresa toda entram; o dono vê tudo', () => {
    const grants = access([['tasks', false], ['customers', false]]);
    const seen = (visibility: ReturnType<typeof operationalVisibilityFor>, resource = 'tasks') => [{ businessUnitId: 'u1' }, { businessUnitId: 'u2' }, {}].map((data) => visibility.record(resource, data));
    expect(seen(operationalVisibilityFor(me, grants, ['u1']))).toEqual([true, false, true]);
    expect(seen(operationalVisibilityFor(me, grants, []))).toEqual([false, false, true]);
    expect(seen(operationalVisibilityFor(me, { ...grants, isOwner: true }, []))).toEqual([true, true, true]);
  });
});
