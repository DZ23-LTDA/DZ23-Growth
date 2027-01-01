import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { SQL } from 'drizzle-orm';

import { agentToolOperations } from '../api/src/agent-executions/agent-execution.schema.js';
import { crmOpportunities } from '../api/src/crm/crm.schema.js';
import { sofiaConversationLog } from '../api/src/ai/sofia/orchestrator/sofia-orchestrator.schema.js';
import { documentAuditEvents } from '../api/src/documents/document.schema.js';
import { workspaceRecords } from '../api/src/workspace-records/workspace-records.schema.js';
import { workspaceActivityEvents } from '../api/src/operational-intelligence/operational-intelligence.schema.js';
import { OperationalIntelligenceService, operationalVisibilityFor } from '../api/src/operational-intelligence/operational-intelligence.service.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

// F1-FIX14: estes testes são do dono (vê tudo); o filtro por perfil está em operational-intelligence-access-fix14.test.ts.
const owner = operationalVisibilityFor('dono', { profileId: 'p', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as EffectiveAccess);

// FIX-O17C: as próximas ações leem o fuso da empresa para o prazo de data pura; o fuso é injetado (a transação de mentira não tem execute).
const SAO_PAULO = { businessTimeZone: async () => 'America/Sao_Paulo' };

type CapturedCondition = { table: unknown; condition: unknown };

function databaseWith(rows: { records?: Record<string, unknown>[]; operations?: Record<string, unknown>[]; activity?: Record<string, unknown>[]; documents?: Record<string, unknown>[]; conversations?: Record<string, unknown>[]; opportunities?: Record<string, unknown>[] }, captured: CapturedCondition[] = []) {
  const client = {
    select: () => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          captured.push({ table, condition });
          return ({
          orderBy: () => ({
            limit: () => ({
              execute: async () => table === workspaceRecords ? (rows.records ?? []) : table === agentToolOperations ? (rows.operations ?? []) : table === workspaceActivityEvents ? (rows.activity ?? []) : table === documentAuditEvents ? (rows.documents ?? []) : table === sofiaConversationLog ? (rows.conversations ?? []) : table === crmOpportunities ? (rows.opportunities ?? []) : [],
            }),
          }),
        });
        },
      }),
    }),
  };
  return {
    getClient: () => client,
    withTenantScope: async <T>(_scope: unknown, handler: (transaction: typeof client) => Promise<T>) => handler(client),
  };
}

