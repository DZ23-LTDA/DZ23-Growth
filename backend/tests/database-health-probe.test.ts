import { describe, expect, it, vi } from 'vitest';

import { DatabaseService } from '../api/src/database/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

/**
 * Every repository factory probes the database with `select 1` before handing
 * back a repository, and services call the factory per operation. On the
 * authentication path that meant four sequential probes ahead of the query that
 * would have reported the same failure by itself.
 */
function service(): { database: DatabaseService; probes: () => number } {
  const database = new DatabaseService(new ConfigService(validEnv()));
  let probes = 0;
  // Stand in for the network round trip; the cache must sit above it.
  vi.spyOn(database as unknown as { withRetry: (fn: () => Promise<unknown>) => Promise<unknown> }, 'withRetry')
    .mockImplementation(async () => {
      probes += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { status: 'connected' } as never;
    });
  return { database, probes: () => probes };
}

describe('database health probe', () => {
  it('answers a burst of callers with a single round trip', async () => {
    const { database, probes } = service();

    await Promise.all(Array.from({ length: 8 }, () => database.health()));

    expect(probes()).toBe(1);
  });

  it('reuses the answer for calls that follow immediately', async () => {
    const { database, probes } = service();

    await database.health();
    await database.health();
    await database.health();

    expect(probes()).toBe(1);
  });

  it('asks again once the answer is older than its window', async () => {
    const { database, probes } = service();
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);

    await database.health();
    now.mockReturnValue(3_000);
    await database.health();

    expect(probes()).toBe(2);
    now.mockRestore();
  });
});
