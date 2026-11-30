import { randomUUID } from 'node:crypto';

import { createRedisConnectionConfig } from './connection/redis.config.js';
import { createDisconnectedRedisRuntimeClient, createRedisRuntimeClient } from './connection/redis-client.adapter.js';
import { measureRedisHealth } from './health/redis-health.js';

import type { ConfigService } from '../config/config.service.js';
import type { RedisConnectionConfig } from './connection/redis.config.js';
import type { RedisRuntimeClient, RedisRuntimeClientFactory } from './connection/redis-client.adapter.js';
import type { RedisHealthStatus } from './health/redis-health.js';

export type RedisConnectionState = 'idle' | 'connected' | 'disconnected';

export class RedisService {
  private state: RedisConnectionState = 'idle';
  private readonly config: RedisConnectionConfig;
  private readonly client: RedisRuntimeClient;

  constructor(config: ConfigService, clientFactory?: RedisRuntimeClientFactory) {
    this.config = createRedisConnectionConfig(config.env);
    const runtimeClientFactory = clientFactory
      ?? (config.env.NODE_ENV === 'production' ? createRedisRuntimeClient : createDisconnectedRedisRuntimeClient);
    this.client = runtimeClientFactory(this.config);
  }

  async connect(): Promise<void> {
    if (this.state === 'connected' && this.client.isReady !== false) {
      return;
    }

    try {
      await this.withTimeout(this.client.connect(), 'Redis connection timed out.');
      this.state = 'connected';
    } catch {
      this.state = 'disconnected';
      throw new Error('Redis client is not connected.');
    }
  }

  async disconnect(): Promise<void> {
    try {
      await this.withTimeout(this.client.disconnect(), 'Redis disconnect timed out.');
    } catch {
      // Shutdown must stay idempotent and secret-safe.
    }

    this.state = 'disconnected';
  }

  async shutdown(): Promise<void> {
    await this.disconnect();
  }

  async ping(): Promise<string> {
    if (this.state !== 'connected' || this.client.isReady === false) {
      await this.connect();
    }

    try {
      return await this.withTimeout(this.client.ping(), 'Redis command timed out.');
    } catch {
      this.state = 'disconnected';
      throw new Error('Redis client is not connected.');
    }
  }

  async health(): Promise<RedisHealthStatus> {
    let lastResult: RedisHealthStatus | undefined;

    for (let attempt = 1; attempt <= this.config.retryAttempts; attempt += 1) {
      lastResult = await measureRedisHealth(() => this.ping());
      if (lastResult.status === 'connected' || attempt === this.config.retryAttempts) {
        return lastResult;
      }
      await this.delay(this.config.retryBackoffMs * attempt);
    }

    return lastResult!;
  }

  async acquireConcurrencyLease(
    key: string,
    limit: number,
    ttlMs: number,
  ): Promise<string | undefined> {
    if (!this.client.eval || limit < 1 || ttlMs < 1) {
      throw new Error('Redis concurrency leases are unavailable.');
    }
    if (this.state !== 'connected' || this.client.isReady === false) {
      await this.connect();
    }
    const token = randomUUID();
    const now = Date.now();
    const result = await this.withTimeout(this.client.eval(
      `redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
       if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
       redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
       redis.call('PEXPIRE', KEYS[1], ARGV[5])
       return 1`,
      {
        keys: [key],
        arguments: [
          String(now),
          String(limit),
          String(now + ttlMs),
          token,
          String(ttlMs),
        ],
      },
    ), 'Redis concurrency lease timed out.');
    return Number(result) === 1 ? token : undefined;
  }

  async releaseConcurrencyLease(key: string, token: string): Promise<void> {
    if (!this.client.eval) {
      throw new Error('Redis concurrency leases are unavailable.');
    }
    if (this.state !== 'connected' || this.client.isReady === false) {
      await this.connect();
    }
    await this.withTimeout(this.client.eval(
      `redis.call('ZREM', KEYS[1], ARGV[1])
       if redis.call('ZCARD', KEYS[1]) == 0 then redis.call('DEL', KEYS[1]) end
       return 1`,
      { keys: [key], arguments: [token] },
    ), 'Redis concurrency lease release timed out.');
  }

  getConfig(): RedisConnectionConfig {
    return this.config;
  }

  getState(): RedisConnectionState {
    return this.state;
  }

  private async delay(ms: number): Promise<void> {
    if (ms <= 0) {
      return;
    }

    await new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  private async withTimeout<T>(operation: Promise<T>, message: string): Promise<T> {
    let timeout: NodeJS.Timeout | undefined;

    const timer = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        reject(new Error(message));
      }, this.config.commandTimeoutMs);
    });

    try {
      return await Promise.race([operation, timer]);
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }
}
