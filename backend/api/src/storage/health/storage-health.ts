import { performance } from 'node:perf_hooks';

import type { StorageProvider } from '../connection/storage.config.js';

export type StorageHealthStatus = {
  status: 'connected' | 'disconnected';
  provider: StorageProvider;
  bucket: string;
  latencyMs: number | null;
  checkedAt: string;
  error?: string;
};

export async function measureStorageHealth(
  provider: StorageProvider,
  bucket: string,
  check: () => Promise<boolean>,
): Promise<StorageHealthStatus> {
  const startedAt = performance.now();

  try {
    const exists = await check();

    if (!exists) {
      throw new Error(`Storage bucket '${bucket}' is not available.`);
    }

    return {
      status: 'connected',
      provider,
      bucket,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
      checkedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      status: 'disconnected',
      provider,
      bucket,
      latencyMs: null,
      checkedAt: new Date().toISOString(),
      error: error instanceof Error ? error.message : 'Storage unavailable.',
    };
  }
}
