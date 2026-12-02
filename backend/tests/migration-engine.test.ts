import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  MigrationEngine,
  type MigrationDatabaseClient,
} from '../api/src/database/migration/migration.engine.js';

type LedgerRecord = {
  filename: string;
  checksum: string;
  applied_at: Date;
  execution_time_ms: number;
  status: 'applied' | 'failed';
  error: string | null;
};

class FakeMigrationClient implements MigrationDatabaseClient {
  readonly ledger: LedgerRecord[];
  readonly executed: string[] = [];
  failOnSql: string | null = null;
  physicalRelations: Array<{ relation_name: string; schema_name: string }> = [];

  constructor(records: LedgerRecord[] = []) {
    this.ledger = records;
  }

  async query<Row = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<{ rows: Row[] }> {
    this.executed.push(sql);

    if (sql.includes('CREATE TABLE IF NOT EXISTS schema_migrations')) {
      return { rows: [] };
    }

    if (sql.includes('CREATE UNIQUE INDEX IF NOT EXISTS schema_migrations_filename_idx')) {
      return { rows: [] };
    }

    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [] };
    }

    if (sql.includes('FROM unnest($1::text[]) AS requested(relation_name)')) {
      return { rows: this.physicalRelations as Row[] };
    }

    if (sql.includes('SELECT filename, checksum, applied_at, execution_time_ms, status, error')) {
      return {
        rows: this.ledger
          .filter((record) => record.status === 'applied')
          .sort((left, right) => left.filename.localeCompare(right.filename)) as Row[],
      };
    }

    if (sql.includes('INSERT INTO schema_migrations') && sql.includes("'applied'")) {
      const filename = String(params[0]);
      const existingIndex = this.ledger.findIndex((record) => record.filename === filename);
      const applied: LedgerRecord = {
        filename,
        checksum: String(params[1]),
        execution_time_ms: Number(params[2]),
        applied_at: new Date('2026-07-03T00:00:00.000Z'),
        status: 'applied',
        error: null,
      };
      if (existingIndex >= 0) this.ledger[existingIndex] = applied;
      else this.ledger.push(applied);
      return { rows: [] };
    }

    if (sql.includes('INSERT INTO schema_migrations') && sql.includes("'failed'")) {
      const filename = String(params[0]);
      const existingIndex = this.ledger.findIndex((record) => record.filename === filename);
      const failedRecord: LedgerRecord = {
        filename,
        checksum: String(params[1]),
        execution_time_ms: Number(params[2]),
        applied_at: new Date('2026-07-03T00:00:00.000Z'),
        status: 'failed',
        error: String(params[3]),
      };

      if (existingIndex >= 0) {
        this.ledger[existingIndex] = failedRecord;
      } else {
        this.ledger.push(failedRecord);
      }
      return { rows: [] };
    }

    if (this.failOnSql && sql.includes(this.failOnSql)) {
      throw new Error(`boom ${this.failOnSql} password=sensitive-migration-password`);
    }

    return { rows: [] };
  }
}

