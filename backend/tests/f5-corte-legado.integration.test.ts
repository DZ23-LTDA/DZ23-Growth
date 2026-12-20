import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFiscalProductImportRepository } from '../api/src/fiscal-focus/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F5-L1 no Postgres real (migração 20261213001200_f5_corte_legado.sql), banco descartável dz23_f5_l1:
 *   - (1)(6) pedidos de compra abertos do JSON viram purchase_orders (mesmo id, legacy_source 'workspace', número da sequência,
 *     Rascunho → rascunho, Enviado → aguardando_aprovacao, nunca aprovado); fechados ficam só na leitura; os que não convertem
 *     vão ao relatório com o motivo; rodar de novo (down → up) não duplica ("já migrado");
 *   - (2) P-E6-e: a agenda antiga é convertida pela função da E2 (convertido / profissional_sem_vinculo) antes do corte;
 *   - o banco recusa INSERT/UPDATE/DELETE de purchases e calendar no JSON antigo como dz23_app (WORKSPACE_RESOURCE_MOVED, 42501);
 *     a remoção lógica de demonstração continua; tarefas não mudam; a leitura continua;
 *   - (3) PDV: gravar a coluna antiga em reais é recusado ao app; a de centavos calcula a antiga; o migrador conserva a regra antiga;
 *   - (4) turno sem terminal recusado (NOT NULL) e o terminal desativado continua recusado (gatilho que só confere);
 *   - (5) movimento de estoque sem depósito recusado ao app; CHECK saldo zero ⇒ valor zero validado;
 *   - importação de produtos da NF-e (F2-I2) não grava estoque (nenhum movimento, nenhum saldo, nenhuma "entrada da nota").
 * Tudo que muda o esquema roda numa transação desfeita no fim (o banco fica como estava).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261213001200_f5_corte_legado.sql';
const UP = readFileSync(new URL(NAME, scripts), 'utf8');
const DOWN = readFileSync(new URL(`down/${NAME}`, scripts), 'utf8');

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const SUPPLIER_A = randomUUID();
const CUSTOMER_A = randomUUID();
const SUPPLIER_B = randomUUID();
const PRODUCT_A = randomUUID();
const SERVICE_A = randomUUID();
const PRODUCT_B = randomUUID();
const LOCATION_A = randomUUID();
const LOCATION_B = randomUUID();
const TERMINAL_A = randomUUID();
const TERMINAL_OFF = randomUUID();
const PROFESSIONAL = `membro-f5l1-${randomUUID()}`;

type PgError = { code?: string; message?: string; constraint?: string; detail?: string; hint?: string };

