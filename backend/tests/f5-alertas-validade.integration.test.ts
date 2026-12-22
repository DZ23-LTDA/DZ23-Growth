import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { expiryAlertId } from '../api/src/inventory/lots/index.js';
import { validEnv } from './helpers/env.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-B3 — migração 20261213000520_f5_alertas_validade.sql no Postgres real:
 *   - a empresa B não lê nem grava alerta da A (dz23_app, RLS forçado);
 *   - só-inserção: o dz23_app não tem UPDATE/DELETE/TRUNCATE e o gatilho recusa até o dono;
 *   - UNIQUE (lote, faixa), FK composta (lote + produto), faixa 0–365 e saldo > 0 no banco;
 *   - o down/ recusa fora de transação e com alerta gravado; ciclo up → down → up numa transação desfeita no fim.
 * Nenhuma transação fica aberta: toda abertura termina em COMMIT ou ROLLBACK no `finally`.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261213000520_f5_alertas_validade.sql', scriptsDir));
const downSql = read(new URL('down/20261213000520_f5_alertas_validade.sql', scriptsDir));

type PgError = { code?: string; message?: string };

describeWithDatabase('F5-B3: alertas de validade de lote (migração 20261213000520, Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let productA = '';
  let otherProductA = '';
  let lotA = '';

  const errorOf = async (promise: Promise<unknown>): Promise<PgError> => {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  };
  const asApp = async <T>(scope: EstoqueScope, work: () => Promise<T>, commit = false): Promise<T> => {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  };
  const insertAlert = (scope: EstoqueScope, values: { lotId: string; productId: string; threshold: number; onHand?: string; id?: string }) => app.query(
    `INSERT INTO public.inventory_lot_expiry_alerts (id, tenant_id, company_id, lot_id, product_id, threshold_days, expires_on, on_hand, business_date, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, '2027-01-20', $7, '2027-01-11', 'sistema:alertas-validade')`,
    [values.id ?? expiryAlertId(scope, values.lotId, values.threshold), scope.tenantId, scope.companyId, values.lotId, values.productId, values.threshold, values.onHand ?? '1.500']);

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'b3-alertas', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    productA = await createCatalogProduct(admin, A, { name: 'Iogurte natural', tracksLots: true, tracksExpiry: true });
    otherProductA = await createCatalogProduct(admin, A, { name: 'Leite', tracksLots: true, tracksExpiry: true });
    await adminCompanyScope(admin, A);
    const location = (await admin.query<{ id: string }>(
      `INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, is_default_for_sales, created_by)
       VALUES ($1, $2, 'PRINCIPAL', 'Depósito principal', true, 'teste:fixture') RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows[0]!.id;
    const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2027-01-11' });
    const [posted] = await database.withTenantScope(A, (tx) => ledger.post(tx, A, 'teste', [{
      kind: 'entry', productId: productA, locationId: location, lotId: null, newLot: { code: 'L-MIG', expiresOn: '2027-01-20' }, qtyMilli: 1_500, valueCents: 900,
      origin: { kind: 'estoque_manual', id: 'b3-mig' }, effectKey: `teste-b3-mig:${randomUUID()}`, reason: 'Entrada SINTETICO',
    }]));
    lotA = posted!.lotId!;
    await asApp(A, () => insertAlert(A, { lotId: lotA, productId: productA, threshold: 30 }), true);
  });

  afterAll(async () => {
    await app.query('ROLLBACK').catch(() => undefined);
    await admin.query('ROLLBACK').catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        await admin.query('ALTER TABLE public.inventory_lot_expiry_alerts DISABLE TRIGGER trg_inventory_lot_expiry_alerts_append_only');
        await admin.query('DELETE FROM public.inventory_lot_expiry_alerts WHERE tenant_id = $1', [tenantId]);
        await admin.query('ALTER TABLE public.inventory_lot_expiry_alerts ENABLE TRIGGER trg_inventory_lot_expiry_alerts_append_only');
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
    }
    await app.end();
    await admin.end();
  });

  it('a empresa B não lê nem grava alerta da A (dz23_app, RLS forçado)', async () => {
    expect(await asApp(A, async () => (await app.query('SELECT 1 FROM public.inventory_lot_expiry_alerts WHERE lot_id = $1', [lotA])).rowCount)).toBe(1);
    expect(await asApp(B, async () => (await app.query('SELECT 1 FROM public.inventory_lot_expiry_alerts WHERE lot_id = $1', [lotA])).rowCount)).toBe(0);
    const forged = await errorOf(asApp(B, () => app.query(
      `INSERT INTO public.inventory_lot_expiry_alerts (id, tenant_id, company_id, lot_id, product_id, threshold_days, expires_on, on_hand, business_date, created_by)
       VALUES ($1, $2, $3, $4, $5, 7, '2027-01-20', 1, '2027-01-11', 'intruso')`, [randomUUID(), A.tenantId, A.companyId, lotA, productA])));
    expect(forged.code).toBe('42501');
    // Sem escopo de empresa: nada.
    await app.query('BEGIN');
    try {
      expect((await app.query('SELECT 1 FROM public.inventory_lot_expiry_alerts')).rowCount).toBe(0);
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('só-inserção: o dz23_app não muda nem apaga; o gatilho recusa até o dono (UPDATE, DELETE e TRUNCATE)', async () => {
    for (const statement of ['UPDATE public.inventory_lot_expiry_alerts SET threshold_days = 7 WHERE lot_id = $1', 'DELETE FROM public.inventory_lot_expiry_alerts WHERE lot_id = $1']) {
      expect((await errorOf(asApp(A, () => app.query(statement, [lotA])))).code, statement).toBe('42501');
    }
    expect((await errorOf(asApp(A, () => app.query('TRUNCATE public.inventory_lot_expiry_alerts')))).code).toBe('42501');
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      for (const statement of ['UPDATE public.inventory_lot_expiry_alerts SET threshold_days = 7 WHERE lot_id = $1', 'DELETE FROM public.inventory_lot_expiry_alerts WHERE lot_id = $1']) {
        await admin.query('SAVEPOINT tentativa');
        const refused = await errorOf(admin.query(statement, [lotA]));
        expect(refused, statement).toMatchObject({ code: '42501' });
        expect(refused.message).toContain('DZ23_INVENTORY_APPEND_ONLY');
        await admin.query('ROLLBACK TO SAVEPOINT tentativa');
      }
      expect((await errorOf(admin.query('TRUNCATE public.inventory_lot_expiry_alerts'))).message).toContain('DZ23_INVENTORY_APPEND_ONLY');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('UNIQUE (lote, faixa), FK composta (lote + produto do lote), faixa 0–365 e saldo > 0', async () => {
    const duplicate = await errorOf(asApp(A, () => insertAlert(A, { lotId: lotA, productId: productA, threshold: 30, id: randomUUID() })));
    expect(duplicate.code).toBe('23505');
    expect((await errorOf(asApp(A, () => insertAlert(A, { lotId: lotA, productId: otherProductA, threshold: 7 })))).code).toBe('23503');
    expect((await errorOf(asApp(A, () => insertAlert(A, { lotId: randomUUID(), productId: productA, threshold: 7 })))).code).toBe('23503');
    for (const threshold of [-1, 366]) expect((await errorOf(asApp(A, () => insertAlert(A, { lotId: lotA, productId: productA, threshold })))).code, String(threshold)).toBe('23514');
    expect((await errorOf(asApp(A, () => insertAlert(A, { lotId: lotA, productId: productA, threshold: 0, onHand: '0' })))).code).toBe('23514');
    // A faixa 7 do mesmo lote é outro alerta (aceito) — desfeito no fim do asApp.
    expect((await asApp(A, () => insertAlert(A, { lotId: lotA, productId: productA, threshold: 7 }))).rowCount).toBe(1);
  });

  it('o down recusa fora de transação explícita e com alerta gravado; ciclo up → down → up desfeito no fim', async () => {
    // Junção O3 (guarda do FIX-F5-O2): o psql sem BEGIN roda cada comando na sua transação — o marcador numa, o resto noutra.
    const outside = await runDownStatementByStatement(admin, downSql);
    expect(outside.message).toMatch(/DZ23_F5_ALERTAS_VALIDADE_DOWN_NOT_IN_TRANSACTION/u);
    expect((await admin.query("SELECT to_regclass('public.inventory_lot_expiry_alerts')::text AS t")).rows[0].t).toBe('inventory_lot_expiry_alerts');
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT recusa');
      const refused = await errorOf(admin.query(downSql));
      expect(refused.message).toMatch(/^DZ23_F5_ALERTAS_VALIDADE_DOWN_COM_ALERTAS:/u);
      await admin.query('ROLLBACK TO SAVEPOINT recusa');
      await admin.query('ALTER TABLE public.inventory_lot_expiry_alerts DISABLE TRIGGER trg_inventory_lot_expiry_alerts_append_only');
      await admin.query('DELETE FROM public.inventory_lot_expiry_alerts');
      await admin.query('ALTER TABLE public.inventory_lot_expiry_alerts ENABLE TRIGGER trg_inventory_lot_expiry_alerts_append_only');
      await admin.query(downSql);
      expect((await admin.query("SELECT to_regclass('public.inventory_lot_expiry_alerts') AS t")).rows[0].t).toBeNull();
      // O gatilho reaproveitado é da B1 e fica.
      expect((await admin.query("SELECT to_regprocedure('dz23_private.inventory_reject_mutation()') AS f")).rows[0].f).not.toBeNull();
      await admin.query(upSql);
      expect((await admin.query("SELECT relrowsecurity AS r, relforcerowsecurity AS f FROM pg_class WHERE oid = 'public.inventory_lot_expiry_alerts'::regclass")).rows[0])
        .toEqual({ r: true, f: true });
      expect((await admin.query("SELECT count(*)::int AS n FROM pg_policy WHERE polrelid = 'public.inventory_lot_expiry_alerts'::regclass")).rows[0].n).toBe(3);
      expect((await admin.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = 'public.inventory_lot_expiry_alerts'::regclass AND NOT tgisinternal")).rows[0].n).toBe(2);
    } finally {
      await admin.query('ROLLBACK');
    }
    // Desfeito: o alerta da A continua.
    expect(await asApp(A, async () => (await app.query('SELECT 1 FROM public.inventory_lot_expiry_alerts WHERE lot_id = $1', [lotA])).rowCount)).toBe(1);
  });
});
