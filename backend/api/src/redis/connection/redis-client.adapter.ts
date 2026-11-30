import { createClient } from 'redis';

import type { RedisConnectionConfig } from './redis.config.js';

export type RedisRuntimeClient = {
  readonly isOpen?: boolean;
  readonly isReady?: boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  ping(): Promise<string>;
  eval?(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
};

export type RedisRuntimeClientFactory = (config: RedisConnectionConfig) => RedisRuntimeClient;

export function createDisconnectedRedisRuntimeClient(): RedisRuntimeClient {
  return {
    get isOpen() {
      return false;
    },
    get isReady() {
      return false;
    },
    async connect() {
      throw new Error('Redis client is not connected.');
    },
    async disconnect() {
      return Promise.resolve();
    },
    async ping() {
      throw new Error('Redis client is not connected.');
    },
  };
}

export function createRedisRuntimeClient(config: RedisConnectionConfig): RedisRuntimeClient {
  const client = createClient({
    url: config.url,
    socket: {
      connectTimeout: config.connectionTimeoutMs,
      reconnectStrategy: false,
      ...(config.tls ? { tls: true } : {}),
    },
  });

  client.on('error', () => undefined);

  return {
    get isOpen() {
      return client.isOpen;
    },
    get isReady() {
      return client.isReady;
    },
    async connect() {
      if (!client.isOpen) {
        await client.connect();
      }
    },
    async disconnect() {
      if (!client.isOpen) {
        return;
      }

      try {
        await client.quit();
      } catch {
        await client.disconnect();
      }
    },
    async ping() {
      return client.ping();
    },
    async eval(script, options) {
      return client.eval(script, options);
    },
  };
}
