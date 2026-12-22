import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { TerminalService, postgresTerminalBackend } from '../api/src/pos/terminals/index.js';
import { validEnv } from './helpers/env.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * FIX-O10A (M-01 da revisão independente da F5-J3) no Postgres real (migração 20261213001400_f5_terminal_deposito_da_unidade.sql):
 *   - o terminal da unidade A não aceita depósito padrão da unidade B (INSERT e UPDATE, como dz23_app com RLS); terminal sem
 *     unidade só com depósito sem unidade; depósito desativado recusado ao escolher; inexistente/outra empresa seguem na FK;
 *   - o depósito não troca de unidade enquanto for o padrão de terminal de outra unidade;
 *   - o serviço real (TerminalService no banco) devolve 422 POS_TERMINAL_LOCATION_INVALID em português, nada gravado;
 *   - por isso a venda do PDV (que baixa o estoque de terminal.default_location_id) da unidade A nunca baixa saldo da B:
 *     não existe terminal da A apontando para depósito da B;
 *   - a migração PARA, sem mudar nada, quando já existe terminal com depósito de outra unidade (numa transação desfeita);
 *   - down/ fora de transação recusa; down → up numa transação volta ao mesmo estado.
 * Dados SINTETICOS; tudo do inquilino do teste é apagado no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const MIGRATION = '20261213001400_f5_terminal_deposito_da_unidade.sql';

const tenantId = randomUUID();
const companyId = randomUUID();
const otherCompanyId = randomUUID();
const suffix = randomUUID().replaceAll('-', '').slice(0, 6).toUpperCase();
const unitA = randomUUID();
const unitB = randomUUID();
const loc = { a: randomUUID(), aOff: randomUUID(), b: randomUUID(), none: randomUUID(), other: randomUUID(), free: randomUUID() };

type PgError = { code?: string; message?: string; constraint?: string; hint?: string };

