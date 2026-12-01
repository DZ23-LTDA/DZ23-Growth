import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  BcbSgsAdapter,
  IndexRatesService,
  SchedulerIndexRatesStore,
  TenantIndexRatesReader,
  lastMonths,
} from '../api/src/integrations/index-rates/index.js';
import { startBcbSgsSimulator, type BcbSgsSimulator } from '../scripts/simuladores/bcb-sgs-simulador.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F2-D2 no Postgres real (migração 20261202000900_f2_indices_de_reajuste.sql), banco descartável
 * dz23_f2_d2:
 *   - dz23_app só LÊ, e só com escopo de inquilino na transação; não grava;
 *   - dz23_scheduler lê, insere e atualiza (upsert); não apaga;
 *   - CHECK recusa índice, mês, fonte e percentual inválidos;
 *   - ponta a ponta: simulador → adaptador → serviço → cache gravado pelo agendador; a 2ª conta
 *     não chama o simulador; o app lê o cache e calcula o mesmo acumulado.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const schedulerUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase([
  'TENANT_DATABASE_INTEGRATION_URL',
  'TENANT_MIGRATION_DATABASE_INTEGRATION_URL',
  'RLS_SCHEDULER_DATABASE_INTEGRATION_URL',
]);

type PgError = { code?: string; message?: string };

