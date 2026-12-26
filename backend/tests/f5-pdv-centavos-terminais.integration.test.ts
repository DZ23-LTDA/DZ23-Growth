import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PosRepository } from '../api/src/pos/index.js';
import { PostgresTerminalRepository, TerminalService, postgresTerminalBackend } from '../api/src/pos/terminals/index.js';
import { undoLaterF5Migrations } from './helpers/f5-downs-posteriores.js';
import { validEnv } from './helpers/env.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';

/*
 * F5-L1 (corte do legado, 20261213001200) — o que mudou neste arquivo (antigo → novo):
 *   - convivência reais ↔ centavos para o app → o app grava SÓ centavos; gravar a coluna antiga em reais é recusado
 *     (POS_LEGACY_MONEY_COLUMN_READ_ONLY, 42501); a regra antiga (só a antiga → calcula a nova; as duas → batem) fica só
 *     para o migrador (manutenção e down/), provada numa transação desfeita;
 *   - turno sem terminal ganhava o "Caixa 1" pelo gatilho → terminal_id NOT NULL (23502), sem gatilho de preenchimento; o
 *     "Caixa 1" do caminho antigo é criado pelo serviço (PosRepository → ShiftService), inclusive na corrida;
 *   - as preparações gravam o turno com um terminal SINTETICO da unidade (fixtures) e o dinheiro em centavos;
 *   - os ciclos down → up da D1 rodam antes o down/ do corte (ordem inversa) e o ciclo completo sobe o corte de novo.
 *
 * F5-D1 no Postgres real (migração 20261213000300_f5_pdv_centavos_terminais.sql), banco descartável dz23_f5_d1:
 *   - convivência reais ↔ centavos pelo gatilho (só a antiga, só a nova, as duas divergentes), no app (dz23_app, RLS);
 *   - o caminho antigo do PDV (PosRepository, sem edição) continua gravando e as colunas novas acompanham; abre turno e
 *     ganha o "Caixa 1" da unidade; com SÓ o caminho antigo, no máximo um turno aberto por unidade/empresa — inclusive em
 *     corrida de duas conexões numa unidade que ainda não tinha "Caixa 1";
 *   - índice "um turno aberto ou em fechamento por terminal"; dois terminais da mesma unidade abrem juntos; terminal
 *     sempre da unidade do turno;
 *   - pos_settings nasce com venda offline desligada; pos_shift_events e pos_shift_closing_lines só-inserção (sem
 *     privilégio para o app e gatilho até para o dono); empresa B não vê nem grava terminal/evento da A;
 *   - sobre dado existente (numa transação desfeita no fim: down → dado no formato antigo → up): backfill exato de centavos,
 *     "Caixa 1" por unidade ligando os turnos antigos, troco inferido só com dinheiro, relatório da migração; fração de
 *     centavo para a migração;
 *   - ciclo up → down → up com as colunas antigas intactas e os dois índices antigos de volta; o down recusa quando
 *     perderia dado.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
// FIX-F5-O1: arquivo sumido FALHA (antes virava '' e o teste rodava sem a migração).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261213000300_f5_pdv_centavos_terminais.sql', scriptsDir));
const downSql = read(new URL('down/20261213000300_f5_pdv_centavos_terminais.sql', scriptsDir));
// F5-L1 (RW9): o corte do legado (20261213001200) depende da D1 (troca os gatilhos dela e põe terminal_id NOT NULL). Nos
// ciclos down → up da D1, o down/ do corte roda ANTES (ordem inversa, pelo ajudante dos downs posteriores — junção O9) e, no
// ciclo completo, o corte sobe de novo no fim.
const cutUpSql = read(new URL('20261213001200_f5_corte_legado.sql', scriptsDir));

const tenantId = randomUUID();
const companies = { a: randomUUID(), b: randomUUID(), flow: randomUUID() };
const suffix = randomUUID().replaceAll('-', '').slice(0, 6).toUpperCase();
const units = {
  u1: { id: randomUUID(), code: `L1${suffix}` },
  u2: { id: randomUUID(), code: `L2${suffix}` },
  u3: { id: randomUUID(), code: `L3${suffix}` },
  u4: { id: randomUUID(), code: `L4${suffix}` },
};
const CORTE = randomUUID();
const ALL_UNIT_IDS = Object.values(units).map((unit) => unit.id);
const OLD_TABLES = ['pos_cash_registers', 'pos_cash_movements', 'pos_sales', 'pos_sale_items', 'pos_sale_payments'] as const;
const caixa1Id = (company: string, unit: string | null) =>
  `md5('dz23:f5:pos-terminal-caixa-1:v1|' || '${tenantId}' || '|' || '${company}' || '|' || '${unit ?? ''}')::uuid`;

type PgError = { code?: string; message?: string; constraint?: string; hint?: string; detail?: string };

describeWithDatabase('F5-D1: PDV em centavos, terminais e eventos do turno (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const app2 = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let pos: PosRepository;
  /** F5-L1: terminal SINTETICO de cada (empresa, unidade) das preparações (chave `empresa|unidade`). */
  const fixtureTerminals: Record<string, string> = {};

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await app2.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    pos = new PosRepository(database);
    await cleanup();
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F5-D1', 'active')", [tenantId, `tenant-f5d1-${tenantId}`]);
    for (const [key, companyId] of Object.entries(companies)) {
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F5-D1', 'active')",
        [companyId, tenantId, `empresa-f5d1-${key}-${companyId}`]);
    }
    await asApp(companies.a, async () => {
      for (const unit of Object.values(units)) {
        await app.query(
          "INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'ACTIVE', 'teste:f5d1', now(), now())",
          [unit.id, tenantId, companies.a, unit.code, `Unidade ${unit.code}`],
        );
      }
    }, { commit: true });
    // F5-L1: um terminal SINTETICO por unidade da A (e um sem unidade na A e na B) para as preparações que gravam turno
    // direto no banco (terminal_id NOT NULL; o banco não cria mais o "Caixa 1").
    await asApp(companies.a, async () => {
      for (const [key, unit] of [...Object.entries(units).map(([name, value]) => [name, value.id] as const), ['none', null] as const]) {
        fixtureTerminals[`${companies.a}|${unit ?? ''}`] = await insertTerminal(app, { unit, code: `FX-${key.toUpperCase()}-${suffix}` });
      }
    }, { commit: true });
    await asApp(companies.b, async () => {
      fixtureTerminals[`${companies.b}|`] = await insertTerminal(app, { company: companies.b, unit: null, code: `FX-B-${suffix}` });
    }, { commit: true, units: [] });
    await admin.query(
      "INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Corte SINTETICO', $4, 25.50, 'dono')",
      [CORTE, tenantId, companies.flow, `CORTE-${randomUUID()}`],
    );
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app2.end();
    await app.end();
    await admin.end();
  });

  /** Apaga o que este arquivo gravou (o dono desliga o FORCE e os gatilhos de só-inserção só nesta transação). */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      await admin.query('ALTER TABLE public.business_units NO FORCE ROW LEVEL SECURITY');
      const history = (await admin.query("SELECT to_regclass('public.pos_shift_events') IS NOT NULL AS present")).rows[0].present as boolean;
      if (history) {
        for (const table of ['pos_shift_events', 'pos_shift_closing_lines']) {
          await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
          await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
          await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        }
        await admin.query('DELETE FROM public.pos_settings WHERE tenant_id = $1', [tenantId]);
      }
      for (const table of ['pos_sale_sales_sync', 'pos_sale_integration_outbox', 'pos_finance_ledger_entries', 'pos_cash_movements', 'pos_sale_payments',
        'pos_sale_items', 'inventory_stock_movements', 'pos_sales', 'pos_finalize_idempotency', 'pos_cash_registers']) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      }
      if (history) await admin.query('DELETE FROM public.pos_terminals WHERE tenant_id = $1', [tenantId]);
      // Junção F5 onda 1: depósitos do teste da FK do depósito padrão (depois dos terminais que apontam para eles).
      await admin.query('DELETE FROM public.inventory_locations WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.legacy_migration_reports WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.business_units WHERE tenant_id = $1', [tenantId]);
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
      await admin.query('ALTER TABLE public.business_units FORCE ROW LEVEL SECURITY');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await deleteSalesDocumentsOfTenant(admin, tenantId, { extraStatements: [['DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]]] });
    await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('BEGIN');
    try {
      const ledgerTables = ['fin_ledger_entries', 'fin_settlements', 'fin_installments', 'fin_allocations', 'fin_documents'];
      for (const table of ledgerTables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of ledgerTables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of ledgerTables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers', 'fin_categories', 'companies']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  /** Transação do app com o escopo dado (empresa e unidades da sessão). */
  async function asApp<T>(company: string, work: () => Promise<T>, options: { commit?: boolean; units?: string[]; client?: Client } = {}): Promise<T> {
    const client = options.client ?? app;
    await client.query('BEGIN');
    try {
      await client.query(
        "SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', $3, true)",
        [tenantId, company, (options.units ?? ALL_UNIT_IDS).join(',')],
      );
      const result = await work();
      await client.query(options.commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }

  const one = async <T>(client: Client, text: string, params: unknown[] = []): Promise<T> => (await client.query(text, params)).rows[0] as T;

  /**
   * Turno gravado direto no banco. F5-L1: sem `terminal`, usa o terminal SINTETICO da (empresa, unidade); `terminal: null`
   * grava sem terminal (o banco recusa: NOT NULL). `initial` grava a coluna antiga em reais (só o migrador pode).
   */
  async function insertRegister(client: Client, values: { company?: string; unit?: string | null; status?: string; terminal?: string | null; initial?: string; initialCents?: number }): Promise<string> {
    const id = randomUUID();
    const company = values.company ?? companies.a;
    const unit = values.unit ?? null;
    const terminal = values.terminal === undefined ? (fixtureTerminals[`${company}|${unit ?? ''}`] ?? null) : values.terminal;
    await client.query(
      `INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, closed_at, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Operadora SINTETICO', $6, $7, $8, now(), CASE WHEN $6 IN ('fechado', 'divergente') THEN now() END, 'teste:f5d1')`,
      [id, tenantId, company, unit, terminal, values.status ?? 'aberto', values.initial ?? null, values.initialCents ?? null],
    );
    return id;
  }

  /** O erro de um comando dentro da transação aberta, sem perdê-la (SAVEPOINT). */
  async function refusedInSavepoint(client: Client, work: () => Promise<unknown>): Promise<PgError> {
    await client.query('SAVEPOINT recusa_l1');
    const error = await errorOf(work());
    await client.query('ROLLBACK TO SAVEPOINT recusa_l1');
    return error;
  }

  /** "Caixa 1" do caminho antigo na unidade, criado pelo serviço (PosRepository → ShiftService), como a rota antiga fazia. */
  async function ensureLegacyCaixa1(company: string, unit: string | null): Promise<string> {
    const scope = { tenantId, companyId: company, businessUnitIds: unit ? [unit] : [] };
    await pos.openRegister(scope, { operator: 'Operadora SINTETICO', initialAmount: 0, actorId: 'user-operadora', ...(unit ? { businessUnitId: unit } : {}) })
      .catch((error: { code?: string }) => {
        if (error.code !== 'POS_REGISTER_ALREADY_OPEN') throw error;
      });
    return (await one<{ id: string }>(admin, `SELECT ${caixa1Id(company, unit)}::text AS id`)).id;
  }

  /** O corte (001200) está aplicado? (o gatilho que deixa a coluna antiga só leitura existe) */
  async function cutApplied(): Promise<boolean> {
    return (await one<{ n: number }>(admin, "SELECT count(*)::int AS n FROM pg_catalog.pg_trigger WHERE tgname = 'trg_pos_cash_registers_money_readonly' AND NOT tgisinternal")).n === 1;
  }

  async function insertTerminal(client: Client, values: { company?: string; unit?: string | null; code: string }): Promise<string> {
    const id = randomUUID();
    await client.query(
      `INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'teste:f5d1', 'teste:f5d1')`,
      [id, tenantId, values.company ?? companies.a, values.unit ?? null, `Terminal ${values.code}`, values.code],
    );
    return id;
  }

  /* ------------------------------------------------------------------------------------------------
   * Convivência reais ↔ centavos (gatilho), como dz23_app
   * ---------------------------------------------------------------------------------------------- */

  // F5-L1 (antigo → novo): "escrever só a coluna antiga calcula a nova" valia para o app até o corte. Agora o app que grava a
  // coluna antiga em reais é recusado (INSERT e UPDATE, nas tabelas do PDV); a regra antiga continua só para o migrador
  // (manutenção e down/) — inclusive o 0,1 + 0,2 do JavaScript virando 30 centavos.
  it('F5-L1: o app que grava a coluna antiga em reais é recusado (INSERT e UPDATE); só o migrador calcula a nova a partir da antiga (0,1 + 0,2 → 30 centavos)', async () => {
    const readOnly = { code: '42501', message: 'POS_LEGACY_MONEY_COLUMN_READ_ONLY', hint: 'DZ23_POS_LEGACY_MONEY_COLUMN_READ_ONLY' };
    await asApp(companies.a, async () => {
      const onInsert = await refusedInSavepoint(app, () => insertRegister(app, { unit: units.u4.id, status: 'fechado', initial: '12.34' }));
      expect(onInsert).toMatchObject(readOnly);
      expect(onInsert.detail).toContain('pos_cash_registers.initial_amount');
      expect(onInsert.detail).toContain('initial_amount_cents');
      const register = await insertRegister(app, { unit: units.u4.id, status: 'fechado', initialCents: 1234 });
      expect(await refusedInSavepoint(app, () => app.query('UPDATE public.pos_cash_registers SET expected_amount = 50.10 WHERE id = $1', [register]))).toMatchObject(readOnly);
      const sale = randomUUID();
      expect(await refusedInSavepoint(app, () => app.query(
        `INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, discount, subtotal, total, status) VALUES ($1, $2, $3, $4, $5, 0, $6, $6, 'concluida')`,
        [sale, tenantId, companies.a, units.u4.id, register, 0.1 + 0.2]))).toMatchObject(readOnly);
      await app.query(
        `INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, discount_cents, subtotal_cents, total_cents, status) VALUES ($1, $2, $3, $4, $5, 0, 30, 30, 'concluida')`,
        [sale, tenantId, companies.a, units.u4.id, register]);
      expect(await refusedInSavepoint(app, () => app.query('UPDATE public.pos_sales SET total = 0.31 WHERE id = $1', [sale]))).toMatchObject(readOnly);
      for (const [label, statement] of [
        ['item', "INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, unit_price, quantity) VALUES ($1, $2, $3, $4, 'p', 'Item', 0.30, 1)"],
        ['pagamento', "INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount) VALUES ($1, $2, $3, $4, 'pix', 0.30)"],
      ] as const) {
        expect(await refusedInSavepoint(app, () => app.query(statement, [randomUUID(), tenantId, companies.a, sale])), label).toMatchObject(readOnly);
      }
      expect(await refusedInSavepoint(app, () => app.query(
        "INSERT INTO public.pos_cash_movements (id, tenant_id, company_id, business_unit_id, register_id, type, amount, operator) VALUES ($1, $2, $3, $4, $5, 'suprimento', 0.10, 'Operadora')",
        [randomUUID(), tenantId, companies.a, units.u4.id, register]))).toMatchObject(readOnly);
      // Pelos centavos, o app grava e o banco calcula a antiga (exata).
      expect(await one(app, 'SELECT initial_amount::text AS reais, total::text AS total FROM public.pos_cash_registers AS r JOIN public.pos_sales AS s ON s.register_id = r.id WHERE r.id = $1', [register]))
        .toEqual({ reais: '12.34', total: '0.30' });
    });

    // O migrador conserva a regra da D1 (só a antiga → calcula a nova), numa transação desfeita no fim.
    await admin.query('BEGIN');
    try {
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      await admin.query('ALTER TABLE public.business_units NO FORCE ROW LEVEL SECURITY');
      const register = await insertRegister(admin, { unit: units.u4.id, status: 'fechado', initial: '12.34' });
      expect(await one(admin, 'SELECT initial_amount::text AS reais, initial_amount_cents::int AS cents FROM public.pos_cash_registers WHERE id = $1', [register]))
        .toEqual({ reais: '12.34', cents: 1234 });
      await admin.query('UPDATE public.pos_cash_registers SET expected_amount = 50.10, informed_amount = 50.00, difference = -0.10 WHERE id = $1', [register]);
      expect(await one(admin, 'SELECT expected_amount_cents::int AS e, informed_amount_cents::int AS i, difference_cents::int AS d FROM public.pos_cash_registers WHERE id = $1', [register]))
        .toEqual({ e: 5010, i: 5000, d: -10 });
      await admin.query('UPDATE public.pos_cash_registers SET expected_amount = NULL, informed_amount = NULL, difference = NULL WHERE id = $1', [register]);
      expect(await one(admin, 'SELECT expected_amount_cents AS e, informed_amount_cents AS i, difference_cents AS d FROM public.pos_cash_registers WHERE id = $1', [register]))
        .toEqual({ e: null, i: null, d: null });
      const sale = randomUUID();
      await admin.query(
        `INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, discount, subtotal, total, status) VALUES ($1, $2, $3, $4, $5, 0, $6, $6, 'concluida')`,
        [sale, tenantId, companies.a, units.u4.id, register, 0.1 + 0.2]);
      await admin.query("INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, unit_price, quantity) VALUES ($1, $2, $3, $4, 'p', 'Item', 0.30, 1)",
        [randomUUID(), tenantId, companies.a, sale]);
      await admin.query("INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount) VALUES ($1, $2, $3, $4, 'pix', 0.30)",
        [randomUUID(), tenantId, companies.a, sale]);
      await admin.query(
        "INSERT INTO public.pos_cash_movements (id, tenant_id, company_id, business_unit_id, register_id, type, amount, operator) VALUES ($1, $2, $3, $4, $5, 'suprimento', 0.10, 'Operadora')",
        [randomUUID(), tenantId, companies.a, units.u4.id, register]);
      expect(await one(admin, 'SELECT total::text AS total, total_cents::int AS cents, change_cents::int AS change FROM public.pos_sales WHERE id = $1', [sale]))
        .toEqual({ total: '0.30', cents: 30, change: 0 });
      expect(await one(admin, 'SELECT unit_price_cents::int AS price, discount::text AS discount, discount_cents::int AS discount_cents FROM public.pos_sale_items WHERE sale_id = $1', [sale]))
        .toEqual({ price: 30, discount: '0.00', discount_cents: 0 });
      expect(await one(admin, 'SELECT amount_cents::int AS cents FROM public.pos_sale_payments WHERE sale_id = $1', [sale])).toEqual({ cents: 30 });
      expect(await one(admin, 'SELECT amount_cents::int AS cents FROM public.pos_cash_movements WHERE register_id = $1', [register])).toEqual({ cents: 10 });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('escrever a nova mantém a antiga igual (inclusive no UPDATE e com sinal)', async () => {
    await asApp(companies.a, async () => {
      const register = await insertRegister(app, { unit: units.u4.id, status: 'fechado', initialCents: 999 });
      expect(await one(app, 'SELECT initial_amount::text AS reais FROM public.pos_cash_registers WHERE id = $1', [register])).toEqual({ reais: '9.99' });
      await app.query('UPDATE public.pos_cash_registers SET expected_amount_cents = 150055, informed_amount_cents = 150050, difference_cents = -5 WHERE id = $1', [register]);
      expect(await one(app, 'SELECT expected_amount::text AS e, informed_amount::text AS i, difference::text AS d FROM public.pos_cash_registers WHERE id = $1', [register]))
        .toEqual({ e: '1500.55', i: '1500.50', d: '-0.05' });
      const sale = randomUUID();
      await app.query(
        `INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, discount_cents, subtotal_cents, total_cents, change_cents, status)
         VALUES ($1, $2, $3, $4, $5, 100, 2650, 2550, 450, 'concluida')`,
        [sale, tenantId, companies.a, units.u4.id, register],
      );
      await app.query(
        "INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, unit_price_cents, quantity, discount_cents) VALUES ($1, $2, $3, $4, 'p', 'Item', 1325, 2, 0)",
        [randomUUID(), tenantId, companies.a, sale],
      );
      await app.query("INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount_cents) VALUES ($1, $2, $3, $4, 'dinheiro', 3000)",
        [randomUUID(), tenantId, companies.a, sale]);
      expect(await one(app, 'SELECT discount::text AS d, subtotal::text AS s, total::text AS t FROM public.pos_sales WHERE id = $1', [sale]))
        .toEqual({ d: '1.00', s: '26.50', t: '25.50' });
      expect(await one(app, 'SELECT unit_price::text AS p, discount::text AS d FROM public.pos_sale_items WHERE sale_id = $1', [sale])).toEqual({ p: '13.25', d: '0.00' });
      expect(await one(app, 'SELECT amount::text AS a FROM public.pos_sale_payments WHERE sale_id = $1', [sale])).toEqual({ a: '30.00' });
      // Valor que não cabe em numeric(12,2) é recusado (nada é truncado em silêncio).
      await app.query('SAVEPOINT grande');
      expect((await errorOf(app.query('UPDATE public.pos_cash_registers SET expected_amount_cents = 1000000000000 WHERE id = $1', [register]))).code).toBe('22003');
      await app.query('ROLLBACK TO SAVEPOINT grande');
    });
  });

  // F5-L1 (antigo → novo): para o app, as duas colunas juntas (iguais ou divergentes) são recusadas porque a antiga é só
  // leitura; a conferência "as duas divergentes → POS_MONEY_COLUMNS_DIVERGENT; iguais passam" continua para o migrador.
  it('F5-L1: as duas colunas juntas — o app é recusado mesmo com valores iguais; para o migrador, divergentes são recusadas (POS_MONEY_COLUMNS_DIVERGENT) e iguais passam', async () => {
    await asApp(companies.a, async () => {
      for (const initialCents of [100, 101]) {
        expect(await refusedInSavepoint(app, () => insertRegister(app, { unit: units.u4.id, status: 'fechado', initial: '1.00', initialCents })), String(initialCents))
          .toMatchObject({ code: '42501', message: 'POS_LEGACY_MONEY_COLUMN_READ_ONLY' });
      }
    });
    await admin.query('BEGIN');
    try {
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      await admin.query('ALTER TABLE public.business_units NO FORCE ROW LEVEL SECURITY');
      const insert = await refusedInSavepoint(admin, () => insertRegister(admin, { unit: units.u4.id, status: 'fechado', initial: '1.00', initialCents: 101 }));
      expect(insert).toMatchObject({ code: '23514', message: 'POS_MONEY_COLUMNS_DIVERGENT', hint: 'DZ23_POS_MONEY_COLUMNS_DIVERGENT' });
      expect(insert.detail).toContain('pos_cash_registers.initial_amount');
      const register = await insertRegister(admin, { unit: units.u4.id, status: 'fechado', initial: '1.00', initialCents: 100 });
      const update = await refusedInSavepoint(admin, () => admin.query('UPDATE public.pos_cash_registers SET expected_amount = 2.00, expected_amount_cents = 201 WHERE id = $1', [register]));
      expect(update).toMatchObject({ code: '23514', message: 'POS_MONEY_COLUMNS_DIVERGENT' });
      await admin.query('UPDATE public.pos_cash_registers SET expected_amount = 2.00, expected_amount_cents = 200 WHERE id = $1', [register]);
      expect(await one(admin, 'SELECT expected_amount::text AS e, expected_amount_cents::int AS c FROM public.pos_cash_registers WHERE id = $1', [register])).toEqual({ e: '2.00', c: 200 });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  /* ------------------------------------------------------------------------------------------------
   * Caminho antigo do PDV (PosRepository, sem edição) e terminal do turno
   * ---------------------------------------------------------------------------------------------- */

  it('caminho antigo continua gravando e a coluna nova acompanha (abrir, vender em dinheiro, sangria, fechar, reabrir)', async () => {
    const scope = { tenantId, companyId: companies.flow };
    const register = await pos.openRegister(scope, { operator: 'Operadora SINTETICO', initialAmount: 100, actorId: 'user-operadora' });
    const sale = await pos.finalizeSale(scope, {
      idempotencyKey: `f5d1-venda-${randomUUID()}`,
      actorId: 'user-operadora',
      items: [{ productId: CORTE, name: 'Corte', unitPrice: 25.5, quantity: 1 }],
      payments: [{ method: 'dinheiro', amount: 25.5 }],
      discount: 0,
      subtotal: 25.5,
      total: 25.5,
    });
    await pos.createCashMovement(scope, { type: 'sangria', amount: 50.25, operator: 'Operadora SINTETICO', actorId: 'user-operadora' });
    const closed = await pos.closeRegister(scope, { registerId: register.id, informedAmount: 75.25, actorId: 'user-operadora' });
    expect(closed.status).toBe('fechado');

    const rows = await asApp(companies.flow, async () => ({
      register: await one(app, `SELECT initial_amount::text AS i, initial_amount_cents::int AS ic, expected_amount::text AS e, expected_amount_cents::int AS ec,
          informed_amount_cents::int AS fc, difference_cents::int AS dc, terminal_id::text AS terminal FROM public.pos_cash_registers WHERE id = $1`, [register.id]),
      sale: await one(app, 'SELECT total_cents::int AS t, subtotal_cents::int AS s, discount_cents::int AS d, change_cents::int AS c FROM public.pos_sales WHERE id = $1', [sale.id]),
      item: await one(app, 'SELECT unit_price_cents::int AS p, discount_cents::int AS d FROM public.pos_sale_items WHERE sale_id = $1', [sale.id]),
      payment: await one(app, 'SELECT amount_cents::int AS a FROM public.pos_sale_payments WHERE sale_id = $1', [sale.id]),
      movements: (await app.query('SELECT type, amount::text AS amount, amount_cents::int AS cents FROM public.pos_cash_movements WHERE register_id = $1 ORDER BY type, id', [register.id])).rows,
      ledger: (await app.query('SELECT amount::text AS amount, amount_cents::int AS cents FROM public.pos_finance_ledger_entries WHERE sale_id = $1 ORDER BY payment_index', [sale.id])).rows,
      terminal: await one(app, `SELECT code, is_legacy_default, business_unit_id FROM public.pos_terminals WHERE id = (SELECT terminal_id FROM public.pos_cash_registers WHERE id = $1)`, [register.id]),
    }));
    // Esperado do caminho antigo: 100 + 25,50 (dinheiro) − 50,25 (sangria) = 75,25. O caminho antigo não aceita pagamento a mais
    // (o financeiro exige pagamentos = total), então o troco fica 0 até a D3 gravar change_cents.
    expect(rows.register).toMatchObject({ i: '100.00', ic: 10000, e: '75.25', ec: 7525, fc: 7525, dc: 0 });
    expect(rows.sale).toEqual({ t: 2550, s: 2550, d: 0, c: 0 });
    expect(rows.item).toEqual({ p: 2550, d: 0 });
    expect(rows.payment).toEqual({ a: 2550 });
    expect(rows.movements).toEqual([{ type: 'sangria', amount: '50.25', cents: 5025 }, { type: 'venda', amount: '25.50', cents: 2550 }]);
    expect(rows.ledger.length).toBeGreaterThan(0);
    for (const entry of rows.ledger) expect(entry.cents).toBe(Math.round(Number(entry.amount) * 100));
    expect(rows.terminal).toEqual({ code: 'CAIXA-1', is_legacy_default: true, business_unit_id: null });

    const reopened = await pos.reopenRegister(scope, { registerId: register.id, actorId: 'user-operadora' });
    expect(reopened.status).toBe('aberto');
    expect(await asApp(companies.flow, () => one(app, 'SELECT expected_amount_cents AS e, difference_cents AS d FROM public.pos_cash_registers WHERE id = $1', [register.id])))
      .toEqual({ e: null, d: null });
  });

  it('caminho antigo abre turno e ganha o Caixa 1 da unidade; com só o caminho antigo, um turno aberto por unidade', async () => {
    const scope = { tenantId, companyId: companies.a, businessUnitIds: [units.u2.id] };
    const register = await pos.openRegister(scope, { operator: 'Operadora SINTETICO', initialAmount: 10, actorId: 'user-operadora', businessUnitId: units.u2.id });
    const terminal = await asApp(companies.a, () => one<{ id: string; code: string; name: string; is_legacy_default: boolean; business_unit_id: string; created_by: string }>(app,
      `SELECT t.id::text AS id, t.code, t.name, t.is_legacy_default, t.business_unit_id::text AS business_unit_id, t.created_by
         FROM public.pos_terminals AS t JOIN public.pos_cash_registers AS r ON r.terminal_id = t.id WHERE r.id = $1`, [register.id]));
    expect(terminal).toMatchObject({ code: `CAIXA-1-${units.u2.code}`, name: 'Caixa 1', is_legacy_default: true, business_unit_id: units.u2.id, created_by: 'system:pdv-caixa-1' });
    expect(terminal.id).toBe((await one<{ id: string }>(admin, `SELECT ${caixa1Id(companies.a, units.u2.id)}::text AS id`)).id);

    // O próprio caminho antigo recusa o segundo (409) e o banco recusa mesmo sem a conferência do repositório.
    await expect(pos.openRegister(scope, { operator: 'Outra', initialAmount: 0, actorId: 'user-2', businessUnitId: units.u2.id }))
      .rejects.toMatchObject({ code: 'POS_REGISTER_ALREADY_OPEN', statusCode: 409 });
    // F5-L1 (antigo → novo): o turno gravado direto SEM terminal ganhava o "Caixa 1" pelo gatilho e esbarrava no índice; agora o
    // banco recusa já pelo NOT NULL (23502). No "Caixa 1" ocupado, o índice por terminal continua recusando (23505).
    const withoutTerminal = await errorOf(asApp(companies.a, () => insertRegister(app, { unit: units.u2.id, terminal: null, initialCents: 0 })));
    expect(withoutTerminal).toMatchObject({ code: '23502', column: 'terminal_id' });
    const raw = await errorOf(asApp(companies.a, () => insertRegister(app, { unit: units.u2.id, terminal: terminal.id, initialCents: 0 })));
    expect(raw).toMatchObject({ code: '23505', constraint: 'uq_pos_cash_registers_one_open_per_terminal' });
    // Sem unidade, a empresa também fica com um só (o "Caixa 1" sem unidade, aberto agora pelo serviço do caminho antigo).
    const caixa1B = await ensureLegacyCaixa1(companies.b, null);
    expect(await asApp(companies.b, () => one(app, 'SELECT code, is_legacy_default, business_unit_id FROM public.pos_terminals WHERE id = $1', [caixa1B]), { units: [] }))
      .toEqual({ code: 'CAIXA-1', is_legacy_default: true, business_unit_id: null });
    const legacy = await errorOf(asApp(companies.b, () => insertRegister(app, { company: companies.b, terminal: caixa1B, initialCents: 0 }), { units: [] }));
    expect(legacy).toMatchObject({ code: '23505', constraint: 'uq_pos_cash_registers_one_open_per_terminal' });
    expect(await errorOf(asApp(companies.b, () => insertRegister(app, { company: companies.b, terminal: null, initialCents: 0 }), { units: [] })))
      .toMatchObject({ code: '23502', column: 'terminal_id' });
  });

  // F5-L1 (antigo → novo): a corrida "no caminho antigo" acontecia DENTRO do banco (o gatilho criava o "Caixa 1" de cada
  // inserção). Agora: (1) a corrida de duas conexões num mesmo terminal continua — uma abre, a outra recebe 23505; (2) sem
  // terminal o banco recusa e não cria "Caixa 1"; (3) a criação do "Caixa 1" passou para o serviço do caminho antigo, e a
  // corrida de duas aberturas simultâneas numa unidade sem "Caixa 1" abre um turno e cria UM "Caixa 1".
  it('F5-L1: corrida de duas conexões no mesmo terminal (um abre, o outro 23505); sem terminal o banco recusa e não cria "Caixa 1"; corrida no serviço do caminho antigo cria um só "Caixa 1"', async () => {
    const raceTerminal = await asApp(companies.a, () => insertTerminal(app, { unit: units.u3.id, code: `CORRIDA-${suffix}` }), { commit: true });
    await app.query('BEGIN');
    await app2.query('BEGIN');
    try {
      for (const client of [app, app2]) {
        await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', $3, true)",
          [tenantId, companies.a, units.u3.id]);
      }
      const first = await insertRegister(app, { unit: units.u3.id, terminal: raceTerminal, initialCents: 0 });
      // A segunda espera a primeira (mesma chave do índice por terminal) e, quando ela confirma, esbarra no índice.
      const second = insertRegister(app2, { unit: units.u3.id, terminal: raceTerminal, initialCents: 0 }).then(() => ({ code: 'NO_ERROR' } as PgError), (error: PgError) => error);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await app.query('COMMIT');
      expect(await second).toMatchObject({ code: '23505', constraint: 'uq_pos_cash_registers_one_open_per_terminal' });
      await app2.query('ROLLBACK');
      const opened = await asApp(companies.a, () => app.query(`SELECT id::text AS id FROM public.pos_cash_registers WHERE terminal_id = $1 AND status IN ('aberto', 'fechando')`, [raceTerminal]));
      expect(opened.rows).toEqual([{ id: first }]);
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
      await app2.query('ROLLBACK').catch(() => undefined);
    }
    const legacyCount = () => asApp(companies.a, async () => (await app.query('SELECT count(*)::int AS n FROM public.pos_terminals WHERE business_unit_id = $1 AND is_legacy_default', [units.u3.id])).rows[0]);
    expect(await errorOf(asApp(companies.a, () => insertRegister(app, { unit: units.u3.id, terminal: null, initialCents: 0 }))))
      .toMatchObject({ code: '23502', column: 'terminal_id' });
    expect(await legacyCount()).toEqual({ n: 0 });
    const scope = { tenantId, companyId: companies.a, businessUnitIds: [units.u3.id] };
    const race = await Promise.allSettled([1, 2].map((n) => pos.openRegister(scope, { operator: `Operadora ${n} SINTETICO`, initialAmount: 0, actorId: `user-${n}`, businessUnitId: units.u3.id })));
    expect(race.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((race.find((outcome) => outcome.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'POS_REGISTER_ALREADY_OPEN', statusCode: 409 });
    expect(await legacyCount()).toEqual({ n: 1 });
  });

  it('segundo turno aberto ou em fechamento no mesmo terminal é recusado pelo banco', async () => {
    await asApp(companies.a, async () => {
      // F5-L1: dinheiro inicial só em centavos (a coluna antiga é só leitura para o app).
      const terminal = await insertTerminal(app, { unit: units.u1.id, code: `T-FECH-${suffix}` });
      await insertRegister(app, { unit: units.u1.id, terminal, status: 'fechando', initialCents: 0 });
      for (const status of ['aberto', 'fechando']) {
        await app.query('SAVEPOINT segundo');
        const error = await errorOf(insertRegister(app, { unit: units.u1.id, terminal, status, initialCents: 0 }));
        expect(error, status).toMatchObject({ code: '23505', constraint: 'uq_pos_cash_registers_one_open_per_terminal' });
        await app.query('ROLLBACK TO SAVEPOINT segundo');
      }
      // Fechado não conta: o terminal pode ter vários turnos fechados.
      await insertRegister(app, { unit: units.u1.id, terminal, status: 'fechado', initialCents: 0 });
    });
  });

  // F5-L1 (antigo → novo): o primeiro turno vinha do "caminho antigo" (sem terminal → "Caixa 1" pelo gatilho). Agora cada
  // turno nomeia o terminal; sem terminal, o banco recusa (23502). A garantia (dois terminais da unidade abertos juntos;
  // terminal de outra unidade recusado) é a mesma.
  it('dois terminais da mesma unidade abrem ao mesmo tempo; terminal de outra unidade é recusado; sem terminal, recusado (F5-L1)', async () => {
    await asApp(companies.a, async () => {
      const caixa2 = await insertTerminal(app, { unit: units.u1.id, code: `CX2-${suffix}` });
      const caixa3 = await insertTerminal(app, { unit: units.u1.id, code: `CX3-${suffix}` });
      expect(await refusedInSavepoint(app, () => insertRegister(app, { unit: units.u1.id, terminal: null, initialCents: 0 })))
        .toMatchObject({ code: '23502', column: 'terminal_id' });
      const viaCaixa3 = await insertRegister(app, { unit: units.u1.id, terminal: caixa3, initialCents: 0 });
      const viaCaixa2 = await insertRegister(app, { unit: units.u1.id, terminal: caixa2, initialCents: 0 });
      const open = await app.query(
        `SELECT r.id::text AS id, t.code FROM public.pos_cash_registers AS r JOIN public.pos_terminals AS t ON t.id = r.terminal_id
          WHERE r.id = ANY($1::uuid[]) AND r.status = 'aberto' ORDER BY t.code, r.id`, [[viaCaixa3, viaCaixa2]]);
      expect(open.rows.map((row) => row.code).sort()).toEqual([`CX2-${suffix}`, `CX3-${suffix}`].sort());
      await app.query('SAVEPOINT outra');
      const mismatch = await errorOf(insertRegister(app, { unit: units.u2.id, terminal: caixa2, status: 'fechado', initialCents: 0 }));
      expect(mismatch).toMatchObject({ code: '23514', message: 'POS_TERMINAL_BUSINESS_UNIT_MISMATCH' });
      await app.query('ROLLBACK TO SAVEPOINT outra');
    });
  });

  it('terminal: código reservado do Caixa 1 e unidade/código imutáveis no banco; serviço grava com a trilha na mesma transação', async () => {
    await asApp(companies.a, async () => {
      await app.query('SAVEPOINT reservado');
      expect(await errorOf(insertTerminal(app, { unit: units.u1.id, code: 'CAIXA-1-QUALQUER' }))).toMatchObject({ code: '23514', constraint: 'pos_terminals_legacy_code_check' });
      await app.query('ROLLBACK TO SAVEPOINT reservado');
      const terminal = await insertTerminal(app, { unit: units.u1.id, code: `IMUT-${suffix}` });
      await app.query('SAVEPOINT imutavel');
      expect(await errorOf(app.query('UPDATE public.pos_terminals SET code = $2 WHERE id = $1', [terminal, `OUTRO-${suffix}`]))).toMatchObject({ code: '42501' });
      await app.query('ROLLBACK TO SAVEPOINT imutavel');
      expect(await errorOf(app.query('DELETE FROM public.pos_terminals WHERE id = $1', [terminal]))).toMatchObject({ code: '42501' });
    });

    // Serviço real no Postgres: cria (201 lógico), repete a chave (replayed), trilha na MESMA transação.
    const events: Array<{ event: AuditEvent; inTransaction: boolean }> = [];
    const service = new TerminalService(postgresTerminalBackend(database));
    const ctx = {
      scope: { tenantId, companyId: companies.a, businessUnitIds: ALL_UNIT_IDS },
      actorId: 'dono-sintetico',
      audit: async (event: AuditEvent, transaction: unknown) => { events.push({ event, inTransaction: transaction !== undefined }); },
    };
    const idempotencyKey = `chave-servico-d1-${randomUUID()}`;
    const created = await service.create(ctx, { name: 'Caixa 5', code: `cx5-${suffix}`, businessUnitId: units.u1.id }, idempotencyKey);
    const again = await service.create(ctx, { name: 'Caixa 5', code: `CX5-${suffix}`, businessUnitId: units.u1.id }, idempotencyKey);
    expect(again).toEqual({ terminal: created.terminal, replayed: true });
    expect(events).toEqual([{ event: expect.objectContaining({ action: 'pos.terminal.created' }), inTransaction: true }]);
    await expect(service.create(ctx, { name: 'Caixa 5 de novo', code: `CX5-${suffix}` }, `chave-servico-d1-${randomUUID()}`))
      .rejects.toMatchObject({ code: 'POS_TERMINAL_CODE_TAKEN' });
    // Unidade fora das unidades da sessão: para quem grava, é unidade inválida (RLS da inserção).
    await expect(service.create({ ...ctx, scope: { ...ctx.scope, businessUnitIds: [units.u2.id] } }, { name: 'Caixa 6', code: `CX6-${suffix}`, businessUnitId: units.u1.id },
      `chave-servico-d1-${randomUUID()}`)).rejects.toMatchObject({ code: 'POS_TERMINAL_BUSINESS_UNIT_INVALID' });
    // Duas linhas com o mesmo instante: a lista sai sempre na mesma ordem (termina em id).
    const listed = await service.list(ctx.scope);
    expect(await service.list(ctx.scope)).toEqual(listed);
    // Unidade e código não mudam nem para o dono da tabela (gatilho).
    const byOwner = await errorOf(admin.query('UPDATE public.pos_terminals SET business_unit_id = NULL WHERE id = $1', [created.terminal.id]));
    expect(byOwner).toMatchObject({ code: '42501', hint: 'DZ23_POS_TERMINAL_KEY_IMMUTABLE' });
    // Id fora do formato não vai ao banco: o repositório responde "não encontrado".
    expect(await database.withTenantScope(ctx.scope, (tx) => new PostgresTerminalRepository().find(tx, ctx.scope, 'nao-e-uuid'))).toBeNull();
  });

  it('junção F5 onda 1: depósito padrão só da MESMA empresa (FK composta para inventory_locations); inexistente ou de outra empresa é recusado', async () => {
    // FIX-O10A (M-01): o depósito padrão é da MESMA unidade do terminal (gatilho da 20261213001400) — o depósito da A é da
    // unidade u1, a dos terminais deste teste; o da B (outra empresa) segue recusado pela FK.
    const location = async (company: string, code: string, unit: string | null = null): Promise<string> => (await admin.query(
      "INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, created_by) VALUES ($1, $2, $3, $4, $5, 'teste:f5d1') RETURNING id::text AS id",
      [tenantId, company, unit, code, `Depósito ${code} SINTETICO`],
    )).rows[0].id as string;
    const locationA = await location(companies.a, `DEPA-${suffix}`, units.u1.id);
    const locationB = await location(companies.b, `DEPB-${suffix}`);
    const insertWithLocation = (code: string, defaultLocationId: string) => app.query(
      `INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, default_location_id, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'teste:f5d1', 'teste:f5d1')`,
      [randomUUID(), tenantId, companies.a, units.u1.id, `Terminal ${code}`, code, defaultLocationId],
    );
    await asApp(companies.a, async () => {
      await insertWithLocation(`DEPOK-${suffix}`, locationA);
      for (const [label, target] of [['outra empresa', locationB], ['inexistente', randomUUID()]] as const) {
        await app.query('SAVEPOINT deposito');
        expect(await errorOf(insertWithLocation(`DEPX-${suffix}`, target)), label)
          .toMatchObject({ code: '23503', constraint: 'pos_terminals_default_location_fkey' });
        await app.query('ROLLBACK TO SAVEPOINT deposito');
      }
      const terminal = await insertTerminal(app, { unit: units.u1.id, code: `DEPUP-${suffix}` });
      await app.query('SAVEPOINT alterar');
      expect(await errorOf(app.query('UPDATE public.pos_terminals SET default_location_id = $2 WHERE id = $1', [terminal, locationB])))
        .toMatchObject({ code: '23503', constraint: 'pos_terminals_default_location_fkey' });
      await app.query('ROLLBACK TO SAVEPOINT alterar');
    });
    // Serviço real: o erro do banco vira o código do domínio (422, mensagem em português), nada é gravado.
    const service = new TerminalService(postgresTerminalBackend(database));
    const ctx = { scope: { tenantId, companyId: companies.a, businessUnitIds: ALL_UNIT_IDS }, actorId: 'dono-sintetico', audit: async () => undefined };
    await expect(service.create(ctx, { name: 'Caixa depósito B', code: `CXDB-${suffix}`, businessUnitId: units.u1.id, defaultLocationId: locationB },
      `chave-deposito-d1-${randomUUID()}`)).rejects.toMatchObject({ code: 'POS_TERMINAL_LOCATION_INVALID', statusCode: 422 });
    const created = await service.create(ctx, { name: 'Caixa depósito A', code: `CXDA-${suffix}`, businessUnitId: units.u1.id, defaultLocationId: locationA },
      `chave-deposito-d1-${randomUUID()}`);
    expect(created.terminal.defaultLocationId).toBe(locationA);
    await expect(service.update(ctx, created.terminal.id, { defaultLocationId: randomUUID() })).rejects.toMatchObject({ code: 'POS_TERMINAL_LOCATION_INVALID' });
  });

  it('pos_settings nasce com venda offline desligada e fechamento cego desligado', async () => {
    const row = await asApp(companies.a, async () => {
      await app.query("INSERT INTO public.pos_settings (tenant_id, company_id, created_by) VALUES ($1, $2, 'teste:f5d1')", [tenantId, companies.a]);
      return one(app, 'SELECT offline_sales_enabled, blind_closing, scale_label_format, card_fee_ppm FROM public.pos_settings WHERE company_id = $1', [companies.a]);
    });
    expect(row).toEqual({ offline_sales_enabled: false, blind_closing: false, scale_label_format: null, card_fee_ppm: null });
  });

  it('pos_shift_events recusa UPDATE/DELETE (app sem privilégio; gatilho até para o dono); unidade é a do turno', async () => {
    const register = await asApp(companies.a, () => insertRegister(app, { unit: units.u4.id, status: 'fechado', initialCents: 0 }), { commit: true });
    const event = await asApp(companies.a, async () => {
      const inserted = await one<{ id: string; business_unit_id: string }>(app,
        `INSERT INTO public.pos_shift_events (tenant_id, company_id, business_unit_id, register_id, event_type, amount_cents, idempotency_key, request_fingerprint, created_by)
         VALUES ($1, $2, NULL, $3, 'sangria', 5000, $4, $5, 'teste:f5d1') RETURNING id::text AS id, business_unit_id::text AS business_unit_id`,
        [tenantId, companies.a, register, `evento-sangria-${randomUUID()}`, 'a'.repeat(64)]);
      expect(inserted.business_unit_id).toBe(units.u4.id);
      await app.query('SAVEPOINT regra');
      expect(await errorOf(app.query(
        `INSERT INTO public.pos_shift_events (tenant_id, company_id, register_id, event_type, closing_seq, created_by) VALUES ($1, $2, $3, 'reabertura', 1, 'teste:f5d1')`,
        [tenantId, companies.a, register]))).toMatchObject({ code: '23514', constraint: 'pos_shift_events_approval_check' });
      await app.query('ROLLBACK TO SAVEPOINT regra');
      return inserted.id;
    }, { commit: true });
    await asApp(companies.a, async () => {
      expect(await errorOf(app.query("UPDATE public.pos_shift_events SET reason = 'mudando o histórico' WHERE id = $1", [event]))).toMatchObject({ code: '42501' });
    });
    await asApp(companies.a, async () => {
      expect(await errorOf(app.query('DELETE FROM public.pos_shift_events WHERE id = $1', [event]))).toMatchObject({ code: '42501' });
    });
    for (const statement of ["UPDATE public.pos_shift_events SET reason = 'mudando o histórico' WHERE id = $1", 'DELETE FROM public.pos_shift_events WHERE id = $1']) {
      expect(await errorOf(admin.query(statement, [event]))).toMatchObject({ code: '42501', message: 'POS_HISTORY_APPEND_ONLY' });
    }
  });

  it('pos_shift_closing_lines recusa UPDATE/DELETE; diferença = informado − esperado e justificativa obrigatória', async () => {
    const register = await asApp(companies.a, () => insertRegister(app, { unit: units.u4.id, status: 'fechado', initialCents: 0 }), { commit: true });
    const line = await asApp(companies.a, async () => {
      const inserted = await one<{ id: string }>(app,
        `INSERT INTO public.pos_shift_closing_lines (tenant_id, company_id, register_id, closing_seq, method, expected_cents, informed_cents, difference_cents, justification, created_by)
         VALUES ($1, $2, $3, 1, 'dinheiro', 7550, 7500, -50, 'Faltou troco na gaveta (SINTETICO)', 'teste:f5d1') RETURNING id::text AS id`,
        [tenantId, companies.a, register]);
      await app.query(
        `INSERT INTO public.pos_shift_closing_lines (tenant_id, company_id, register_id, closing_seq, method, expected_cents, informed_cents, difference_cents, created_by)
         VALUES ($1, $2, $3, 2, 'dinheiro', 7550, 7550, 0, 'teste:f5d1')`, [tenantId, companies.a, register]);
      for (const [values, constraint] of [
        ["1, 'pix', 1000, 900, -100, NULL", 'pos_shift_closing_lines_justification_required_check'],
        ["1, 'debito', 1000, 900, -50, 'Diferença qualquer SINTETICO'", 'pos_shift_closing_lines_difference_check'],
        ["1, 'dinheiro', 1, 1, 0, NULL", 'pos_shift_closing_lines_seq_method_key'],
      ] as const) {
        await app.query('SAVEPOINT linha');
        const error = await errorOf(app.query(
          `INSERT INTO public.pos_shift_closing_lines (tenant_id, company_id, register_id, closing_seq, method, expected_cents, informed_cents, difference_cents, justification, created_by)
           VALUES ($1, $2, $3, ${values}, 'teste:f5d1')`, [tenantId, companies.a, register]));
        expect(error, constraint).toMatchObject({ constraint });
        await app.query('ROLLBACK TO SAVEPOINT linha');
      }
      return inserted.id;
    }, { commit: true });
    await asApp(companies.a, async () => {
      expect(await errorOf(app.query('UPDATE public.pos_shift_closing_lines SET informed_cents = 7550 WHERE id = $1', [line]))).toMatchObject({ code: '42501' });
    });
    for (const statement of ['UPDATE public.pos_shift_closing_lines SET informed_cents = 7550 WHERE id = $1', 'DELETE FROM public.pos_shift_closing_lines WHERE id = $1']) {
      expect(await errorOf(admin.query(statement, [line]))).toMatchObject({ code: '42501', message: 'POS_HISTORY_APPEND_ONLY' });
    }
  });

  it('B não vê terminal da A (nem evento), nem grava na A; unidade fora da sessão também não aparece', async () => {
    const seenByB = await asApp(companies.b, async () => ({
      terminals: (await app.query('SELECT count(*)::int AS n FROM public.pos_terminals WHERE company_id = $1', [companies.a])).rows[0].n,
      events: (await app.query('SELECT count(*)::int AS n FROM public.pos_shift_events WHERE company_id = $1', [companies.a])).rows[0].n,
      settings: (await app.query('SELECT count(*)::int AS n FROM public.pos_settings WHERE company_id = $1', [companies.a])).rows[0].n,
    }), { units: [] });
    expect(seenByB).toEqual({ terminals: 0, events: 0, settings: 0 });
    const seenByA = await asApp(companies.a, () => app.query('SELECT count(*)::int AS n FROM public.pos_terminals WHERE company_id = $1', [companies.a]));
    expect(seenByA.rows[0].n).toBeGreaterThan(0);
    const writeIntoA = await errorOf(asApp(companies.b, () => insertTerminal(app, { company: companies.a, code: `INVASOR-${suffix}` }), { units: [] }));
    expect(writeIntoA).toMatchObject({ code: '42501' });
    const onlyU2 = await asApp(companies.a, () => app.query('SELECT DISTINCT business_unit_id::text AS unit FROM public.pos_terminals WHERE business_unit_id IS NOT NULL'), { units: [units.u2.id] });
    expect(onlyU2.rows).toEqual([{ unit: units.u2.id }]);
  });

  /* ------------------------------------------------------------------------------------------------
   * FIX-F5-O1: terminal inativo, Caixa 1 legado, FK composta do evento e down fora de transação
   * ---------------------------------------------------------------------------------------------- */

  it('FIX-F5-O1: turno não abre em terminal desativado — nem pelo Caixa 1 do caminho antigo', async () => {
    // Terminal novo desativado: o app recusa abrir turno nele.
    const terminal = await asApp(companies.a, async () => {
      const id = await insertTerminal(app, { unit: units.u3.id, code: `INATIVO-${suffix}` });
      await app.query('UPDATE public.pos_terminals SET active = false, updated_by = $2 WHERE id = $1', [id, 'teste:f5d1']);
      return id;
    }, { commit: true });
    const onInactive = await errorOf(asApp(companies.a, () => insertRegister(app, { unit: units.u3.id, terminal, initialCents: 0 })));
    expect(onInactive).toMatchObject({ code: '23514', message: 'POS_TERMINAL_INACTIVE' });
    // Caixa 1 do caminho antigo desativado à força (o dono desliga a guarda só nesta transação): turno nele é recusado, em
    // vez de abrir num terminal desativado. F5-L1 (antigo → novo): antes o turno vinha SEM terminal e o gatilho escolhia o
    // "Caixa 1"; agora o "Caixa 1" vem do serviço do caminho antigo e o turno nomeia o terminal (sem terminal: 23502).
    const caixa1U3 = await ensureLegacyCaixa1(companies.a, units.u3.id);
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.pos_cash_registers NO FORCE ROW LEVEL SECURITY');
      await admin.query('ALTER TABLE public.business_units NO FORCE ROW LEVEL SECURITY');
      await admin.query('ALTER TABLE public.pos_terminals DISABLE TRIGGER trg_pos_terminals_guard');
      await admin.query('UPDATE public.pos_terminals SET active = false WHERE id = $1', [caixa1U3]);
      await admin.query('ALTER TABLE public.pos_terminals ENABLE TRIGGER trg_pos_terminals_guard');
      expect(await refusedInSavepoint(admin, () => insertRegister(admin, { unit: units.u3.id, terminal: caixa1U3, status: 'fechado', initialCents: 0 })))
        .toMatchObject({ code: '23514', message: 'POS_TERMINAL_INACTIVE' });
      expect(await refusedInSavepoint(admin, () => insertRegister(admin, { unit: units.u3.id, terminal: null, initialCents: 0 })))
        .toMatchObject({ code: '23502', column: 'terminal_id' });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('FIX-F5-O1: desativar o Caixa 1 do caminho antigo é recusado (até para o dono); outro terminal desativa normalmente', async () => {
    // F5-L1: o "Caixa 1" da unidade vem do serviço do caminho antigo (antes: turno sem terminal + gatilho da D1).
    const legacy = await ensureLegacyCaixa1(companies.a, units.u2.id);
    const byApp = await errorOf(asApp(companies.a, () => app.query('UPDATE public.pos_terminals SET active = false, updated_by = $2 WHERE id = $1', [legacy, 'teste:f5d1'])));
    expect(byApp).toMatchObject({ code: '23514', message: 'POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN' });
    expect(await errorOf(admin.query('UPDATE public.pos_terminals SET active = false WHERE id = $1', [legacy])))
      .toMatchObject({ code: '23514', message: 'POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN' });
    // Renomear o Caixa 1 continua permitido; desativar um terminal comum também.
    await asApp(companies.a, async () => {
      await app.query("UPDATE public.pos_terminals SET name = 'Caixa 1 da loja', updated_by = 'teste:f5d1' WHERE id = $1", [legacy]);
      const other = await insertTerminal(app, { unit: units.u2.id, code: `COMUM-${suffix}` });
      await app.query("UPDATE public.pos_terminals SET active = false, updated_by = 'teste:f5d1' WHERE id = $1", [other]);
      expect(await one(app, 'SELECT active FROM public.pos_terminals WHERE id = $1', [other])).toEqual({ active: false });
    });
  });

  it('FIX-F5-O1: evento do turno só aponta para movimento de caixa da MESMA empresa (FK composta)', async () => {
    await admin.query('BEGIN');
    try {
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      await admin.query('ALTER TABLE public.business_units NO FORCE ROW LEVEL SECURITY');
      // Turnos fechados: não disputam o índice de um turno aberto por terminal com os turnos dos outros testes.
      const registerA = await insertRegister(admin, { company: companies.a, status: 'fechado', initialCents: 0, unit: units.u4.id });
      const registerB = await insertRegister(admin, { company: companies.b, status: 'fechado', initialCents: 0 });
      const movementB = randomUUID();
      // F5-L1: turnos nos terminais SINTETICOS da preparação e o movimento em centavos (o caminho novo).
      await admin.query(
        "INSERT INTO public.pos_cash_movements (id, tenant_id, company_id, register_id, type, amount_cents, operator) VALUES ($1, $2, $3, $4, 'sangria', 100, 'Operadora')",
        [movementB, tenantId, companies.b, registerB]);
      await admin.query('SAVEPOINT evento');
      const crossed = await errorOf(admin.query(
        "INSERT INTO public.pos_shift_events (tenant_id, company_id, register_id, event_type, amount_cents, cash_movement_id, created_by) VALUES ($1, $2, $3, 'sangria', 100, $4, 'teste:f5d1')",
        [tenantId, companies.a, registerA, movementB]));
      expect(crossed).toMatchObject({ code: '23503', constraint: 'pos_shift_events_cash_movement_fkey' });
      await admin.query('ROLLBACK TO SAVEPOINT evento');
      // Da mesma empresa: aceito.
      await admin.query(
        "INSERT INTO public.pos_shift_events (tenant_id, company_id, register_id, event_type, amount_cents, cash_movement_id, created_by) VALUES ($1, $2, $3, 'sangria', 100, $4, 'teste:f5d1')",
        [tenantId, companies.b, registerB, movementB]);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('FIX-F5-O1: o down fora de transação explícita recusa sem mudar nada', async () => {
    // FIX-F5-O2 (item 9): "fora de transação" = comando a comando (o marcador numa transação, o resto noutra), sem relógio.
    const refused = await runDownStatementByStatement(admin, downSql);
    expect(refused.message).toBe('DZ23_F5_PDV_DOWN_NOT_IN_TRANSACTION');
    const state = await one<{ terminals: string | null; force: boolean }>(admin,
      "SELECT to_regclass('public.pos_terminals')::text AS terminals, (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.pos_sales'::regclass) AS force");
    expect(state).toEqual({ terminals: 'pos_terminals', force: true });
  });

  /* ------------------------------------------------------------------------------------------------
   * Sobre dado existente: down → dado no formato antigo → up, numa transação desfeita no fim
   * ---------------------------------------------------------------------------------------------- */

  /** Deixa o banco (só nesta transação) sem o que faria o down recusar. */
  async function neutralizeForDown(): Promise<void> {
    // Junção F5 onda 2: as cobranças no cartão (D4, 000450) apontam venda, turno e terminal, e o estorno da venda (D2,
    // 000380) muda os CHECKs de pos_shift_events: os downs delas rodam antes do da D1, nesta mesma transação desfeita.
    // Junção O4: a 000750 (venda do PDV v2, D3: FK do terminal da venda) sai antes.
    // F5-L1 (RW9; junção O9): o corte (001200) é o mais novo e mexe na D1 (gatilhos de dinheiro e terminal_id NOT NULL): o
    // ajudante dos downs posteriores o desce primeiro, nesta mesma transação desfeita (sem ele, o "terminal_id = NULL" abaixo
    // esbarra no NOT NULL).
    expect(await cutApplied()).toBe(true);
    expect(await undoLaterF5Migrations(admin, '000300')).toEqual(['20261222000898_f6_dia_da_venda_do_caixa.sql', '20261213002000_f5_lgpd_pdv_cliente_texto.sql', '20261213001800_f5_lgpd_pdv_os.sql', '20261213001400_f5_terminal_deposito_da_unidade.sql', '20261213001200_f5_corte_legado.sql', '20261213001000_f5_sincronizacao_offline.sql', '20261213000750_f5_pdv_fingerprint.sql', '20261213000450_f5_transacoes_cartao.sql', '20261213000380_f5_pdv_evento_estorno.sql']);
    expect(await cutApplied()).toBe(false);
    for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
    for (const table of ['pos_shift_events', 'pos_shift_closing_lines']) {
      await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query(`DELETE FROM public.${table}`);
    }
    await admin.query('DELETE FROM public.pos_settings');
    await admin.query("UPDATE public.pos_cash_registers SET status = 'fechado', closed_at = COALESCE(closed_at, now()) WHERE status IN ('aberto', 'fechando')");
    await admin.query(`UPDATE public.pos_cash_registers SET terminal_id = NULL
                        WHERE terminal_id IN (SELECT id FROM public.pos_terminals WHERE NOT is_legacy_default OR updated_by IS DISTINCT FROM created_by)`);
    await admin.query('DELETE FROM public.pos_terminals WHERE NOT is_legacy_default OR updated_by IS DISTINCT FROM created_by');
    // Troco pela regra da ADR-0008 §2.3 (FIX-F5-O1): min(max(0, Σ pagamentos − total), Σ dinheiro recebido).
    await admin.query(`UPDATE public.pos_sales AS sale SET change_cents = COALESCE((
        SELECT CASE WHEN coalesce(sum(p.amount_cents) FILTER (WHERE p.method = 'dinheiro'), 0) > 0 AND sum(p.amount_cents) > sale.total_cents
                    THEN least(sum(p.amount_cents) - sale.total_cents, coalesce(sum(p.amount_cents) FILTER (WHERE p.method = 'dinheiro'), 0)) ELSE 0 END
          FROM public.pos_sale_payments AS p WHERE p.sale_id = sale.id), 0)`);
  }

  async function inPreD1State(work: () => Promise<void>): Promise<void> {
    await admin.query('BEGIN');
    try {
      await neutralizeForDown();
      await admin.query(downSql);
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      await work();
    } finally {
      await admin.query('ROLLBACK');
    }
  }

  /** Dado no formato da F4 (só reais, sem terminal): turnos abertos e fechados, vendas com troco, sangria, centavos quebrados. */
  async function seedLegacy(): Promise<Record<string, string>> {
    const ids: Record<string, string> = Object.fromEntries(['r1', 'r2', 'r3', 'r4', 'r5', 's1', 's2', 's3', 's4', 's5'].map((name) => [name, randomUUID()]));
    const register = (id: string, company: string, unit: string | null, status: string, values: string) => admin.query(
      `INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, operator, status, initial_amount, expected_amount, informed_amount, difference, opened_at, closed_at)
       VALUES ($1, $2, $3, $4, 'Operadora SINTETICO', $5, ${values}, now() - interval '1 day', CASE WHEN $5 = 'aberto' THEN NULL ELSE now() END)`,
      [id, tenantId, company, unit, status]);
    await register(ids.r1!, companies.a, units.u1.id, 'fechado', '100.00, 150.55, 150.50, -0.05');
    await register(ids.r2!, companies.a, units.u1.id, 'aberto', '12.34, NULL, NULL, NULL');
    await register(ids.r3!, companies.a, units.u2.id, 'divergente', '0.00, 10.00, 9.99, -0.01');
    await register(ids.r4!, companies.a, null, 'fechado', '5.00, 5.00, 5.00, 0.00');
    await register(ids.r5!, companies.b, null, 'aberto', '0.10, NULL, NULL, NULL');
    const sale = (id: string, total: string, payments: Array<[string, string]>) => admin.query(
      `INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, discount, subtotal, total, status) VALUES ($1, $2, $3, $4, $5, 0, $6, $6, 'concluida')`,
      [id, tenantId, companies.a, units.u1.id, ids.r1, total]).then(async () => {
      for (const [method, amount] of payments) {
        await admin.query('INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount) VALUES ($1, $2, $3, $4, $5, $6)',
          [randomUUID(), tenantId, companies.a, id, method, amount]);
      }
    });
    await sale(ids.s1!, '25.50', [['dinheiro', '30.00']]);
    await sale(ids.s2!, '10.00', [['pix', '6.00'], ['dinheiro', '5.00']]);
    await sale(ids.s3!, '19.99', [['credito', '20.00']]);
    await sale(ids.s4!, '7.77', [['dinheiro', '7.77']]);
    await sale(ids.s5!, String(0.1 + 0.2), [['pix', '0.30']]);
    await admin.query(
      "INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, unit_price, quantity, discount) VALUES ($1, $2, $3, $4, 'p1', 'Item 1', 12.34, 2.000, 0.01)",
      [randomUUID(), tenantId, companies.a, ids.s1]);
    await admin.query(
      "INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, unit_price, quantity) VALUES ($1, $2, $3, $4, 'p2', 'Item 2', 0.30, 1.500)",
      [randomUUID(), tenantId, companies.a, ids.s5]);
    for (const [type, amount] of [['sangria', '50.00'], ['suprimento', '0.10'], ['venda', '30.00']] as const) {
      await admin.query(
        "INSERT INTO public.pos_cash_movements (id, tenant_id, company_id, business_unit_id, register_id, type, amount, operator) VALUES ($1, $2, $3, $4, $5, $6, $7, 'Operadora')",
        [randomUUID(), tenantId, companies.a, units.u1.id, ids.r1, type, amount]);
    }
    await admin.query(
      `INSERT INTO public.pos_finance_ledger_entries (id, tenant_id, company_id, sale_id, movement_type, payment_index, payment_method, amount, status, effect_key)
       VALUES ($1, $2, $3, $4, 'pos_reversal', 0, 'pix', -0.30, 'reversed', $5)`, [randomUUID(), tenantId, companies.a, ids.s5, `f5d1-estorno-${randomUUID()}`]);
    return ids;
  }

  it('backfill de centavos exato: 12,34 vira 1234 em todas as colunas (e nada em reais muda)', async () => {
    await inPreD1State(async () => {
      const ids = await seedLegacy();
      await admin.query(upSql);
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      const registers = (await admin.query(
        `SELECT id::text AS id, initial_amount::text AS i, initial_amount_cents::int AS ic, expected_amount::text AS e, expected_amount_cents::int AS ec,
                informed_amount_cents::int AS fc, difference::text AS d, difference_cents::int AS dc
           FROM public.pos_cash_registers WHERE tenant_id = $1 AND id = ANY($2::uuid[]) ORDER BY initial_amount_cents, id`,
        [tenantId, [ids.r1, ids.r2, ids.r3, ids.r4, ids.r5]])).rows;
      expect(registers).toEqual([
        { id: ids.r3, i: '0.00', ic: 0, e: '10.00', ec: 1000, fc: 999, d: '-0.01', dc: -1 },
        { id: ids.r5, i: '0.10', ic: 10, e: null, ec: null, fc: null, d: null, dc: null },
        { id: ids.r4, i: '5.00', ic: 500, e: '5.00', ec: 500, fc: 500, d: '0.00', dc: 0 },
        { id: ids.r2, i: '12.34', ic: 1234, e: null, ec: null, fc: null, d: null, dc: null },
        { id: ids.r1, i: '100.00', ic: 10000, e: '150.55', ec: 15055, fc: 15050, d: '-0.05', dc: -5 },
      ]);
      const sales = (await admin.query('SELECT id::text AS id, total::text AS t, total_cents::int AS tc, subtotal_cents::int AS sc, discount_cents::int AS dc FROM public.pos_sales WHERE id = ANY($1::uuid[]) ORDER BY total_cents, id',
        [[ids.s1, ids.s5]])).rows;
      expect(sales).toEqual([{ id: ids.s5, t: '0.30', tc: 30, sc: 30, dc: 0 }, { id: ids.s1, t: '25.50', tc: 2550, sc: 2550, dc: 0 }]);
      expect((await admin.query('SELECT unit_price_cents::int AS p, discount_cents::int AS d, quantity::text AS q FROM public.pos_sale_items WHERE tenant_id = $1 AND sale_id = ANY($2::uuid[]) ORDER BY unit_price_cents',
        [tenantId, [ids.s1, ids.s5]])).rows).toEqual([{ p: 30, d: 0, q: '1.500' }, { p: 1234, d: 1, q: '2.000' }]);
      expect((await admin.query('SELECT amount_cents::int AS a FROM public.pos_sale_payments WHERE tenant_id = $1 AND sale_id = ANY($2::uuid[]) ORDER BY amount_cents',
        [tenantId, Object.values(ids)])).rows.map((row) => row.a)).toEqual([30, 500, 600, 777, 2000, 3000]);
      expect((await admin.query('SELECT type, amount_cents::int AS a FROM public.pos_cash_movements WHERE register_id = $1 ORDER BY amount_cents', [ids.r1])).rows)
        .toEqual([{ type: 'suprimento', a: 10 }, { type: 'venda', a: 3000 }, { type: 'sangria', a: 5000 }]);
      expect((await admin.query('SELECT amount::text AS a, amount_cents::int AS c FROM public.pos_finance_ledger_entries WHERE sale_id = $1', [ids.s5])).rows)
        .toEqual([{ a: '-0.30', c: -30 }]);
    });
  });

  it('backfill cria Caixa 1 por unidade e liga os turnos antigos', async () => {
    await inPreD1State(async () => {
      const ids = await seedLegacy();
      await admin.query(upSql);
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      const terminals = (await admin.query(
        `SELECT company_id, business_unit_id::text AS unit, code, name, is_legacy_default, created_by, id::text AS id FROM public.pos_terminals
          WHERE tenant_id = $1 ORDER BY company_id, business_unit_id NULLS FIRST, code`, [tenantId])).rows;
      // Um "Caixa 1" por (empresa, unidade) que tem turno no histórico — nem mais, nem menos.
      const scopes = (await admin.query(
        `SELECT DISTINCT company_id, business_unit_id::text AS unit FROM public.pos_cash_registers WHERE tenant_id = $1`, [tenantId])).rows;
      const keyOf = (row: { company_id: string; unit: string | null }) => `${row.company_id}|${row.unit ?? ''}`;
      expect(terminals.map(keyOf).sort()).toEqual(scopes.map(keyOf).sort());
      for (const expected of [
        { company_id: companies.a, unit: null, code: 'CAIXA-1' },
        { company_id: companies.a, unit: units.u1.id, code: `CAIXA-1-${units.u1.code}` },
        { company_id: companies.a, unit: units.u2.id, code: `CAIXA-1-${units.u2.code}` },
        { company_id: companies.b, unit: null, code: 'CAIXA-1' },
      ]) {
        expect(terminals.find((terminal) => keyOf(terminal) === keyOf(expected))?.code, keyOf(expected)).toBe(expected.code);
      }
      expect(terminals.every((terminal) => terminal.name === 'Caixa 1' && terminal.is_legacy_default && terminal.created_by === 'system:migracao-f5-d1')).toBe(true);
      const linked = (await admin.query(
        `SELECT r.id::text AS id, t.code, r.terminal_id = ${caixa1Id(companies.a, units.u1.id)} AS caixa1_u1 FROM public.pos_cash_registers AS r
           JOIN public.pos_terminals AS t ON t.id = r.terminal_id WHERE r.id = ANY($1::uuid[]) ORDER BY r.id`,
        [[ids.r1, ids.r2, ids.r3, ids.r4]])).rows;
      const byId = Object.fromEntries(linked.map((row) => [row.id, row]));
      expect(byId[ids.r1!]).toMatchObject({ code: `CAIXA-1-${units.u1.code}`, caixa1_u1: true });
      expect(byId[ids.r2!]).toMatchObject({ code: `CAIXA-1-${units.u1.code}`, caixa1_u1: true });
      expect(byId[ids.r3!]).toMatchObject({ code: `CAIXA-1-${units.u2.code}` });
      expect(byId[ids.r4!]).toMatchObject({ code: 'CAIXA-1' });
      // O turno aberto antigo continua aberto e ocupa o "Caixa 1": outro turno no mesmo terminal é recusado.
      expect(await errorOf(admin.query(
        `INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, operator, status, initial_amount, opened_at)
         VALUES ($1, $2, $3, $4, 'Outra', 'aberto', 0, now())`, [randomUUID(), tenantId, companies.a, units.u1.id])))
        .toMatchObject({ code: '23505', constraint: 'uq_pos_cash_registers_one_open_per_terminal' });
    });
  });

  it('backfill do troco = min(max(0, Σ pagamentos − total), Σ dinheiro recebido); relatório conta as vendas e lista o troco limitado', async () => {
    await inPreD1State(async () => {
      const ids = await seedLegacy();
      // FIX-F5-O1 (M2): s6 = venda mista com Pix a mais + dinheiro (excesso 5,00 > dinheiro 3,00 → troco 300, limitado);
      // s7 = venda CANCELADA em dinheiro com troco (a regra vale igual: o troco foi devolvido na hora da venda).
      for (const [id, total, status, payments] of [
        [randomUUID(), '10.00', 'concluida', [['pix', '12.00'], ['dinheiro', '3.00']]],
        [randomUUID(), '8.00', 'cancelada', [['dinheiro', '10.00']]],
      ] as const) {
        await admin.query(
          'INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, discount, subtotal, total, status) VALUES ($1, $2, $3, $4, $5, 0, $6, $6, $7)',
          [id, tenantId, companies.a, units.u1.id, ids.r1, total, status]);
        for (const [method, amount] of payments) {
          await admin.query('INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount) VALUES ($1, $2, $3, $4, $5, $6)',
            [randomUUID(), tenantId, companies.a, id, method, amount]);
        }
        ids[status === 'cancelada' ? 's7' : 's6'] = id;
      }
      await admin.query(upSql);
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      const change = Object.fromEntries((await admin.query('SELECT id::text AS id, change_cents::int AS c FROM public.pos_sales WHERE id = ANY($1::uuid[])',
        [[ids.s1, ids.s2, ids.s3, ids.s4, ids.s5, ids.s6, ids.s7]])).rows.map((row) => [row.id, row.c]));
      // s1: 30,00 em dinheiro para 25,50 → 450 (só dinheiro, com troco); s2: Pix 6 + dinheiro 5 para 10 → 100 (excesso cabe
      // no dinheiro); s3: crédito a mais, SEM dinheiro → 0; s4: dinheiro exato → 0; s5: Pix → 0; s6: Pix 12 + dinheiro 3 para
      // 10 → excesso 500 cortado no dinheiro 300; s7: cancelada, dinheiro 10 para 8 → 200.
      expect(change).toEqual({ [ids.s1!]: 450, [ids.s2!]: 100, [ids.s3!]: 0, [ids.s4!]: 0, [ids.s5!]: 0, [ids.s6!]: 300, [ids.s7!]: 200 });
      // Turno já fechado não é recalculado: esperado e diferença gravados ficam.
      expect((await admin.query('SELECT expected_amount::text AS e, difference::text AS d FROM public.pos_cash_registers WHERE id = $1', [ids.r1])).rows[0])
        .toEqual({ e: '150.55', d: '-0.05' });
      const report = (await admin.query("SELECT counts FROM public.legacy_migration_reports WHERE tenant_id = $1 AND company_id = $2 AND migration = '20261213000300'",
        [tenantId, companies.a])).rows[0]?.counts;
      const counted = await one<{ terminals: number; registers: number }>(admin,
        `SELECT (SELECT count(*)::int FROM public.pos_terminals WHERE tenant_id = $1 AND company_id = $2 AND is_legacy_default) AS terminals,
                (SELECT count(*)::int FROM public.pos_cash_registers WHERE tenant_id = $1 AND company_id = $2) AS registers`, [tenantId, companies.a]);
      expect(counted.terminals).toBeGreaterThanOrEqual(3);
      expect(report).toEqual({ terminaisCaixa1: counted.terminals, turnosLigados: counted.registers, vendasConvertidas: 7, vendasComTrocoInferido: 4,
        vendasComTrocoInferidoLimitado: 1, movimentosConvertidos: 3 });
      const warnings = (await admin.query("SELECT warnings FROM public.legacy_migration_reports WHERE tenant_id = $1 AND company_id = $2 AND migration = '20261213000300'",
        [tenantId, companies.a])).rows[0]?.warnings;
      expect(warnings).toEqual([{ tipo: 'troco inferido limitado', vendaId: ids.s6, excessoCents: 500, dinheiroCents: 300, trocoCents: 300 }]);
      // A empresa B não teve corte: avisos vazios.
      const warningsB = (await admin.query("SELECT warnings FROM public.legacy_migration_reports WHERE tenant_id = $1 AND company_id = $2 AND migration = '20261213000300'",
        [tenantId, companies.b])).rows[0]?.warnings;
      expect(warningsB).toEqual([]);
      // O down reconhece o troco limitado como "o inferido" (mesma regra; sem recalcular nada antes): desce sem recusar.
      await admin.query('SAVEPOINT down_troco');
      await admin.query(downSql);
      await admin.query('ROLLBACK TO SAVEPOINT down_troco');
    });
  });

  it('fração de centavo para a migração (tabela, coluna e contagem)', async () => {
    await inPreD1State(async () => {
      const ids = await seedLegacy();
      await admin.query('ALTER TABLE public.pos_sales ALTER COLUMN total TYPE numeric(12,3)');
      await admin.query('UPDATE public.pos_sales SET total = 10.005 WHERE id = $1', [ids.s4]);
      const error = await errorOf(admin.query(upSql));
      expect(error.message).toBe('DZ23_F5_PDV_FRACAO_DE_CENTAVO:pos_sales.total:1');
    });
  });

  it('ciclo up → down → up com as colunas antigas intactas e os dois índices antigos de volta; o down recusa quando perderia dado (F5-L1: o corte desce antes e sobe depois)', async () => {
    const fingerprint = async () => {
      const parts: string[] = [];
      for (const [table, columns] of [
        ['pos_cash_registers', 'initial_amount, expected_amount, informed_amount, difference, status'],
        ['pos_cash_movements', 'amount'], ['pos_sales', 'discount, subtotal, total'], ['pos_sale_items', 'unit_price, quantity, discount'],
        ['pos_sale_payments', 'amount'], ['pos_finance_ledger_entries', 'amount'],
      ] as const) {
        const { rows } = await admin.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(id::text || '|' || concat_ws('|', ${columns}), ',' ORDER BY id), '')) AS h FROM public.${table}`);
        parts.push(`${table}:${rows[0].n}:${rows[0].h}`);
      }
      return parts;
    };
    const indexDefinition = async (name: string) => (await admin.query('SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = $2', ['public', name])).rows[0]?.indexdef ?? null;
    const column = async (table: string, name: string) => (await admin.query(
      'SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3', ['public', table, name])).rows[0].n;

    await admin.query('BEGIN');
    try {
      await neutralizeForDown();
      // Recusas antes de mexer: turno em fechamento e evento do turno.
      const register = await one<{ id: string; company_id: string }>(admin, 'SELECT id::text AS id, company_id FROM public.pos_cash_registers WHERE tenant_id = $1 ORDER BY id LIMIT 1', [tenantId]);
      await admin.query('SAVEPOINT recusa');
      await admin.query("UPDATE public.pos_cash_registers SET status = 'fechando', closed_at = NULL WHERE id = $1", [register.id]);
      expect((await errorOf(admin.query(downSql))).message).toMatch(/^DZ23_F5_PDV_DOWN_TURNO_EM_FECHAMENTO:/u);
      await admin.query('ROLLBACK TO SAVEPOINT recusa');
      await admin.query('ALTER TABLE public.pos_shift_events ENABLE TRIGGER USER');
      await admin.query("INSERT INTO public.pos_shift_events (tenant_id, company_id, register_id, event_type, created_by) VALUES ($1, $2, $3, 'fechamento_iniciado', 'teste:f5d1')",
        [tenantId, register.company_id, register.id]);
      expect((await errorOf(admin.query(downSql))).message).toMatch(/^DZ23_F5_PDV_DOWN_HAS_ROWS:/u);
      await admin.query('ROLLBACK TO SAVEPOINT recusa');

      const before = await fingerprint();
      await admin.query(downSql);
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      expect(await fingerprint()).toEqual(before);
      expect(await indexDefinition('uq_pos_cash_registers_one_open_per_unit')).toBe(
        "CREATE UNIQUE INDEX uq_pos_cash_registers_one_open_per_unit ON public.pos_cash_registers USING btree (tenant_id, company_id, business_unit_id) WHERE ((business_unit_id IS NOT NULL) AND (status = 'aberto'::text) AND (closed_at IS NULL) AND (deleted_at IS NULL))");
      expect(await indexDefinition('uq_pos_cash_registers_one_open_per_company_legacy')).toBe(
        "CREATE UNIQUE INDEX uq_pos_cash_registers_one_open_per_company_legacy ON public.pos_cash_registers USING btree (tenant_id, company_id) WHERE ((business_unit_id IS NULL) AND (status = 'aberto'::text) AND (closed_at IS NULL) AND (deleted_at IS NULL))");
      expect(await indexDefinition('uq_pos_cash_registers_one_open_per_terminal')).toBeNull();
      for (const [table, name] of [['pos_cash_registers', 'terminal_id'], ['pos_cash_registers', 'initial_amount_cents'], ['pos_sales', 'change_cents'],
        ['pos_sale_payments', 'amount_cents'], ['pos_finance_ledger_entries', 'amount_cents']] as const) {
        expect(await column(table, name), `${table}.${name}`).toBe(0);
      }
      expect((await admin.query("SELECT to_regclass('public.pos_terminals') AS t, to_regclass('public.pos_shift_events') AS e")).rows[0]).toEqual({ t: null, e: null });
      expect((await admin.query("SELECT column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pos_sale_items' AND column_name = 'discount'")).rows[0].column_default).toBe('0');

      await admin.query(upSql);
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      expect(await fingerprint()).toEqual(before);
      expect(await indexDefinition('uq_pos_cash_registers_one_open_per_unit')).toBeNull();
      expect(await indexDefinition('uq_pos_cash_registers_one_open_per_terminal')).not.toBeNull();
      const pending = await one<{ n: number }>(admin, 'SELECT count(*)::int AS n FROM public.pos_cash_registers WHERE terminal_id IS NULL');
      expect(pending.n).toBe(0);
      const mismatch = await one<{ n: number }>(admin, 'SELECT count(*)::int AS n FROM public.pos_sales WHERE total * 100 <> total_cents');
      expect(mismatch.n).toBe(0);

      // F5-L1 (RW9): o corte sobe de novo sobre a D1 refeita (a conferência final dele exige o RLS forçado de volta) e o banco
      // volta ao estado de depois do corte: terminal obrigatório e a coluna antiga só leitura.
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
      await admin.query(cutUpSql);
      expect(await cutApplied()).toBe(true);
      expect(await one(admin, "SELECT attnotnull FROM pg_catalog.pg_attribute WHERE attrelid = 'public.pos_cash_registers'::regclass AND attname = 'terminal_id'"))
        .toEqual({ attnotnull: true });
      expect(await one(admin, "SELECT count(*)::int AS n FROM pg_catalog.pg_trigger WHERE NOT tgisinternal AND (tgname LIKE 'trg\\_pos\\_%\\_money\\_sync' OR tgname = 'trg_pos_cash_registers_terminal')"))
        .toEqual({ n: 0 });
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
