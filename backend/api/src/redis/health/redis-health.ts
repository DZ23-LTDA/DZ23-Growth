import { performance } from 'node:perf_hooks';

export type RedisHealthStatus = {
  status: 'connected' | 'disconnected';
  latencyMs: number | null;
  checkedAt: string;
  error?: string;
};

export async function measureRedisHealth(ping: () => Promise<string>): Promise<RedisHealthStatus> {
  const startedAt = performance.now();

  try {
    await ping();

    return {
      status: 'connected',
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
      checkedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      status: 'disconnected',
      latencyMs: null,
      checkedAt: new Date().toISOString(),
      error: error instanceof Error ? error.message : 'Redis unavailable.',
    };
  }
}
