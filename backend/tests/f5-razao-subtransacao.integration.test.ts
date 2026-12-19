import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies,
} from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-B2 — migração 20261213000370_f5_razao_subtransacao.sql no Postgres real (risco registrado pela F5-B1):
 *   - movimento gravado dentro de SAVEPOINT LIBERADO é aceito no commit pelos dois gatilhos adiados (empresa e depósito × lote);
 *   - dentro de SAVEPOINT DESFEITO não deixa rastro (nem movimento, nem saldo) e o commit passa;
 *   - o caminho novo na transação principal; F5-L1: o legado (sem depósito) do app é recusado (INVENTORY_LOCATION_REQUIRED) e só o
 *     migrador grava a forma legada, que o gatilho da F2 continua conferindo pela transação de topo (com e sem savepoint);
 *   - saldo sem movimento continua recusado (com e sem savepoint);
 *   - a coluna ledger_xact_id é carimbada pelo banco (valor enviado pelo app é sobrescrito) e é a da transação de TOPO;
 *   - ciclo up → down → up da 000370 numa transação desfeita.
 * O caminho pelo serviço do razão (Drizzle `tx.transaction` aninhado) está em f5-razao-concorrencia.integration.test.ts.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261213000370_f5_razao_subtransacao.sql';
const FINGERPRINT = 'a'.repeat(64);

