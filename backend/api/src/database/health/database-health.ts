import { performance } from 'node:perf_hooks';

import { pingDatabase } from '../connection/connection.js';

import type { DatabaseClient } from '../connection/client.js';
import type { DatabasePoolMetrics } from '../pool/pool.manager.js';

export type DatabaseHealthStatus = {
  status: 'connected' | 'disconnected';
  uptime: number;
  latencyMs: number | null;
  checkedAt: string;
  pool: DatabasePoolMetrics;
};

export async function checkDatabaseHealth(params: {
  client: DatabaseClient;
  uptime: number;
  pool: DatabasePoolMetrics;
}): Promise<DatabaseHealthStatus> {
  const startedAt = performance.now();

  try {
    await pingDatabase(params.client);

    return {
      status: 'connected',
      uptime: params.uptime,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
      checkedAt: new Date().toISOString(),
      pool: params.pool,
    };
  } catch {
    return {
      status: 'disconnected',
      uptime: params.uptime,
      latencyMs: null,
      checkedAt: new Date().toISOString(),
      pool: params.pool,
    };
  }
}
