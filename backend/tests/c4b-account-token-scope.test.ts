import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { DrizzleAccountFlowPersistenceClient } from '../api/src/auth/account-flows/account-flow.database-client.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../api/src/database/index.js';

/*
 * F0-C4b item 12: a política por hash do token deixou de ser FOR ALL. Criar convite/reivindicação
 * exige o escopo do inquilino/empresa na transação (a linha nasce sob a política de inquilino);
 * aceitar/revogar pelo link continua só com o hash, e o banco não deixa trocar o inquilino.
 */
const dialect = new PgDialect();
const expiresAt = new Date('2026-12-01T00:00:00.000Z');

function fake() {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const row = {
    id: 'id-1', tokenHash: 'hash-1', tenantId: 'tenant-1', companyId: 'company-1', companyName: 'Empresa', status: 'pending',
    acceptedByEmailHash: null, userId: 'user-1', invitedEmailHash: 'email', invitedByUserId: 'admin', role: 'member',
    expiresAt, createdAt: expiresAt, updatedAt: expiresAt, consumedAt: null, revokedAt: null,
  };
  const returning = { returning: () => ({ execute: async () => [row] }) };
  const client = {
    transaction: async <T>(handler: (tx: unknown) => Promise<T>) => handler(client),
    execute: async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      statements.push({ sql: rendered.sql.replace(/\s+/gu, ' ').trim(), params: rendered.params });
      return [];
    },
    insert: () => ({ values: () => ({ ...returning, onConflictDoUpdate: () => returning }) }),
    update: () => ({ set: () => ({ where: () => returning }) }),
  };
  const persistence = new DrizzleAccountFlowPersistenceClient({ getClient: () => client } as unknown as DatabaseService);
  return { persistence, statements };
}

const withTenant = "SELECT set_config('dz23.account_flow_token_hash', $1, true), set_config('dz23.tenant_id', $2, true), set_config('dz23.company_id', $3, true)";

describe('convite e reivindicação: escrita com escopo de inquilino (F0-C4b item 12)', () => {
  it('createClaimToken grava o hash e o escopo do inquilino/empresa', async () => {
    const { persistence, statements } = fake();
    await persistence.createClaimToken({ tokenHash: 'hash-1', tenantId: 'tenant-1', companyId: 'company-1', companyName: 'Empresa', expiresAt });
    expect(statements).toEqual([{ sql: withTenant, params: ['hash-1', 'tenant-1', 'company-1'] }]);
  });

  it('createTeamInvitation grava o hash e o escopo do inquilino/empresa', async () => {
    const { persistence, statements } = fake();
    await persistence.createTeamInvitation({
      tokenHash: 'hash-1', tenantId: 'tenant-1', companyId: 'company-1', userId: 'user-1', invitedEmailHash: 'email',
      invitedByUserId: 'admin', role: 'member', expiresAt,
    });
    expect(statements).toEqual([
      { sql: withTenant, params: ['hash-1', 'tenant-1', 'company-1'] },
      // Convites da mesma pessoa na mesma empresa entram em fila: o novo cancela o anterior.
      { sql: 'SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', params: ['dz23:invitation:company-1:user-1'] },
    ]);
  });

  it('aceitar e revogar pelo link usam só o hash (sem inquilino na transação)', async () => {
    const { persistence, statements } = fake();
    await persistence.acceptClaimToken('hash-1', 'email-hash', expiresAt);
    await persistence.revokeTeamInvitation('hash-1', expiresAt);
    expect(statements).toEqual([
      { sql: withTenant, params: ['hash-1', '', ''] },
      { sql: withTenant, params: ['hash-1', '', ''] },
    ]);
  });
});
