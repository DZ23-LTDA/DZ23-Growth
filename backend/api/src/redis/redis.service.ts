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

  /**
   * F7-C2 (R-F7-45): janelas fixas de uso, compartilhadas por todos os processos. Tudo ou nada: se uma das janelas já está cheia, nenhuma é
   * gasta. `cost` 0 só consulta. A janela começa na primeira chamada e a chave some sozinha no fim dela.
   */
  async consumeWindows(windows: ReadonlyArray<{ key: string; limit: number }>, windowMs: number, cost: 0 | 1): Promise<{ blocked: number | null; windows: Array<{ used: number; resetMs: number }> }> {
    if (!this.client.eval || windows.length === 0 || windowMs < 1) throw new Error('Redis usage windows are unavailable.');
    if (this.state !== 'connected' || this.client.isReady === false) await this.connect();
    const result = await this.withTimeout(this.client.eval(
      `local cost, ttl, blocked = tonumber(ARGV[1]), tonumber(ARGV[2]), 0
       for i = 1, #KEYS do
         if blocked == 0 and tonumber(redis.call('GET', KEYS[i]) or '0') >= tonumber(ARGV[i + 2]) then blocked = i end
       end
       local out = { blocked }
       for i = 1, #KEYS do
         local used = tonumber(redis.call('GET', KEYS[i]) or '0')
         if blocked == 0 and cost == 1 then used = redis.call('INCR', KEYS[i]) end
         local left = redis.call('PTTL', KEYS[i])
         if used > 0 and left < 0 then redis.call('PEXPIRE', KEYS[i], ttl); left = ttl end
         out[#out + 1] = used
         out[#out + 1] = math.max(left, 0)
       end
       return out`,
      { keys: windows.map(({ key }) => key), arguments: [String(cost), String(windowMs), ...windows.map(({ limit }) => String(limit))] },
    ), 'Redis usage window timed out.');
    const numbers = Array.isArray(result) ? result.map(Number) : [];
    if (numbers.length !== windows.length * 2 + 1 || numbers.some((value) => !Number.isFinite(value))) throw new Error('Redis usage window returned an unexpected answer.');
    return { blocked: numbers[0] === 0 ? null : numbers[0]! - 1, windows: windows.map((_, index) => ({ used: numbers[index * 2 + 1]!, resetMs: numbers[index * 2 + 2]! })) };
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