describe('MigrationEngine', () => {
  it('creates ledger and applies pending migrations in filename order', async () => {
    const directory = await createMigrationFixture([
      ['20260703000002_second.sql', 'CREATE TABLE second_fixture(id integer);'],
      ['20260703000001_first.sql', 'CREATE TABLE first_fixture(id integer);'],
    ]);
    const client = new FakeMigrationClient();
    const result = await new MigrationEngine({ migrationsDirectory: directory, client }).run();

    expect(result.error).toBeUndefined();
    expect(result.applied).toBe(2);
    expect(result.pending).toBe(0);
    expect(result.results?.map((item) => [item.filename, item.status])).toEqual([
      ['20260703000001_first.sql', 'applied'],
      ['20260703000002_second.sql', 'applied'],
    ]);
    expect(client.executed).toEqual(expect.arrayContaining([
      'SELECT pg_advisory_lock($1)',
      expect.stringContaining('CREATE TABLE IF NOT EXISTS schema_migrations'),
      'BEGIN',
      'COMMIT',
      'SELECT pg_advisory_unlock($1)',
    ]));
  });

  it('F2-FIX9: nunca aplica os downs da subpasta down/ (mesmo com nome de migração válido)', async () => {
    const directory = await createMigrationFixture([['20260703000001_first.sql', 'CREATE TABLE first_fixture(id integer);']]);
    await mkdir(join(directory, 'down'), { recursive: true });
    await writeFile(join(directory, 'down', '20260703000001_first.sql'), 'DROP TABLE first_fixture;');
    await writeFile(join(directory, 'down', '20260703000002_second.sql'), 'DROP TABLE everything;');
    const client = new FakeMigrationClient();
    const result = await new MigrationEngine({ migrationsDirectory: directory, client }).run();
    expect(result.error).toBeUndefined();
    expect(result.results?.map((item) => item.filename)).toEqual(['20260703000001_first.sql']);
    expect(client.executed.some((statement) => statement.includes('DROP TABLE'))).toBe(false);
  });

  it('does not reapply migrations already applied with the same checksum', async () => {
    const sql = 'CREATE TABLE already_applied(id integer);';
    const filename = '20260703000001_already_applied.sql';
    const directory = await createMigrationFixture([[filename, sql]]);
    const client = new FakeMigrationClient([appliedRecord(filename, checksum(sql))]);
    const result = await new MigrationEngine({ migrationsDirectory: directory, client }).run();

    expect(result.applied).toBe(0);
    expect(result.pending).toBe(0);
    expect(result.results).toEqual([
      expect.objectContaining({ filename, status: 'skipped' }),
    ]);
    expect(client.executed).not.toContain(sql);
  });

  it('publishes isolated runtime roles to migrations without interpolating them into SQL', async () => {
    const directory = await createMigrationFixture([
      ['20260703000001_role_grant.sql', "SELECT current_setting('dz23.app_role');"],
    ]);
    const client = new FakeMigrationClient();

    const result = await new MigrationEngine({
      migrationsDirectory: directory,
      client,
      applicationRole: 'dz23_app',
      schedulerRole: 'dz23_scheduler',
      rotationVerifierRole: 'dz23_rotation_verifier',
    }).run();

    expect(result.error).toBeUndefined();
    expect(client.executed).toContain("SELECT set_config('dz23.app_role', $1, false)");
    expect(client.executed).toContain("SELECT set_config('dz23.scheduler_role', $1, false)");
    expect(client.executed).toContain("SELECT set_config('dz23.rotation_verifier_role', $1, false)");
    expect(client.executed.join('\n')).not.toContain("set_config('dz23.app_role', 'dz23_app'");
  });

  it('can apply a migration after a previous failed ledger entry is repaired', async () => {
    const filename = '20260703000001_repaired.sql';
    const sql = 'CREATE TABLE repaired_fixture(id integer);';
    const directory = await createMigrationFixture([[filename, sql]]);
    const client = new FakeMigrationClient([{
      filename,
      checksum: checksum(sql),
      applied_at: new Date('2026-07-03T00:00:00.000Z'),
      execution_time_ms: 1,
      status: 'failed',
      error: 'previous failure',
    }]);

    const result = await new MigrationEngine({ migrationsDirectory: directory, client }).run();

    expect(result.error).toBeUndefined();
    expect(result.pending).toBe(0);
    expect(client.ledger).toEqual([
      expect.objectContaining({ filename, status: 'applied', error: null }),
    ]);
  });

  it('applies the immutable operational cleanup policy to physical tables behind compatibility views', async () => {
    const filename = '20261009182000_cleanup_operational_test_fixture_rls.sql';
    const sql = [
      'DROP POLICY IF EXISTS operational_e2e_cleanup ON dz23_api.users;',
      'CREATE POLICY operational_e2e_cleanup ON dz23_api.tenants USING (true);',
      'CREATE POLICY operational_e2e_cleanup ON dz23_api.billing_customers USING (true);',
    ].join('\n');
    const directory = await createMigrationFixture([[filename, sql]]);
    const client = new FakeMigrationClient();
    const relations = [
      'users', 'tenants', 'companies', 'workspaces', 'billing_customers',
      'tenant_memberships', 'company_memberships', 'user_credentials',
      'auth_sessions', 'subscriptions', 'licenses',
    ];
    client.physicalRelations = relations.map((relation_name) => ({
      relation_name,
      schema_name: relation_name === 'users' ? 'dz23_api' : 'public',
    }));

    const result = await new MigrationEngine({ migrationsDirectory: directory, client }).run();

    expect(result.error).toBeUndefined();
    expect(result.pending).toBe(0);
    expect(client.executed).toContain([
      'DROP POLICY IF EXISTS operational_e2e_cleanup ON dz23_api.users;',
      'CREATE POLICY operational_e2e_cleanup ON public.tenants USING (true);',
      'CREATE POLICY operational_e2e_cleanup ON public.billing_customers USING (true);',
    ].join('\n'));
    expect(client.ledger).toEqual([
      expect.objectContaining({ filename, checksum: checksum(sql), status: 'applied' }),
    ]);
  });

  it('fails closed when the cleanup policy has no physical table target', async () => {
    const filename = '20261009182000_cleanup_operational_test_fixture_rls.sql';
    const sql = 'CREATE POLICY operational_e2e_cleanup ON dz23_api.tenants USING (true);';
    const directory = await createMigrationFixture([[filename, sql]]);
    const client = new FakeMigrationClient();

    const result = await new MigrationEngine({ migrationsDirectory: directory, client }).run();

    expect(result.error).toContain('OPERATIONAL_FIXTURE_POLICY_TABLE_REQUIRED:');
    expect(result.results).toEqual([
      expect.objectContaining({ filename, status: 'failed' }),
    ]);
    expect(client.executed).not.toContain(sql);
  });

  it('treats LF and CRLF migration files as the same checksum', async () => {
    const sqlLf = 'CREATE TABLE line_endings(id integer);\nCREATE INDEX line_endings_id_idx ON line_endings(id);\n';
    const sqlCrlf = sqlLf.replace(/\n/g, '\r\n');
    const filename = '20260703000001_line_endings.sql';
    const directory = await createMigrationFixture([[filename, sqlCrlf]]);
    const client = new FakeMigrationClient([appliedRecord(filename, checksum(sqlLf))]);
    const result = await new MigrationEngine({ migrationsDirectory: directory, client }).run();

    expect(result.applied).toBe(0);
    expect(result.pending).toBe(0);
    expect(result.results).toEqual([
      expect.objectContaining({ filename, status: 'skipped' }),
    ]);
  });

  it('fails when an applied migration checksum changes', async () => {
    const filename = '20260703000001_changed.sql';
    const directory = await createMigrationFixture([[filename, 'CREATE TABLE changed(id integer);']]);
    const client = new FakeMigrationClient([appliedRecord(filename, 'different-checksum')]);
    const result = await new MigrationEngine({ migrationsDirectory: directory, client }).run();

    expect(result.error).toBe(`MIGRATION_CHECKSUM_MISMATCH:${filename}`);
    expect(result.results).toEqual([
      expect.objectContaining({
        filename,
        status: 'failed',
        error: `MIGRATION_CHECKSUM_MISMATCH:${filename}`,
      }),
    ]);
  });

  it('rolls back, records a sanitized failure, and stops on migration error', async () => {
    const directory = await createMigrationFixture([
      ['20260703000001_broken.sql', 'CREATE TABLE broken_fixture(id integer); -- FAIL_MIGRATION'],
      ['20260703000002_later.sql', 'CREATE TABLE later_fixture(id integer);'],
    ]);
    const client = new FakeMigrationClient();
    client.failOnSql = 'FAIL_MIGRATION';

    const result = await new MigrationEngine({ migrationsDirectory: directory, client }).run();

    expect(result.pending).toBe(2);
    expect(result.applied).toBe(0);
    expect(result.results).toEqual([
      expect.objectContaining({
        filename: '20260703000001_broken.sql',
        status: 'failed',
      }),
    ]);
    expect(result.error).toContain('password=***');
    expect(result.error).not.toContain('sensitive-migration-password');
    expect(client.executed).toContain('ROLLBACK');
    expect(client.executed).toContain('SELECT pg_advisory_unlock($1)');
    expect(client.executed).not.toContain('CREATE TABLE later_fixture(id integer);');
    expect(client.ledger).toEqual([
      expect.objectContaining({
        filename: '20260703000001_broken.sql',
        status: 'failed',
        error: expect.stringContaining('password=***') as string,
      }),
    ]);
  });

  it('reports status from the ledger', async () => {
    const appliedSql = 'CREATE TABLE status_applied(id integer);';
    const pendingSql = 'CREATE TABLE status_pending(id integer);';
    const appliedFilename = '20260703000001_status_applied.sql';
    const pendingFilename = '20260703000002_status_pending.sql';
    const directory = await createMigrationFixture([
      [appliedFilename, appliedSql],
      [pendingFilename, pendingSql],
    ]);
    const client = new FakeMigrationClient([appliedRecord(appliedFilename, checksum(appliedSql))]);

    const status = await new MigrationEngine({ migrationsDirectory: directory, client }).status();

    expect(status).toMatchObject({
      pending: 1,
      applied: 1,
      total: 2,
      pendingMigrations: [pendingFilename],
      appliedMigrations: [appliedFilename],
    });
  });

  it('does not expose DATABASE_URL in errors', async () => {
    const directory = await createMigrationFixture([
      ['20260703000001_broken.sql', 'SELECT 1; -- FAIL_MIGRATION'],
    ]);
    const client = new FakeMigrationClient();
    client.failOnSql = 'FAIL_MIGRATION';

    const result = await new MigrationEngine({ migrationsDirectory: directory, client }).run();

    expect(JSON.stringify(result)).not.toContain('sensitive-migration-password');
    expect(JSON.stringify(result)).toContain('password=***');
  });

  // F0-C4b item 20: banco antigo, cujo ledger tem migrações que não existem mais no diretório
  // (a cadeia antiga foi trocada pela linha de base). Aplicar a cadeia nova por cima seria
  // misturar esquemas: o motor para antes de qualquer SQL, com erro claro.
  it('recusa ledger com migração aplicada que não existe mais no diretório', async () => {
    const sql = 'CREATE TABLE baseline_fixture(id integer);';
    const directory = await createMigrationFixture([['20261128100000_baseline.sql', sql]]);
    const client = new FakeMigrationClient([
      appliedRecord('20260101000000_cadeia_antiga.sql', 'old-checksum'),
      appliedRecord('20260102000000_outra_antiga.sql', 'old-checksum-2'),
    ]);

    const result = await new MigrationEngine({ migrationsDirectory: directory, client }).run();

    expect(result.error).toBe('MIGRATION_LEDGER_ORPHANS:20260101000000_cadeia_antiga.sql,20260102000000_outra_antiga.sql');
    expect(result.results).toEqual([
      expect.objectContaining({
        filename: 'ledger',
        status: 'failed',
        error: expect.stringContaining('recrie o banco ou aplique a transição') as string,
      }),
    ]);
    expect(result.applied).toBe(0);
    expect(client.executed).not.toContain(sql);
    expect(client.executed).not.toContain('BEGIN');
    expect(client.executed).toContain('SELECT pg_advisory_unlock($1)');
  });

  it('status também acusa o ledger órfão em vez de tratar a cadeia nova como pendente', async () => {
    const directory = await createMigrationFixture([['20261128100000_baseline.sql', 'SELECT 1;']]);
    const client = new FakeMigrationClient([appliedRecord('20260101000000_cadeia_antiga.sql', 'old-checksum')]);

    const status = await new MigrationEngine({ migrationsDirectory: directory, client }).status();

    expect(status.error).toBe('MIGRATION_LEDGER_ORPHANS:20260101000000_cadeia_antiga.sql');
  });

  // F0-B7 (auditoria Qwen da C4b): status() coerente com run() — arquivo com nome inválido faz o
  // run devolver MIGRATION_VALIDATION_FAILED; o status devolvia exceção solta.
  it('status e run dão o mesmo veredito para nome de migração inválido', async () => {
    const directory = await createMigrationFixture([['20261128100000_baseline.sql', 'SELECT 1;'], ['nome-invalido.sql', 'SELECT 2;']]);
    const client = new FakeMigrationClient([]);
    const engine = new MigrationEngine({ migrationsDirectory: directory, client });

    const run = await engine.run();
    const status = await engine.status();

    expect(run.error).toBe('MIGRATION_VALIDATION_FAILED');
    expect(status.error).toBe('MIGRATION_VALIDATION_FAILED');
    expect(status.applied).toBe(0);
    expect(client.executed).not.toContain('BEGIN');
  });

  it('status e run dão o mesmo veredito para checksum alterado', async () => {
    const directory = await createMigrationFixture([['20261128100000_baseline.sql', 'SELECT 1;']]);
    const client = new FakeMigrationClient([appliedRecord('20261128100000_baseline.sql', 'outro-checksum')]);
    const engine = new MigrationEngine({ migrationsDirectory: directory, client });

    expect((await engine.status()).error).toBe('MIGRATION_CHECKSUM_MISMATCH:20261128100000_baseline.sql');
    expect((await engine.run()).error).toBe('MIGRATION_CHECKSUM_MISMATCH:20261128100000_baseline.sql');
  });
});

async function createMigrationFixture(files: Array<[string, string]>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dz23-migrations-'));
  await mkdir(directory, { recursive: true });

  for (const [filename, content] of files) {
    await writeFile(resolve(directory, filename), content);
  }

  return directory;
}

function checksum(sql: string): string {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
}

function appliedRecord(filename: string, fileChecksum: string): LedgerRecord {
  return {
    filename,
    checksum: fileChecksum,
    applied_at: new Date('2026-07-03T00:00:00.000Z'),
    execution_time_ms: 12,
    status: 'applied',
    error: null,
  };
}
