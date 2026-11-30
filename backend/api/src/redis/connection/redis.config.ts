import type { AppEnv } from '../../config/env.js';

export type RedisConnectionConfig = {
  url: string;
  tls: boolean;
  connectionTimeoutMs: number;
  commandTimeoutMs: number;
  retryAttempts: number;
  retryBackoffMs: number;
  keyPrefix: string;
};

export function createRedisConnectionConfig(env: AppEnv): RedisConnectionConfig {
  return {
    url: env.REDIS_URL,
    tls: env.REDIS_TLS,
    connectionTimeoutMs: env.REDIS_CONNECTION_TIMEOUT,
    commandTimeoutMs: env.REDIS_COMMAND_TIMEOUT,
    retryAttempts: env.REDIS_RETRY_ATTEMPTS,
    retryBackoffMs: env.REDIS_RETRY_BACKOFF,
    keyPrefix: env.REDIS_KEY_PREFIX,
  };
}