describe('OperationalIntelligenceService', () => {
  it('binds tenant and company to every universal timeline and recommendation query', async () => {
    const captured: CapturedCondition[] = [];
    // F3-C4: as cobranças vencidas vêm da lista de títulos do razão, na transação e na empresa da consulta.
    const counted: unknown[] = [];
    const service = new OperationalIntelligenceService(databaseWith({}, captured) as never, async (_transaction, scope) => { counted.push(scope); return 0; });

    await service.timeline({ tenantId: 'tenant-a', companyId: 'company-a' }, 100, {}, owner);
    await service.recommendations({ tenantId: 'tenant-b', companyId: 'company-b' }, owner);

    const dialect = new PgDialect();
    // F2-H6: a linha do tempo também consulta eventos de venda (C4) e do funil (C7): 6 consultas.
    const timelineQueries = captured.slice(0, 6).map(({ condition }) => dialect.sqlToQuery(condition as SQL));
    const recommendationQueries = captured.slice(6).map(({ condition }) => dialect.sqlToQuery(condition as SQL));

    expect(timelineQueries).toHaveLength(6);
    // F2-I2: registros (só tarefas; F3-C4: o financeiro é o razão), ações da Sofia, funil e contratos recorrentes.
    expect(recommendationQueries).toHaveLength(4);
    expect(counted).toEqual([{ tenantId: 'tenant-b', companyId: 'company-b' }]);
    for (const query of timelineQueries) {
      expect(query.sql).toMatch(/tenant_id.*company_id/u);
      expect(query.params).toEqual(expect.arrayContaining(['tenant-a', 'company-a']));
      expect(query.params).not.toEqual(expect.arrayContaining(['tenant-b', 'company-b']));
    }
    for (const query of recommendationQueries) {
      expect(query.sql).toMatch(/tenant_id.*company_id/u);
      expect(query.params).toEqual(expect.arrayContaining(['tenant-b', 'company-b']));
      expect(query.params).not.toEqual(expect.arrayContaining(['tenant-a', 'company-a']));
    }
  });

  it('keeps timeline tenant-scoped and combines workspace with Sofia activity', async () => {
    const service = new OperationalIntelligenceService(databaseWith({
      records: [{ id: '9c123da0-8552-4f2e-97fb-d7ed0d37c455', resource: 'tasks', data: { name: 'Maria' }, updatedAt: new Date('2026-07-27T10:00:00Z') }],
      activity: [{ id: 'event-1', resource: 'tasks', recordId: '9c123da0-8552-4f2e-97fb-d7ed0d37c455', action: 'updated', actorId: 'user-1', snapshot: { name: 'Maria', status: 'active' }, occurredAt: new Date('2026-07-27T10:00:00Z') }],
      operations: [{ id: 'operation-1', toolName: 'send_message', status: 'completed', requestedBy: 'user-1', createdAt: new Date('2026-07-27T11:00:00Z') }],
    }) as never);

    const result = await service.timeline({ tenantId: 'tenant-1', companyId: 'company-1' }, 100, {}, owner);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ source: 'sofia', action: 'completed' });
    expect(result[1]).toMatchObject({ source: 'workspace', title: 'Maria', status: 'active' });
  });

  it('derives only evidence-backed next actions from current operational records', async () => {
    const service = new OperationalIntelligenceService(databaseWith({
      records: [
        { id: 'task-1', resource: 'tasks', data: { status: 'open', dueDate: '2026-07-20' }, updatedAt: new Date('2026-07-20') },
        // F3-C4: o registro antigo do financeiro não conta; a cobrança vencida vem do razão (abaixo).
        { id: 'invoice-1', resource: 'finance', data: { status: 'overdue' }, updatedAt: new Date('2026-07-26') },
        { id: 'deleted', resource: 'tasks', data: { status: 'open', dueDate: '2026-07-01' }, deletedAt: new Date('2026-07-25'), updatedAt: new Date('2026-07-25') },
      ],
      operations: [{ id: 'approval-1', status: 'pending_approval' }],
      // F2-I2: o negócio parado vem do funil (C7), não de workspace_records 'deals'; estoque mínimo sai até a F5.
      opportunities: [{ id: 'd0000000-0000-4000-8000-000000000001', status: 'aberta', isDemo: false, deletedAt: null, ownerId: 'vendedor-1', updatedAt: new Date('2026-07-01') }],
    }) as never, async () => 1, SAO_PAULO);

    const result = await service.recommendations({ tenantId: 'tenant-1', companyId: 'company-1' }, owner);
    expect(result.map((item) => item.kind)).toEqual(['approval', 'task', 'collection', 'follow_up']);
    expect(result.find((item) => item.kind === 'approval')).toMatchObject({ requiresApproval: true, count: 1 });
    expect(result.find((item) => item.kind === 'task')).toMatchObject({ count: 1 });
    expect(result.find((item) => item.kind === 'follow_up')).toMatchObject({ href: '/dashboard/funil', count: 1 });
  });

  it('adds document audit trails without crossing the requested scope', async () => {
    const service = new OperationalIntelligenceService(databaseWith({
      documents: [{ id: 'document-event-1', targetType: 'document', targetId: '7c123da0-8552-4f2e-97fb-d7ed0d37c455', action: 'document.created', actorId: 'user-1', occurredAt: new Date('2026-07-27T12:00:00Z') }],
    }) as never);

    const result = await service.timeline({ tenantId: 'tenant-1', companyId: 'company-1' }, 100, {}, owner);

    expect(result).toEqual([
      expect.objectContaining({ id: 'document:document-event-1', resource: 'documents', action: 'document.created', title: 'Documento criado' }),
    ]);
  });

  it('returns only document events when the universal timeline is filtered by documents', async () => {
    const service = new OperationalIntelligenceService(databaseWith({
      documents: [{ id: 'document-event-1', targetId: '7c123da0-8552-4f2e-97fb-d7ed0d37c455', action: 'document.created', actorId: 'user-1', occurredAt: new Date('2026-07-27T12:00:00Z') }],
      conversations: [{ id: 'conversation-in', contactWaId: '5511999999999', direction: 'inbound', messageType: 'text', provider: 'evolution', status: 'recorded', createdAt: new Date('2026-07-27T14:00:00Z') }],
    }) as never);

    const result = await service.timeline({ tenantId: 'tenant-1', companyId: 'company-1' }, 100, { resource: 'documents' }, owner);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ resource: 'documents', id: 'document:document-event-1' });
  });

  it('adds privacy-safe native conversation events ordered with the universal timeline', async () => {
    const service = new OperationalIntelligenceService(databaseWith({
      conversations: [
        { id: 'conversation-in', contactWaId: '5511999999999', direction: 'inbound', messageType: 'audio', provider: 'evolution', status: 'recorded', createdAt: new Date('2026-07-27T14:00:00Z') },
        { id: 'conversation-out', contactWaId: '5511999999999', direction: 'outbound', messageType: 'text', provider: 'meta_whatsapp', status: 'sent', createdAt: new Date('2026-07-27T15:00:00Z') },
      ],
    }) as never);

    // F1-FIX17 item 3: o evento leva o id da conversa, nunca o número do contato (`contactWaId`);
    // filtrar pelo número não consulta conversas (ver operational-intelligence-owner-fix17.test.ts).
    const result = await service.timeline({ tenantId: 'tenant-1', companyId: 'company-1' }, 100, { resource: 'conversations' }, owner);

    expect(result).toEqual([
      expect.objectContaining({ id: 'conversation:conversation-out', resource: 'conversations', recordId: 'conversation-out', action: 'message.sent', title: 'WhatsApp oficial · texto enviado', status: 'sent' }),
      expect.objectContaining({ id: 'conversation:conversation-in', resource: 'conversations', recordId: 'conversation-in', action: 'message.received', title: 'WhatsApp por QR Code · áudio recebido', status: 'recorded' }),
    ]);
    expect(JSON.stringify(result)).not.toContain('messageText');
    expect(JSON.stringify(result)).not.toContain('5511999999999');
  });
});
