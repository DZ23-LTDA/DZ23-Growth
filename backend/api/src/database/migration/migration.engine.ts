import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import { Pool } from 'pg';

import { guardPool } from '../pool/pool-errors.js';

import type {
  AppliedMigration,
  MigrationRunItem,
  MigrationStatus,
  MigrationValidationResult,
} from './migration.types.js';

type QueryResult<Row = Record<string, unknown>> = {
  rows: Row[];
};

export type MigrationDatabaseClient = {
  query<Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<Row>>;
  end?(): Promise<void>;
};

type MigrationEngineOptions = {
  migrationsDirectory?: string;
  databaseUrl?: string | undefined;
  applicationRole?: string | undefined;
  schedulerRole?: string | undefined;
  rotationVerifierRole?: string | undefined;
  client?: MigrationDatabaseClient;
};

type MigrationFile = {
  filename: string;
  path: string;
  sql: string;
  checksum: string;
};

type LedgerRow = {
  filename: string;
  checksum: string;
  applied_at: Date | string;
  execution_time_ms: number;
  status: 'applied' | 'failed';
  error: string | null;
};

type PhysicalRelationRow = {
  relation_name: string;
  schema_name: string;
};

const migrationNamePattern = /^\d{14}_[a-z0-9_]+\.sql$/u;
const migrationAdvisoryLockId = 2_317_072_026;
const operationalFixtureRlsMigration = '20261009182000_cleanup_operational_test_fixture_rls.sql';
const operationalFixturePolicyRelations = [
  'users',
  'tenants',
  'companies',
  'workspaces',
  'billing_customers',
  'tenant_memberships',
  'company_memberships',
  'user_credentials',
  'auth_sessions',
  'subscriptions',
  'licenses',
] as const;
const ledgerTableSql = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id BIGSERIAL PRIMARY KEY,
  filename TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  execution_time_ms INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('applied', 'failed')),
  error TEXT NULL
);
`;

export class MigrationEngine {
  private readonly migrationsDirectory: string;
  private readonly databaseUrl: string | undefined;
  private readonly applicationRole: string | undefined;
  private readonly schedulerRole: string | undefined;
  private readonly rotationVerifierRole: string | undefined;
  private readonly injectedClient: MigrationDatabaseClient | undefined;

  constructor(options: string | MigrationEngineOptions = {}) {
    if (typeof options === 'string') {
      this.migrationsDirectory = options;
      this.databaseUrl = undefined;
      return;
    }

    this.migrationsDirectory = options.migrationsDirectory
      ?? join(process.cwd(), 'api', 'src', 'database', 'migration', 'scripts');
    this.databaseUrl = options.databaseUrl;
    this.applicationRole = options.applicationRole;
    this.schedulerRole = options.schedulerRole;
    this.rotationVerifierRole = options.rotationVerifierRole;
    this.injectedClient = options.client;
  }

  async status(): Promise<MigrationStatus> {
    // F0-B7: o mesmo veredito do run() para nome inválido (antes: exceção solta aqui).
    const validation = await this.validate();
    if (!validation.valid) {
      return {
        directory: this.migrationsDirectory,
        pending: validation.migrationCount,
        applied: 0,
        total: validation.migrationCount,
        migrations: [],
        pendingMigrations: [],
        appliedMigrations: [],
        error: 'MIGRATION_VALIDATION_FAILED',
      };
    }
    const migrations = await this.loadMigrationFiles();

    try {
      const applied = await this.listApplied();
      const orphanError = ledgerOrphanError(migrations, applied);
      if (orphanError) throw new Error(orphanError);
      const pending = this.calculatePending(migrations, applied);

      return {
        directory: this.migrationsDirectory,
        pending: pending.length,
        applied: applied.filter((migration) => migration.status === 'applied').length,
        total: migrations.length,
        migrations: migrations.map((migration) => migration.filename),
        pendingMigrations: pending.map((migration) => migration.filename),
        appliedMigrations: applied.map((migration) => migration.filename),
      };
    } catch (error) {
      return {
        directory: this.migrationsDirectory,
        pending: migrations.length,
        applied: 0,
        total: migrations.length,
        migrations: migrations.map((migration) => migration.filename),
        pendingMigrations: migrations.map((migration) => migration.filename),
        appliedMigrations: [],
        error: sanitizeMigrationError(error),
      };
    }
  }

  async validate(): Promise<MigrationValidationResult> {
    const migrations = await this.listMigrationFiles();
    const errors = migrations
      .filter((migration) => !migrationNamePattern.test(migration))
      .map((migration) => `Invalid migration filename: ${migration}`);

    return {
      valid: errors.length === 0,
      directory: this.migrationsDirectory,
      migrationCount: migrations.length,
      errors,
    };
  }

  async run(): Promise<MigrationStatus> {
    const validation = await this.validate();
    if (!validation.valid) {
      return {
        directory: this.migrationsDirectory,
        pending: validation.migrationCount,
        applied: 0,
        total: validation.migrationCount,
        migrations: [],
        results: [{
          filename: 'validation',
          checksum: '',
          status: 'failed',
          executionTimeMs: 0,
          error: validation.errors.join('; '),
        }],
        error: 'MIGRATION_VALIDATION_FAILED',
      };
    }

    const migrations = await this.loadMigrationFiles();
    const results: MigrationRunItem[] = [];

    return this.withClient((client) => this.withMigrationLock(client, async () => {
      if (this.applicationRole) {
        await client.query("SELECT set_config('dz23.app_role', $1, false)", [this.applicationRole]);
      }
      if (this.schedulerRole) {
        await client.query("SELECT set_config('dz23.scheduler_role', $1, false)", [this.schedulerRole]);
      }
      if (this.rotationVerifierRole) {
        await client.query("SELECT set_config('dz23.rotation_verifier_role', $1, false)", [this.rotationVerifierRole]);
      }
      await this.ensureLedger(client);
      const applied = await this.fetchApplied(client);
      // F0-C4b item 20: ledger com migração aplicada que sumiu do diretório = banco de outra cadeia.
      const orphanError = ledgerOrphanError(migrations, applied);
      if (orphanError) {
        results.push({
          filename: 'ledger',
          checksum: '',
          status: 'failed',
          executionTimeMs: 0,
          error: `${orphanError} — o banco tem migrações que não existem mais neste diretório (cadeia antiga); `
            + 'recrie o banco ou aplique a transição antes de migrar.',
        });
        return this.buildRunStatus(migrations, applied, results, orphanError);
      }
      const appliedByFilename = new Map(applied.map((migration) => [migration.filename, migration]));

      for (const migration of migrations) {
        const existing = appliedByFilename.get(migration.filename);
        if (existing) {
          if (existing.checksum !== migration.checksum) {
            const error = `MIGRATION_CHECKSUM_MISMATCH:${migration.filename}`;
            results.push({
              filename: migration.filename,
              checksum: migration.checksum,
              status: 'failed',
              executionTimeMs: 0,
              error,
            });

            return this.buildRunStatus(migrations, applied, results, error);
          }

          results.push({
            filename: migration.filename,
            checksum: migration.checksum,
            status: 'skipped',
            executionTimeMs: 0,
          });
          continue;
        }

        const startedAt = performance.now();
        try {
          await client.query('BEGIN');
          const executableSql = await this.prepareMigrationSql(client, migration);
          await client.query(executableSql);
          const executionTimeMs = Math.max(0, Math.round(performance.now() - startedAt));
          await client.query(
            `INSERT INTO schema_migrations (filename, checksum, execution_time_ms, status, error)
             VALUES ($1, $2, $3, 'applied', NULL)
             ON CONFLICT (filename) DO UPDATE
             SET checksum = EXCLUDED.checksum,
                 applied_at = NOW(),
                 execution_time_ms = EXCLUDED.execution_time_ms,
                 status = 'applied',
                 error = NULL`,
            [migration.filename, migration.checksum, executionTimeMs],
          );
          await client.query('COMMIT');

          const appliedMigration: AppliedMigration = {
            filename: migration.filename,
            checksum: migration.checksum,
            appliedAt: new Date().toISOString(),
            executionTimeMs,
            status: 'applied',
            error: null,
          };
          applied.push(appliedMigration);
          appliedByFilename.set(migration.filename, appliedMigration);
          results.push({
            filename: migration.filename,
            checksum: migration.checksum,
            status: 'applied',
            executionTimeMs,
          });
        } catch (error) {
          await this.rollback(client);
          const executionTimeMs = Math.max(0, Math.round(performance.now() - startedAt));
          const sanitizedError = sanitizeMigrationError(error);
          await this.recordFailedMigration(client, migration, executionTimeMs, sanitizedError);
          results.push({
            filename: migration.filename,
            checksum: migration.checksum,
            status: 'failed',
            executionTimeMs,
            error: sanitizedError,
          });

          return this.buildRunStatus(migrations, applied, results, sanitizedError);
        }
      }

      return this.buildRunStatus(migrations, applied, results);
    }));
  }

  async listApplied(): Promise<AppliedMigration[]> {
    return this.withClient(async (client) => {
      await this.ensureLedger(client);
      return this.fetchApplied(client);
    });
  }

  async listPending(): Promise<string[]> {
    const migrations = await this.loadMigrationFiles();
    const applied = await this.listApplied();
    return this.calculatePending(migrations, applied).map((migration) => migration.filename);
  }

  private async withClient<T>(handler: (client: MigrationDatabaseClient) => Promise<T>): Promise<T> {
    if (this.injectedClient) {
      return handler(this.injectedClient);
    }

    if (!this.databaseUrl) {
      throw new Error('DATABASE_URL is required for database migrations.');
    }

    const pool = guardPool(new Pool({ connectionString: this.databaseUrl }));
    const connection = await pool.connect();
    const client: MigrationDatabaseClient = {
      query: async <Row = Record<string, unknown>>(sql: string, params: unknown[] = []) => {
        const result = await connection.query(sql, params);
        return { rows: result.rows as Row[] };
      },
    };
    try {
      return await handler(client);
    } finally {
      connection.release();
      await pool.end();
    }
  }

  private async withMigrationLock<T>(
    client: MigrationDatabaseClient,
    handler: () => Promise<T>,
  ): Promise<T> {
    await client.query('SELECT pg_advisory_lock($1)', [migrationAdvisoryLockId]);
    try {
      return await handler();
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [migrationAdvisoryLockId])
        .catch(() => undefined);
    }
  }

  private async ensureLedger(client: MigrationDatabaseClient): Promise<void> {
    await client.query(ledgerTableSql);
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS schema_migrations_filename_idx ON schema_migrations (filename);');
  }

  private async fetchApplied(client: MigrationDatabaseClient): Promise<AppliedMigration[]> {
    const result = await client.query<LedgerRow>(
      `SELECT filename, checksum, applied_at, execution_time_ms, status, error
       FROM schema_migrations
       WHERE status = 'applied'
       ORDER BY filename ASC`,
    );

    return result.rows.map((row) => ({
      filename: row.filename,
      checksum: row.checksum,
      appliedAt: row.applied_at instanceof Date ? row.applied_at.toISOString() : String(row.applied_at),
      executionTimeMs: Number(row.execution_time_ms),
      status: row.status,
      error: row.error,
    }));
  }

  private async recordFailedMigration(
    client: MigrationDatabaseClient,
    migration: MigrationFile,
    executionTimeMs: number,
    error: string,
  ): Promise<void> {
    try {
      await client.query(
        `INSERT INTO schema_migrations (filename, checksum, execution_time_ms, status, error)
         VALUES ($1, $2, $3, 'failed', $4)
         ON CONFLICT (filename) DO UPDATE
         SET checksum = EXCLUDED.checksum,
             applied_at = NOW(),
             execution_time_ms = EXCLUDED.execution_time_ms,
             status = 'failed',
             error = EXCLUDED.error`,
        [migration.filename, migration.checksum, executionTimeMs, error],
      );
    } catch {
      // The original migration error is more useful and is returned to the caller.
    }
  }

  private async rollback(client: MigrationDatabaseClient): Promise<void> {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors so the original migration failure remains visible.
    }
  }

  private async prepareMigrationSql(
    client: MigrationDatabaseClient,
    migration: MigrationFile,
  ): Promise<string> {
    if (migration.filename !== operationalFixtureRlsMigration) return migration.sql;

    // This immutable migration was first applied where the operational tables
    // live in dz23_api. The fresh-ledger compatibility bridge intentionally
    // leaves most of them in public and exposes security-invoker views in
    // dz23_api. PostgreSQL policies belong to physical tables, never views.
    const physicalRelations = await client.query<PhysicalRelationRow>(`
      SELECT requested.relation_name, physical.schema_name
      FROM unnest($1::text[]) AS requested(relation_name)
      JOIN LATERAL (
        SELECT namespace.nspname AS schema_name
        FROM pg_catalog.pg_class relation
        JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
        WHERE relation.relname = requested.relation_name
          AND namespace.nspname IN ('dz23_api', 'public')
          AND relation.relkind IN ('r', 'p')
        ORDER BY CASE WHEN namespace.nspname = 'dz23_api' THEN 0 ELSE 1 END
        LIMIT 1
      ) physical ON true
      ORDER BY requested.relation_name
    `, [[...operationalFixturePolicyRelations]]);
    const schemaByRelation = new Map(
      physicalRelations.rows.map((row) => [row.relation_name, row.schema_name]),
    );
    const missing = operationalFixturePolicyRelations
      .filter((relation) => !schemaByRelation.has(relation));
    if (missing.length > 0) {
      throw new Error(`OPERATIONAL_FIXTURE_POLICY_TABLE_REQUIRED:${missing.join(',')}`);
    }

    return operationalFixturePolicyRelations.reduce((sql, relation) => {
      const schema = schemaByRelation.get(relation)!;
      return sql.replaceAll(`dz23_api.${relation}`, `${schema}.${relation}`);
    }, migration.sql);
  }

  private buildRunStatus(
    migrations: MigrationFile[],
    applied: AppliedMigration[],
    results: MigrationRunItem[],
    error?: string,
  ): MigrationStatus {
    const appliedFilenames = new Set(applied.filter((migration) => migration.status === 'applied').map((migration) => migration.filename));
    const pending = migrations.filter((migration) => !appliedFilenames.has(migration.filename));

    return {
      directory: this.migrationsDirectory,
      pending: pending.length,
      applied: results.filter((result) => result.status === 'applied').length,
      total: migrations.length,
      migrations: migrations.map((migration) => migration.filename),
      pendingMigrations: pending.map((migration) => migration.filename),
      appliedMigrations: [...appliedFilenames].sort(),
      results,
      ...(error ? { error } : {}),
    };
  }

  private calculatePending(migrations: MigrationFile[], applied: AppliedMigration[]): MigrationFile[] {
    const appliedByFilename = new Map(applied.map((migration) => [migration.filename, migration]));
    return migrations.filter((migration) => {
      const existing = appliedByFilename.get(migration.filename);
      if (!existing) {
        return true;
      }

      if (existing.checksum !== migration.checksum) {
        throw new Error(`MIGRATION_CHECKSUM_MISMATCH:${migration.filename}`);
      }

      return false;
    });
  }

  private async loadMigrationFiles(): Promise<MigrationFile[]> {
    const filenames = await this.listMigrationFiles();
    const directory = resolve(this.migrationsDirectory);

    return Promise.all(filenames.map(async (filename) => {
      const safeFilename = basename(filename);
      if (safeFilename !== filename || !migrationNamePattern.test(filename)) {
        throw new Error(`Invalid migration filename: ${filename}`);
      }

      const path = resolve(directory, filename);
      if (!path.startsWith(`${directory}\\`) && !path.startsWith(`${directory}/`)) {
        throw new Error(`Invalid migration path: ${filename}`);
      }

      const sql = await readFile(path, 'utf8');
      return {
        filename,
        path,
        sql,
        checksum: createMigrationChecksum(sql),
      };
    }));
  }

  private async listMigrationFiles(): Promise<string[]> {
    try {
      const entries = await readdir(this.migrationsDirectory, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  }
}

function createMigrationChecksum(sql: string): string {
  return createHash('sha256').update(normalizeSqlForChecksum(sql)).digest('hex');
}

function normalizeSqlForChecksum(sql: string): string {
  return sql.replace(/\r\n/g, '\n');
}

function ledgerOrphanError(migrations: MigrationFile[], applied: AppliedMigration[]): string | undefined {
  const known = new Set(migrations.map((migration) => migration.filename));
  const orphans = applied.map((migration) => migration.filename).filter((filename) => !known.has(filename)).sort();
  return orphans.length > 0 ? `MIGRATION_LEDGER_ORPHANS:${orphans.join(',')}` : undefined;
}

export function sanitizeMigrationError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s'")]+/giu, 'postgresql://***')
    .replace(/password=[^\s'";]+/giu, 'password=***')
    .slice(0, 500);
}
