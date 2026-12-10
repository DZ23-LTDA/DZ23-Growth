import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  FINANCE_WORKER_HEALTH_PREFIX,
  ProviderHealthRegistry,
  createProviderHealthEntries,
  postgresFinanceWorkerHealthSink,
  postgresProviderHealthStore,
} from '../api/src/integrations/health/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { ProviderHealthEntry, ProviderHealthScope } from '../api/src/integrations/health/index.js';

/*
 * F3-F1 no Postgres real (migração 20261203000450_f3_saude_integracoes.sql), banco descartável dz23_f3_f1:
 *   - como dz23_app (guarda do registro): grava e lê só a própria empresa; a B não lê nem grava a A;
 *     sem DELETE; não muda chave nem autoria de criação; não executa a função do worker;
 *   - como dz23_scheduler (worker): a função grava 'worker:<rotina>' por empresa, conta falhas seguidas
 *     (3 → degradado, sucesso zera), ignora resultado mais velho e recusa empresa de outro inquilino;
 *   - o cartão "rotinas do financeiro" lido pela API mostra o PIOR estado da empresa (a A degradada não
 *     aparece na B).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const schedulerUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const scopes: { a: ProviderHealthScope; b: ProviderHealthScope } = {
  a: { tenantId: tenants.a, companyId: randomUUID() },
  b: { tenantId: tenants.b, companyId: randomUUID() },
};
const T0 = new Date('2026-12-03T15:00:00.000Z');
type PgError = { code?: string; message?: string };

describeWithDatabase('F3-F1: saúde das integrações no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const scheduler = new Client({ connectionString: schedulerUrl });
  let database: DatabaseService;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await scheduler.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    await cleanup();
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-F1', 'active')", [tenantId, `tenant-f3f1-${key}-${tenantId}`]);
    }
    for (const scope of [scopes.a, scopes.b]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-F1', 'active')",
        [scope.companyId, scope.tenantId, `company-f3f1-${scope.companyId}`]);
    }
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await scheduler.end();
    await app.end();
    await admin.end();
  }, 60_000);

  async function cleanup(): Promise<void> {
    for (const tenantId of Object.values(tenants)) {
      await admin.query('DELETE FROM provider_health_checks WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    }
  }

  async function asApp<T>(scope: ProviderHealthScope, run: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await run();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  /** Dentro da transação de `asApp`: o erro volta ao ponto de salvamento e a transação segue. */
  async function failureInTx(run: () => Promise<unknown>): Promise<PgError> {
    await app.query('SAVEPOINT recusa');
    try {
      await run();
    } catch (error) {
      await app.query('ROLLBACK TO SAVEPOINT recusa');
      return error as PgError;
    }
    throw new Error('era para o banco recusar');
  }

  async function failure(run: () => Promise<unknown>): Promise<PgError> {
    try {
      await run();
    } catch (error) {
      return error as PgError;
    }
    throw new Error('era para o banco recusar');
  }

  it('o registro grava e lê só a empresa da sessão (RLS forçado)', async () => {
    const store = postgresProviderHealthStore(database);
    let now = T0;
    const entries: ProviderHealthEntry[] = [{ id: 'pix-bcb', name: 'Pix', group: 'financeiro', mode: async () => 'simulador', check: async () => ({ status: 'ok', checkedAt: now.toISOString(), latencyMs: 12, message: 'ok' }) }];
    const registry = new ProviderHealthRegistry({
      entries,
      store,
      now: () => now,
    });
    let audited = 0;
    await registry.check(scopes.a, 'pix-bcb', { actorId: 'dono-a', audit: async (transaction) => { expect(transaction).toBeDefined(); audited += 1; } });
    expect(audited).toBe(1);
    expect((await store.list(scopes.a)).map((row) => [row.providerId, row.status, row.lastSuccessAt])).toEqual([['pix-bcb', 'ok', T0.toISOString()]]);
    expect(await store.list(scopes.b)).toEqual([]);

    // Auditoria que lança desfaz a gravação (mesma transação).
    now = new Date(T0.getTime() + 120_000);
    await expect(registry.check(scopes.a, 'pix-bcb', { actorId: 'dono-a', audit: async () => { throw new Error('trilha fora'); } })).rejects.toThrow('trilha fora');
    expect((await store.list(scopes.a))[0]!.checkedAt).toBe(T0.toISOString());

    // 1 por minuto também pelo banco (outra instância do registro).
    const other = new ProviderHealthRegistry({ entries, store, now: () => new Date(T0.getTime() + 30_000) });
    await expect(other.check(scopes.a, 'pix-bcb', { actorId: 'dono-a' })).rejects.toMatchObject({ statusCode: 429 });
  });

  it('como dz23_app: a B não lê nem grava a A; sem DELETE; chave e autoria não mudam; não executa a função do worker', async () => {
    await asApp(scopes.b, async () => {
      expect((await app.query('SELECT 1 FROM provider_health_checks WHERE tenant_id = $1', [tenants.a])).rowCount).toBe(0);
      const insert = await failureInTx(() => app.query(
        "INSERT INTO provider_health_checks (tenant_id, company_id, provider_id, status, checked_at, message, created_by) VALUES ($1, $2, 'pix-bcb', 'ok', now(), 'x', 'b')",
        [scopes.a.tenantId, scopes.a.companyId]));
      expect(insert.code).toBe('42501');
    });
    await asApp(scopes.a, async () => {
      const update = await app.query("UPDATE provider_health_checks SET status = 'falha' WHERE tenant_id = $1", [tenants.a]);
      expect(update.rowCount).toBe(1);
      expect((await failureInTx(() => app.query('DELETE FROM provider_health_checks WHERE tenant_id = $1', [tenants.a]))).code).toBe('42501');
      expect((await failureInTx(() => app.query("UPDATE provider_health_checks SET created_by = 'outro' WHERE tenant_id = $1", [tenants.a]))).code).toBe('42501');
      expect((await failureInTx(() => app.query("UPDATE provider_health_checks SET provider_id = 'outro' WHERE tenant_id = $1", [tenants.a]))).code).toBe('42501');
      expect((await failureInTx(() => app.query("SELECT dz23_private.f3_record_finance_worker_health($1, $2, 'recorrencias', true, now())", [scopes.a.tenantId, scopes.a.companyId]))).code).toBe('42501');
    });
    // Status fora da lista e mensagem vazia: recusados até para o dono.
    expect((await failure(() => admin.query(
      "INSERT INTO provider_health_checks (tenant_id, company_id, provider_id, status, checked_at, message, created_by) VALUES ($1, $2, 'x-y', 'talvez', now(), 'x', 'a')",
      [scopes.a.tenantId, scopes.a.companyId]))).code).toBe('23514');
  });

  it('como dz23_scheduler: falhas seguidas por (rotina, empresa); 3 → degradado; sucesso zera; resultado velho é ignorado', async () => {
    const sink = postgresFinanceWorkerHealthSink({ execute: async (query) => {
      const { sql, params } = new (await import('drizzle-orm/pg-core')).PgDialect().sqlToQuery(query);
      return { rows: (await scheduler.query(sql, params)).rows };
    } });
    const record = (scope: ProviderHealthScope, job: string, ok: boolean, minutes: number) =>
      sink({ job, scope, ok, at: new Date(T0.getTime() + minutes * 60_000) });

    await record(scopes.a, 'regua-cobranca', false, 1);
    await record(scopes.a, 'regua-cobranca', false, 2);
    await record(scopes.b, 'regua-cobranca', true, 2); // sucesso da B não zera a A
    await record(scopes.a, 'regua-cobranca', false, 3);
    await record(scopes.a, 'regua-cobranca', true, 0); // mais velho que o gravado: ignorado
    await record(scopes.a, 'recorrencias', true, 3);

    const rows = (await admin.query(
      'SELECT company_id, provider_id, status, consecutive_failures, last_success_at FROM provider_health_checks WHERE provider_id LIKE $1 AND tenant_id = ANY($2) ORDER BY company_id = $3 DESC, provider_id',
      [`${FINANCE_WORKER_HEALTH_PREFIX}%`, [tenants.a, tenants.b], scopes.a.companyId])).rows;
    expect(rows.map((row) => [row.company_id === scopes.a.companyId ? 'A' : 'B', row.provider_id, row.status, row.consecutive_failures])).toEqual([
      ['A', 'worker:recorrencias', 'ok', 0],
      ['A', 'worker:regua-cobranca', 'degradado', 3],
      ['B', 'worker:regua-cobranca', 'ok', 0],
    ]);

    // Empresa de outro inquilino e rotina com nome inválido: recusadas.
    expect((await failure(() => record({ tenantId: tenants.b, companyId: scopes.a.companyId }, 'regua-cobranca', true, 9))).code).toBe('42501');
    expect((await failure(() => record(scopes.a, 'Rotina Ruim', true, 9))).code).toBe('22023');
    // O agendador não lê a tabela direto.
    expect((await failure(() => scheduler.query('SELECT 1 FROM provider_health_checks'))).code).toBe('42501');

    await record(scopes.a, 'regua-cobranca', true, 4);
    const recovered = await admin.query("SELECT status, consecutive_failures, last_success_at FROM provider_health_checks WHERE tenant_id = $1 AND provider_id = 'worker:regua-cobranca'", [tenants.a]);
    expect(recovered.rows[0]).toMatchObject({ status: 'ok', consecutive_failures: 0 });
    await record(scopes.a, 'regua-cobranca', false, 5);
    await record(scopes.a, 'regua-cobranca', false, 6);
    await record(scopes.a, 'regua-cobranca', false, 7);
  });

  it('o cartão "rotinas do financeiro" da API mostra o pior estado da própria empresa', async () => {
    const store = postgresProviderHealthStore(database);
    const entries = createProviderHealthEntries({
      env: {
        APP_PUBLIC_URL: 'http://127.0.0.1:5173', INDEX_RATES_PROVIDER: 'none', BCB_SGS_BASE_URL: 'https://api.bcb.gov.br', CREDIT_PROVIDER: 'none',
        SERASA_BASE_URL: 'https://api.serasaexperian.com.br', OPEN_FINANCE_PROVIDER: 'none', PAYMENT_PIX_PROVIDER: 'none', PIX_SIMULATOR_URL: 'http://127.0.0.1:4630',
        PAYMENT_BOLETO_PROVIDER: 'none',
      },
      workerJobs: ['recorrencias', 'regua-cobranca'],
      workerRows: async (scope) => (await store.list(scope)).filter((row) => row.providerId.startsWith(FINANCE_WORKER_HEALTH_PREFIX)),
    });
    const registry = new ProviderHealthRegistry({ entries, store });
    const cardA = (await registry.list(scopes.a)).find((card) => card.id === 'rotinas-financeiro')!;
    expect(cardA.mode).toBe('real');
    expect(cardA.health).toMatchObject({ status: 'degradado' });
    expect(cardA.health!.message).toContain('regua-cobranca');
    const cardB = (await registry.list(scopes.b)).find((card) => card.id === 'rotinas-financeiro')!;
    expect(cardB.health).toMatchObject({ status: 'ok' });
  });
});
