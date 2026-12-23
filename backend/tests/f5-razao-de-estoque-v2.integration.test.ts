import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryLocationError, InventoryLocationService, postgresInventoryLocationBackend } from '../api/src/inventory/locations/index.js';
import { allocateProportionally } from '../shared/src/money.js';
import { undoLaterF5Migrations } from './helpers/f5-downs-posteriores.js';
import { validEnv } from './helpers/env.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { InventoryActorContext, InventoryScope } from '../api/src/inventory/locations/index.js';

/*
 * F5-B1 no Postgres real (migração 20261213000200_f5_razao_de_estoque_v2.sql), banco descartável dz23_f5_b1.
 *
 * 1. Abertura do legado sobre DADO EXISTENTE (numa transação desfeita no fim): o banco volta ao estado da F4 + A1 pelo
 *    down/, recebe saldos e movimentos do caminho antigo (inclusive "Σ unidades > empresa", que o PDV produz, e a mesma
 *    effect_key em vários produtos, como a venda do PDV grava) e o up roda de novo — ciclo up → down → up.
 * 2. O banco recusa o que a ADR-0007 proíbe: effect_key repetida no caminho novo, estorno duplo, estorno + devolução no
 *    mesmo movimento, saldo de depósito sem movimento, valor da empresa divergente do movimento, reservado + bloqueado
 *    acima do em mãos, segundo depósito padrão, desativar depósito com saldo, unidade do depósito trocada depois do
 *    1º movimento, lote de produto sem controle de lote, bloqueio liberado duas vezes.
 * 3. RLS: a empresa B não lê nem grava depósito, saldo, lote, reserva, bloqueio nem configuração da A (dz23_app).
 * 4. Só-inserção (P-10): como dz23_app, UPDATE e DELETE no razão falham por privilégio (42501); concedendo de volta
 *    (controle), o gatilho recusa — e recusa até o dono (dz23_migrator), inclusive TRUNCATE.
 * 5. O serviço de depósitos com o repositório do Postgres (dz23_app, RLS).
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const MIGRATION_ACTOR = 'system:migracao-f5-b1';
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
// FIX-F5-O1: arquivo sumido FALHA (antes virava '' e o teste rodava sem a migração).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261213000200_f5_razao_de_estoque_v2.sql', scriptsDir));
const downSql = read(new URL('down/20261213000200_f5_razao_de_estoque_v2.sql', scriptsDir));

type PgError = { code?: string; message?: string; hint?: string; constraint?: string };
type Scope = { tenantId: string; companyId: string };

const tenants = { a: randomUUID(), b: randomUUID() };
const A: Scope = { tenantId: tenants.a, companyId: randomUUID() };
const B: Scope = { tenantId: tenants.b, companyId: randomUUID() };
const unit1 = randomUUID();
/** Itens do catálogo usados nas provas de comportamento (fora do ciclo). */
const items = { lotted: randomUUID(), plain: randomUUID(), other: randomUUID(), ofB: randomUUID() };

async function errorOf(promise: Promise<unknown>): Promise<PgError> {
  try {
    await promise;
  } catch (error) {
    return error as PgError;
  }
  return { code: 'NO_ERROR' };
}

