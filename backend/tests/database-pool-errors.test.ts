import { EventEmitter } from 'node:events';

import { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { createDatabasePoolConfig } from '../api/src/database/pool/pool.config.js';
import { connectionLossCode, guardPool, reportToStderr } from '../api/src/database/pool/pool-errors.js';
import { DatabasePoolManager } from '../api/src/database/pool/pool.manager.js';
import { validEnv } from './helpers/env.js';

/** Conexão SINTÉTICA: o que o pool do `pg` usa dela. */
class FakeClient extends EventEmitter {
  _queryable = true;
  connect(done: (error?: Error) => void) { setImmediate(done); }
  end(done?: () => void) { this._queryable = false; setImmediate(() => done?.()); }
  drop(error = Object.assign(new Error('Connection terminated unexpectedly'), { code: '57P01' })) { this._queryable = false; this.emit('error', error); }
}

describe('queda de conexão do Postgres', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const build = () => {
    const seen: string[] = [];
    const pool = guardPool(new Pool({ Client: FakeClient, max: 1, connectionTimeoutMillis: 500 } as never), (error) => { seen.push(error.message); });
    return { pool, seen, borrow: async () => (await pool.connect()) as unknown as FakeClient & { release(error?: Error): void } };
  };

  it('emprestada: não vira exceção do processo, é registrada uma vez, e a próxima conexão é outra', async () => {
    const { pool, seen, borrow } = build();
    const client = await borrow();
    expect(() => { client.drop(); client.drop(); }).not.toThrow();
    expect(seen).toEqual(['Connection terminated unexpectedly']);
    client.release();
    const next = await borrow();
    expect(next).not.toBe(client);
    next.release();
    await pool.end();
  });

  it('emprestada e nunca devolvida (o drizzle não devolve quando o próprio "begin" falha): a vaga do pool volta', async () => {
    const { pool, borrow } = build();
    const client = await borrow();
    expect(() => { client.drop(); }).not.toThrow();
    expect(pool.totalCount).toBe(0);
    const next = await borrow();
    expect(next).not.toBe(client);
    // A devolução atrasada da conexão morta não falha nem mexe na conexão nova.
    expect(() => { client.release(); }).not.toThrow();
    expect(pool.totalCount).toBe(1);
    next.release();
    await pool.end();
  });

  it('parada no pool: também não, e o pool a descarta', async () => {
    const { pool, seen, borrow } = build();
    const client = await borrow();
    client.release();
    expect(() => { client.drop(); }).not.toThrow();
    expect(seen).toHaveLength(1);
    expect(pool.totalCount).toBe(0);
    await pool.end();
  });

  it('emprestar a mesma conexão muitas vezes não acumula ouvintes', async () => {
    const { pool, borrow } = build();
    const first = await borrow();
    // Um ouvinte nosso desde o primeiro empréstimo: sem ele, a queda em uso não teria quem ouvisse.
    expect(first.listenerCount('error')).toBe(1);
    const poolListeners = () => ['error', 'connect', 'acquire', 'release'].map((event) => pool.listenerCount(event));
    const before = poolListeners();
    first.release();
    for (let turn = 0; turn < 50; turn += 1) {
      const again = await borrow();
      expect(again).toBe(first);
      expect(again.listenerCount('error')).toBe(1);
      again.release();
    }
    expect(poolListeners()).toEqual(before);
    await pool.end();
  });

  it('o registro padrão é uma linha com o código, sem a mensagem (que poderia citar endereço ou usuário)', () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((text: string) => { lines.push(String(text)); return true; }) as never);
    reportToStderr(Object.assign(new Error('read ETIMEDOUT 10.1.2.3:5432 user "fulano" postgresql://fulano:placeholder@10.1.2.3/base'), { code: 'ETIMEDOUT' }));
    expect(lines).toHaveLength(1);
    expect(lines[0]?.endsWith('\n')).toBe(true);
    expect(JSON.parse(lines[0] ?? '')).toEqual({ level: 'error', event: 'database.connection_lost', code: 'ETIMEDOUT' });
    expect(connectionLossCode(new Error('Connection terminated unexpectedly'))).toBe('CONNECTION_TERMINATED');
    expect(connectionLossCode({ code: 'fulano@10.1.2.3' })).toBe('CONNECTION_TERMINATED');
  });

  it('o pool da aplicação já nasce com os ouvintes', async () => {
    const manager = new DatabasePoolManager(createDatabasePoolConfig(ConfigService.fromEnv(validEnv()).env));
    const pool = manager.getPool();
    expect([pool.listenerCount('error'), pool.listenerCount('connect')]).toEqual([1, 1]);
    await manager.close();
  });
});
