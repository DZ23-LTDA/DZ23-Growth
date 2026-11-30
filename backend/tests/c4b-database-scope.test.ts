import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import { DatabaseService, RLS_LOOKUP_KEYS } from '../api/src/database/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

import type { SQL } from 'drizzle-orm';

/*
 * F0-C4b item 8: withRlsContext só aceita chaves de busca de uma LISTA FECHADA — nunca o escopo
 * de inquilino/empresa/usuário nem o de plataforma, que têm os próprios métodos.
 * F0-C4b item 11: withPlatformScope é o único caminho que grava dz23.platform_actor_id.
 */
const dialect = new PgDialect();

function databaseWithTransaction() {
  const database = new DatabaseService(new ConfigService(validEnv()));
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const transaction = {
    execute: vi.fn(async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      statements.push({ sql: rendered.sql, params: rendered.params });
    }),
  };
  const getClient = vi.spyOn(database, 'getClient').mockReturnValue({
    transaction: async (handler: (tx: typeof transaction) => Promise<unknown>) => handler(transaction),
  } as never);
  return { database, statements, getClient };
}

describe('withRlsContext com lista fechada de chaves (F0-C4b item 8)', () => {
  it.each([
    'dz23.tenant_id', 'dz23.company_id', 'dz23.user_id', 'dz23.business_unit_ids',
    'dz23.platform_actor_id', 'dz23.session_user_id', 'dz23.chave_inventada',
  ])('recusa %s antes de abrir transação', async (key) => {
    const { database, getClient } = databaseWithTransaction();
    await expect(database.withRlsContext({ keys: { [key]: 'valor' } }, async () => 'nunca'))
      .rejects.toThrow('DATABASE_RLS_KEY_NOT_ALLOWED');
    expect(getClient).not.toHaveBeenCalled();
  });

  it('aceita cada chave da lista e grava só ela, local à transação', async () => {
    for (const key of RLS_LOOKUP_KEYS) {
      const { database, statements } = databaseWithTransaction();
      await expect(database.withRlsContext({ keys: { [key]: 'valor-da-chave' } }, async () => 'ok')).resolves.toBe('ok');
      expect(statements).toEqual([{ sql: 'SELECT set_config($1, $2, true)', params: [key, 'valor-da-chave'] }]);
    }
  });

  it('a lista cobre toda chave que o código passa a withRlsContext (varredura de api/src)', () => {
    const root = fileURLToPath(new URL('../api/src/', import.meta.url));
    const used = new Set<string>();
    for (const file of walk(root).filter((path) => path.endsWith('.ts'))) {
      const source = readFileSync(file, 'utf8');
      for (const block of source.matchAll(/keys: \{([^}]*)\}/gu)) {
        for (const key of block[1]!.matchAll(/'(dz23\.[a-z_]+)'/gu)) used.add(key[1]!);
      }
    }
    expect(used.size).toBeGreaterThan(5);
    expect([...used].filter((key) => !RLS_LOOKUP_KEYS.includes(key as never)).sort()).toEqual([]);
    expect(RLS_LOOKUP_KEYS.filter((key) => /tenant_id|company_id|user_id$|platform|business_unit/u.test(key) && key !== 'dz23.privacy_user_id')).toEqual([]);
  });
});

describe('withPlatformScope (F0-C4b item 11)', () => {
  it('grava o ator de plataforma local à transação antes do handler', async () => {
    const { database, statements } = databaseWithTransaction();
    await expect(database.withPlatformScope('platform-owner-1', async () => 'ok')).resolves.toBe('ok');
    expect(statements).toEqual([{ sql: "SELECT set_config('dz23.platform_actor_id', $1, true)", params: ['platform-owner-1'] }]);
  });

  it('recusa ator vazio antes de abrir transação', async () => {
    const { database, getClient } = databaseWithTransaction();
    await expect(database.withPlatformScope('  ', async () => 'nunca')).rejects.toThrow('DATABASE_PLATFORM_SCOPE_REQUIRED');
    expect(getClient).not.toHaveBeenCalled();
  });
});

function walk(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}