describeWithDatabase('F5-B1: razão de estoque v2 no Postgres real', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  const locations: Record<'mainA' | 'unitA' | 'backA' | 'mainB', string> = { mainA: '', unitA: '', backA: '', mainB: '' };

  /** Transação do app com o escopo de sessão dado. */
  async function asApp<T>(scope: Scope, work: () => Promise<T>, commit = false): Promise<T> {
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
  }

  /** O migrador na empresa (razão, saldo da unidade e unidades têm RLS por empresa para todo papel). */
  const adminScope = (scope: Scope) => admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);

  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('ALTER TABLE public.inventory_blocks DISABLE TRIGGER trg_inventory_blocks_append_only');
      for (const scope of [A, B]) {
        await adminScope(scope);
        for (const table of ['inventory_blocks', 'inventory_reservations', 'inventory_location_balances', 'inventory_stock_movements', 'inventory_lots',
          'inventory_stock_balances', 'inventory_settings', 'inventory_locations', 'inventory_item_stock', 'catalog_item_variants', 'catalog_items', 'business_units',
          'legacy_migration_reports']) {
          await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [scope.tenantId, scope.companyId]);
        }
      }
      await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('ALTER TABLE public.inventory_blocks ENABLE TRIGGER trg_inventory_blocks_append_only');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    for (const tenantId of Object.values(tenants)) {
      await admin.query('DELETE FROM public.companies WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]);
    }
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F5-B1', 'active')", [tenantId, `f5b1-${key}-${tenantId}`]);
    }
    for (const [key, scope] of Object.entries({ a: A, b: B })) {
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F5-B1', 'active')", [scope.companyId, scope.tenantId, `f5b1-${key}-${scope.companyId}`]);
    }
    await admin.query('BEGIN');
    await adminScope(A);
    await admin.query(`INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at)
      VALUES ($1, $2, $3, 'LOJA1', 'Loja 1 SINTETICO', 'ACTIVE', 'teste', now(), now())`, [unit1, A.tenantId, A.companyId]);
    await admin.query('COMMIT');
    for (const [id, scope, name, tracksLots] of [
      [items.lotted, A, 'Iogurte SINTETICO', true], [items.plain, A, 'Caneta SINTETICO', false], [items.other, A, 'Lápis SINTETICO', false],
      [items.ofB, B, 'Caderno SINTETICO', false],
    ] as const) {
      await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, cost_price, owner_id, tracks_lots)
        VALUES ($1, $2, $3, 'produto', $4, $5, 10.00, 1.00, 'teste', $6)`, [id, scope.tenantId, scope.companyId, name, `SKU-${id}`, tracksLots]);
      await admin.query(`INSERT INTO public.inventory_item_stock (tenant_id, company_id, product_id, item_id, stock, created_by, updated_by)
        VALUES ($1, $2, $3, $3, 0, 'teste', 'teste')`, [scope.tenantId, scope.companyId, id]);
    }
    // Depósitos da empresa nova (criada depois da migração): pelo app, no escopo da empresa.
    const insertLocation = async (scope: Scope, unit: string | null, code: string, isDefault: boolean) => (await app.query<{ id: string }>(
      `INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, is_default_for_sales, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'estoquista', 'estoquista') RETURNING id::text`, [scope.tenantId, scope.companyId, unit, code, `Depósito ${code}`, isDefault],
    )).rows[0]!.id;
    await asApp(A, async () => {
      locations.mainA = await insertLocation(A, null, 'PRINCIPAL', true);
      locations.unitA = await insertLocation(A, unit1, 'UN-LOJA1', true);
      locations.backA = await insertLocation(A, unit1, 'FUNDOS', false);
    }, true);
    await asApp(B, async () => { locations.mainB = await insertLocation(B, null, 'PRINCIPAL', true); }, true);
  }, 120_000);

  afterAll(async () => {
    let failure: unknown;
    try {
      await cleanup();
    } catch (error) {
      failure = error;
    } finally {
      await database?.shutdown().catch(() => undefined);
      await app.end();
      await admin.end();
    }
    if (failure) throw failure;
  });

  /* ------------------------------------------------------------------------------------------------
   * Movimento do caminho novo, como a B2 vai gravar (a corrente previous/resulting é conferida pelo banco).
   * ---------------------------------------------------------------------------------------------- */
  type NewMove = {
    product: string; location: string; type: string; quantity: string; previousStock: string; resultingStock: string;
    valueCents: number; previousValueCents: number; resultingValueCents: number; effectKey: string;
    unit?: string | null; previousUnitStock?: string | null; resultingUnitStock?: string | null; lot?: string | null;
    reverses?: string | null; returned?: string | null;
  };
  async function insertNewMove(scope: Scope, move: NewMove): Promise<string> {
    const id = randomUUID();
    await app.query(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock,
        business_unit_id, previous_unit_stock, resulting_unit_stock, location_id, lot_id, value_cents, previous_value_cents, resulting_value_cents,
        origin_kind, origin_id, origin_line_id, reverses_movement_id, returned_movement_id, fingerprint, effect_key, reason, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'teste', 'documento-sintetico', 'linha-1', $17, $18,
        repeat('a', 64), $19, 'teste SINTETICO', 'teste')`, [
      id, scope.tenantId, scope.companyId, move.product, move.type, move.quantity, move.previousStock, move.resultingStock, move.unit ?? null,
      move.previousUnitStock ?? null, move.resultingUnitStock ?? null, move.location, move.lot ?? null, move.valueCents, move.previousValueCents,
      move.resultingValueCents, move.reverses ?? null, move.returned ?? null, move.effectKey,
    ]);
    return id;
  }

  const saleOut = (product: string, effectKey: string): NewMove => ({
    product, location: locations.mainA, type: 'sale_output', quantity: '-3.000', previousStock: '5.000', resultingStock: '2.000',
    valueCents: -1000, previousValueCents: 1500, resultingValueCents: 500, effectKey,
  });
  const saleBack = (product: string, effectKey: string, link: { reverses?: string; returned?: string }): NewMove => ({
    product, location: locations.mainA, type: 'sale_reversal', quantity: '1.000', previousStock: '2.000', resultingStock: '3.000',
    valueCents: 333, previousValueCents: 500, resultingValueCents: 833, effectKey, ...link,
  });

  /* ------------------------------------------------------------------------------------------------
   * 1. Abertura do legado sobre dado existente: down → caminho antigo → up (transação desfeita).
   * ---------------------------------------------------------------------------------------------- */
  describe('abertura do legado (down → saldos e movimentos do caminho antigo → up), numa transação desfeita', () => {
    const legacy = { a: randomUUID(), b: randomUUID() };
    const L: Record<'a' | 'b', Scope> = { a: { tenantId: legacy.a, companyId: randomUUID() }, b: { tenantId: legacy.b, companyId: randomUUID() } };
    /** Empresa apagada de companies com o saldo ainda lá (inventory_item_stock não tem FK para companies). */
    const orphan: Scope = { tenantId: legacy.b, companyId: randomUUID() };
    const lu1 = randomUUID();
    const lu2 = randomUUID();
    const P = { p1: randomUUID(), p2: randomUUID(), p3: randomUUID(), p4: randomUUID(), p5: randomUUID(), p6item: randomUUID(), p6: randomUUID(), q1: randomUUID(), o1: randomUUID() };
    const downFacts: Record<string, unknown> = {};

    async function legacyMove(scope: Scope, product: string, type: string, delta: string, unit?: string, effectKey?: string): Promise<void> {
      await adminScope(scope);
      const current = await admin.query<{ stock: string }>('SELECT stock::text FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
        [scope.tenantId, scope.companyId, product]);
      const previous = current.rows[0]!.stock;
      let previousUnit: string | null = null;
      let resultingUnit: string | null = null;
      if (unit) {
        const balance = await admin.query<{ stock: string }>(`SELECT stock::text FROM public.inventory_stock_balances
          WHERE tenant_id = $1 AND company_id = $2 AND business_unit_id = $3 AND product_id = $4`, [scope.tenantId, scope.companyId, unit, product]);
        previousUnit = balance.rows[0]?.stock ?? '0.000';
        resultingUnit = (await admin.query<{ value: string }>('SELECT ($1::numeric + $2::numeric)::numeric(15,3)::text AS value', [previousUnit, delta])).rows[0]!.value;
        await admin.query(`INSERT INTO public.inventory_stock_balances (tenant_id, company_id, business_unit_id, product_id, stock, updated_by)
          VALUES ($1, $2, $3, $4, $5, 'legado') ON CONFLICT (tenant_id, company_id, business_unit_id, product_id) DO UPDATE SET stock = EXCLUDED.stock`,
        [scope.tenantId, scope.companyId, unit, product, resultingUnit]);
      }
      const resulting = (await admin.query<{ value: string }>('SELECT ($1::numeric + $2::numeric)::numeric(15,3)::text AS value', [previous, delta])).rows[0]!.value;
      await admin.query(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock,
          business_unit_id, previous_unit_stock, resulting_unit_stock, reason, effect_key, created_by)
        VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'caminho antigo SINTETICO', $11, 'legado')`,
      [scope.tenantId, scope.companyId, product, type, delta, previous, resulting, unit ?? null, previousUnit, resultingUnit, effectKey ?? `legado:${randomUUID()}`]);
      await admin.query('UPDATE public.inventory_item_stock SET stock = $4 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
        [scope.tenantId, scope.companyId, product, resulting]);
    }

    beforeAll(async () => {
      await admin.query('BEGIN');
      // Junção F5 onda 2: a 000370 (B2) troca os gatilhos adiados do razão e põe ledger_xact_id; o down dela roda antes do
      // da B1, nesta transação desfeita.
      // Junção O3: as três migrações da onda 3 que apontam para o razão v2 (B4, B3, C2) saem antes, na ordem inversa.
      // Junção O4: entrada por XML (C3), ficha técnica e produção (B6) e inventário (B5) saem antes, também na ordem inversa.
      // Junção O5: a conta a pagar e o último custo (C4) saem primeiro (FK do alerta para o recebimento).
      // Junção O6: a devolução de compra (C5) sai antes de todas (FK da devolução para o recebimento, o depósito e o lote).
      expect(await undoLaterF5Migrations(admin, '000200')).toEqual([
        '20261222000870_f6_custo_compra_2027.sql',
        '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql', '20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', '20261213001500_f5_nota_x_recebimento_manual.sql', '20261213001400_f5_terminal_deposito_da_unidade.sql', '20261213000900_f5_devolucao_compra.sql',
        '20261213000800_f5_compra_a_pagar_e_custo.sql', '20261213000700_f5_entrada_por_xml.sql', '20261213000650_f5_ficha_tecnica_producao.sql', '20261213000600_f5_inventario.sql',
        '20261213000550_f5_transferencias.sql', '20261213000520_f5_alertas_validade.sql', '20261213000500_f5_recebimentos.sql', '20261213000370_f5_razao_subtransacao.sql',
      ]);
      // O down/ recusa com dado de uso; dentro desta transação (desfeita no fim) o que o caminho novo gravou sai antes.
      await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('ALTER TABLE public.inventory_blocks DISABLE TRIGGER trg_inventory_blocks_append_only');
      await admin.query('ALTER TABLE public.inventory_stock_movements NO FORCE ROW LEVEL SECURITY');
      // Junção F5 onda 1: as migrações seguintes (C1 000250, D1 000300, E1 000350) apontam FKs compostas para os depósitos;
      // o down/ da B1 só roda antes delas (o DROP TABLE recusa). Dentro desta transação desfeita, as FKs delas saem antes.
      const dependents = await admin.query<{ tbl: string; conname: string }>(
        `SELECT c.conrelid::regclass::text AS tbl, c.conname FROM pg_catalog.pg_constraint AS c
          WHERE c.contype = 'f' AND c.confrelid = ANY ($1::regclass[]) AND NOT (c.conrelid = ANY ($1::regclass[]))
          ORDER BY 1, 2`,
        [['public.inventory_locations', 'public.inventory_lots', 'public.inventory_location_balances', 'public.inventory_reservations',
          'public.inventory_blocks', 'public.inventory_settings']],
      );
      // Só as FKs das migrações seguintes: as que o próprio down/ da B1 tira (no razão antigo) ficam para ele.
      for (const row of dependents.rows.filter((item) => !downSql.includes(item.conname))) {
        await admin.query(`ALTER TABLE ${row.tbl} DROP CONSTRAINT ${row.conname}`);
      }
      for (const statement of [
        'DELETE FROM public.inventory_blocks', 'DELETE FROM public.inventory_reservations', 'DELETE FROM public.inventory_location_balances',
        "DELETE FROM public.inventory_stock_movements WHERE location_id IS NOT NULL AND created_by <> 'system:migracao-f5-b1'",
        'DELETE FROM public.inventory_lots', "DELETE FROM public.inventory_settings WHERE created_by <> 'system:migracao-f5-b1'",
        "DELETE FROM public.inventory_locations WHERE created_by <> 'system:migracao-f5-b1'",
        // FIX-F5-O1: o down recusa depósito da abertura editado por gente; dentro desta transação desfeita, as edições de
        // outras suítes (mesmo banco) voltam ao autor da abertura antes do down.
        "UPDATE public.inventory_locations SET updated_by = 'system:migracao-f5-b1' WHERE created_by = 'system:migracao-f5-b1' AND updated_by IS DISTINCT FROM 'system:migracao-f5-b1'",
        'UPDATE public.catalog_items SET tracks_lots = false, tracks_expiry = false WHERE tracks_lots OR tracks_expiry',
        'UPDATE public.inventory_item_stock SET max_stock = NULL WHERE max_stock IS NOT NULL',
      ]) await admin.query(statement);
      await admin.query('ALTER TABLE public.inventory_stock_movements FORCE ROW LEVEL SECURITY');
      await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('ALTER TABLE public.inventory_blocks ENABLE TRIGGER trg_inventory_blocks_append_only');

      await admin.query(downSql);
      const privileges = await admin.query<{ upd: boolean; del: boolean }>(
        "SELECT has_table_privilege('dz23_app', 'public.inventory_stock_movements', 'UPDATE') AS upd, has_table_privilege('dz23_app', 'public.inventory_stock_movements', 'DELETE') AS del",
      );
      downFacts.privileges = privileges.rows[0];
      downFacts.tables = (await admin.query<{ name: string | null }>(
        "SELECT to_regclass(name)::text AS name FROM unnest(ARRAY['public.inventory_locations', 'public.inventory_lots', 'public.inventory_location_balances', 'public.inventory_reservations', 'public.inventory_blocks', 'public.inventory_settings']) AS name",
      )).rows.map((row) => row.name);
      downFacts.columns = (await admin.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public'
          AND ((table_name = 'inventory_stock_movements' AND column_name IN ('location_id', 'value_cents', 'reverses_movement_id', 'returned_movement_id'))
            OR (table_name = 'inventory_item_stock' AND column_name IN ('stock_value_cents', 'cost_unknown'))
            OR (table_name = 'catalog_items' AND column_name = 'tracks_lots'))`,
      )).rows.map((row) => row.column_name);
      downFacts.round = (await admin.query("SELECT to_regprocedure('dz23_private.round_half_even_cents(numeric)')::text AS fn")).rows[0];

      // Estado da F4 + A1 com dado do caminho antigo.
      for (const [key, tenantId] of Object.entries(legacy)) {
        await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO legado F5-B1', 'active')", [tenantId, `f5b1-legado-${key}-${tenantId}`]);
        await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO legado F5-B1', 'active')",
          [L[key as 'a' | 'b'].companyId, tenantId, `f5b1-legado-${key}-${tenantId}`]);
      }
      await adminScope(L.a);
      for (const [id, code] of [[lu1, 'LOJA1'], [lu2, 'LOJA2']] as const) {
        await admin.query(`INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, 'ACTIVE', 'legado', now(), now())`, [id, L.a.tenantId, L.a.companyId, code, `Unidade ${code} SINTETICO`]);
      }
      const item = async (scope: Scope, id: string, cost: string | null) => {
        await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, cost_price, owner_id)
          VALUES ($1, $2, $3, 'produto', $4, $5, 20.00, $6, 'legado')`, [id, scope.tenantId, scope.companyId, `Produto ${id.slice(0, 8)} SINTETICO`, `SKU-${id}`, cost]);
      };
      const stockRow = async (scope: Scope, product: string, itemId: string, variant: string | null) => {
        await admin.query(`INSERT INTO public.inventory_item_stock (tenant_id, company_id, product_id, item_id, variant_id, stock, created_by, updated_by)
          VALUES ($1, $2, $3, $4, $5, 0, 'legado', 'legado')`, [scope.tenantId, scope.companyId, product, itemId, variant]);
      };
      for (const [id, cost] of [[P.p1, '9.99'], [P.p2, '3.33'], [P.p3, null], [P.p4, '0.00'], [P.p5, '10.00'], [P.p6item, '5.00']] as const) await item(L.a, id, cost);
      await admin.query(`INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku, cost_price)
        VALUES ($1, $2, $3, $4, '{"cor":"azul"}'::jsonb, $5, NULL)`, [P.p6, L.a.tenantId, L.a.companyId, P.p6item, `SKU-VAR-${P.p6}`]);
      for (const product of [P.p1, P.p2, P.p3, P.p4, P.p5]) await stockRow(L.a, product, product, null);
      await stockRow(L.a, P.p6, P.p6item, P.p6);
      await item(L.b, P.q1, '2.00');
      await stockRow(L.b, P.q1, P.q1, null);

      // O gatilho adiado da F2 lê o razão com o RLS de quem grava (escopo da empresa): cada evento confere no fim do próprio
      // comando, com o escopo daquela empresa (numa transação real só há uma empresa).
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      // P1: entrada 12,845 e venda do PDV de 0,500 (a chave da venda é uma só para os itens: também em P5).
      await legacyMove(L.a, P.p1, 'entry', '12.845');
      await legacyMove(L.a, P.p1, 'pos_sale', '-0.500', undefined, 'pdv-legado:venda-sintetica-1');
      // P2: 1,000 na unidade 1, 0,500 na unidade 2 e 1,500 sem unidade (empresa 3,000; Σ unidades 1,500 ≤ empresa).
      await legacyMove(L.a, P.p2, 'entry', '1.000', lu1);
      await legacyMove(L.a, P.p2, 'entry', '0.500', lu2);
      await legacyMove(L.a, P.p2, 'entry', '1.500');
      // P3 sem custo; P4 custo zero; P6 variação sem custo (usa o do item).
      await legacyMove(L.a, P.p3, 'entry', '2.000');
      await legacyMove(L.a, P.p4, 'entry', '1.000');
      await legacyMove(L.a, P.p6, 'entry', '1.000');
      // P5: entrada de 5,000 na unidade 1 e venda do PDV de 3,000 que baixa SÓ a empresa (P-05): unidade 5,000 > empresa 2,000.
      await legacyMove(L.a, P.p5, 'entry', '5.000', lu1);
      await legacyMove(L.a, P.p5, 'pos_sale', '-3.000', undefined, 'pdv-legado:venda-sintetica-1');
      await legacyMove(L.b, P.q1, 'entry', '5.000');
      // Empresa com saldo que depois sai de companies (como faz o TRUNCATE … CASCADE de outra suíte): o saldo continua.
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO apagada F5-B1', 'active')",
        [orphan.companyId, orphan.tenantId, `f5b1-legado-orfa-${orphan.companyId}`]);
      await item(orphan, P.o1, '1.50');
      await stockRow(orphan, P.o1, P.o1, null);
      await legacyMove(orphan, P.o1, 'entry', '2.000');
      await admin.query('DELETE FROM public.companies WHERE id = $1', [orphan.companyId]);
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');

      await admin.query(upSql);
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
    }, 120_000);

    afterAll(async () => {
      await admin.query('ROLLBACK');
    });

    const openings = async (scope: Scope, product: string) => {
      await adminScope(scope);
      return (await admin.query<{ code: string; unit: string | null; quantity: string; value: string; previous_stock: string; resulting_stock: string;
        previous_value: string; resulting_value: string; previous_unit: string | null; resulting_unit: string | null; effect_key: string; created_by: string }>(
        `SELECT l.code, m.business_unit_id::text AS unit, m.quantity::text, m.value_cents::text AS value, m.previous_stock::text, m.resulting_stock::text,
                m.previous_value_cents::text AS previous_value, m.resulting_value_cents::text AS resulting_value,
                m.previous_unit_stock::text AS previous_unit, m.resulting_unit_stock::text AS resulting_unit, m.effect_key, m.created_by
           FROM public.inventory_stock_movements m JOIN public.inventory_locations l ON l.id = m.location_id
          WHERE m.tenant_id = $1 AND m.company_id = $2 AND m.product_id = $3 AND m.movement_type = 'opening_balance'
          ORDER BY m.resulting_stock`, [scope.tenantId, scope.companyId, product],
      )).rows;
    };
    const itemStock = async (scope: Scope, product: string) => (await admin.query<{ stock: string; value: string; unknown: boolean }>(
      `SELECT stock::text, stock_value_cents::text AS value, cost_unknown AS unknown FROM public.inventory_item_stock
        WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3`, [scope.tenantId, scope.companyId, product],
    )).rows[0]!;
    const depotBalances = async (scope: Scope, product: string) => (await admin.query<{ code: string; on_hand: string }>(
      `SELECT l.code, b.on_hand::text FROM public.inventory_location_balances b JOIN public.inventory_locations l ON l.id = b.location_id
        WHERE b.tenant_id = $1 AND b.company_id = $2 AND b.product_id = $3 ORDER BY l.code`, [scope.tenantId, scope.companyId, product],
    )).rows;
    const unitBalance = async (scope: Scope, unit: string, product: string) => {
      await adminScope(scope);
      return (await admin.query<{ stock: string }>(`SELECT stock::text FROM public.inventory_stock_balances
        WHERE tenant_id = $1 AND company_id = $2 AND business_unit_id = $3 AND product_id = $4`, [scope.tenantId, scope.companyId, unit, product])).rows[0]?.stock;
    };
    const report = async (scope: Scope) => (await admin.query<{ counts: Record<string, number>; warnings: Array<Record<string, unknown>>; not_migrated: unknown[] }>(
      "SELECT counts, warnings, not_migrated FROM public.legacy_migration_reports WHERE tenant_id = $1 AND company_id = $2 AND migration = '20261213000200_f5_razao_de_estoque_v2'",
      [scope.tenantId, scope.companyId],
    )).rows[0]!;

    it('FIX-F5-O1: down/ recusa (sem mudar nada) quando uma pessoa editou um depósito da abertura', async () => {
      await admin.query('SAVEPOINT deposito_editado');
      try {
        await admin.query("UPDATE public.inventory_locations SET name = 'Depósito da loja (renomeado)', updated_by = 'pessoa:sintetico' WHERE tenant_id = $1 AND company_id = $2 AND code = 'PRINCIPAL'",
          [L.a.tenantId, L.a.companyId]);
        const refused = await errorOf(admin.query(downSql));
        expect(refused.message).toBe('DZ23_F5_RAZAO_DOWN_DEPOSITO_EDITADO:1');
      } finally {
        await admin.query('ROLLBACK TO SAVEPOINT deposito_editado');
      }
      expect((await admin.query("SELECT to_regclass('public.inventory_locations')::text AS t")).rows[0]).toEqual({ t: 'inventory_locations' });
    });

    it('FIX-F5-O1: down/ fora de transação explícita recusa sem mudar nada (outra conexão, sem BEGIN)', async () => {
      const loose = new Client({ connectionString: migrationUrl });
      await loose.connect();
      try {
        // FIX-F5-O2 (item 9): "fora de transação" = comando a comando (o marcador numa transação, o resto noutra).
        const refused = await runDownStatementByStatement(loose, downSql);
        expect(refused.message).toBe('DZ23_F5_RAZAO_DOWN_NOT_IN_TRANSACTION');
        const state = (await loose.query("SELECT to_regclass('public.inventory_locations')::text AS t, (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.inventory_stock_movements'::regclass) AS force")).rows[0];
        expect(state).toEqual({ t: 'inventory_locations', force: true });
      } finally {
        await loose.end();
      }
    });

    it('down/ volta à F2: tabelas e colunas novas saem, a função de meio-par sai e o dz23_app recupera UPDATE/DELETE no razão', () => {
      expect(downFacts.privileges).toEqual({ upd: true, del: true });
      expect(downFacts.tables).toEqual([null, null, null, null, null, null]);
      expect(downFacts.columns).toEqual([]);
      expect(downFacts.round).toEqual({ fn: null });
    });

    it('backfill cria Depósito principal por empresa e um por unidade, todos padrão de venda', async () => {
      const rows = (scope: Scope) => admin.query<{ code: string; unit: string | null; is_default: boolean; active: boolean; created_by: string }>(
        `SELECT code, business_unit_id::text AS unit, is_default_for_sales AS is_default, active, created_by FROM public.inventory_locations
          WHERE tenant_id = $1 AND company_id = $2 ORDER BY business_unit_id NULLS FIRST, code, id`, [scope.tenantId, scope.companyId],
      );
      expect((await rows(L.a)).rows).toEqual([
        { code: 'PRINCIPAL', unit: null, is_default: true, active: true, created_by: MIGRATION_ACTOR },
        // ORDER BY business_unit_id: uuid compara pelos bytes = texto hexadecimal minúsculo.
        ...[{ code: 'UN-LOJA1', unit: lu1 }, { code: 'UN-LOJA2', unit: lu2 }].sort((x, y) => (x.unit < y.unit ? -1 : 1))
          .map((row) => ({ ...row, is_default: true, active: true, created_by: MIGRATION_ACTOR })),
      ]);
      expect((await rows(L.b)).rows).toEqual([{ code: 'PRINCIPAL', unit: null, is_default: true, active: true, created_by: MIGRATION_ACTOR }]);
      const settings = await admin.query('SELECT reserve_on_sales_order, expiry_alert_days FROM public.inventory_settings WHERE tenant_id = $1 AND company_id = $2', [L.a.tenantId, L.a.companyId]);
      expect(settings.rows).toEqual([{ reserve_on_sales_order: false, expiry_alert_days: 30 }]);
    });

    it('backfill copia o saldo da unidade para o depósito da unidade e o resto para o principal', async () => {
      expect(await depotBalances(L.a, P.p2)).toEqual([
        { code: 'PRINCIPAL', on_hand: '1.500' }, { code: 'UN-LOJA1', on_hand: '1.000' }, { code: 'UN-LOJA2', on_hand: '0.500' },
      ]);
      expect(await unitBalance(L.a, lu1, P.p2)).toBe('1.000');
      expect(await unitBalance(L.a, lu2, P.p2)).toBe('0.500');
      // Um movimento opening_balance por depósito, encadeado (empresa e valor), com a unidade do depósito.
      const moves = await openings(L.a, P.p2);
      expect(moves.map((move) => [move.code, move.quantity, move.previous_stock, move.resulting_stock, move.unit])).toEqual([
        ['PRINCIPAL', '1.500', '0.000', '1.500', null],
        ['UN-LOJA1', '1.000', '1.500', '2.500', lu1],
        ['UN-LOJA2', '0.500', '2.500', '3.000', lu2],
      ]);
      expect(moves.map((move) => [move.previous_unit, move.resulting_unit])).toEqual([[null, null], ['0.000', '1.000'], ['0.000', '0.500']]);
      expect(moves.every((move) => move.effect_key.startsWith(`opening:${P.p2}:`) && move.created_by === MIGRATION_ACTOR)).toBe(true);
    });

    it('valor de abertura = estoque × custo do catálogo, em centavos, NBR 5891', async () => {
      // 12,345 × R$ 9,99 = 12332,655 centavos → 12333 (o round do Postgres daria o mesmo aqui; o empate exato é o próximo caso).
      expect(await itemStock(L.a, P.p1)).toEqual({ stock: '12.345', value: '12333', unknown: false });
      const p1 = await openings(L.a, P.p1);
      expect(p1.map((move) => [move.code, move.quantity, move.value, move.previous_value, move.resulting_value]))
        .toEqual([['PRINCIPAL', '12.345', '12333', '0', '12333']]);
      // Variação sem custo usa o custo do item: 1,000 × R$ 5,00.
      expect(await itemStock(L.a, P.p6)).toEqual({ stock: '1.000', value: '500', unknown: false });
      expect(await itemStock(L.b, P.q1)).toEqual({ stock: '5.000', value: '1000', unknown: false });
    });

    it('round_half_even_cents arredonda o empate para o par (o round do Postgres não)', async () => {
      const { rows } = await admin.query<{ values: string[]; pg: string[] }>(
        `SELECT ARRAY[dz23_private.round_half_even_cents(1.5), dz23_private.round_half_even_cents(2.5), dz23_private.round_half_even_cents(-2.5),
                      dz23_private.round_half_even_cents(0.5), dz23_private.round_half_even_cents(12332.655), dz23_private.round_half_even_cents(2.5001),
                      dz23_private.round_half_even_cents(-3.5)]::text[] AS values,
                ARRAY[round(2.5), round(-2.5)]::text[] AS pg`,
      );
      expect(rows[0]!.values).toEqual(['2', '2', '-2', '0', '12333', '3', '-4']);
      expect(rows[0]!.pg).toEqual(['3', '-3']);
      const app = await admin.query<{ allowed: boolean }>("SELECT has_function_privilege('dz23_app', 'dz23_private.round_half_even_cents(numeric)', 'EXECUTE') AS allowed");
      expect(app.rows[0]!.allowed).toBe(false);
    });

    it('produto sem custo ou com custo zero entra com valor 0 e cost_unknown no relatório', async () => {
      expect(await itemStock(L.a, P.p3)).toEqual({ stock: '2.000', value: '0', unknown: true });
      expect(await itemStock(L.a, P.p4)).toEqual({ stock: '1.000', value: '0', unknown: true });
      expect((await openings(L.a, P.p3)).map((move) => move.value)).toEqual(['0']);
      const { warnings, not_migrated: notMigrated } = await report(L.a);
      expect(notMigrated).toEqual([]);
      const unknown = warnings.filter((warning) => warning.tipo === 'custo_desconhecido').map((warning) => [warning.productId, warning.quantidade]);
      expect(unknown.sort()).toEqual([[P.p3, '2.000'], [P.p4, '1.000']].sort());
    });

    it('Σ unidades > empresa: tudo no principal, unidades zeradas e relatório com os dois números', async () => {
      expect(await itemStock(L.a, P.p5)).toEqual({ stock: '2.000', value: '2000', unknown: false });
      expect(await depotBalances(L.a, P.p5)).toEqual([{ code: 'PRINCIPAL', on_hand: '2.000' }]);
      expect(await unitBalance(L.a, lu1, P.p5)).toBe('0.000');
      // A unidade foi reaberta por movimento (nada ajustado em silêncio): 5,000 → 0,000, empresa intacta.
      await adminScope(L.a);
      const reset = await admin.query<{ type: string; quantity: string; previous_unit: string; resulting_unit: string; previous_stock: string; resulting_stock: string; location: string | null }>(
        `SELECT movement_type AS type, quantity::text, previous_unit_stock::text AS previous_unit, resulting_unit_stock::text AS resulting_unit,
                previous_stock::text, resulting_stock::text, location_id::text AS location
           FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3 AND effect_key = $4`,
        [L.a.tenantId, L.a.companyId, P.p5, `f5-b1-reabertura-unidade:${P.p5}:${lu1}`],
      );
      expect(reset.rows).toEqual([{ type: 'adjustment', quantity: '0.000', previous_unit: '5.000', resulting_unit: '0.000', previous_stock: '2.000', resulting_stock: '2.000', location: null }]);
      const { warnings, counts } = await report(L.a);
      expect(warnings.filter((warning) => warning.tipo === 'unidades_maior_que_empresa')).toEqual([
        { tipo: 'unidades_maior_que_empresa', productId: P.p5, saldoEmpresa: '2.000', somaUnidades: '5.000', proximaAcao: expect.stringMatching(/transferência/u) },
      ]);
      expect(counts).toMatchObject({ depositosCriados: 3, produtosAbertos: 6, movimentosDeAbertura: 8, produtosCustoDesconhecido: 2, produtosUnidadesMaiorQueEmpresa: 1 });
    });

    it('valor de abertura em dois depósitos é rateado e soma o da empresa', async () => {
      // 3,000 × R$ 3,33 = 999 centavos repartidos sobre 1,500 / 1,000 / 0,500: maior resto, empate no menor índice.
      const moves = await openings(L.a, P.p2);
      expect(moves.map((move) => Number(move.value))).toEqual(allocateProportionally(999, [1500, 1000, 500]));
      expect(moves.map((move) => Number(move.value))).toEqual([500, 333, 166]);
      expect(moves.map((move) => [move.previous_value, move.resulting_value])).toEqual([['0', '500'], ['500', '833'], ['833', '999']]);
      expect(await itemStock(L.a, P.p2)).toEqual({ stock: '3.000', value: '999', unknown: false });
    });

    it('saldo de empresa que saiu de companies também abre, no principal dela, com relatório (não trava nem some)', async () => {
      expect(await itemStock(orphan, P.o1)).toEqual({ stock: '2.000', value: '300', unknown: false });
      expect(await depotBalances(orphan, P.o1)).toEqual([{ code: 'PRINCIPAL', on_hand: '2.000' }]);
      expect((await report(orphan)).counts).toMatchObject({ depositosCriados: 1, produtosAbertos: 1, movimentosDeAbertura: 1 });
    });

    it('a mesma effect_key em dois produtos legados (a venda do PDV) continua aceita e convive com o índice novo', async () => {
      await adminScope(L.a);
      const same = await admin.query<{ product_id: string }>(
        "SELECT product_id::text FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND effect_key = 'pdv-legado:venda-sintetica-1' ORDER BY product_id",
        [L.a.tenantId, L.a.companyId],
      );
      expect(same.rows.map((row) => row.product_id)).toEqual([P.p1, P.p5].sort());
    });

    it('conferência da abertura: empresa = Σ depósitos = Σ razão novo; unidade = Σ depósitos da unidade; valor = Σ valores do razão novo', async () => {
      for (const scope of [L.a, L.b, orphan]) {
        await adminScope(scope);
        const companyDiff = await admin.query(
          `SELECT s.product_id FROM public.inventory_item_stock s
            WHERE s.tenant_id = $1 AND s.company_id = $2
              AND (s.stock <> COALESCE((SELECT sum(b.on_hand) FROM public.inventory_location_balances b
                                         WHERE b.tenant_id = s.tenant_id AND b.company_id = s.company_id AND b.product_id = s.product_id), 0)
                OR s.stock <> COALESCE((SELECT sum(m.quantity) FROM public.inventory_stock_movements m
                                         WHERE m.tenant_id = s.tenant_id AND m.company_id = s.company_id AND m.product_id = s.product_id AND m.location_id IS NOT NULL), 0)
                OR s.stock_value_cents <> COALESCE((SELECT sum(m.value_cents) FROM public.inventory_stock_movements m
                                         WHERE m.tenant_id = s.tenant_id AND m.company_id = s.company_id AND m.product_id = s.product_id AND m.location_id IS NOT NULL), 0))`,
          [scope.tenantId, scope.companyId],
        );
        expect(companyDiff.rows).toEqual([]);
        const unitDiff = await admin.query(
          `SELECT u.product_id FROM public.inventory_stock_balances u
            WHERE u.tenant_id = $1 AND u.company_id = $2
              AND u.stock <> COALESCE((SELECT sum(b.on_hand) FROM public.inventory_location_balances b JOIN public.inventory_locations l ON l.id = b.location_id
                                        WHERE b.tenant_id = u.tenant_id AND b.company_id = u.company_id AND b.product_id = u.product_id
                                          AND l.business_unit_id = u.business_unit_id), 0)`,
          [scope.tenantId, scope.companyId],
        );
        expect(unitDiff.rows).toEqual([]);
      }
    });
  });

  /* ------------------------------------------------------------------------------------------------
   * 2. O banco recusa o que a ADR-0007 proíbe (dz23_app, escopo da empresa A).
   * ---------------------------------------------------------------------------------------------- */
  describe('o banco recusa o que a ADR-0007 proíbe', () => {
    it('recusa segundo depósito padrão de venda na mesma unidade (e na empresa, sem unidade)', async () => {
      for (const unit of [unit1, null]) {
        const error = await errorOf(asApp(A, () => app.query(
          `INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, is_default_for_sales, created_by)
           VALUES ($1, $2, $3, $4, 'Segundo padrão', true, 'teste')`, [A.tenantId, A.companyId, unit, `SEGUNDO-${unit ? 'UN' : 'EMP'}`],
        )));
        expect(error, String(unit)).toMatchObject({ code: '23505', constraint: 'inventory_locations_default_for_sales_key' });
      }
    });

    it('effect_key repetida no caminho novo é recusada pelo banco', async () => {
      const error = await errorOf(asApp(A, async () => {
        await insertNewMove(A, saleOut(items.plain, 'teste:repetida'));
        await insertNewMove(A, saleOut(items.other, 'teste:repetida'));
      }));
      expect(error).toMatchObject({ code: '23505', constraint: 'uq_inventory_stock_movements_effect_key_v2' });
    });

    // F5-L1 (antigo → novo): antes, o app gravava movimento legado (sem depósito) e a mesma effect_key em dois produtos era
    // aceita. Desde o corte, o app não grava movimento sem depósito (INVENTORY_LOCATION_REQUIRED); a forma legada só entra
    // pelo migrador (manutenção, numa transação desfeita aqui), e para ela a unicidade da effect_key do caminho novo não vale.
    it('F5-L1: movimento legado (sem depósito) do app é recusado, mesmo com effect_key repetida; pelo migrador, a mesma effect_key em dois produtos legados continua aceita', async () => {
      const legacyMove = (client: Client, product: string) => client.query(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, effect_key, created_by)
        VALUES (gen_random_uuid(), $1, $2, $3, 'pos_sale', -1, 5, 4, 'pdv:mesma-chave-sintetica', 'teste')`, [A.tenantId, A.companyId, product]);
      const refused = await errorOf(asApp(A, () => legacyMove(app, items.plain)));
      expect(refused).toMatchObject({ code: '23514', message: 'INVENTORY_LOCATION_REQUIRED', hint: 'DZ23_INVENTORY_LOCATION_REQUIRED' });
      await admin.query('BEGIN');
      try {
        await adminScope(A);
        for (const product of [items.plain, items.other]) await legacyMove(admin, product);
        const result = (await admin.query("SELECT count(*)::int AS total FROM public.inventory_stock_movements WHERE effect_key = 'pdv:mesma-chave-sintetica'")).rows[0];
        expect(result).toEqual({ total: 2 });
      } finally {
        await admin.query('ROLLBACK');
      }
      expect(await asApp(A, async () => (await app.query("SELECT count(*)::int AS total FROM public.inventory_stock_movements WHERE effect_key = 'pdv:mesma-chave-sintetica'")).rows[0]))
        .toEqual({ total: 0 });
    });

    it('estorno do mesmo movimento duas vezes é recusado pelo banco', async () => {
      const error = await errorOf(asApp(A, async () => {
        const original = await insertNewMove(A, saleOut(items.plain, 'teste:estorno-original'));
        await insertNewMove(A, saleBack(items.plain, 'teste:estorno-1', { reverses: original }));
        await insertNewMove(A, saleBack(items.plain, 'teste:estorno-2', { reverses: original }));
      }));
      expect(error).toMatchObject({ code: '23505', constraint: 'inventory_stock_movements_reverses_key' });
    });

    it('três devoluções parciais da mesma saída são aceitas', async () => {
      const total = await asApp(A, async () => {
        const original = await insertNewMove(A, saleOut(items.plain, 'teste:devolucao-original'));
        for (const part of [1, 2, 3]) await insertNewMove(A, saleBack(items.plain, `teste:devolucao-${part}`, { returned: original }));
        return (await app.query('SELECT count(*)::int AS total FROM public.inventory_stock_movements WHERE returned_movement_id = $1', [original])).rows[0];
      });
      expect(total).toEqual({ total: 3 });
    });

    it('movimento com reverses e returned ao mesmo tempo é recusado', async () => {
      const error = await errorOf(asApp(A, async () => {
        const original = await insertNewMove(A, saleOut(items.plain, 'teste:ambos-original'));
        await insertNewMove(A, saleBack(items.plain, 'teste:ambos', { reverses: original, returned: original }));
      }));
      expect(error).toMatchObject({ code: '23514', constraint: 'inventory_stock_movements_reversal_kind_check' });
    });

    it('caminho novo exige a corrente previous/resulting e o sinal do tipo; a unidade do movimento é a do depósito', async () => {
      const broken = await errorOf(asApp(A, () => insertNewMove(A, { ...saleOut(items.plain, 'teste:corrente'), resultingStock: '2.500' })));
      expect(broken).toMatchObject({ code: '23514', constraint: 'inventory_stock_movements_new_path_chain_check' });
      const wrongSign = await errorOf(asApp(A, () => insertNewMove(A, { ...saleOut(items.plain, 'teste:sinal'), type: 'purchase_receipt' })));
      expect(wrongSign).toMatchObject({ code: '23514', constraint: 'inventory_stock_movements_new_path_direction_check' });
      const unitMismatch = await errorOf(asApp(A, () => insertNewMove(A, { ...saleOut(items.plain, 'teste:unidade'), location: locations.backA })));
      expect(unitMismatch).toMatchObject({ code: '23514', message: 'INVENTORY_MOVEMENT_UNIT_MISMATCH' });
    });

    it('saldo do depósito sem movimento na transação é recusado no commit', async () => {
      const error = await errorOf(asApp(A, async () => {
        await app.query(`INSERT INTO public.inventory_location_balances (tenant_id, company_id, location_id, product_id, on_hand, created_by)
          VALUES ($1, $2, $3, $4, 1, 'teste')`, [A.tenantId, A.companyId, locations.mainA, items.other]);
        await app.query('SET CONSTRAINTS ALL IMMEDIATE');
      }));
      expect(error).toMatchObject({ code: '23514', message: 'INVENTORY_LOCATION_BALANCE_LEDGER_REQUIRED' });
    });

    it('stock_value_cents divergente do movimento é recusado no commit; igual ao movimento, grava', async () => {
      const entry = (value: number): NewMove => ({
        product: items.plain, location: locations.backA, type: 'entry', quantity: '2.000', previousStock: '0.000', resultingStock: '2.000',
        valueCents: 2000, previousValueCents: 0, resultingValueCents: 2000, effectKey: `teste:entrada-${value}`, unit: unit1, previousUnitStock: '0.000', resultingUnitStock: '2.000',
      });
      const write = async (value: number) => {
        await insertNewMove(A, entry(value));
        await app.query(`INSERT INTO public.inventory_location_balances (tenant_id, company_id, location_id, product_id, on_hand, created_by)
          VALUES ($1, $2, $3, $4, 2, 'teste')`, [A.tenantId, A.companyId, locations.backA, items.plain]);
        await app.query(`INSERT INTO public.inventory_stock_balances (tenant_id, company_id, business_unit_id, product_id, stock, updated_by)
          VALUES ($1, $2, $3, $4, 2, 'teste')`, [A.tenantId, A.companyId, unit1, items.plain]);
        await app.query('UPDATE public.inventory_item_stock SET stock = 2, stock_value_cents = $4 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
          [A.tenantId, A.companyId, items.plain, value]);
        await app.query('SET CONSTRAINTS ALL IMMEDIATE');
      };
      const error = await errorOf(asApp(A, () => write(1999)));
      expect(error).toMatchObject({ code: '23514', message: 'INVENTORY_STOCK_VALUE_LEDGER_REQUIRED' });
      await asApp(A, () => write(2000), true);
      const stored = await asApp(A, async () => (await app.query('SELECT stock::text, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE product_id = $1', [items.plain])).rows[0]);
      expect(stored).toEqual({ stock: '2.000', value: '2000' });
    });

    // F5-L1 (antigo → novo): "movimento legado sem depósito continua aceito até o corte" — o corte chegou. O app não grava mais
    // movimento sem depósito (INVENTORY_LOCATION_REQUIRED, 23514) e nada muda no saldo; o migrador ainda grava a forma legada
    // (manutenção, numa transação desfeita aqui) e ela continua conferida pelo CHECK da forma legada.
    it('F5-L1: movimento sem depósito é recusado para o app (o saldo e o valor não mudam); a forma legada só pelo migrador, ainda conferida', async () => {
      const before = await asApp(A, async () => (await app.query('SELECT stock::text, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE product_id = $1', [items.plain])).rows[0]);
      expect(before).toEqual({ stock: '2.000', value: '2000' });
      const refused = await errorOf(asApp(A, async () => {
        await app.query(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, effect_key, created_by)
          VALUES (gen_random_uuid(), $1, $2, $3, 'pos_sale', -1, 2, 1, $4, 'teste')`, [A.tenantId, A.companyId, items.plain, `pdv-legado:${randomUUID()}`]);
        await app.query('UPDATE public.inventory_item_stock SET stock = 1 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3', [A.tenantId, A.companyId, items.plain]);
        await app.query('SET CONSTRAINTS ALL IMMEDIATE');
      }, true));
      expect(refused).toMatchObject({ code: '23514', message: 'INVENTORY_LOCATION_REQUIRED' });
      const stored = await asApp(A, async () => (await app.query('SELECT stock::text, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE product_id = $1', [items.plain])).rows[0]);
      expect(stored).toEqual(before);
      // Sem depósito e com valor: para o app, a recusa é a do corte (o gatilho roda antes do CHECK).
      const insertShaped = (client: Client) => client.query(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, value_cents, created_by)
        VALUES (gen_random_uuid(), $1, $2, $3, 'entry', 1, 1, 2, 100, 'teste')`, [A.tenantId, A.companyId, items.other]);
      expect(await errorOf(asApp(A, () => insertShaped(app)))).toMatchObject({ code: '23514', message: 'INVENTORY_LOCATION_REQUIRED' });
      await admin.query('BEGIN');
      try {
        await adminScope(A);
        // Legado não leva valor, depósito, lote nem vínculo de estorno: o migrador esbarra no CHECK da forma legada.
        await admin.query('SAVEPOINT forma');
        expect(await errorOf(insertShaped(admin))).toMatchObject({ code: '23514', constraint: 'inventory_stock_movements_legacy_shape_check' });
        await admin.query('ROLLBACK TO SAVEPOINT forma');
        // Na forma legada (só quantidade), o migrador grava.
        await admin.query(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, effect_key, created_by)
          VALUES (gen_random_uuid(), $1, $2, $3, 'pos_sale', -1, 2, 1, $4, 'teste')`, [A.tenantId, A.companyId, items.plain, `pdv-legado:${randomUUID()}`]);
      } finally {
        await admin.query('ROLLBACK');
      }
    });

    it('reserved + blocked maior que on_hand é recusado', async () => {
      const error = await errorOf(asApp(A, () => app.query(`UPDATE public.inventory_location_balances SET reserved = 1.5, blocked = 0.501
        WHERE tenant_id = $1 AND company_id = $2 AND location_id = $3 AND product_id = $4`, [A.tenantId, A.companyId, locations.backA, items.plain])));
      expect(error).toMatchObject({ code: '23514', constraint: 'inventory_location_balances_available_check' });
    });

    it('desativar depósito com saldo → 409 (serviço com o Postgres) e o banco recusa também; unidade não muda depois do 1º movimento', async () => {
      const service = new InventoryLocationService(postgresInventoryLocationBackend(database));
      const ctx: InventoryActorContext = { scope: A, actorId: 'estoquista-sintetico', audit: async () => undefined };
      const refused = await service.update(ctx, locations.backA, { active: false }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(InventoryLocationError);
      expect(refused).toMatchObject({ code: 'INVENTORY_LOCATION_HAS_STOCK', statusCode: 409 });
      const direct = await errorOf(asApp(A, () => app.query('UPDATE public.inventory_locations SET active = false WHERE id = $1', [locations.backA])));
      expect(direct).toMatchObject({ hint: 'DZ23_INVENTORY_LOCATION_HAS_STOCK' });
      const moveUnit = await errorOf(asApp(A, () => app.query('UPDATE public.inventory_locations SET business_unit_id = NULL WHERE id = $1', [locations.backA])));
      expect(moveUnit).toMatchObject({ hint: 'DZ23_INVENTORY_LOCATION_UNIT_LOCKED' });
      const rename = await asApp(A, async () => (await app.query<{ name: string }>("UPDATE public.inventory_locations SET name = 'Fundos (renomeado)' WHERE id = $1 RETURNING name", [locations.backA])).rows[0]);
      expect(rename).toEqual({ name: 'Fundos (renomeado)' });
    });

    it('lote só para produto com controle de lote; mesmo código do mesmo produto é único', async () => {
      const notTracked = await errorOf(asApp(A, () => app.query(`INSERT INTO public.inventory_lots (tenant_id, company_id, product_id, code, created_by)
        VALUES ($1, $2, $3, 'L1', 'teste')`, [A.tenantId, A.companyId, items.plain])));
      expect(notTracked).toMatchObject({ code: '23514', message: 'INVENTORY_LOT_NOT_TRACKED' });
      const duplicate = await errorOf(asApp(A, async () => {
        for (let round = 0; round < 2; round += 1) {
          await app.query(`INSERT INTO public.inventory_lots (tenant_id, company_id, product_id, code, expires_on, created_by)
            VALUES ($1, $2, $3, 'L1', '2027-01-10', 'teste')`, [A.tenantId, A.companyId, items.lotted]);
        }
      }));
      expect(duplicate).toMatchObject({ code: '23505', constraint: 'inventory_lots_code_key' });
    });

    it('bloqueio é só-inserção: liberar é linha nova e uma vez só', async () => {
      const error = await errorOf(asApp(A, async () => {
        const block = (await app.query<{ id: string }>(`INSERT INTO public.inventory_blocks (tenant_id, company_id, location_id, product_id, quantity, reason, created_by)
          VALUES ($1, $2, $3, $4, 1, 'Avaria SINTETICO', 'teste') RETURNING id::text`, [A.tenantId, A.companyId, locations.backA, items.plain])).rows[0]!.id;
        for (let round = 0; round < 2; round += 1) {
          await app.query(`INSERT INTO public.inventory_blocks (tenant_id, company_id, location_id, product_id, quantity, reason, releases_block_id, released_at, created_by)
            VALUES ($1, $2, $3, $4, 1, 'Liberado SINTETICO', $5, now(), 'teste')`, [A.tenantId, A.companyId, locations.backA, items.plain, block]);
        }
      }));
      expect(error).toMatchObject({ code: '23505', constraint: 'inventory_blocks_release_key' });
      const update = await errorOf(asApp(A, () => app.query("UPDATE public.inventory_blocks SET reason = 'outro' WHERE tenant_id = $1", [A.tenantId])));
      expect(update).toMatchObject({ code: '42501' });
    });
  });

  /* ------------------------------------------------------------------------------------------------
   * 3. RLS e 4. só-inserção do razão.
   * ---------------------------------------------------------------------------------------------- */
  describe('RLS e só-inserção', () => {
    it('B não lê depósito, saldo, lote, reserva, bloqueio nem configuração da A (e não grava na A)', async () => {
      await asApp(A, async () => {
        await app.query(`INSERT INTO public.inventory_reservations (tenant_id, company_id, location_id, product_id, quantity, owner_kind, owner_id, owner_line_id, created_by)
          VALUES ($1, $2, $3, $4, 0.5, 'manual', 'reserva-sintetica', 'linha-1', 'teste')`, [A.tenantId, A.companyId, locations.backA, items.plain]);
        await app.query(`INSERT INTO public.inventory_lots (tenant_id, company_id, product_id, code, expires_on, created_by)
          VALUES ($1, $2, $3, 'LOTE-RLS', '2027-02-01', 'teste')`, [A.tenantId, A.companyId, items.lotted]);
        await app.query(`INSERT INTO public.inventory_settings (tenant_id, company_id, created_by) VALUES ($1, $2, 'teste')`, [A.tenantId, A.companyId]);
        await app.query(`INSERT INTO public.inventory_blocks (tenant_id, company_id, location_id, product_id, quantity, reason, created_by)
          VALUES ($1, $2, $3, $4, 0.25, 'Conferência SINTETICO', 'teste')`, [A.tenantId, A.companyId, locations.backA, items.plain]);
      }, true);
      const seenByA = await asApp(A, async () => (await app.query(`SELECT
          (SELECT count(*) FROM public.inventory_locations)::int AS locations, (SELECT count(*) FROM public.inventory_location_balances)::int AS balances,
          (SELECT count(*) FROM public.inventory_lots)::int AS lots, (SELECT count(*) FROM public.inventory_reservations)::int AS reservations,
          (SELECT count(*) FROM public.inventory_blocks)::int AS blocks, (SELECT count(*) FROM public.inventory_settings)::int AS settings`)).rows[0]);
      expect(seenByA).toEqual({ locations: 3, balances: 1, lots: 1, reservations: 1, blocks: 1, settings: 1 });
      const seenByB = await asApp(B, async () => (await app.query(`SELECT
          (SELECT count(*) FROM public.inventory_locations WHERE company_id = $1)::int AS locations,
          (SELECT count(*) FROM public.inventory_location_balances WHERE company_id = $1)::int AS balances,
          (SELECT count(*) FROM public.inventory_lots WHERE company_id = $1)::int AS lots,
          (SELECT count(*) FROM public.inventory_reservations WHERE company_id = $1)::int AS reservations,
          (SELECT count(*) FROM public.inventory_blocks WHERE company_id = $1)::int AS blocks,
          (SELECT count(*) FROM public.inventory_settings WHERE company_id = $1)::int AS settings,
          (SELECT count(*) FROM public.inventory_stock_movements WHERE company_id = $1)::int AS movements`, [A.companyId])).rows[0]);
      expect(seenByB).toEqual({ locations: 0, balances: 0, lots: 0, reservations: 0, blocks: 0, settings: 0, movements: 0 });
      const writeIntoA = await errorOf(asApp(B, () => app.query(
        `INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by) VALUES ($1, $2, 'INVASAO', 'Invasão', 'teste')`, [A.tenantId, A.companyId],
      )));
      expect(writeIntoA).toMatchObject({ code: '42501' });
      const updateA = await asApp(B, async () => (await app.query("UPDATE public.inventory_locations SET name = 'Invasão' WHERE id = $1", [locations.backA])).rowCount);
      expect(updateA).toBe(0);
      // Depósito da A não serve para movimento/saldo na B (FK composta pela empresa).
      const crossFk = await errorOf(asApp(B, () => app.query(`INSERT INTO public.inventory_location_balances (tenant_id, company_id, location_id, product_id, created_by)
        VALUES ($1, $2, $3, $4, 'teste')`, [B.tenantId, B.companyId, locations.backA, items.ofB])));
      expect(crossFk).toMatchObject({ code: '23503' });
    });

    it('como dz23_app, UPDATE e DELETE no razão falham por privilégio (42501); concedendo de volta (controle), o gatilho recusa', async () => {
      expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
      const update = await errorOf(asApp(A, () => app.query("UPDATE public.inventory_stock_movements SET reason = 'adulterado' WHERE tenant_id = $1", [A.tenantId])));
      const remove = await errorOf(asApp(A, () => app.query('DELETE FROM public.inventory_stock_movements WHERE tenant_id = $1', [A.tenantId])));
      for (const error of [update, remove]) {
        expect(error.code).toBe('42501');
        expect(error.message).toMatch(/permission denied/u);
      }
      // Controle: o migrador devolve os dois privilégios por um instante; o gatilho de só-inserção recusa mesmo assim.
      await admin.query('GRANT UPDATE, DELETE ON TABLE public.inventory_stock_movements TO dz23_app');
      try {
        const guardedUpdate = await errorOf(asApp(A, () => app.query("UPDATE public.inventory_stock_movements SET reason = 'adulterado' WHERE tenant_id = $1", [A.tenantId])));
        const guardedDelete = await errorOf(asApp(A, () => app.query('DELETE FROM public.inventory_stock_movements WHERE tenant_id = $1', [A.tenantId])));
        for (const error of [guardedUpdate, guardedDelete]) {
          expect(error).toMatchObject({ code: '42501', message: 'DZ23_INVENTORY_APPEND_ONLY', hint: 'DZ23_INVENTORY_APPEND_ONLY' });
        }
      } finally {
        await admin.query('REVOKE UPDATE, DELETE ON TABLE public.inventory_stock_movements FROM dz23_app');
      }
      const privileges = await admin.query("SELECT has_table_privilege('dz23_app', 'public.inventory_stock_movements', 'UPDATE') AS upd, has_table_privilege('dz23_app', 'public.inventory_stock_movements', 'DELETE') AS del");
      expect(privileges.rows[0]).toEqual({ upd: false, del: false });
    });

    it('o gatilho recusa até o dono (dz23_migrator), inclusive TRUNCATE', async () => {
      for (const statement of ["UPDATE public.inventory_stock_movements SET reason = 'x' WHERE tenant_id = $1", 'DELETE FROM public.inventory_stock_movements WHERE tenant_id = $1']) {
        await admin.query('BEGIN');
        try {
          await adminScope(A);
          const error = await errorOf(admin.query(statement, [A.tenantId]));
          expect(error, statement).toMatchObject({ code: '42501', message: 'DZ23_INVENTORY_APPEND_ONLY' });
        } finally {
          await admin.query('ROLLBACK');
        }
      }
      const truncate = await errorOf(admin.query('TRUNCATE public.inventory_stock_movements'));
      expect(truncate).toMatchObject({ code: '42501', message: 'DZ23_INVENTORY_APPEND_ONLY' });
    });
  });

  /* ------------------------------------------------------------------------------------------------
   * 5. Serviço de depósitos com o repositório do Postgres.
   * ---------------------------------------------------------------------------------------------- */
  describe('serviço de depósitos com o Postgres (dz23_app, RLS)', () => {
    const ctxB = (): InventoryActorContext => ({ scope: B, actorId: 'estoquista-sintetico', audit: async () => undefined });

    it('cria com chave (replay), lista na ordem, recusa código e padrão repetidos, unidade de fora e acha o padrão', async () => {
      const service = new InventoryLocationService(postgresInventoryLocationBackend(database));
      const key = `chave-postgres-b1-${randomUUID()}`;
      const created = await service.createWithReplay(ctxB(), { businessUnitId: null, name: 'Central', code: 'central' }, key);
      expect(created.replayed).toBe(false);
      expect(created.location).toMatchObject({ businessUnitId: null, name: 'Central', code: 'CENTRAL', isDefaultForSales: false, active: true });
      expect(await service.createWithReplay(ctxB(), { businessUnitId: null, name: 'Central', code: 'CENTRAL' }, key)).toEqual({ location: created.location, replayed: true });
      const conflict = await service.create(ctxB(), { businessUnitId: null, name: 'Outro', code: 'CENTRAL' }, key).catch((error: unknown) => error);
      expect(conflict).toMatchObject({ code: 'INVENTORY_LOCATION_IDEMPOTENCY_CONFLICT', statusCode: 409 });
      const duplicate = await service.create(ctxB(), { businessUnitId: null, name: 'Outro', code: 'CENTRAL' }, `chave-postgres-b1-${randomUUID()}`).catch((error: unknown) => error);
      expect(duplicate).toMatchObject({ code: 'INVENTORY_LOCATION_CODE_DUPLICATE', statusCode: 409 });
      const secondDefault = await service.create(ctxB(), { businessUnitId: null, name: 'Outro', code: 'OUTRO', isDefaultForSales: true }, `chave-postgres-b1-${randomUUID()}`).catch((error: unknown) => error);
      expect(secondDefault).toMatchObject({ code: 'INVENTORY_LOCATION_DEFAULT_EXISTS', statusCode: 409 });
      const foreignUnit = await service.create(ctxB(), { businessUnitId: unit1, name: 'Loja da A', code: 'LOJA-A' }, `chave-postgres-b1-${randomUUID()}`).catch((error: unknown) => error);
      expect(foreignUnit).toMatchObject({ code: 'INVENTORY_LOCATION_BUSINESS_UNIT_NOT_FOUND', statusCode: 422 });
      expect((await service.list(B)).map((location) => location.code)).toEqual(['CENTRAL', 'PRINCIPAL']);
      expect((await service.defaultForSales(B, null)).id).toBe(locations.mainB);
      const missing = await service.defaultForSales(A, randomUUID()).catch((error: unknown) => error);
      expect(missing).toMatchObject({ code: 'INVENTORY_DEFAULT_LOCATION_MISSING', statusCode: 409 });
      const foreign = await service.get(B, locations.backA).catch((error: unknown) => error);
      expect(foreign).toMatchObject({ code: 'INVENTORY_LOCATION_NOT_FOUND', statusCode: 404 });
      const scope: InventoryScope = A;
      expect((await service.list(scope)).map((location) => location.code)).toEqual(['PRINCIPAL', 'FUNDOS', 'UN-LOJA1']);
    });
  });
});
