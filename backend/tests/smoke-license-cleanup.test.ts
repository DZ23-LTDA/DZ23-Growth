import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { cleanupOperationalTestUser, type CleanupClient } from '../scripts/smoke-license-cleanup.js';

/*
 * F0-B7 (auditoria Codex da C4b): o smoke de licença cria um usuário de verdade no banco.
 * Se a limpeza não for comprovada (sem DATABASE_MIGRATION_URL, conexão recusada, função
 * sem linha), o smoke falha — antes ele terminava "ok" deixando o usuário para trás.
 */
function fakeClient(options: { connectFails?: boolean; queryFails?: boolean; rowCount?: number } = {}) {
  const calls: string[] = [];
  const client: CleanupClient = {
    async connect() {
      calls.push('connect');
      if (options.connectFails) throw new Error('ECONNREFUSED');
    },
    async query(sql: string, params: unknown[]) {
      calls.push(`query:${sql.includes('public.cleanup_operational_test_user($1)')}:${String(params[0])}`);
      if (options.queryFails) throw new Error('permission denied');
      return { rowCount: options.rowCount ?? 1 };
    },
    async end() {
      calls.push('end');
    },
  };
  return { client, calls };
}

describe('limpeza do usuário do smoke de licença (F0-B7)', () => {
  it('sem usuário criado não há o que limpar e nada é tentado', async () => {
    const fake = fakeClient();
    const result = await cleanupOperationalTestUser({ userId: undefined, migrationUrl: 'postgres://x', createClient: () => fake.client });
    expect(result).toEqual({ attempted: false, proven: true });
    expect(fake.calls).toEqual([]);
  });

  it('sem DATABASE_MIGRATION_URL a limpeza não é comprovada', async () => {
    const fake = fakeClient();
    const result = await cleanupOperationalTestUser({ userId: 'u1', migrationUrl: undefined, createClient: () => fake.client });
    expect(result).toEqual({ attempted: true, proven: false, reason: 'DATABASE_MIGRATION_URL_MISSING' });
    expect(fake.calls).toEqual([]);
  });

  it('conexão recusada vira limpeza não comprovada, sem exceção solta, e a conexão é fechada', async () => {
    const fake = fakeClient({ connectFails: true });
    const result = await cleanupOperationalTestUser({ userId: 'u1', migrationUrl: 'postgres://x', createClient: () => fake.client });
    expect(result).toEqual({ attempted: true, proven: false, reason: 'CLEANUP_FAILED' });
    expect(fake.calls).toEqual(['connect', 'end']);
  });

  it('erro na função de limpeza vira limpeza não comprovada', async () => {
    const fake = fakeClient({ queryFails: true });
    const result = await cleanupOperationalTestUser({ userId: 'u1', migrationUrl: 'postgres://x', createClient: () => fake.client });
    expect(result).toEqual({ attempted: true, proven: false, reason: 'CLEANUP_FAILED' });
  });

  it('função sem linha de retorno não comprova a limpeza', async () => {
    const fake = fakeClient({ rowCount: 0 });
    const result = await cleanupOperationalTestUser({ userId: 'u1', migrationUrl: 'postgres://x', createClient: () => fake.client });
    expect(result).toEqual({ attempted: true, proven: false, reason: 'CLEANUP_NOT_PROVEN' });
  });

  it('limpeza comprovada chama public.cleanup_operational_test_user com o id', async () => {
    const fake = fakeClient();
    const result = await cleanupOperationalTestUser({ userId: 'u1', migrationUrl: 'postgres://x', createClient: () => fake.client });
    expect(result).toEqual({ attempted: true, proven: true });
    expect(fake.calls).toEqual(['connect', 'query:true:u1', 'end']);
  });

  it('o smoke falha (exitCode 1, ok false) quando a limpeza não é comprovada', () => {
    const smoke = readFileSync(new URL('../scripts/smoke-license.ts', import.meta.url), 'utf8');
    const finallyBlock = smoke.slice(smoke.indexOf('} finally {'), smoke.indexOf('async function createE2ePlatformOwner'));
    expect(finallyBlock).toMatch(/if \(cleanup\.attempted && !cleanup\.proven\) \{\s*safeResults\.ok = false;\s*process\.exitCode = 1;/u);
  });
});