describeWithDatabase('F2-D2: índices de reajuste (index_rates) no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const scheduler = new Client({ connectionString: schedulerUrl });
  let database: DatabaseService;
  let simulator: BcbSgsSimulator;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await scheduler.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_SCHEDULER_URL: schedulerUrl,
      DATABASE_POOL_MAX: '4',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    const fixtures: Record<number, Record<string, string>> = { 433: {}, 189: {}, 188: {} };
    for (const month of lastMonths('2027-12', 24)) {
      fixtures[433]![month] = '0.5';
      fixtures[189]![month] = '0,40';
    }
    simulator = await startBcbSgsSimulator({ fixtures });
    await admin.query('DELETE FROM public.index_rates');
  });

  afterAll(async () => {
    await admin.query('DELETE FROM public.index_rates').catch(() => undefined);
    await simulator?.close();
    await database?.shutdown().catch(() => undefined);
    await scheduler.end();
    await app.end();
    await admin.end();
  });

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  async function inTransaction<T>(client: Client, work: () => Promise<T>, tenantId: string | null = null): Promise<T> {
    await client.query('BEGIN');
    try {
      if (tenantId !== null) await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', 'empresa-a', true)", [tenantId]);
      return await work();
    } finally {
      await client.query('ROLLBACK');
    }
  }

  async function total(): Promise<number> {
    return Number((await admin.query<{ n: string }>('SELECT count(*)::text AS n FROM public.index_rates')).rows[0]!.n);
  }

  it('papéis certos e privilégio efetivo: app SELECT; agendador SELECT/INSERT/UPDATE; ninguém DELETE/TRUNCATE', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    expect((await scheduler.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_scheduler' }]);
    const { rows } = await admin.query(`
      SELECT has_table_privilege('dz23_app', 'public.index_rates', 'SELECT') AS app_select,
             has_table_privilege('dz23_app', 'public.index_rates', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS app_write,
             has_table_privilege('dz23_scheduler', 'public.index_rates', 'SELECT') AS sch_select,
             has_table_privilege('dz23_scheduler', 'public.index_rates', 'INSERT') AS sch_insert,
             has_table_privilege('dz23_scheduler', 'public.index_rates', 'UPDATE') AS sch_update,
             has_table_privilege('dz23_scheduler', 'public.index_rates', 'DELETE,TRUNCATE,REFERENCES,TRIGGER') AS sch_other,
             has_table_privilege('dz23_omnichannel_worker', 'public.index_rates', 'SELECT,INSERT,UPDATE,DELETE') AS worker_any,
             has_table_privilege('dz23_rotation_verifier', 'public.index_rates', 'SELECT,INSERT,UPDATE,DELETE') AS rot_any,
             has_table_privilege('public', 'public.index_rates', 'SELECT,INSERT,UPDATE,DELETE') AS public_any,
             (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.index_rates'::regclass) AS rls_forced
    `);
    expect(rows[0]).toEqual({
      app_select: true, app_write: false, sch_select: true, sch_insert: true, sch_update: true, sch_other: false,
      worker_any: false, rot_any: false, public_any: false, rls_forced: true,
    });
  });

  it('o agendador grava e atualiza; não apaga; o app não grava (42501)', async () => {
    await scheduler.query("INSERT INTO public.index_rates (index_code, month, percent, source) VALUES ('inpc', '2020-01', 0.19, 'bcb-sgs')");
    await scheduler.query("UPDATE public.index_rates SET percent = 0.21 WHERE index_code = 'inpc' AND month = '2020-01'");
    expect((await admin.query("SELECT percent::text AS p FROM public.index_rates WHERE index_code = 'inpc' AND month = '2020-01'")).rows).toEqual([{ p: '0.210000' }]);
    expect((await errorOf(scheduler.query("DELETE FROM public.index_rates WHERE index_code = 'inpc'"))).code).toBe('42501');
    expect((await errorOf(inTransaction(app, () => app.query("INSERT INTO public.index_rates (index_code, month, percent, source) VALUES ('ipca', '2020-01', 0.1, 'bcb-sgs')"), 'tenant-d2'))).code).toBe('42501');
    expect((await errorOf(inTransaction(app, () => app.query("UPDATE public.index_rates SET percent = 9 WHERE index_code = 'inpc'"), 'tenant-d2'))).code).toBe('42501');
    expect((await errorOf(inTransaction(app, () => app.query('DELETE FROM public.index_rates'), 'tenant-d2'))).code).toBe('42501');
    await admin.query("DELETE FROM public.index_rates WHERE index_code = 'inpc' AND month = '2020-01'");
  });

  it('o app só lê com escopo de inquilino na transação; sem escopo, nada', async () => {
    await scheduler.query("INSERT INTO public.index_rates (index_code, month, percent, source) VALUES ('igpm', '2020-02', -0.52, 'bcb-sgs')");
    const withScope = await inTransaction(app, () => app.query<{ p: string }>("SELECT percent::text AS p FROM public.index_rates WHERE index_code = 'igpm' AND month = '2020-02'"), 'tenant-d2');
    expect(withScope.rows).toEqual([{ p: '-0.520000' }]);
    const without = await inTransaction(app, () => app.query("SELECT 1 FROM public.index_rates"));
    expect(without.rows).toEqual([]);
    await admin.query("DELETE FROM public.index_rates WHERE index_code = 'igpm' AND month = '2020-02'");
  });

  it('CHECK e políticas recusam índice, mês, fonte e percentual inválidos', async () => {
    const insert = (values: string) => scheduler.query(`INSERT INTO public.index_rates (index_code, month, percent, source) VALUES (${values})`);
    expect((await errorOf(insert("'selic', '2020-01', 0.1, 'bcb-sgs'"))).code).toBe('42501');
    expect((await errorOf(insert("'ipca', '2020-13', 0.1, 'bcb-sgs'"))).code).toBe('23514');
    expect((await errorOf(insert("'ipca', '2020-1', 0.1, 'bcb-sgs'"))).code).toBe('23514');
    expect((await errorOf(insert("'ipca', '2020-01', 0.1, 'manual'"))).code).toBe('42501');
    expect((await errorOf(insert("'ipca', '2020-01', -100, 'bcb-sgs'"))).code).toBe('23514');
    expect((await errorOf(insert("'ipca', '2020-01', 1000, 'bcb-sgs'"))).code).toBe('22003');
    expect(await total()).toBe(0);
  });

  it('ponta a ponta: simulador → serviço → cache gravado pelo agendador; 2ª conta sem chamar o simulador; app lê o mesmo', async () => {
    const provider = new BcbSgsAdapter({ baseUrl: simulator.url, network: 'loopback' });
    const now = () => new Date('2028-01-15T10:00:00.000Z');
    const schedulerService = new IndexRatesService({
      store: new SchedulerIndexRatesStore(database.getSchedulerClient()), provider, source: 'simulador', now,
    });
    const before = simulator.requests.length;
    expect(await schedulerService.accumulated12m('ipca', '2027-12')).toEqual({ percent: '6.167781', months: lastMonths('2027-12', 12) });
    expect(simulator.requests.length).toBe(before + 1);
    expect(await total()).toBe(12);
    expect((await admin.query("SELECT source, fetched_at = '2028-01-15T10:00:00Z'::timestamptz AS at_now FROM public.index_rates WHERE index_code = 'ipca' AND month = '2027-01'")).rows)
      .toEqual([{ source: 'simulador', at_now: true }]);

    expect(await schedulerService.accumulated12m('ipca', '2027-12')).toEqual({ percent: '6.167781', months: lastMonths('2027-12', 12) });
    expect(simulator.requests.length).toBe(before + 1);

    // A API (dz23_app) não grava: sem provedor, lê o cache do agendador e chega ao mesmo número.
    const appService = new IndexRatesService({ store: new TenantIndexRatesReader(database, 'tenant-d2'), provider: null, source: null, now });
    expect(await appService.accumulated12m('ipca', '2027-12')).toEqual({ percent: '6.167781', months: lastMonths('2027-12', 12) });
    // Sem cache para o IGP-M e sem provedor: falta tudo, nunca zero.
    expect(await appService.accumulated12m('igpm', '2027-12')).toEqual({ missing: lastMonths('2027-12', 12), providerError: 'INDEX_RATES_NOT_CONFIGURED' });
  });

  it('upsert do agendador: valor revisado pelo provedor atualiza a linha, sem duplicar', async () => {
    const store = new SchedulerIndexRatesStore(database.getSchedulerClient());
    await store.save('igpm', [{ month: '2026-05', percent: '0.4' }], 'simulador', '2026-06-01T00:00:00.000Z');
    await store.save('igpm', [{ month: '2026-05', percent: '0.41' }], 'simulador', '2026-06-02T00:00:00.000Z');
    expect(await store.find('igpm', ['2026-05', '2026-06'])).toEqual([{ month: '2026-05', percent: '0.41' }]);
    expect((await admin.query("SELECT count(*)::int AS n FROM public.index_rates WHERE index_code = 'igpm' AND month = '2026-05'")).rows).toEqual([{ n: 1 }]);
  });
});
