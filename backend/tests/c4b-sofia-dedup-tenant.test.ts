import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { DrizzleSofiaOrchestratorRepository } from '../api/src/ai/sofia/orchestrator/sofia-orchestrator.database-client.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../api/src/database/index.js';

/*
 * F0-C4b itens 4 e 9: a deduplicação da Sofia acha a linha pela chave da transação
 * (dz23.sofia_message_id), que a política mostra sem olhar o inquilino. Linha de OUTRO inquilino
 * (ou de outra empresa) com o mesmo message_id nunca volta como "a sua": vira erro. E a pergunta
 * "já registrei?" filtra pelo inquilino.
 */
const dialect = new PgDialect();

type Row = Record<string, unknown>;

function fakeDatabase(existing: Row[]) {
  const contexts: unknown[] = [];
  const conditions: Array<{ sql: string; params: unknown[] }> = [];
  const inserted: Row[] = [];
  const client = {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => {
          const rendered = dialect.sqlToQuery(condition);
          conditions.push({ sql: rendered.sql, params: rendered.params });
          return { execute: async () => existing };
        },
      }),
    }),
    insert: () => ({
      values: (value: Row) => ({
        returning: () => ({
          execute: async () => {
            const row = { ...value, id: 'novo', createdAt: new Date(), updatedAt: new Date(), deletedAt: null };
            inserted.push(row);
            return [row];
          },
        }),
      }),
    }),
  };
  const database = {
    withRlsContext: async <T>(context: unknown, handler: (tx: unknown) => Promise<T>) => {
      contexts.push(context);
      return handler(client);
    },
  } as unknown as DatabaseService;
  return { database, contexts, conditions, inserted };
}

function logRow(tenantId: string, companyId: string | null): Row {
  return {
    id: 'log-1', tenantId, companyId, project: 'dz23', contactWaId: '5511999999999', direction: 'in',
    messageId: 'wamid.repetido', messageType: 'text', intent: null, confidence: null, provider: null,
    status: 'recorded', latencyMs: null, rawEventHash: null, llmProvider: null, llmModel: null, inputTokens: null,
    outputTokens: null, totalTokens: null, reportedCostUsdMicros: null, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
  };
}

function queueRow(tenantId: string, companyId: string | null): Row {
  return {
    id: 'queue-1', tenantId, companyId, project: 'dz23', contactWaId: '5511999999999', contactName: null,
    messageId: 'wamid.repetido', messageText: null, reason: 'manual_review', intent: null, confidence: null,
    status: 'pending', createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
  };
}

const logInput = {
  tenantId: 'tenant-b', companyId: 'company-b', project: 'dz23', contactWaId: '5511999999999',
  direction: 'in' as const, messageId: 'wamid.repetido',
};
const queueInput = {
  tenantId: 'tenant-b', companyId: 'company-b', project: 'dz23', contactWaId: '5511999999999',
  messageId: 'wamid.repetido', reason: 'manual_review' as const,
};

describe('dedup da Sofia presa ao inquilino (F0-C4b itens 4 e 9)', () => {
  it('logConversation recusa linha existente de outro inquilino em vez de devolvê-la', async () => {
    const fake = fakeDatabase([logRow('tenant-a', 'company-a')]);
    await expect(new DrizzleSofiaOrchestratorRepository(fake.database).logConversation(logInput))
      .rejects.toMatchObject({ code: 'SOFIA_MESSAGE_SCOPE_MISMATCH', statusCode: 409 });
    expect(fake.inserted).toEqual([]);
  });

  it('logConversation recusa linha do mesmo inquilino mas de outra empresa', async () => {
    const fake = fakeDatabase([logRow('tenant-b', 'company-outra')]);
    await expect(new DrizzleSofiaOrchestratorRepository(fake.database).logConversation(logInput))
      .rejects.toMatchObject({ code: 'SOFIA_MESSAGE_SCOPE_MISMATCH', statusCode: 409 });
  });

  it('logConversation devolve a linha existente do próprio escopo (idempotência preservada)', async () => {
    const fake = fakeDatabase([logRow('tenant-b', 'company-b')]);
    await expect(new DrizzleSofiaOrchestratorRepository(fake.database).logConversation(logInput))
      .resolves.toMatchObject({ id: 'log-1', tenantId: 'tenant-b', companyId: 'company-b' });
    expect(fake.inserted).toEqual([]);
  });

  it('enqueueHuman recusa linha existente de outro inquilino', async () => {
    const fake = fakeDatabase([queueRow('tenant-a', 'company-a')]);
    await expect(new DrizzleSofiaOrchestratorRepository(fake.database).enqueueHuman(queueInput))
      .rejects.toMatchObject({ code: 'SOFIA_MESSAGE_SCOPE_MISMATCH', statusCode: 409 });
    expect(fake.inserted).toEqual([]);
  });

  it('enqueueHuman devolve a linha existente do próprio escopo', async () => {
    const fake = fakeDatabase([queueRow('tenant-b', 'company-b')]);
    await expect(new DrizzleSofiaOrchestratorRepository(fake.database).enqueueHuman(queueInput))
      .resolves.toMatchObject({ id: 'queue-1', tenantId: 'tenant-b' });
  });

  it('hasConversationLog filtra pelo inquilino informado', async () => {
    const fake = fakeDatabase([]);
    await new DrizzleSofiaOrchestratorRepository(fake.database).hasConversationLog('wamid.repetido', 'in', 'tenant-b');
    expect(fake.conditions).toHaveLength(1);
    expect(fake.conditions[0]!.sql).toContain('"tenant_id" = $');
    expect(fake.conditions[0]!.params).toContain('tenant-b');
    expect(fake.contexts).toEqual([{ keys: { 'dz23.sofia_message_id': 'wamid.repetido' } }]);
  });
});
