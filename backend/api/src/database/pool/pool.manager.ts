import { ContextPool } from './context-pool.js';
import { toPgPoolConfig } from './pool.config.js';
import { guardPool } from './pool-errors.js';

import type { Pool } from 'pg';
import type { DatabasePoolConfig } from './pool.config.js';

export type DatabasePoolMetrics = {
  configuredMin: number;
  configuredMax: number;
  poolSize: number;
  activeConnections: number;
  idleConnections: number;
  waitingConnections: number;
};

export class DatabasePoolManager {
  private pool: Pool | null = null;

  constructor(private readonly config: DatabasePoolConfig) {}

  getPool(): Pool {
    if (!this.pool) {
      this.pool = guardPool(new ContextPool(toPgPoolConfig(this.config)));
    }

    return this.pool;
  }

  isInitialized(): boolean {
    return this.pool !== null;
  }

  metrics(): DatabasePoolMetrics {
    return {
      configuredMin: this.config.min,
      configuredMax: this.config.max,
      poolSize: this.pool?.totalCount ?? 0,
      activeConnections: this.pool ? this.pool.totalCount - this.pool.idleCount : 0,
      idleConnections: this.pool?.idleCount ?? 0,
      waitingConnections: this.pool?.waitingCount ?? 0,
    };
  }

  async close(): Promise<void> {
    if (!this.pool) {
      return;
    }

    await this.pool.end();
    this.pool = null;
  }
}
