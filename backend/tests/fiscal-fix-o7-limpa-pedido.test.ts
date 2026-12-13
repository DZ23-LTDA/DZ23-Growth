import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { PostgresFiscalDocumentRepository } from '../api/src/fiscal/issuance/fiscal-document.repository.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SQL } from 'drizzle-orm';

/*
 * F4-FIX-O7 (item 4): `clearProviderRequest` grava o `updated_at` com o instante INJETADO (`at`), como o repositório em
 * memória — nunca o relógio do banco. Dados SINTETICOS.
 */
describe('F4-FIX-O7: limpar o pedido guardado usa o instante injetado', () => {
  it('o UPDATE leva o `at` recebido (e não now())', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const tx = {
      execute: async (query: SQL) => {
        queries.push(new PgDialect().sqlToQuery(query));
        return { rows: [{ id: '11111111-1111-4111-8111-111111111111' }] };
      },
    } as unknown as DatabaseTransaction;
    const repository = new PostgresFiscalDocumentRepository();
    const at = new Date('2026-12-11T09:30:00.000Z');
    const scope = { tenantId: '22222222-2222-4222-8222-222222222222', companyId: '33333333-3333-4333-8333-333333333333' };
    await expect(repository.clearProviderRequest(tx, scope, '11111111-1111-4111-8111-111111111111', 4, at)).resolves.toBe(true);
    expect(queries).toHaveLength(1);
    expect(queries[0]!.sql).not.toContain('now()');
    expect(queries[0]!.sql).toMatch(/updated_at = \$\d+::timestamptz/u);
    expect(queries[0]!.params).toContain(at.toISOString());
  });
});