describeWithDatabase('F5-L1: corte do caminho antigo no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F5-L1 SINTETICO', 'active')", [tenantId, `tenant-f5l1-${tenantId}`]);
    for (const company of [companyA, companyB]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F5-L1 SINTETICO', 'active')", [company, tenantId, `company-f5l1-${company}`]);
    }
    await admin.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')", [randomUUID(), tenantId, companyA, PROFESSIONAL]);
    for (const [id, company, roles, name] of [[SUPPLIER_A, companyA, ['supplier'], 'Fornecedor A SINTETICO'], [CUSTOMER_A, companyA, ['customer'], 'Cliente A SINTETICO'],
      [SUPPLIER_B, companyB, ['supplier'], 'Fornecedor B SINTETICO']] as const) {
      await admin.query(
        `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'pj', $4::text[], $5, 'dono', 'dono', 'dono')`, [id, tenantId, company, roles, name],
      );
    }
    for (const [id, company, type, sku] of [[PRODUCT_A, companyA, 'produto', 'L1-PROD-A'], [SERVICE_A, companyA, 'servico', 'L1-SERV-A'], [PRODUCT_B, companyB, 'produto', 'L1-PROD-B']] as const) {
      await admin.query(
        `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, format, name, sku, unit, sale_price, active, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, 'simples', $5, $6, $7, 10, true, 'dono', 'dono', 'dono')`,
        [id, tenantId, company, type, `Item ${sku} SINTETICO`, sku, type === 'servico' ? 'SV' : 'UN'],
      );
    }
    for (const [id, company] of [[LOCATION_A, companyA], [LOCATION_B, companyB]] as const) {
      await admin.query(
        `INSERT INTO public.inventory_locations (id, tenant_id, company_id, business_unit_id, code, name, is_default_for_sales, active, created_by, updated_by)
         VALUES ($1, $2, $3, NULL, 'PRINCIPAL', 'Depósito principal SINTETICO', true, true, 'dono', 'dono')`, [id, tenantId, company],
      );
    }
    for (const [id, code, active] of [[TERMINAL_A, 'L1-A', true], [TERMINAL_OFF, 'L1-OFF', false]] as const) {
      await admin.query(
        `INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, active, created_by, updated_by)
         VALUES ($1, $2, $3, NULL, $4, $5, $6, 'dono', 'dono')`, [id, tenantId, companyA, `Terminal ${code}`, code, active],
      );
    }
  }, 120_000);

  afterAll(async () => {
    await database?.close?.().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 120_000);

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  /** Transação do dz23_app no escopo da empresa, desfeita no fim. */
  async function asApp<T>(companyId: string, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', '', true)", [tenantId, companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
    }
  }

  /** Comando do app que pode falhar dentro da transação (volta ao ponto de salvamento). */
  async function appAttempt(statement: string, params: unknown[] = []): Promise<PgError> {
    await app.query('SAVEPOINT tentativa');
    const error = await errorOf(app.query(statement, params));
    await app.query(error.code === 'NO_ERROR' ? 'RELEASE SAVEPOINT tentativa' : 'ROLLBACK TO SAVEPOINT tentativa');
    return error;
  }

  /** Transação do migrador, desfeita no fim (mudança de esquema inclusive). */
  async function asMigratorRolledBack<T>(work: () => Promise<T>): Promise<T> {
    await admin.query('BEGIN');
    try {
      return await work();
    } finally {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
  }

  async function legacy(resource: string, data: Record<string, unknown>, companyId = companyA): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'dono', 'dono')`, [id, tenantId, companyId, resource, JSON.stringify(data)],
    );
    return id;
  }

  it('a migração está aplicada (estado do banco descartável)', async () => {
    const { rows } = await admin.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM pg_trigger WHERE tgname IN ('trg_workspace_records_f5_retired_resources', 'trg_pos_sales_money_readonly', 'trg_inventory_stock_movements_location_required', 'trg_pos_cash_registers_terminal_check') AND NOT tgisinternal",
    );
    expect(rows[0]!.n).toBe('4');
  });

  it('(1)(2)(6) down → JSON antigo → up: pedidos abertos e agendamentos migrados, o resto no relatório; rodar de novo não duplica', async () => {
    await asMigratorRolledBack(async () => {
      await admin.query(DOWN);
      const start = Date.parse('2026-12-20T13:00:00.000Z');
      const ids = {
        rascunho: await legacy('purchases', { number: 'PC-001', status: 'Rascunho', supplier: 'Fornecedor A', supplierId: SUPPLIER_A, productName: 'Parafuso SINTETICO', productId: PRODUCT_A, quantity: 2.5, unitCost: 12.34 }),
        enviado: await legacy('purchases', { number: 'PC-002', status: 'Enviado', supplierId: SUPPLIER_A, productId: PRODUCT_A, quantity: 3, unitCost: 0.5 }),
        recebido: await legacy('purchases', { number: 'PC-003', status: 'Recebido', supplierId: SUPPLIER_A, productId: PRODUCT_A, quantity: 1, unitCost: 1 }),
        semFornecedor: await legacy('purchases', { number: 'PC-004', status: 'Rascunho', supplier: 'Sem cadastro', productId: PRODUCT_A, quantity: 1, unitCost: 1 }),
        cliente: await legacy('purchases', { number: 'PC-005', status: 'Rascunho', supplierId: CUSTOMER_A, productId: PRODUCT_A, quantity: 1, unitCost: 1 }),
        servico: await legacy('purchases', { number: 'PC-006', status: 'Rascunho', supplierId: SUPPLIER_A, productId: SERVICE_A, quantity: 1, unitCost: 1 }),
        fracao: await legacy('purchases', { number: 'PC-007', status: 'Rascunho', supplierId: SUPPLIER_A, productId: PRODUCT_A, quantity: 1, unitCost: 1.005 }),
        outraEmpresa: await legacy('purchases', { number: 'PC-008', status: 'Rascunho', supplierId: SUPPLIER_A, productId: PRODUCT_B, quantity: 1, unitCost: 1 }, companyB),
        agendamento: await legacy('calendar', { title: 'Visita SINTETICO', professionalId: PROFESSIONAL, status: 'agendado', type: 'visita', startEpochMs: start, endEpochMs: start + 3_600_000 }),
        semVinculo: await legacy('calendar', { title: 'Demonstração', professionalId: 'exemplo-profissional', status: 'agendado', startEpochMs: start, endEpochMs: start + 3_600_000 }),
      };
      await admin.query(UP);

      const orders = await admin.query<{ id: string; status: string; legacy_source: string; number: string; total_cents: string; submitted_by: string | null; approved_at: string | null; location_id: string }>(
        'SELECT id::text, status, legacy_source, number, total_cents::text, submitted_by, approved_at::text, location_id::text FROM public.purchase_orders WHERE tenant_id = $1 ORDER BY sequence_number', [tenantId],
      );
      // Mesmo instante de criação (mesma transação): a numeração segue (criação, id) — por isso o teste compara pelo id.
      expect(new Map(orders.rows.map((row) => [row.id, [row.status, row.legacy_source, row.total_cents]]))).toEqual(new Map([
        // 2,5 × R$ 12,34 = 3085 centavos (exato); 3 × R$ 0,50 = 150.
        [ids.rascunho, ['rascunho', 'workspace', '3085']],
        [ids.enviado, ['aguardando_aprovacao', 'workspace', '150']],
      ]));
      expect(orders.rows.map((row) => row.number)).toEqual(['PC-000001', 'PC-000002']);
      // Ninguém aprova pela migração.
      expect(orders.rows.every((row) => row.approved_at === null && row.location_id === LOCATION_A)).toBe(true);
      expect(orders.rows.find((row) => row.id === ids.enviado)!.submitted_by).toBe('dono');
      expect(orders.rows.find((row) => row.id === ids.rascunho)!.submitted_by).toBeNull();
      const lines = await admin.query<{ qty: string; unit_price_cents: string; line_total_cents: string; description: string; purchase_unit: string }>(
        'SELECT qty::text, unit_price_cents::text, line_total_cents::text, description, purchase_unit FROM public.purchase_order_lines WHERE tenant_id = $1 AND order_id = $2', [tenantId, ids.rascunho],
      );
      expect(lines.rows).toEqual([{ qty: '2.500', unit_price_cents: '1234', line_total_cents: '3085', description: 'Parafuso SINTETICO', purchase_unit: 'UN' }]);
      const events = await admin.query<{ kind: string }>('SELECT kind FROM public.purchase_order_events WHERE tenant_id = $1 AND order_id = $2 ORDER BY occurred_at, kind', [tenantId, ids.enviado]);
      expect(events.rows.map((row) => row.kind).sort()).toEqual(['criado', 'enviado']);

      const appointment = await admin.query<{ id: string; legacy_record_id: string }>('SELECT id::text, legacy_record_id::text FROM public.appointments WHERE tenant_id = $1', [tenantId]);
      expect(appointment.rows.map((row) => row.legacy_record_id)).toEqual([ids.agendamento]);

      const report = async () => (await admin.query<{ company_id: string; counts: Record<string, number>; not_migrated: Array<{ tipo: string; registroAntigo: string; motivo: string }>; not_migrated_count: number }>(
        "SELECT company_id, counts, not_migrated, not_migrated_count FROM public.legacy_migration_reports WHERE tenant_id = $1 AND migration = '20261213001200' ORDER BY company_id", [tenantId],
      )).rows;
      const first = await report();
      const a = first.find((row) => row.company_id === companyA)!;
      const b = first.find((row) => row.company_id === companyB)!;
      expect(a.counts).toEqual({ pedidosMigrados: 2, pedidosJaMigrados: 0, pedidosNaoMigrados: 4, pedidosFechadosSoLeitura: 1, agendamentosMigrados: 1, agendamentosJaMigrados: 0, agendamentosNaoMigrados: 1 });
      expect(new Map(a.not_migrated.map((item) => [item.registroAntigo, `${item.tipo}:${item.motivo}`]))).toEqual(new Map([
        [ids.semFornecedor, 'pedido_de_compra:sem_fornecedor'], [ids.cliente, 'pedido_de_compra:fornecedor_invalido'],
        [ids.servico, 'pedido_de_compra:item_nao_e_produto'], [ids.fracao, 'pedido_de_compra:custo_invalido'],
        [ids.semVinculo, 'agendamento:profissional_sem_vinculo'],
      ]));
      expect(a.not_migrated_count).toBe(5);
      // Fornecedor de outra empresa: não converte (a pessoa não existe na empresa B).
      expect(b.counts).toMatchObject({ pedidosMigrados: 0, pedidosNaoMigrados: 1 });
      expect(b.not_migrated).toEqual([{ tipo: 'pedido_de_compra', registroAntigo: ids.outraEmpresa, motivo: 'fornecedor_invalido' }]);

      // Rodar de novo: nada duplica; os migrados aparecem como "já migrados".
      await admin.query(DOWN);
      await admin.query(UP);
      const again = (await report()).find((row) => row.company_id === companyA)!;
      expect(again.counts).toMatchObject({ pedidosMigrados: 0, pedidosJaMigrados: 2, agendamentosMigrados: 0, agendamentosJaMigrados: 1 });
      const count = await admin.query<{ n: string }>('SELECT count(*)::text AS n FROM public.purchase_orders WHERE tenant_id = $1', [tenantId]);
      expect(count.rows[0]!.n).toBe('2');
    });
  });

  it('(1) FIX-O9 A-01/A-02: unidade fora do formato não vira o depósito da empresa e valor extremo não derruba a migração', async () => {
    await asMigratorRolledBack(async () => {
      await admin.query(DOWN);
      const base = { status: 'Rascunho', supplierId: SUPPLIER_A, productId: PRODUCT_A, quantity: 1, unitCost: 1 };
      const ids = {
        // A-01: campo presente com formato estragado → não migra (antes caía no depósito sem unidade como "migrado").
        unidadeInvalida: await legacy('purchases', { ...base, number: 'PC-101', businessUnitId: 'nao-e-uuid' }),
        // Campo ausente ou vazio continua no depósito da empresa.
        unidadeVazia: await legacy('purchases', { ...base, number: 'PC-102', businessUnitId: '  ' }),
        // A-02: 999999999999 × R$ 999.999.999.999,99 passa do bigint (antes o erro abortava a migração inteira).
        extremo: await legacy('purchases', { ...base, number: 'PC-103', quantity: 999999999999, unitCost: 999999999999.99 }),
        normal: await legacy('purchases', { ...base, number: 'PC-104', quantity: 2, unitCost: 3.5 }),
      };
      await admin.query(UP);

      const orders = await admin.query<{ id: string; location_id: string; total_cents: string }>(
        'SELECT id::text, location_id::text, total_cents::text FROM public.purchase_orders WHERE tenant_id = $1', [tenantId],
      );
      expect(new Map(orders.rows.map((row) => [row.id, [row.location_id, row.total_cents]]))).toEqual(new Map([
        [ids.unidadeVazia, [LOCATION_A, '100']],
        [ids.normal, [LOCATION_A, '700']],
      ]));
      const report = (await admin.query<{ counts: Record<string, number>; not_migrated: Array<{ registroAntigo: string; motivo: string }> }>(
        "SELECT counts, not_migrated FROM public.legacy_migration_reports WHERE tenant_id = $1 AND company_id = $2 AND migration = '20261213001200'", [tenantId, companyA],
      )).rows[0]!;
      expect(report.counts).toMatchObject({ pedidosMigrados: 2, pedidosNaoMigrados: 2 });
      expect(new Map(report.not_migrated.map((item) => [item.registroAntigo, item.motivo]))).toEqual(new Map([
        [ids.unidadeInvalida, 'unidade_invalida'], [ids.extremo, 'dados_invalidos'],
      ]));
    });
  });

  it('o banco recusa gravar purchases e calendar no JSON antigo como dz23_app; demonstração e tarefas seguem; leitura continua', async () => {
    const old = await legacy('calendar', { title: 'Compromisso antigo SINTETICO', status: 'agendado' });
    const demo = await legacy('purchases', { number: 'PC-DEMO', status: 'Rascunho', __demo: true });
    try {
      await asApp(companyA, async () => {
        for (const resource of ['purchases', 'calendar']) {
          const insert = await appAttempt(
            "INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, $4, '{}'::jsonb, 'dono', 'dono')",
            [randomUUID(), tenantId, companyA, resource],
          );
          expect(insert, resource).toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
          expect(insert.hint, resource).toBe(resource === 'purchases' ? 'Use /api/purchases/orders.' : 'Use /api/appointments.');
        }
        expect(await appAttempt("UPDATE public.workspace_records SET data = data || '{\"title\":\"x\"}'::jsonb WHERE id = $1", [old])).toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
        expect(await appAttempt('UPDATE public.workspace_records SET deleted_at = now() WHERE id = $1', [old])).toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
        expect(await appAttempt("UPDATE public.workspace_records SET resource = 'tasks' WHERE id = $1", [old])).toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
        // Remoção lógica de demonstração (só deleted_at) continua; tarefas não mudam; a leitura continua.
        expect(await appAttempt('UPDATE public.workspace_records SET deleted_at = now() WHERE id = $1', [demo])).toEqual({ code: 'NO_ERROR' });
        expect(await appAttempt(
          "INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'tasks', '{\"title\":\"Tarefa SINTETICO\"}'::jsonb, 'dono', 'dono')",
          [randomUUID(), tenantId, companyA],
        )).toEqual({ code: 'NO_ERROR' });
        const read = await app.query<{ id: string }>("SELECT id::text FROM public.workspace_records WHERE resource = 'calendar' AND id = $1", [old]);
        expect(read.rows).toEqual([{ id: old }]);
      });
    } finally {
      await admin.query('DELETE FROM public.workspace_records WHERE id = ANY($1::uuid[])', [[old, demo]]);
    }
  });

  it('(3) PDV: a coluna em reais é só leitura para o app; a de centavos calcula a antiga; o migrador conserva a regra antiga', async () => {
    await asApp(companyA, async () => {
      const refused = await appAttempt(
        "INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount, opened_at, created_by) VALUES ($1, $2, $3, $4, 'Caixa', 'aberto', 10.50, now(), 'dono')",
        [randomUUID(), tenantId, companyA, TERMINAL_A],
      );
      expect(refused).toMatchObject({ code: '42501', message: 'POS_LEGACY_MONEY_COLUMN_READ_ONLY' });
      const id = randomUUID();
      expect(await appAttempt(
        "INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount_cents, opened_at, created_by) VALUES ($1, $2, $3, $4, 'Caixa', 'aberto', 1050, now(), 'dono')",
        [id, tenantId, companyA, TERMINAL_A],
      )).toEqual({ code: 'NO_ERROR' });
      const row = await app.query<{ initial_amount: string; initial_amount_cents: string }>('SELECT initial_amount::text, initial_amount_cents::text FROM public.pos_cash_registers WHERE id = $1', [id]);
      expect(row.rows[0]).toEqual({ initial_amount: '10.50', initial_amount_cents: '1050' });
      expect(await appAttempt('UPDATE public.pos_cash_registers SET expected_amount = 20 WHERE id = $1', [id])).toMatchObject({ code: '42501', message: 'POS_LEGACY_MONEY_COLUMN_READ_ONLY' });
      expect(await appAttempt('UPDATE public.pos_cash_registers SET expected_amount_cents = 2001 WHERE id = $1', [id])).toEqual({ code: 'NO_ERROR' });
      const updated = await app.query<{ expected_amount: string }>('SELECT expected_amount::text FROM public.pos_cash_registers WHERE id = $1', [id]);
      expect(updated.rows[0]!.expected_amount).toBe('20.01');
    });
    await asMigratorRolledBack(async () => {
      // As tabelas antigas do PDV não têm política do migrador (FORCE): desligado só nesta transação desfeita.
      await admin.query('ALTER TABLE public.pos_cash_registers NO FORCE ROW LEVEL SECURITY');
      const id = randomUUID();
      await admin.query(
        "INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount, opened_at, created_by) VALUES ($1, $2, $3, $4, 'Caixa', 'aberto', 7.25, now(), 'migrador')",
        [id, tenantId, companyA, TERMINAL_A],
      );
      const row = await admin.query<{ cents: string }>('SELECT initial_amount_cents::text AS cents FROM public.pos_cash_registers WHERE id = $1', [id]);
      expect(row.rows[0]!.cents).toBe('725');
    });
  });

  it('(4) PDV: turno sem terminal é recusado (NOT NULL, sem "Caixa 1" automático) e terminal desativado continua recusado', async () => {
    await asMigratorRolledBack(async () => {
      // As tabelas antigas do PDV não têm política do migrador (FORCE): desligado só nesta transação desfeita.
      await admin.query('ALTER TABLE public.pos_cash_registers NO FORCE ROW LEVEL SECURITY');
      await admin.query('SAVEPOINT a');
      const missing = await errorOf(admin.query(
        "INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, operator, status, initial_amount_cents, opened_at, created_by) VALUES ($1, $2, $3, 'Caixa', 'aberto', 0, now(), 'migrador')",
        [randomUUID(), tenantId, companyA],
      ));
      expect(missing).toMatchObject({ code: '23502' });
      await admin.query('ROLLBACK TO SAVEPOINT a');
      const off = await errorOf(admin.query(
        "INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount_cents, opened_at, created_by) VALUES ($1, $2, $3, $4, 'Caixa', 'aberto', 0, now(), 'migrador')",
        [randomUUID(), tenantId, companyA, TERMINAL_OFF],
      ));
      expect(off).toMatchObject({ code: '23514', message: 'POS_TERMINAL_INACTIVE' });
      await admin.query('ROLLBACK TO SAVEPOINT a');
      const created = await admin.query<{ n: string }>("SELECT count(*)::text AS n FROM public.pos_terminals WHERE tenant_id = $1 AND is_legacy_default", [tenantId]);
      expect(created.rows[0]!.n).toBe('0');
    });
  });

  it('(5) estoque: movimento novo sem depósito é recusado ao app; o CHECK saldo zero ⇒ valor zero está validado', async () => {
    await asApp(companyA, async () => {
      const refused = await appAttempt(
        `INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, reason, effect_key, created_by, created_at)
         VALUES ($1, $2, $3, $4, 'entry', 1, 0, 1, 'teste', $5, 'dono', now())`, [randomUUID(), tenantId, companyA, PRODUCT_A, `l1:${randomUUID()}`],
      );
      expect(refused).toMatchObject({ code: '23514', message: 'INVENTORY_LOCATION_REQUIRED' });
    });
    const check = await admin.query<{ convalidated: boolean; def: string }>(
      "SELECT convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.inventory_item_stock'::regclass AND conname = 'inventory_item_stock_zero_value_check'",
    );
    expect(check.rows).toEqual([{ convalidated: true, def: 'CHECK (((stock > (0)::numeric) OR (stock_value_cents = 0)))' }]);
    await asMigratorRolledBack(async () => {
      const bad = await errorOf(admin.query(
        "INSERT INTO public.inventory_item_stock (tenant_id, company_id, product_id, item_id, stock, stock_value_cents) VALUES ($1, $2, $3, $3, 0, 500)",
        [tenantId, companyA, PRODUCT_A],
      ));
      expect(bad).toMatchObject({ code: '23514', constraint: 'inventory_item_stock_zero_value_check' });
    });
  });

  it('importação de produtos da NF-e (F2-I2) não grava estoque: nenhum movimento, nenhum saldo, nenhuma entrada da nota', async () => {
    const accessKey = `35${Date.now().toString().padStart(42, '0')}`.slice(0, 44);
    const counts = async () => (await admin.query<{ movements: string; balances: string; item_stock: string; entries: string }>(
      `SELECT (SELECT count(*) FROM public.inventory_stock_movements WHERE tenant_id = $1)::text AS movements,
              (SELECT count(*) FROM public.inventory_location_balances WHERE tenant_id = $1)::text AS balances,
              (SELECT count(*) FROM public.inventory_item_stock WHERE tenant_id = $1)::text AS item_stock,
              (SELECT count(*) FROM public.purchase_xml_entries WHERE tenant_id = $1)::text AS entries`, [tenantId],
    )).rows[0]!;
    const before = await counts();
    const importer = new DrizzleFiscalProductImportRepository(database, async () => undefined);
    const result = await importer.import({ tenantId, companyId: companyA, actorId: 'dono', requestId: 'req-l1' }, accessKey, [
      { itemNumber: 1, sku: 'L1-NOTA-1', name: 'Produto da nota SINTETICO', quantity: 4, unitPrice: 2.5, unit: 'UN' },
    ]);
    expect(result).toMatchObject({ created: 1, updated: 0, replayed: false });
    expect(await counts()).toEqual(before);
    const item = await admin.query<{ cost_price: string }>("SELECT cost_price::text FROM public.catalog_items WHERE tenant_id = $1 AND sku = 'L1-NOTA-1'", [tenantId]);
    expect(item.rows).toHaveLength(1);
    const replay = await importer.import({ tenantId, companyId: companyA, actorId: 'dono', requestId: 'req-l1b' }, accessKey, [
      { itemNumber: 1, sku: 'L1-NOTA-1', name: 'Produto da nota SINTETICO', quantity: 4, unitPrice: 2.5, unit: 'UN' },
    ]);
    expect(replay).toMatchObject({ replayed: true });
    expect(await counts()).toEqual(before);
  });
});
