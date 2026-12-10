import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceWorkerRuntime, resetFinanceWorkerHealth } from '../api/src/scheduler/finance-worker.runtime.js';
import { PostgresSchedulerLeaseStore, SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FinanceJob, FinanceWorkerLogger } from '../api/src/scheduler/finance-worker.runtime.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';

/*
 * F3-F2 no Postgres real (banco descartável dz23_f3_f2), como dz23_app:
 *   - DUAS INSTÂNCIAS (dois pools, dois donos de lease) rodando a mesma rodada ao mesmo tempo rodam
 *     cada (rotina, empresa) UMA vez só; a rodada seguinte, ainda dentro de `everyMs`, não repete
 *     (a marca `finance-slot:*` fica em `scheduler_leases`);
 *   - a rotina recebe o banco e roda no escopo da empresa (`withTenantScope`);
 *   - rotina que lança numa empresa devolve a marca: a outra instância tenta de novo na rodada
 *     seguinte, e as outras empresas não são afetadas.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL']);

const RUN = randomUUID().slice(0, 8);
const JOB = `teste-${RUN}`;
const FLAKY = `instavel-${RUN}`;
const tenantId = `tenant-f3f2-${RUN}`;
const companies = ['a', 'b', 'c'].map((letter) => ({ tenantId, companyId: `empresa-${letter}-${RUN}` }));
const silent: FinanceWorkerLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describeWithDatabase('F3-F2: worker do financeiro no PostgreSQL', () => {
  const app = new Client({ connectionString: appUrl });
  const databases: DatabaseService[] = [];

  function database(): DatabaseService {
    const created = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '4',
      DATABASE_CONNECTION_TIMEOUT: '15000',
      DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    databases.push(created);
    return created;
  }

  function instance(db: DatabaseService, holder: string, jobs: readonly FinanceJob[]): FinanceWorkerRuntime {
    const store = new PostgresSchedulerLeaseStore(db);
    return new FinanceWorkerRuntime({
      jobs,
      lease: new SchedulerLeaseCoordinator(store, 60_000, `${holder}-${RUN}`),
      slots: store,
      database: db,
      listCompanies: async () => companies,
      logger: silent,
      holderId: `${holder}-${RUN}`,
    });
  }

  async function cleanup(): Promise<void> {
    await app.query(`DELETE FROM scheduler_leases WHERE lease_key LIKE $1`, [`finance%${RUN}%`]);
  }

  beforeAll(async () => {
    await app.connect();
    await cleanup();
  });

  afterAll(async () => {
    await cleanup();
    await app.end();
    await Promise.all(databases.map((db) => db.shutdown()));
    resetFinanceWorkerHealth();
  });

  it('duas instâncias simultâneas rodam cada (rotina, empresa) uma vez só, no escopo da empresa', async () => {
    const calls: Array<{ companyId: string; scoped: string }> = [];
    const job: FinanceJob = {
      name: JOB,
      everyMs: 3_600_000,
      async run(ctx) {
        const scoped = await ctx.database.withTenantScope(ctx.scope, async (tx: DatabaseTransaction) => {
          const result = await tx.execute<{ company: string }>(sql`SELECT current_setting('dz23.company_id', true) AS company`);
          return String(result.rows[0]?.company);
        });
        calls.push({ companyId: ctx.scope.companyId, scoped });
        await new Promise((resolve) => setTimeout(resolve, 50));
        await ctx.checkpoint();
        return { processed: 1, failed: 0 };
      },
    };
    const first = instance(database(), 'instancia-1', [job]);
    const second = instance(database(), 'instancia-2', [job]);

    const [one, two] = await Promise.all([first.tick(), second.tick()]);

    expect(calls.map((call) => call.companyId).sort()).toEqual(companies.map((scope) => scope.companyId).sort());
    expect(calls.every((call) => call.scoped === call.companyId)).toBe(true);
    expect(one.ran.length + two.ran.length).toBe(3);
    expect([...one.ran, ...two.ran].every((item) => item.error === undefined)).toBe(true);

    // Rodada seguinte das duas, ainda dentro de everyMs: ninguém repete.
    const [three, four] = await Promise.all([first.tick(), second.tick()]);
    expect(calls).toHaveLength(3);
    expect([...three.skipped, ...four.skipped].every((item) => item.reason === 'not_due' || item.reason === 'leased')).toBe(true);

    const slots = await app.query<{ lease_key: string; open: boolean }>(
      `SELECT lease_key, expires_at > clock_timestamp() + interval '50 minutes' AS open FROM scheduler_leases WHERE lease_key LIKE $1 ORDER BY lease_key`,
      [`finance-slot:${JOB}:%`],
    );
    expect(slots.rows).toHaveLength(3);
    expect(slots.rows.every((row) => row.open)).toBe(true);
    // O lease de execução foi devolvido no fim de cada rodada.
    const running = await app.query<{ held: number }>(
      `SELECT count(*)::int AS held FROM scheduler_leases WHERE lease_key LIKE $1 AND expires_at > clock_timestamp()`,
      [`finance:${JOB}:%`],
    );
    expect(running.rows[0]?.held).toBe(0);
  });

  it('erro numa empresa devolve a marca: a rodada seguinte (de outra instância) tenta de novo só ela', async () => {
    const failing = new Set([companies[1]?.companyId]);
    const calls: string[] = [];
    const job: FinanceJob = {
      name: FLAKY,
      everyMs: 3_600_000,
      async run(ctx) {
        calls.push(ctx.scope.companyId);
        if (failing.has(ctx.scope.companyId)) throw Object.assign(new Error('provedor fora'), { code: 'FAKE_PROVIDER_DOWN' });
        return { processed: 1, failed: 0 };
      },
    };
    const first = instance(database(), 'instancia-3', [job]);
    const second = instance(database(), 'instancia-4', [job]);

    const report = await first.tick();
    expect(report.ran.filter((item) => item.error).map((item) => [item.companyId, item.error])).toEqual([[companies[1]?.companyId, 'FAKE_PROVIDER_DOWN']]);
    expect(calls).toHaveLength(3);

    failing.clear();
    const retry = await second.tick();
    expect(calls.slice(3)).toEqual([companies[1]?.companyId]);
    expect(retry.ran).toEqual([{ job: FLAKY, companyId: companies[1]?.companyId, processed: 1, failed: 0 }]);
  });
});