describeWithDatabase('F5-B2: razão de estoque × ponto de salvamento (Postgres real, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let tenantId = '';
  let scope: EstoqueScope;
  let locationId = '';
  let productId = '';

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    const created = await createTenantWithCompanies(admin, 'b2-savepoint', 1);
    tenantId = created.tenantId;
    scope = created.scopes[0]!;
    productId = await createCatalogProduct(admin, scope, { name: 'Parafuso' });
    await adminCompanyScope(admin, scope);
    locationId = (await admin.query<{ id: string }>(
      `INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, is_default_for_sales, created_by)
       VALUES ($1, $2, 'PRINCIPAL', 'Depósito principal', true, 'teste:fixture') RETURNING id::text AS id`, [scope.tenantId, scope.companyId])).rows[0]!.id;
  });

  afterAll(async () => {
    await app.query('ROLLBACK').catch(() => undefined);
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [scope.companyId]);
    await app.end();
    await admin.end();
  });

  async function begin(): Promise<void> {
    await app.query('BEGIN');
    await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
  }

  async function position(): Promise<{ stock: string; value: string } | null> {
    await adminCompanyScope(admin, scope);
    const { rows } = await admin.query<{ stock: string; value: string }>(
      'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [scope.tenantId, scope.companyId, productId]);
    return rows[0] ?? null;
  }

  async function onHand(): Promise<string | null> {
    await adminCompanyScope(admin, scope);
    const { rows } = await admin.query<{ on_hand: string }>(
      'SELECT on_hand::text AS on_hand FROM public.inventory_location_balances WHERE tenant_id = $1 AND company_id = $2 AND location_id = $3 AND product_id = $4 AND lot_id IS NULL',
      [scope.tenantId, scope.companyId, locationId, productId]);
    return rows[0]?.on_hand ?? null;
  }

  async function movementsWithKey(effectKey: string): Promise<number> {
    await adminCompanyScope(admin, scope);
    const { rows } = await admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND effect_key = $3', [scope.tenantId, scope.companyId, effectKey]);
    return Number(rows[0]!.n);
  }

  /** Entrada do caminho novo de `qty` com valor `value` sobre a posição atual (empresa e depósito), como o razão grava. */
  async function newPathEntry(effectKey: string, qty: number, value: number, options: { ledgerXactId?: string } = {}): Promise<void> {
    const current = await app.query<{ stock: string; value: string }>(
      'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3 FOR UPDATE',
      [scope.tenantId, scope.companyId, productId]);
    const previous = current.rows[0] ? { stock: Number(current.rows[0].stock), value: Number(current.rows[0].value) } : null;
    const before = previous ?? { stock: 0, value: 0 };
    if (!previous) {
      await app.query(`INSERT INTO public.inventory_item_stock (tenant_id, company_id, product_id, item_id, stock, created_by, updated_by)
                       VALUES ($1, $2, $3, $3, 0, 'teste', 'teste')`, [scope.tenantId, scope.companyId, productId]);
    }
    // A coluna ledger_xact_id só vai no INSERT quando o teste quer provar que o valor enviado é ignorado.
    const forged = options.ledgerXactId === undefined ? '' : ', ledger_xact_id';
    await app.query(
      `INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock,
         location_id, value_cents, previous_value_cents, resulting_value_cents, origin_kind, origin_id, effect_key, fingerprint, reason, created_by${forged})
       VALUES ($1, $2, $3, $4, 'entry', $5, $6, $7, $8, $9, $10, $11, 'teste', 'savepoint', $12, $13, 'Entrada SINTETICO', 'teste'${forged ? ', $14' : ''})`,
      [randomUUID(), scope.tenantId, scope.companyId, productId, qty, before.stock, before.stock + qty, locationId, value, before.value, before.value + value,
        effectKey, FINGERPRINT, ...(forged ? [options.ledgerXactId] : [])]);
    await app.query('UPDATE public.inventory_item_stock SET stock = $4, stock_value_cents = $5 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [scope.tenantId, scope.companyId, productId, before.stock + qty, before.value + value]);
    await app.query(
      `INSERT INTO public.inventory_location_balances (tenant_id, company_id, location_id, product_id, lot_id, on_hand, created_by, updated_by)
       VALUES ($1, $2, $3, $4, NULL, $5, 'teste', 'teste')
       ON CONFLICT ON CONSTRAINT inventory_location_balances_key DO UPDATE SET on_hand = public.inventory_location_balances.on_hand + EXCLUDED.on_hand`,
      [scope.tenantId, scope.companyId, locationId, productId, qty]);
  }

  async function failureOf(work: () => Promise<unknown>): Promise<{ code?: string; message: string } | null> {
    try {
      await work();
      return null;
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      return { code: (error as { code?: string }).code, message: (error as Error).message };
    }
  }

  it('movimento dentro de SAVEPOINT liberado é aceito no commit (empresa e depósito × lote)', async () => {
    const key = `savepoint-liberado-${randomUUID()}`;
    const failure = await failureOf(async () => {
      await begin();
      await app.query('SAVEPOINT razao');
      await newPathEntry(key, 5, 500);
      await app.query('RELEASE SAVEPOINT razao');
      await app.query('COMMIT');
    });
    expect(failure).toBeNull();
    expect(await position()).toEqual({ stock: '5.000', value: '500' });
    expect(await onHand()).toBe('5.000');
    expect(await movementsWithKey(key)).toBe(1);
  });

  it('dentro de SAVEPOINT desfeito não deixa rastro nem saldo, e o resto da transação vale', async () => {
    const undone = `savepoint-desfeito-${randomUUID()}`;
    const kept = `depois-do-desfeito-${randomUUID()}`;
    const failure = await failureOf(async () => {
      await begin();
      await app.query('SAVEPOINT razao');
      await newPathEntry(undone, 7, 700);
      await app.query('ROLLBACK TO SAVEPOINT razao');
      await newPathEntry(kept, 1, 100);
      await app.query('COMMIT');
    });
    expect(failure).toBeNull();
    expect(await movementsWithKey(undone)).toBe(0);
    expect(await movementsWithKey(kept)).toBe(1);
    expect(await position()).toEqual({ stock: '6.000', value: '600' });
    expect(await onHand()).toBe('6.000');
  });

  /*
   * F5-L1 (antigo → novo): "o caminho antigo continua" — o corte chegou. O app não grava mais movimento legado (sem depósito):
   * INVENTORY_LOCATION_REQUIRED (23514), com e sem savepoint, e o saldo não muda. A forma legada só entra pelo migrador
   * (manutenção); para ela, o gatilho da F2 continua conferindo pela transação de TOPO, com e sem savepoint (a garantia
   * original deste caso). O migrador confirma (COMMIT), como o app fazia antes: os casos seguintes partem do mesmo saldo (6).
   */
  it('F5-L1: caminho novo na transação principal; legado do app recusado (com e sem savepoint); legado pelo migrador conferido pela transação de topo', async () => {
    const key = `principal-${randomUUID()}`;
    expect(await failureOf(async () => {
      await begin();
      await newPathEntry(key, 2, 200);
      await app.query('COMMIT');
    })).toBeNull();
    expect(await position()).toEqual({ stock: '8.000', value: '800' });
    // Legado (sem depósito, só quantidade): saída de 1 sobre o saldo atual, no cliente dado, numa transação já aberta.
    const legacyOutput = async (client: Client, savepoint: boolean, legacyKey: string) => {
      if (savepoint) await client.query('SAVEPOINT legado');
      const current = await client.query<{ stock: string }>('SELECT stock::text AS stock FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3 FOR UPDATE',
        [scope.tenantId, scope.companyId, productId]);
      const before = Number(current.rows[0]!.stock);
      await client.query(
        `INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, effect_key, reason, created_by)
         VALUES ($1, $2, $3, $4, 'output', -1, $5, $6, $7, 'Saída legada SINTETICO', 'teste')`,
        [randomUUID(), scope.tenantId, scope.companyId, productId, before, before - 1, legacyKey]);
      await client.query('UPDATE public.inventory_item_stock SET stock = $4 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3', [scope.tenantId, scope.companyId, productId, before - 1]);
      if (savepoint) await client.query('RELEASE SAVEPOINT legado');
      await client.query('COMMIT');
    };
    for (const savepoint of [false, true]) {
      const legacyKey = `legado-app-${savepoint ? 'sp' : 'principal'}-${randomUUID()}`;
      const refused = await failureOf(async () => {
        await begin();
        await legacyOutput(app, savepoint, legacyKey);
      });
      expect(refused).toMatchObject({ code: '23514', message: 'INVENTORY_LOCATION_REQUIRED' });
      expect(await movementsWithKey(legacyKey)).toBe(0);
    }
    expect(await position()).toEqual({ stock: '8.000', value: '800' });
    for (const savepoint of [false, true]) {
      const legacyKey = `legado-migrador-${savepoint ? 'sp' : 'principal'}-${randomUUID()}`;
      let failure: { code?: string; message: string } | null = null;
      try {
        await admin.query('BEGIN');
        await adminCompanyScope(admin, scope, true);
        await legacyOutput(admin, savepoint, legacyKey);
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        failure = { code: (error as { code?: string }).code, message: (error as Error).message };
      }
      expect(failure).toBeNull();
      expect(await movementsWithKey(legacyKey)).toBe(1);
    }
    expect((await position())?.stock).toBe('6.000');
  });

  it('saldo sem movimento continua recusado no commit, com e sem savepoint', async () => {
    for (const savepoint of [false, true]) {
      const failure = await failureOf(async () => {
        await begin();
        if (savepoint) await app.query('SAVEPOINT sem_movimento');
        await app.query('UPDATE public.inventory_item_stock SET stock = stock + 1 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3', [scope.tenantId, scope.companyId, productId]);
        if (savepoint) await app.query('RELEASE SAVEPOINT sem_movimento');
        await app.query('COMMIT');
      });
      expect(failure?.code).toBe('23514');
      expect(failure?.message).toMatch(/PRODUCT_STOCK_LEDGER_REQUIRED/u);
    }
    const balance = await failureOf(async () => {
      await begin();
      await app.query('SAVEPOINT so_deposito');
      await app.query('UPDATE public.inventory_location_balances SET on_hand = on_hand + 1 WHERE tenant_id = $1 AND company_id = $2 AND location_id = $3 AND product_id = $4',
        [scope.tenantId, scope.companyId, locationId, productId]);
      await app.query('RELEASE SAVEPOINT so_deposito');
      await app.query('COMMIT');
    });
    expect(balance?.message).toMatch(/INVENTORY_LOCATION_BALANCE_LEDGER_REQUIRED/u);
    expect((await position())?.stock).toBe('6.000');
  });

  it('o saldo do depósito × lote precisa de movimento com a MESMA variação: +5 no razão com +7 no saldo é recusado', async () => {
    const key = `delta-${randomUUID()}`;
    const before = await position();
    const failure = await failureOf(async () => {
      await begin();
      await newPathEntry(key, 5, 500);
      // O razão e a empresa dizem +5; alguém mexe +2 a mais no em mãos do depósito na mesma transação.
      await app.query('UPDATE public.inventory_location_balances SET on_hand = on_hand + 2 WHERE tenant_id = $1 AND company_id = $2 AND location_id = $3 AND product_id = $4',
        [scope.tenantId, scope.companyId, locationId, productId]);
      await app.query('COMMIT');
    });
    expect(failure?.code).toBe('23514');
    expect(failure?.message).toMatch(/INVENTORY_LOCATION_BALANCE_LEDGER_REQUIRED/u);
    expect(await movementsWithKey(key)).toBe(0);
    expect(await position()).toEqual(before);
  });

  it('ledger_xact_id é carimbado pelo banco com a transação de TOPO (o valor enviado pelo app é ignorado)', async () => {
    const key = `carimbo-${randomUUID()}`;
    let top = '';
    expect(await failureOf(async () => {
      await begin();
      top = (await app.query<{ id: string }>('SELECT pg_current_xact_id()::text AS id')).rows[0]!.id;
      await app.query('SAVEPOINT carimbo');
      await newPathEntry(key, 1, 100, { ledgerXactId: '1' });
      await app.query('RELEASE SAVEPOINT carimbo');
      await app.query('COMMIT');
    })).toBeNull();
    await adminCompanyScope(admin, scope);
    const { rows } = await admin.query<{ ledger: string; xmin: string }>(
      'SELECT ledger_xact_id::text AS ledger, xmin::text AS xmin FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND effect_key = $3',
      [scope.tenantId, scope.companyId, key]);
    expect(rows[0]!.ledger).toBe(top);
    // O xmin da linha é o da subtransação (por isso a conferência antiga recusava).
    expect(rows[0]!.xmin).not.toBe(String(BigInt(top) % 4294967296n));
  });

  describe('ciclo up → down → up da 000370 (transação desfeita)', () => {
    it('down tira a coluna, o gatilho e volta o xmin; up de novo devolve tudo', async () => {
      const read = (path: string) => readFileSync(new URL(path, scriptsDir), 'utf8');
      const state = async () => (await admin.query<{ column: boolean; trigger: boolean; uses_column: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.inventory_stock_movements'::regclass AND attname = 'ledger_xact_id' AND NOT attisdropped) AS column,
                EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.inventory_stock_movements'::regclass AND tgname = 'trg_inventory_stock_movements_ledger_xact') AS trigger,
                strpos((SELECT prosrc FROM pg_proc WHERE oid = 'dz23_private.enforce_inventory_item_stock_ledger()'::regprocedure), 'ledger_xact_id') > 0
                  AND strpos((SELECT prosrc FROM pg_proc WHERE oid = 'dz23_private.enforce_inventory_location_balance_ledger()'::regprocedure), 'ledger_xact_id') > 0 AS uses_column`)).rows[0];
      await admin.query('BEGIN');
      try {
        expect(await state()).toEqual({ column: true, trigger: true, uses_column: true });
        await admin.query(read(`down/${NAME}`));
        expect(await state()).toEqual({ column: false, trigger: false, uses_column: false });
        await admin.query(read(NAME));
        expect(await state()).toEqual({ column: true, trigger: true, uses_column: true });
      } finally {
        await admin.query('ROLLBACK');
      }
    });
  });
});
