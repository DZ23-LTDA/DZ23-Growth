import { describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService, MigrationEngine, SeedEngine } from '../api/src/database/index.js';
import { createDatabasePoolConfig } from '../api/src/database/pool/pool.config.js';
import { validEnv } from './helpers/env.js';

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'api', 'src', 'database', 'migration', 'scripts');

function expectedMigrations(): string[] {
  return readdirSync(migrationsDir)
    .filter((file) => /^\d+_.+\.sql$/u.test(file))
    .sort();
}

describe('Database Core', () => {
  it('creates pool config from environment contract', () => {
    const config = ConfigService.fromEnv(validEnv({ DATABASE_POOL_MAX: '9', DATABASE_POOL_MIN: '1', DATABASE_SSL: 'true' }));
    const poolConfig = createDatabasePoolConfig(config.env);

    expect(poolConfig.max).toBe(9);
    expect(poolConfig.min).toBe(1);
    expect(poolConfig.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('reports disconnected health without throwing when database is unavailable', async () => {
    const config = ConfigService.fromEnv(validEnv());
    const database = new DatabaseService(config);
    const health = await database.health();

    expect(health.status).toBe('disconnected');
    expect(health.latencyMs).toBeNull();
    expect(health.pool.configuredMax).toBe(3);

    await database.shutdown();
  });

  it('exposes retry configuration through validated config', () => {
    const config = ConfigService.fromEnv(validEnv({ DATABASE_RETRY_ATTEMPTS: '2', DATABASE_RETRY_BACKOFF: '50' }));

    expect(config.get('DATABASE_RETRY_ATTEMPTS')).toBe(2);
    expect(config.get('DATABASE_RETRY_BACKOFF')).toBe(50);
  });

  it('shutdown is idempotent', async () => {
    const database = new DatabaseService(ConfigService.fromEnv(validEnv()));

    await database.shutdown();
    await database.shutdown();

    expect(database.metrics().poolSize).toBe(0);
  });

  it('returns structural migration status and valid migration validation', async () => {
    const engine = new MigrationEngine();
    const migrations = expectedMigrations();

    await expect(engine.status()).resolves.toMatchObject({
      pending: migrations.length,
      applied: 0,
      total: migrations.length,
      migrations,
    });
    await expect(engine.validate()).resolves.toMatchObject({
      valid: true,
      migrationCount: migrations.length,
      errors: [],
    });
  });

  it('returns empty seed status', async () => {
    const seed = new SeedEngine();

    await expect(seed.run()).resolves.toEqual({
      enabled: false,
      seeds: [],
    });
  });
});