describeWithDatabase('FIX-O10A (M-01): depósito padrão do terminal só da mesma unidade (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    await cleanup();
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO O10A', 'active')", [tenantId, `tenant-o10a-${tenantId}`]);
    for (const company of [companyId, otherCompanyId]) {
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO O10A', 'active')",
        [company, tenantId, `empresa-o10a-${company}`]);
    }
    await asApp(async () => {
      for (const [id, code] of [[unitA, `UA${suffix}`], [unitB, `UB${suffix}`]] as const) {
        await app.query(
          "INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'ACTIVE', 'teste:o10a', now(), now())",
          [id, tenantId, companyId, code, `Unidade ${code}`],
        );
      }
    }, { commit: true });
    const location = (id: string, company: string, unit: string | null, code: string, active = true) => admin.query(
      "INSERT INTO public.inventory_locations (id, tenant_id, company_id, business_unit_id, code, name, active, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, 'teste:o10a')",
      [id, tenantId, company, unit, code, `Depósito ${code} SINTETICO`, active],
    );
    await location(loc.a, companyId, unitA, `DA${suffix}`);
    await location(loc.aOff, companyId, unitA, `DAOFF${suffix}`, false);
    await location(loc.b, companyId, unitB, `DB${suffix}`);
    await location(loc.none, companyId, null, `DN${suffix}`);
    await location(loc.free, companyId, unitA, `DF${suffix}`);
    await location(loc.other, otherCompanyId, null, `DO${suffix}`);
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.business_units NO FORCE ROW LEVEL SECURITY');
      await admin.query('DELETE FROM public.pos_terminals WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.inventory_locations WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.business_units WHERE tenant_id = $1', [tenantId]);
      await admin.query('ALTER TABLE public.business_units FORCE ROW LEVEL SECURITY');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
  }

  async function asApp<T>(work: () => Promise<T>, options: { commit?: boolean } = {}): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query(
        "SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', $3, true)",
        [tenantId, companyId, [unitA, unitB].join(',')],
      );
      const result = await work();
      await app.query(options.commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  /** O erro de um comando dentro da transação aberta, sem perdê-la (SAVEPOINT). */
  async function refused(client: Client, work: () => Promise<unknown>): Promise<PgError> {
    await client.query('SAVEPOINT recusa_o10a');
    const error = await errorOf(work());
    await client.query('ROLLBACK TO SAVEPOINT recusa_o10a');
    return error;
  }

  const insertTerminal = (client: Client, values: { unit: string | null; location: string | null; code: string; company?: string }) => client.query(
    `INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, default_location_id, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'teste:o10a', 'teste:o10a') RETURNING id::text AS id`,
    [randomUUID(), tenantId, values.company ?? companyId, values.unit, `Terminal ${values.code}`, values.code, values.location],
  ).then((result) => result.rows[0].id as string);

  const OTHER_UNIT = { code: '23514', hint: 'DZ23_POS_TERMINAL_LOCATION_OTHER_UNIT' };

  it('terminal da unidade A recusa depósito da unidade B (INSERT e UPDATE, como dz23_app); sem unidade só com depósito sem unidade; desativado recusado; FK segue para inexistente e outra empresa', async () => {
    await asApp(async () => {
      expect(await refused(app, () => insertTerminal(app, { unit: unitA, location: loc.b, code: `XB-${suffix}` }))).toMatchObject(OTHER_UNIT);
      expect(await refused(app, () => insertTerminal(app, { unit: unitA, location: loc.none, code: `XN-${suffix}` }))).toMatchObject(OTHER_UNIT);
      expect(await refused(app, () => insertTerminal(app, { unit: null, location: loc.a, code: `XS-${suffix}` }))).toMatchObject(OTHER_UNIT);
      expect(await refused(app, () => insertTerminal(app, { unit: unitA, location: loc.aOff, code: `XO-${suffix}` })))
        .toMatchObject({ code: '23514', hint: 'DZ23_POS_TERMINAL_LOCATION_INACTIVE' });
      for (const target of [loc.other, randomUUID()]) {
        expect(await refused(app, () => insertTerminal(app, { unit: unitA, location: target, code: `XF-${suffix}` })))
          .toMatchObject({ code: '23503', constraint: 'pos_terminals_default_location_fkey' });
      }
      const ok = await insertTerminal(app, { unit: unitA, location: loc.a, code: `OKA-${suffix}` });
      await insertTerminal(app, { unit: null, location: loc.none, code: `OKN-${suffix}` });
      await insertTerminal(app, { unit: unitB, location: null, code: `OKB-${suffix}` });
      expect(await refused(app, () => app.query('UPDATE public.pos_terminals SET default_location_id = $2 WHERE id = $1', [ok, loc.b]))).toMatchObject(OTHER_UNIT);
      expect(await refused(app, () => app.query('UPDATE public.pos_terminals SET default_location_id = $2 WHERE id = $1', [ok, loc.aOff])))
        .toMatchObject({ hint: 'DZ23_POS_TERMINAL_LOCATION_INACTIVE' });
      // Mudar só o nome não reconfere o depósito; trocar para outro depósito da MESMA unidade passa.
      await app.query("UPDATE public.pos_terminals SET name = 'Caixa A renomeado' WHERE id = $1", [ok]);
      await app.query('UPDATE public.pos_terminals SET default_location_id = $2 WHERE id = $1', [ok, loc.free]);
      const stored = (await app.query('SELECT default_location_id::text AS location FROM public.pos_terminals WHERE id = $1', [ok])).rows[0];
      expect(stored.location).toBe(loc.free);
    });
  });

  it('o banco recusa até para o dono das tabelas (dz23_migrator): a regra não depende do RLS', async () => {
    await admin.query('BEGIN');
    try {
      expect(await refused(admin, () => insertTerminal(admin, { unit: unitA, location: loc.b, code: `MB-${suffix}` }))).toMatchObject(OTHER_UNIT);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('o depósito não troca de unidade enquanto for o padrão de terminal de outra unidade; sem terminal (ou mesma unidade), troca', async () => {
    await admin.query('BEGIN');
    try {
      await insertTerminal(admin, { unit: unitA, location: loc.free, code: `LK-${suffix}` });
      expect(await refused(admin, () => admin.query('UPDATE public.inventory_locations SET business_unit_id = $2 WHERE id = $1', [loc.free, unitB])))
        .toMatchObject({ code: '23514', hint: 'DZ23_INVENTORY_LOCATION_TERMINAL_UNIT_LOCKED' });
      expect(await refused(admin, () => admin.query('UPDATE public.inventory_locations SET business_unit_id = NULL WHERE id = $1', [loc.free])))
        .toMatchObject({ hint: 'DZ23_INVENTORY_LOCATION_TERMINAL_UNIT_LOCKED' });
      await admin.query("UPDATE public.inventory_locations SET name = 'Depósito renomeado SINTETICO' WHERE id = $1", [loc.free]);
      await admin.query('UPDATE public.inventory_locations SET business_unit_id = $2 WHERE id = $1', [loc.b, unitA]);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('serviço real (TerminalService no banco): 422 POS_TERMINAL_LOCATION_INVALID em português para depósito de outra unidade; nada gravado; da mesma unidade grava', async () => {
    const service = new TerminalService(postgresTerminalBackend(database));
    const ctx = { scope: { tenantId, companyId, businessUnitIds: [unitA, unitB] }, actorId: 'gerente-sintetico', audit: async () => undefined };
    const code = `SVB-${suffix}`;
    await expect(service.create(ctx, { name: 'Caixa Loja A', code, businessUnitId: unitA, defaultLocationId: loc.b }, `chave-o10a-${randomUUID()}`))
      .rejects.toMatchObject({ code: 'POS_TERMINAL_LOCATION_INVALID', statusCode: 422, message: expect.stringMatching(/mesma unidade do terminal/u) });
    expect((await admin.query('SELECT count(*)::int AS n FROM public.pos_terminals WHERE tenant_id = $1 AND code = $2', [tenantId, code])).rows[0].n).toBe(0);
    const created = await service.create(ctx, { name: 'Caixa Loja A', code: `SVA-${suffix}`, businessUnitId: unitA, defaultLocationId: loc.a }, `chave-o10a-${randomUUID()}`);
    expect(created.terminal.defaultLocationId).toBe(loc.a);
    await expect(service.update(ctx, created.terminal.id, { defaultLocationId: loc.b })).rejects.toMatchObject({ code: 'POS_TERMINAL_LOCATION_INVALID' });
    expect((await service.get(ctx.scope, created.terminal.id)).defaultLocationId).toBe(loc.a);
  });

  it('venda do PDV da unidade A nunca baixa saldo da unidade B: nenhum terminal aponta para depósito de outra unidade', async () => {
    const divergent = await admin.query(
      `SELECT terminal.code FROM public.pos_terminals AS terminal
         JOIN public.inventory_locations AS location
           ON location.tenant_id = terminal.tenant_id AND location.company_id = terminal.company_id AND location.id = terminal.default_location_id
        WHERE location.business_unit_id IS DISTINCT FROM terminal.business_unit_id`,
    );
    expect(divergent.rows).toEqual([]);
  });

  it('a migração PARA (sem mudar nada) quando já existe terminal com depósito de outra unidade; corrigido o terminal, sobe', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query(read(new URL(`down/${MIGRATION}`, scriptsDir)));
      const bad = await insertTerminal(admin, { unit: unitA, location: loc.b, code: `PRE-${suffix}` });
      await admin.query('SAVEPOINT antes_do_up');
      const error = await errorOf(admin.query(read(new URL(MIGRATION, scriptsDir))));
      expect(error.message).toMatch(/^DZ23_F5_TERMINAL_DEPOSITO_OUTRA_UNIDADE:1$/u);
      await admin.query('ROLLBACK TO SAVEPOINT antes_do_up');
      const triggers = await admin.query("SELECT count(*)::int AS n FROM pg_catalog.pg_trigger WHERE tgname IN ('trg_pos_terminals_location_unit', 'trg_inventory_locations_terminal_unit')");
      expect(triggers.rows[0].n).toBe(0);
      await admin.query('UPDATE public.pos_terminals SET default_location_id = $2 WHERE id = $1', [bad, loc.a]);
      await admin.query(read(new URL(MIGRATION, scriptsDir)));
      expect(await refused(admin, () => admin.query('UPDATE public.pos_terminals SET default_location_id = $2 WHERE id = $1', [bad, loc.b]))).toMatchObject(OTHER_UNIT);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('down/ fora de transação explícita recusa sem mudar nada; down → up numa transação volta ao mesmo estado', async () => {
    const downSql = read(new URL(`down/${MIGRATION}`, scriptsDir));
    const outside = await runDownStatementByStatement(admin, downSql);
    expect(outside.message).toBe('DZ23_F5_TERMINAL_DEPOSITO_DOWN_NOT_IN_TRANSACTION');
    const snapshot = async () => (await admin.query(
      // Nome da tabela montado à mão: o down/ deixa o search_path vazio na transação (regclass::text sairia com o esquema).
      `SELECT trigger_row.tgname::text AS name, namespace.nspname::text || '.' || class.relname::text AS on_table, trigger_row.tgenabled::text AS enabled,
              pg_catalog.pg_get_triggerdef(trigger_row.oid) AS definition
         FROM pg_catalog.pg_trigger AS trigger_row
         JOIN pg_catalog.pg_class AS class ON class.oid = trigger_row.tgrelid
         JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = class.relnamespace
        WHERE trigger_row.tgname IN ('trg_pos_terminals_location_unit', 'trg_inventory_locations_terminal_unit')
        ORDER BY 1`,
    )).rows;
    const before = await snapshot();
    expect(before).toHaveLength(2);
    await admin.query('BEGIN');
    try {
      await admin.query(downSql);
      expect(await snapshot()).toEqual([]);
      const functions = await admin.query("SELECT count(*)::int AS n FROM pg_catalog.pg_proc WHERE proname IN ('f5_pos_terminal_location_unit_guard', 'f5_inventory_location_terminal_unit_guard')");
      expect(functions.rows[0].n).toBe(0);
      await admin.query(read(new URL(MIGRATION, scriptsDir)));
      expect(await snapshot()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
