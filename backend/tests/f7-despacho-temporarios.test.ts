import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { collectTemporaryFiles, registerTemporaryFilesCleanup } from '../api/src/function-catalog/temporary-files.js';

import type { FastifyInstance } from 'fastify';

/* F7-FIX-SEG-K3 (SEG-K3-7, PEND-192): o arquivo do despacho some mesmo quando o processo que o guardou caiu. Armazenamento em memória. */
const PREFIX = 'tenants/funcao-temporario/';
const NOW = new Date('2027-01-10T12:00:00.000Z');
const keyAt = (minutesAgo: number, name: string | number = 'a') => `${PREFIX}${new Date(NOW.getTime() - minutesAgo * 60_000).toISOString().replace(/[-:]|\.\d+/gu, '')}/inquilino/companies/empresa/funcao-temporario/${name}-x.csv`;

/** Uma página por vez, em ordem de nome, como o S3. */
function memory(keys: string[]) {
  const files = new Set(keys);
  const stuck = new Set<string>();
  return {
    files, stuck,
    listObjects: vi.fn(async ({ prefix = '', limit = 1_000, startAfter = '' }: { prefix?: string; limit?: number; startAfter?: string } = {}) => [...files].filter((key) => key.startsWith(prefix) && key > startAfter).sort().slice(0, Math.min(limit, 1_000))),
    deleteObject: vi.fn(async (key: string) => { if (stuck.has(key)) throw new Error('preso SINTETICO'); files.delete(key); }),
  };
}

const apps: FastifyInstance[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(apps.splice(0).map((app) => app.close())); });

describe('F7-FIX-SEG-K3: recolher arquivo temporário do despacho', () => {
  it('apaga o que passou de 6 minutos; não toca no que ainda vale, no que não tem hora no nome nem em outra pasta', async () => {
    const others = ['tenants/inquilino/companies/empresa/documentos/2020/01/contrato.pdf', `${PREFIX}sem-hora/x.csv`, `${PREFIX}20200101/x.csv`];
    const storage = memory([keyAt(7), keyAt(600), keyAt(5), keyAt(0), ...others]);
    expect(await collectTemporaryFiles(storage, NOW)).toEqual({ deleted: 2, failed: 0 });
    expect([...storage.files].sort()).toEqual([keyAt(5), keyAt(0), ...others].sort());
  });

  it('mais de uma página: segue até acabar os velhos, sem parar no primeiro que não deixa apagar', async () => {
    const old = Array.from({ length: 2_300 }, (_, index) => keyAt(60 + index % 5, index));
    const storage = memory([...old, keyAt(1)]);
    expect(await collectTemporaryFiles(storage, NOW)).toEqual({ deleted: 2_300, failed: 0 });
    expect([...storage.files]).toEqual([keyAt(1)]);
    const partial = memory([keyAt(8, 1), keyAt(9, 2)]);
    partial.stuck.add(keyAt(9, 2));
    expect(await collectTemporaryFiles(partial, NOW)).toEqual({ deleted: 1, failed: 1 });
    // Tudo preso: para, em vez de tentar para sempre.
    const locked = memory(Array.from({ length: 1_000 }, (_, index) => keyAt(30, index)));
    for (const key of locked.files) locked.stuck.add(key);
    expect(await collectTemporaryFiles(locked, NOW)).toEqual({ deleted: 0, failed: 1_000 });
    expect(locked.listObjects).toHaveBeenCalledTimes(2);
  });

  it('SEG2-6: um arquivo preso, ou uma página inteira deles, não deixa os outros vencidos para trás', async () => {
    const storage = memory([...Array.from({ length: 1_000 }, (_, index) => keyAt(90, `preso-${index}`)), ...Array.from({ length: 1_500 }, (_, index) => keyAt(30, index)), keyAt(1)]);
    for (const key of storage.files) if (key.includes('preso-')) storage.stuck.add(key);
    expect(await collectTemporaryFiles(storage, NOW)).toEqual({ deleted: 1_500, failed: 1_000 });
    expect(storage.files.size).toBe(1_001);
    const one = memory(Array.from({ length: 2_300 }, (_, index) => keyAt(60, index)));
    one.stuck.add([...one.files].sort()[0]!);
    expect(await collectTemporaryFiles(one, NOW)).toEqual({ deleted: 2_299, failed: 1 });
  });

  it('roda quando o servidor sobe e a cada 10 minutos; para quando ele fecha; armazenamento fora do ar não derruba nada', async () => {
    const build = async (storage: ReturnType<typeof memory>) => {
      const app = Fastify();
      apps.push(app);
      app.decorate('storage', storage as never);
      registerTemporaryFilesCleanup(app);
      await app.ready();
      return app;
    };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: NOW });
    const storage = memory([keyAt(30)]);
    const app = await build(storage);
    expect(storage.listObjects).not.toHaveBeenCalled();
    await app.listen({ port: 0, host: '127.0.0.1' });
    await vi.waitFor(() => { expect(storage.files.size).toBe(0); });
    storage.files.add(keyAt(0));
    vi.advanceTimersByTime(10 * 60_000);
    await vi.waitFor(() => { expect(storage.files.size).toBe(0); });
    await app.close();
    const calls = storage.listObjects.mock.calls.length;
    vi.advanceTimersByTime(60 * 60_000);
    expect(storage.listObjects).toHaveBeenCalledTimes(calls);

    const broken = memory([]);
    broken.listObjects.mockRejectedValue(new Error('fora do ar SINTETICO'));
    const other = await build(broken);
    await other.listen({ port: 0, host: '127.0.0.1' });
    await vi.waitFor(() => { expect(broken.listObjects).toHaveBeenCalled(); });
    expect((await other.inject({ method: 'GET', url: '/nada' })).statusCode).toBe(404);
  });
});
