import { describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { RedisService } from '../api/src/redis/index.js';
import { createRedisConnectionConfig } from '../api/src/redis/connection/redis.config.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

import type { RedisRuntimeClient } from '../api/src/redis/index.js';

class FakeRedisClient implements RedisRuntimeClient {
  isOpen = false;
  isReady = false;
  pingCalls = 0;

  constructor(private readonly fail = false) {}

  async connect(): Promise<void> {
    if (this.fail) {
      throw new Error('redis://secret@localhost failed');
    }

    this.isOpen = true;
    this.isReady = true;
  }

  async disconnect(): Promise<void> {
    this.isOpen = false;
    this.isReady = false;
  }

  async ping(): Promise<string> {
    this.pingCalls += 1;
    if (this.fail) {
      throw new Error('redis://secret@localhost failed');
    }

    return 'PONG';
  }
}

class FakeLeaseRedisClient extends FakeRedisClient {
  readonly evaluations: Array<{ script: string; keys: string[]; arguments: string[] }> = [];

  constructor(private readonly acquireResult: 0 | 1 = 1) {
    super();
  }

  async eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<number> {
    this.evaluations.push({ script, ...options });
    return script.includes('ZADD') ? this.acquireResult : 1;
  }
}

describe('Redis Core', () => {
  it('accepts valid Redis config', () => {
    const config = ConfigService.fromEnv(validEnv({
      REDIS_TLS: 'true',
      REDIS_CONNECTION_TIMEOUT: '1000',
      REDIS_COMMAND_TIMEOUT: '1500',
      REDIS_RETRY_ATTEMPTS: '2',
      REDIS_RETRY_BACKOFF: '50',
      REDIS_KEY_PREFIX: 'dz23:test:',
    }));
    const redisConfig = createRedisConnectionConfig(config.env);

    expect(redisConfig).toMatchObject({
      tls: true,
      connectionTimeoutMs: 1000,
      commandTimeoutMs: 1500,
      retryAttempts: 2,
      retryBackoffMs: 50,
      keyPrefix: 'dz23:test:',
    });
  });

  it('rejects invalid Redis config', () => {
    expect(() => ConfigService.fromEnv(validEnv({ REDIS_CONNECTION_TIMEOUT: '0' }))).toThrow();
    expect(() => ConfigService.fromEnv(validEnv({ REDIS_TLS: 'maybe' }))).toThrow();
  });

  it('requires key prefix', () => {
    expect(() => ConfigService.fromEnv(validEnv({ REDIS_KEY_PREFIX: '' }))).toThrow();
  });

  it('reports disconnected health without connecting real Redis', async () => {
    const redis = new RedisService(ConfigService.fromEnv(validEnv()));
    const health = await redis.health();

    expect(health).toMatchObject({
      status: 'disconnected',
      latencyMs: null,
      error: 'Redis client is not connected.',
    });
    expect(redis.getState()).toBe('disconnected');
  });

  it('reports connected health with an injected runtime client', async () => {
    const client = new FakeRedisClient();
    const redis = new RedisService(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' })),
      () => client,
    );
    const health = await redis.health();

    expect(health).toMatchObject({
      status: 'connected',
    });
    expect(health).not.toHaveProperty('error');
    expect(redis.getState()).toBe('connected');
    expect(client.pingCalls).toBe(1);

    await redis.shutdown();
  });

  it('sanitizes disconnected runtime errors', async () => {
    const redis = new RedisService(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' })),
      () => new FakeRedisClient(true),
    );
    const health = await redis.health();

    expect(health).toMatchObject({
      status: 'disconnected',
      error: 'Redis client is not connected.',
    });
    expect(JSON.stringify(health)).not.toContain('secret');
  });

  it('shutdown is idempotent', async () => {
    const redis = new RedisService(ConfigService.fromEnv(validEnv()));

    await redis.shutdown();
    await redis.shutdown();

    expect(redis.getState()).toBe('disconnected');
  });

  it('acquires and releases a distributed concurrency lease atomically', async () => {
    const client = new FakeLeaseRedisClient();
    const redis = new RedisService(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' })),
      () => client,
    );

    const token = await redis.acquireConcurrencyLease('dz23:test:sofia', 4, 30_000);
    expect(token).toMatch(/^[0-9a-f-]{36}$/u);
    await redis.releaseConcurrencyLease('dz23:test:sofia', token!);

    expect(client.evaluations).toHaveLength(2);
    expect(client.evaluations[0]).toMatchObject({
      keys: ['dz23:test:sofia'],
      arguments: [expect.any(String), '4', expect.any(String), token, '30000'],
    });
    expect(client.evaluations[0]!.script).toContain('ZREMRANGEBYSCORE');
    expect(client.evaluations[1]!.script).toContain('ZREM');
  });

  it('denies a concurrency lease when the distributed limit is full', async () => {
    const redis = new RedisService(
      ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' })),
      () => new FakeLeaseRedisClient(0),
    );

    await expect(redis.acquireConcurrencyLease('dz23:test:sofia', 4, 30_000))
      .resolves.toBeUndefined();
  });

  it('includes Redis disconnected status in readiness', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' } });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.redis).toMatchObject({
      status: 'disconnected',
      latencyMs: null,
      error: 'Redis client is not connected.',
    });

    await context.close();
  });
});
