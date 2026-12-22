import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { PosRepository } from '../api/src/pos/index.js';
import { SaleV2Service, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { DatabasePosShiftOwnerReader } from '../api/src/routes/pos/pos.handlers.js';
import { finalizeSaleBodySchema } from '../api/src/routes/pos/pos.schemas.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';
import { cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { PosActorContext } from '../api/src/pos/shifts/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-D2 no Postgres real (banco descartável dz23_f5_d2; tabelas da F5-D1, sem migração nova). Os três defeitos que a D2
 * mata, cada um com prova que falha no código de antes (RED guardado em evidencias/F05/D2):
 *   (1) reabrir o caixa apagava o fechamento anterior → fechamentos numerados (closing_seq 1, 2…) e só-inserção, com o
 *       evento `reabertura` (motivo, aprovador, fechamento que deixou de valer);
 *   (2) o fechamento não travava contra outra operação no mesmo turno → `FOR UPDATE` no turno (T6): dois fechamentos
 *       simultâneos (um fecha, o outro 409) e sangria × fechamento (a sangria entra antes e está no esperado, ou 409),
 *       com duas conexões e barreira, e repetições sem barreira. O caso venda × fechamento completo é da D3;
 *   (3) a conferência do dono do turno ("só os seus") acontecia antes da transação → agora sob a trava do turno.
 * Mais: caminho antigo olha só o "Caixa 1"; fechamento por forma em centavos; idempotência dos eventos; empresa B não vê
 * o turno da A. Nenhuma transação fica aberta no servidor no fim (o `finally` de cada caso desfaz o que segurou).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companies = { a: randomUUID(), b: randomUUID(), c: randomUUID() };
const suffix = randomUUID().replaceAll('-', '').slice(0, 6).toUpperCase();
const unitC = { id: randomUUID(), code: `LC${suffix}` };
const CORTE = randomUUID();
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
// Junção F5 onda 2: arquivo ausente falha alto (antes virava '' e o ciclo rodava uma migração vazia).
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const estornoUp = readSql(new URL('20261213000380_f5_pdv_evento_estorno.sql', scriptsDir));
const estornoDown = readSql(new URL('down/20261213000380_f5_pdv_evento_estorno.sql', scriptsDir));
const OLD_TABLES = ['pos_cash_registers', 'pos_cash_movements', 'pos_sales', 'pos_sale_items', 'pos_sale_payments'] as const;

type Outcome = { ok: true; value: unknown } | { ok: false; status?: number; code?: string };

const settle = async (promise: Promise<unknown>): Promise<Outcome> => {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    const failure = error as { statusCode?: number; code?: string };
    return { ok: false, ...(failure.statusCode !== undefined ? { status: failure.statusCode } : {}), ...(failure.code !== undefined ? { code: failure.code } : {}) };
  }
};

/** A promessa ainda não terminou depois de `ms` (está esperando a trava)? */
const stillPending = async (promise: Promise<unknown>, ms = 300): Promise<boolean> =>
  Promise.race([promise.then(() => false, () => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(true), ms))]);

describeWithDatabase('F5-D2: turno do PDV — histórico numerado, trava do turno e "só os seus" sob a trava (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const holder = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let pos: PosRepository;
  let shifts: ShiftService<DatabaseTransaction>;

  const scopeOf = (company: string, units: string[] = []) => ({ tenantId, companyId: company, businessUnitIds: units });
  const ctx = (company: string, actorId: string, extra: Partial<PosActorContext> = {}): PosActorContext => ({
    scope: scopeOf(company, company === companies.c ? [unitC.id] : []), actorId, ownerOnly: false, foreignShift: 'not_found', ...extra,
  });
  const key = (label: string) => `d2-${label}-${randomUUID()}`;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await holder.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    pos = new PosRepository(database);
    shifts = new ShiftService(postgresShiftBackend(database));
    await cleanup();
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F5-D2', 'active')", [tenantId, `tenant-f5d2-${tenantId}`]);
    for (const [label, companyId] of Object.entries(companies)) {
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F5-D2', 'active')",
        [companyId, tenantId, `empresa-f5d2-${label}-${companyId}`]);
    }
    await asApp(companies.c, async () => {
      await app.query(
        "INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, 'Loja SINTETICO', 'ACTIVE', 'teste:f5d2', now(), now())",
        [unitC.id, tenantId, companies.c, unitC.code],
      );
    }, { commit: true, units: [unitC.id] });
    for (const company of [companies.a, companies.c]) {
      await admin.query(
        "INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Corte SINTETICO', $4, 25.50, 'dono')",
        [company === companies.a ? CORTE : randomUUID(), tenantId, company, `CORTE-${randomUUID()}`],
      );
    }
  });

  afterAll(async () => {
    await holder.query('ROLLBACK').catch(() => undefined);
    await app.query('ROLLBACK').catch(() => undefined);
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await holder.end();
    await app.end();
    await admin.end();
  });

  /** Apaga o que este arquivo gravou (o dono desliga o FORCE e os gatilhos de só-inserção só nesta transação). */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      for (const table of OLD_TABLES) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      await admin.query('ALTER TABLE public.business_units NO FORCE ROW LEVEL SECURITY');
      for (const table of ['pos_shift_events', 'pos_shift_closing_lines']) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      }
      await admin.query('DELETE FROM public.pos_settings WHERE tenant_id = $1', [tenantId]);
      for (const table of ['pos_sale_sales_sync', 'pos_sale_integration_outbox', 'pos_finance_ledger_entries', 'pos_cash_movements', 'pos_sale_payments',
        'pos_sale_items', 'inventory_stock_movements', 'pos_sales', 'pos_finalize_idempotency', 'pos_cash_registers', 'pos_terminals']) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      }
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

  /** Transação do app (dz23_app) com o escopo dado; desfeita no fim, salvo `commit`. */
  async function asApp<T>(company: string, work: () => Promise<T>, options: { commit?: boolean; units?: string[]; client?: Client } = {}): Promise<T> {
    const client = options.client ?? app;
    await client.query('BEGIN');
    try {
      await client.query(
        "SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', $3, true)",
        [tenantId, company, (options.units ?? (company === companies.c ? [unitC.id] : [])).join(',')],
      );
      const result = await work();
      await client.query(options.commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }

  const rows = async <T>(company: string, text: string, params: unknown[] = []): Promise<T[]> =>
    asApp(company, async () => (await app.query(text, params)).rows as T[]);

  async function newTerminal(company: string, code: string, unit: string | null = null): Promise<string> {
    const id = randomUUID();
    await asApp(company, () => app.query(
      `INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'teste:f5d2', 'teste:f5d2')`,
      [id, tenantId, company, unit, `Terminal ${code}`, `${code}-${suffix}`],
    ), { commit: true });
    return id;
  }

  /** Segura o turno com `FOR UPDATE` numa segunda conexão (como um fechamento em andamento). */
  async function holdShift(company: string, shiftId: string): Promise<void> {
    await holder.query('BEGIN');
    await holder.query(
      "SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', $3, true)",
      [tenantId, company, company === companies.c ? unitC.id : ''],
    );
    await holder.query('SELECT id FROM public.pos_cash_registers WHERE id = $1 FOR UPDATE', [shiftId]);
  }

  async function legacyOpen(company: string, actorId: string, initialAmount = 100): Promise<string> {
    const register = await pos.openRegister(scopeOf(company), { operator: `Operador ${actorId}`, initialAmount, actorId });
    return register.id;
  }

  async function closeLegacyLeftovers(company: string): Promise<void> {
    // Cada caso do caminho antigo começa sem turno aberto no "Caixa 1" da empresa.
    const open = await rows<{ id: string }>(company, `SELECT r.id::text AS id FROM public.pos_cash_registers r JOIN public.pos_terminals t ON t.id = r.terminal_id
      WHERE r.tenant_id = $1 AND r.company_id = $2 AND t.is_legacy_default AND r.status IN ('aberto', 'fechando')`, [tenantId, company]);
    for (const row of open) {
      await asApp(company, () => app.query("UPDATE public.pos_cash_registers SET status = 'fechado', closed_at = now() WHERE id = $1", [row.id]), { commit: true });
    }
  }

  /* ------------------------------------------------------------------------------------------------
   * R-F5-10: migração 20261213000380 (evento estorno_venda) — ciclo up → down → up numa transação desfeita
   * ---------------------------------------------------------------------------------------------- */

  const typeCheck = async () => (await admin.query(
    "SELECT pg_catalog.pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint WHERE conrelid = 'public.pos_shift_events'::regclass AND conname = 'pos_shift_events_type_check'",
  )).rows[0]?.def as string;

  it('R-F5-10: ciclo up → down → up da 000380 (CHECK com e sem estorno_venda; o down sem evento gravado passa)', async () => {
    expect(estornoUp).not.toBe('');
    expect(await typeCheck()).toContain("'estorno_venda'");
    await admin.query('BEGIN');
    try {
      // O down recusa com estorno gravado (caso provado adiante); aqui, numa transação DESFEITA no fim, o banco fica sem
      // nenhum para o ciclo não depender do que outras rodadas deixaram.
      await admin.query('ALTER TABLE public.pos_shift_events DISABLE TRIGGER USER');
      await admin.query("DELETE FROM public.pos_shift_events WHERE event_type = 'estorno_venda'");
      await admin.query('ALTER TABLE public.pos_shift_events ENABLE TRIGGER USER');
      await admin.query(estornoDown);
      expect(await typeCheck()).not.toContain('estorno_venda');
      const refund = await admin.query("SELECT count(*)::int AS n FROM pg_catalog.pg_constraint WHERE conname = 'pos_shift_events_refund_check'");
      expect(refund.rows[0]).toEqual({ n: 0 });
      // FIX-F5-O2 (item 6): a FK composta do estorno, a chave dela no movimento e a coluna gerada saem no down e voltam no up.
      const refundLink = async () => (await admin.query(`SELECT
          (SELECT count(*)::int FROM pg_catalog.pg_constraint WHERE conname IN ('pos_shift_events_refund_movement_fkey', 'pos_cash_movements_event_target_key')) AS constraints,
          (SELECT count(*)::int FROM pg_catalog.pg_attribute WHERE attrelid = 'public.pos_shift_events'::regclass AND attname = 'cash_movement_type' AND NOT attisdropped) AS columns`)).rows[0];
      expect(await refundLink()).toEqual({ constraints: 0, columns: 0 });
      await admin.query(estornoUp);
      expect(await typeCheck()).toContain("'estorno_venda'");
      expect(await refundLink()).toEqual({ constraints: 2, columns: 1 });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('FIX-F5-O2 (item 6): estorno_venda só aponta para movimento "cancelamento" do MESMO turno do evento (FK composta da 000380)', async () => {
    await closeLegacyLeftovers(companies.a);
    const shiftA = await legacyOpen(companies.a, 'caixa-1', 100);
    const terminal = await newTerminal(companies.a, 'T-ESTORNO');
    const shiftB = (await shifts.open(ctx(companies.a, 'caixa-2'), { terminalId: terminal, initialAmountCents: 0, operator: 'Caixa 2' }, key('abrir-b'))).shift.id;
    const outcome = await asApp(companies.a, async () => {
      const movement = async (register: string, type: string) => {
        const id = randomUUID();
        await app.query(`INSERT INTO public.pos_cash_movements (id, tenant_id, company_id, register_id, type, amount_cents, operator, created_by)
          VALUES ($1, $2, $3, $4, $5, 1000, 'Operador', 'teste:fixo2')`, [id, tenantId, companies.a, register, type]);
        return id;
      };
      const sangriaA = await movement(shiftA, 'sangria');
      const cancelB = await movement(shiftB, 'cancelamento');
      const cancelA = await movement(shiftA, 'cancelamento');
      const event = async (label: string, movementId: string): Promise<{ code?: string; constraint?: string } | 'ok'> => {
        await app.query('SAVEPOINT evento');
        try {
          await app.query(`INSERT INTO public.pos_shift_events (tenant_id, company_id, register_id, event_type, amount_cents, cash_movement_id, payload, idempotency_key, request_fingerprint, created_by)
            VALUES ($1, $2, $3, 'estorno_venda', 1000, $4, $5::jsonb, $6, $7, 'teste:fixo2')`,
          [tenantId, companies.a, shiftA, movementId, JSON.stringify({ saleId: randomUUID() }), `fixo2-estorno-${label}-${randomUUID()}`, 'a'.repeat(64)]);
          await app.query('RELEASE SAVEPOINT evento');
          return 'ok';
        } catch (error) {
          await app.query('ROLLBACK TO SAVEPOINT evento');
          const pg = error as { code?: string; constraint?: string };
          return { code: pg.code, constraint: pg.constraint };
        }
      };
      return { sangria: await event('sangria', sangriaA), otherShift: await event('outro-turno', cancelB), right: await event('certo', cancelA) };
    });
    // Movimento de outro tipo (sangria) ou de outro turno → o banco recusa; cancelamento do próprio turno passa.
    expect(outcome).toEqual({
      sangria: { code: '23503', constraint: 'pos_shift_events_refund_movement_fkey' },
      otherShift: { code: '23503', constraint: 'pos_shift_events_refund_movement_fkey' },
      right: 'ok',
    });
  });

  /* ------------------------------------------------------------------------------------------------
   * Defeito (1): reabrir apagava o fechamento anterior
   * ---------------------------------------------------------------------------------------------- */

  it('defeito 1 (caminho antigo): fecha, reabre e fecha de novo → closing_seq 1 e 2 guardados e evento reabertura com aprovador', async () => {
    await closeLegacyLeftovers(companies.a);
    const register = await legacyOpen(companies.a, 'caixa-1', 100);
    await pos.closeRegister(scopeOf(companies.a), { registerId: register, informedAmount: 100, actorId: 'caixa-1' });
    await pos.reopenRegister(scopeOf(companies.a), { registerId: register, actorId: 'gerente-1' });
    const second = await pos.closeRegister(scopeOf(companies.a), { registerId: register, informedAmount: 90, notes: 'Faltou dinheiro na recontagem', actorId: 'caixa-1' });
    expect(second.status).toBe('divergente');

    const lines = await rows(companies.a, `SELECT closing_seq, method, expected_cents::int AS e, informed_cents::int AS i, difference_cents::int AS d, justification
      FROM public.pos_shift_closing_lines WHERE register_id = $1 ORDER BY closing_seq, method`, [register]);
    expect(lines).toEqual([
      { closing_seq: 1, method: 'dinheiro', e: 10000, i: 10000, d: 0, justification: null },
      { closing_seq: 2, method: 'dinheiro', e: 10000, i: 9000, d: -1000, justification: 'Faltou dinheiro na recontagem' },
    ]);
    const events = await rows<{ event_type: string; closing_seq: number | null; approved_by: string | null; reason: string | null }>(companies.a,
      'SELECT event_type, closing_seq, approved_by, reason FROM public.pos_shift_events WHERE register_id = $1 ORDER BY created_at, id', [register]);
    expect(events.map((event) => [event.event_type, event.closing_seq])).toEqual([['aberto', null], ['fechamento', 1], ['reabertura', 1], ['fechamento', 2]]);
    expect(events[2]).toMatchObject({ approved_by: 'gerente-1' });
    expect(events[2]!.reason!.length).toBeGreaterThanOrEqual(10);
    // Espelho do fechamento vigente (o 2º) no turno.
    expect((await rows(companies.a, 'SELECT expected_amount_cents::int AS e, informed_amount_cents::int AS i, difference_cents::int AS d FROM public.pos_cash_registers WHERE id = $1', [register]))[0])
      .toEqual({ e: 10000, i: 9000, d: -1000 });
  });

  it('defeito 1 (API nova): reabrir com pos.approve, motivo e previewHash guarda o fechamento 1; fechar de novo gera o 2', async () => {
    const terminal = await newTerminal(companies.a, 'T-HIST');
    const opened = await shifts.open(ctx(companies.a, 'caixa-1'), { terminalId: terminal, initialAmountCents: 5000, operator: 'Caixa 1' }, key('abrir'));
    const preview = await shifts.closingPreview(ctx(companies.a, 'caixa-1'), opened.shift.id);
    await shifts.close(ctx(companies.a, 'caixa-1'), opened.shift.id, { informed: [{ method: 'dinheiro', informedCents: 5000 }], previewHash: preview.previewHash, idempotencyKey: key('fechar') });
    const detail = await shifts.get(ctx(companies.a, 'gerente-1'), opened.shift.id);
    await shifts.reopen(ctx(companies.a, 'gerente-1'), opened.shift.id, { reason: 'Contagem refeita a pedido da gerência', previewHash: detail.reopenPreviewHash!, idempotencyKey: key('reabrir') });
    const again = await shifts.closingPreview(ctx(companies.a, 'caixa-1'), opened.shift.id);
    const closed = await shifts.close(ctx(companies.a, 'caixa-1'), opened.shift.id, {
      informed: [{ method: 'dinheiro', informedCents: 5100, justification: 'Sobra de troco encontrada na gaveta' }], previewHash: again.previewHash, idempotencyKey: key('fechar2'),
    });
    expect(closed.closing.closingSeq).toBe(2);
    const history = await shifts.history(ctx(companies.a, 'gerente-1'), opened.shift.id);
    expect(history.closings.map((closing) => [closing.closingSeq, closing.lines[0]!.informedCents])).toEqual([[1, 5000], [2, 5100]]);
    const reopenEvent = history.events.find((event) => event.eventType === 'reabertura')!;
    expect(reopenEvent).toMatchObject({ closingSeq: 1, approvedBy: 'gerente-1', reason: 'Contagem refeita a pedido da gerência' });
  });

  /* ------------------------------------------------------------------------------------------------
   * Defeito (2): fechamento sem trava
   * ---------------------------------------------------------------------------------------------- */

  it('defeito 2: dois fechamentos simultâneos (duas conexões, barreira): um fecha, o outro recebe 409', async () => {
    await closeLegacyLeftovers(companies.a);
    const register = await legacyOpen(companies.a, 'caixa-1', 100);
    try {
      await holdShift(companies.a, register);
      const first = settle(pos.closeRegister(scopeOf(companies.a), { registerId: register, informedAmount: 100, actorId: 'caixa-1' }));
      const second = settle(pos.closeRegister(scopeOf(companies.a), { registerId: register, informedAmount: 100, actorId: 'caixa-1' }));
      expect(await stillPending(first)).toBe(true);
      await holder.query('COMMIT');
      const outcomes = await Promise.all([first, second]);
      expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
      expect(outcomes.find((outcome) => !outcome.ok)).toMatchObject({ ok: false, status: 409 });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
    }
    const seqs = await rows<{ closing_seq: number }>(companies.a, 'SELECT DISTINCT closing_seq FROM public.pos_shift_closing_lines WHERE register_id = $1', [register]);
    expect(seqs).toEqual([{ closing_seq: 1 }]);
  });

  it('defeito 2: sangria × fechamento (barreira): o fechamento confirma primeiro → a sangria recebe 409 e não entra no turno fechado', async () => {
    await closeLegacyLeftovers(companies.a);
    const register = await legacyOpen(companies.a, 'caixa-1', 100);
    try {
      await holdShift(companies.a, register);
      const sangria = settle(pos.createCashMovement(scopeOf(companies.a), { type: 'sangria', amount: 10, operator: 'Caixa', actorId: 'caixa-1' }));
      expect(await stillPending(sangria)).toBe(true);
      // O "fechamento" da outra conexão confirma enquanto a sangria espera a trava.
      await holder.query("UPDATE public.pos_cash_registers SET status = 'fechado', expected_amount_cents = 10000, informed_amount_cents = 10000, difference_cents = 0, closed_at = now() WHERE id = $1", [register]);
      await holder.query('COMMIT');
      expect(await sangria).toMatchObject({ ok: false, status: 409 });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
    }
    expect(await rows(companies.a, "SELECT id FROM public.pos_cash_movements WHERE register_id = $1 AND type = 'sangria'", [register])).toEqual([]);
  });

  it('defeito 2 (venda do caminho antigo, barreira): o fechamento confirma enquanto a venda espera a trava → 409 POS_SHIFT_CLOSED, nada gravado (o caso completo da venda v2 é da D3)', async () => {
    await closeLegacyLeftovers(companies.a);
    const register = await legacyOpen(companies.a, 'caixa-1', 100);
    try {
      await holdShift(companies.a, register);
      const sale = settle(pos.finalizeSale(scopeOf(companies.a), {
        idempotencyKey: key('venda-x-fechamento'), actorId: 'caixa-1', discount: 0, subtotal: 25.5, total: 25.5,
        items: [{ productId: CORTE, name: 'Corte', unitPrice: 25.5, quantity: 1 }], payments: [{ method: 'dinheiro', amount: 25.5 }],
      }));
      expect(await stillPending(sale)).toBe(true);
      await holder.query("UPDATE public.pos_cash_registers SET status = 'fechado', expected_amount_cents = 10000, informed_amount_cents = 10000, difference_cents = 0, closed_at = now() WHERE id = $1", [register]);
      await holder.query('COMMIT');
      expect(await sale).toMatchObject({ ok: false, status: 409, code: 'POS_SHIFT_CLOSED' });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
    }
    expect(await rows(companies.a, 'SELECT id FROM public.pos_sales WHERE register_id = $1', [register])).toEqual([]);
  });

  it('defeito 2 (API nova, 20 repetições sem barreira): dois fechamentos simultâneos — exatamente um fecha', async () => {
    const terminal = await newTerminal(companies.a, 'T-CORRIDA');
    for (let round = 0; round < 20; round += 1) {
      const opened = await shifts.open(ctx(companies.a, 'caixa-1'), { terminalId: terminal, initialAmountCents: 1000, operator: 'Caixa' }, key(`abrir-${round}`));
      const preview = await shifts.closingPreview(ctx(companies.a, 'caixa-1'), opened.shift.id);
      const attempt = (label: string) => settle(shifts.close(ctx(companies.a, 'caixa-1'), opened.shift.id, {
        informed: [{ method: 'dinheiro', informedCents: 1000 }], previewHash: preview.previewHash, idempotencyKey: key(label),
      }));
      const outcomes = await Promise.all([attempt(`a-${round}`), attempt(`b-${round}`)]);
      expect(outcomes.filter((outcome) => outcome.ok), `rodada ${round}`).toHaveLength(1);
      expect(outcomes.find((outcome) => !outcome.ok), `rodada ${round}`).toMatchObject({ status: 409 });
      const seqs = await rows(companies.a, 'SELECT DISTINCT closing_seq FROM public.pos_shift_closing_lines WHERE register_id = $1', [opened.shift.id]);
      expect(seqs, `rodada ${round}`).toEqual([{ closing_seq: 1 }]);
    }
  });

  it('defeito 2 (API nova, 20 repetições sem barreira): sangria × fechamento — a sangria entra antes (fechamento fica velho, 409) ou recebe 409; nunca num turno fechado', async () => {
    const terminal = await newTerminal(companies.a, 'T-SANGRIA');
    for (let round = 0; round < 20; round += 1) {
      const opened = await shifts.open(ctx(companies.a, 'caixa-1'), { terminalId: terminal, initialAmountCents: 10000, operator: 'Caixa' }, key(`abrir-s-${round}`));
      const preview = await shifts.closingPreview(ctx(companies.a, 'caixa-1'), opened.shift.id);
      const [sangria, close] = await Promise.all([
        settle(shifts.cashMovement(ctx(companies.a, 'caixa-1'), opened.shift.id, { type: 'sangria', amountCents: 1000, reason: 'Sangria de rotina' }, key(`sangria-${round}`))),
        settle(shifts.close(ctx(companies.a, 'caixa-1'), opened.shift.id, { informed: [{ method: 'dinheiro', informedCents: 10000 }], previewHash: preview.previewHash, idempotencyKey: key(`fechar-s-${round}`) })),
      ]);
      expect([sangria.ok, close.ok].filter(Boolean), `rodada ${round}`).toHaveLength(1);
      const [state] = await rows<{ status: string }>(companies.a, 'SELECT status FROM public.pos_cash_registers WHERE id = $1', [opened.shift.id]);
      const movements = await rows(companies.a, "SELECT id FROM public.pos_cash_movements WHERE register_id = $1 AND type = 'sangria'", [opened.shift.id]);
      if (close.ok) {
        expect(sangria, `rodada ${round}`).toMatchObject({ ok: false, status: 409, code: 'POS_SHIFT_CLOSED' });
        expect(movements, `rodada ${round}`).toEqual([]);
        expect(state!.status).toBe('fechado');
      } else {
        expect(close, `rodada ${round}`).toMatchObject({ ok: false, status: 409, code: 'POS_SHIFT_PREVIEW_STALE' });
        expect(movements, `rodada ${round}`).toHaveLength(1);
        // Fecha de novo com a prévia nova (a sangria está no esperado) para liberar o terminal.
        const fresh = await shifts.closingPreview(ctx(companies.a, 'caixa-1'), opened.shift.id);
        expect(fresh.lines[0]).toEqual({ method: 'dinheiro', expectedCents: 9000 });
        await shifts.close(ctx(companies.a, 'caixa-1'), opened.shift.id, { informed: [{ method: 'dinheiro', informedCents: 9000 }], previewHash: fresh.previewHash, idempotencyKey: key(`refecha-${round}`) });
      }
    }
  });

  /* ------------------------------------------------------------------------------------------------
   * Defeito (3): "só os seus" conferido antes da transação
   * ---------------------------------------------------------------------------------------------- */

  it('defeito 3 (caminho antigo): no turno de outro operador, sangria, venda e fechamento com "só os seus" → 403 ACCESS_OWN_ONLY sob a trava, nada gravado', async () => {
    await closeLegacyLeftovers(companies.a);
    const register = await legacyOpen(companies.a, 'caixa-2', 100);
    const scope = scopeOf(companies.a);
    expect(await settle(pos.createCashMovement(scope, { type: 'sangria', amount: 5, operator: 'Caixa 1', actorId: 'caixa-1', ownerOnly: true })))
      .toMatchObject({ ok: false, status: 403, code: 'ACCESS_OWN_ONLY' });
    expect(await settle(pos.finalizeSale(scope, {
      idempotencyKey: key('venda-alheia'), actorId: 'caixa-1', ownerOnly: true, discount: 0, subtotal: 25.5, total: 25.5,
      items: [{ productId: CORTE, name: 'Corte', unitPrice: 25.5, quantity: 1 }], payments: [{ method: 'dinheiro', amount: 25.5 }],
    }))).toMatchObject({ ok: false, status: 403, code: 'ACCESS_OWN_ONLY' });
    expect(await settle(pos.closeRegister(scope, { registerId: register, informedAmount: 100, actorId: 'caixa-1', ownerOnly: true })))
      .toMatchObject({ ok: false, status: 403, code: 'ACCESS_OWN_ONLY' });
    expect(await rows(companies.a, 'SELECT id FROM public.pos_cash_movements WHERE register_id = $1', [register])).toEqual([]);
    expect(await rows(companies.a, 'SELECT id FROM public.pos_sales WHERE register_id = $1', [register])).toEqual([]);
    expect((await rows<{ status: string }>(companies.a, 'SELECT status FROM public.pos_cash_registers WHERE id = $1', [register]))[0]!.status).toBe('aberto');
    // O dono do turno, com "só os seus", opera normalmente.
    await expect(pos.createCashMovement(scope, { type: 'suprimento', amount: 5, operator: 'Caixa 2', actorId: 'caixa-2', ownerOnly: true })).resolves.toMatchObject({ amount: 5 });
  });

  it('defeito 3 (API nova): turno alheio para "só os seus" → 404 POS_SHIFT_NOT_FOUND, sem revelar que existe', async () => {
    const terminal = await newTerminal(companies.a, 'T-DONO');
    const opened = await shifts.open(ctx(companies.a, 'caixa-2'), { terminalId: terminal, initialAmountCents: 0, operator: 'Caixa 2' }, key('abrir-dono'));
    const own = ctx(companies.a, 'caixa-1', { ownerOnly: true });
    for (const attempt of [
      () => shifts.cashMovement(own, opened.shift.id, { type: 'suprimento', amountCents: 100, reason: 'Troco' }, key('sup')),
      () => shifts.startClosing(own, opened.shift.id, key('ini')),
      () => shifts.closingPreview(own, opened.shift.id),
      () => shifts.history(own, opened.shift.id),
    ]) {
      expect(await settle(attempt())).toMatchObject({ ok: false, status: 404, code: 'POS_SHIFT_NOT_FOUND' });
    }
    expect(await shifts.current(own, terminal)).toBeNull();
    expect(await rows(companies.a, 'SELECT id FROM public.pos_cash_movements WHERE register_id = $1', [opened.shift.id])).toEqual([]);
  });

  /* ------------------------------------------------------------------------------------------------
   * Fechamento por forma em centavos, idempotência, Caixa 1 e isolamento
   * ---------------------------------------------------------------------------------------------- */

  it('fechamento por forma no Postgres: inicial 10000; dinheiro 2550 com 3000 entregues e troco 450; Pix 1000; sangria 5000 → dinheiro 7550, Pix 1000', async () => {
    const terminal = await newTerminal(companies.a, 'T-FORMAS');
    const opened = await shifts.open(ctx(companies.a, 'caixa-1'), { terminalId: terminal, initialAmountCents: 10000, operator: 'Caixa' }, key('abrir-formas'));
    await asApp(companies.a, async () => {
      const sale = async (totalCents: number, changeCents: number, payments: Array<[string, number]>) => {
        const id = randomUUID();
        await app.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, discount_cents, subtotal_cents, total_cents, change_cents, status, created_by)
          VALUES ($1, $2, $3, $4, 0, $5, $5, $6, 'concluida', 'caixa-1')`, [id, tenantId, companies.a, opened.shift.id, totalCents, changeCents]);
        for (const [method, amount] of payments) {
          await app.query('INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount_cents) VALUES ($1, $2, $3, $4, $5, $6)',
            [randomUUID(), tenantId, companies.a, id, method, amount]);
        }
      };
      await sale(2550, 450, [['dinheiro', 3000]]);
      await sale(1000, 0, [['pix', 1000]]);
    }, { commit: true });
    await shifts.cashMovement(ctx(companies.a, 'caixa-1'), opened.shift.id, { type: 'sangria', amountCents: 5000, reason: 'Sangria para o cofre' }, key('sangria-formas'));
    const preview = await shifts.closingPreview(ctx(companies.a, 'caixa-1'), opened.shift.id);
    expect(preview.lines).toEqual([{ method: 'dinheiro', expectedCents: 7550 }, { method: 'pix', expectedCents: 1000 }]);
    // Sangria acima do disponível: 409 com o disponível em centavos.
    expect(await settle(shifts.cashMovement(ctx(companies.a, 'caixa-1'), opened.shift.id, { type: 'sangria', amountCents: 7551, reason: 'Sangria grande' }, key('sangria-alta'))))
      .toMatchObject({ ok: false, status: 409, code: 'POS_CASH_INSUFFICIENT' });
    const closed = await shifts.close(ctx(companies.a, 'caixa-1'), opened.shift.id, {
      informed: [{ method: 'dinheiro', informedCents: 7550 }, { method: 'pix', informedCents: 1000 }], previewHash: preview.previewHash, idempotencyKey: key('fechar-formas'),
    });
    expect(closed.shift.status).toBe('fechado');
    expect(await rows(companies.a, 'SELECT method, expected_cents::int AS e, informed_cents::int AS i FROM public.pos_shift_closing_lines WHERE register_id = $1 ORDER BY method', [opened.shift.id]))
      .toEqual([{ method: 'dinheiro', e: 7550, i: 7550 }, { method: 'pix', e: 1000, i: 1000 }]);
  });

  it('idempotência no banco: a mesma sangria com a mesma chave lança uma vez; a mesma chave com outro valor → 409', async () => {
    const terminal = await newTerminal(companies.a, 'T-IDEM');
    const opened = await shifts.open(ctx(companies.a, 'caixa-1'), { terminalId: terminal, initialAmountCents: 10000, operator: 'Caixa' }, key('abrir-idem'));
    const sameKey = key('sangria-idem');
    const [one, two] = await Promise.all([
      shifts.cashMovement(ctx(companies.a, 'caixa-1'), opened.shift.id, { type: 'sangria', amountCents: 2000, reason: 'Cofre' }, sameKey),
      shifts.cashMovement(ctx(companies.a, 'caixa-1'), opened.shift.id, { type: 'sangria', amountCents: 2000, reason: 'Cofre' }, sameKey),
    ]);
    expect(one.movement.id).toBe(two.movement.id);
    expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
    expect(await rows(companies.a, "SELECT id FROM public.pos_cash_movements WHERE register_id = $1 AND type = 'sangria'", [opened.shift.id])).toHaveLength(1);
    expect(await settle(shifts.cashMovement(ctx(companies.a, 'caixa-1'), opened.shift.id, { type: 'sangria', amountCents: 2500, reason: 'Cofre' }, sameKey)))
      .toMatchObject({ ok: false, status: 409, code: 'POS_SHIFT_IDEMPOTENCY_CONFLICT' });
    // Abrir com a mesma chave em paralelo: um turno só.
    const otherTerminal = await newTerminal(companies.a, 'T-IDEM2');
    const openKey = key('abrir-par');
    const opens = await Promise.all([0, 1].map(() => shifts.open(ctx(companies.a, 'caixa-1'), { terminalId: otherTerminal, initialAmountCents: 0, operator: 'Caixa' }, openKey)));
    expect(new Set(opens.map((result) => result.shift.id)).size).toBe(1);
  });

  it('em fechamento: sangria → 409 POS_SHIFT_CLOSING; venda do caminho antigo no Caixa 1 em fechamento → 409 POS_SHIFT_CLOSING', async () => {
    await closeLegacyLeftovers(companies.a);
    const register = await legacyOpen(companies.a, 'caixa-1', 50);
    await shifts.startClosing(ctx(companies.a, 'caixa-1'), register, key('iniciar'));
    expect(await settle(shifts.cashMovement(ctx(companies.a, 'caixa-1'), register, { type: 'suprimento', amountCents: 100, reason: 'Troco' }, key('sup-fech'))))
      .toMatchObject({ ok: false, status: 409, code: 'POS_SHIFT_CLOSING' });
    expect(await settle(pos.finalizeSale(scopeOf(companies.a), {
      idempotencyKey: key('venda-fech'), actorId: 'caixa-1', discount: 0, subtotal: 25.5, total: 25.5,
      items: [{ productId: CORTE, name: 'Corte', unitPrice: 25.5, quantity: 1 }], payments: [{ method: 'dinheiro', amount: 25.5 }],
    }))).toMatchObject({ ok: false, status: 409, code: 'POS_SHIFT_CLOSING' });
    await shifts.cancelClosing(ctx(companies.a, 'caixa-1'), register, key('cancelar'));
    expect((await rows<{ status: string }>(companies.a, 'SELECT status FROM public.pos_cash_registers WHERE id = $1', [register]))[0]!.status).toBe('aberto');
  });

  it('caminho antigo olha só o "Caixa 1": turno aberto em outro terminal da mesma unidade não vira o caixa atual nem recebe venda/sangria antiga', async () => {
    const scope = { tenantId, companyId: companies.c, businessUnitIds: [unitC.id] };
    const legacy = await pos.openRegister(scope, { operator: 'Caixa 1', initialAmount: 10, actorId: 'caixa-1', businessUnitId: unitC.id });
    const caixa2 = await newTerminal(companies.c, 'CAIXA-2', unitC.id);
    // Aberto DEPOIS do Caixa 1: o caminho antigo antes escolhia o turno aberto mais recente de qualquer terminal.
    const other = await shifts.open(ctx(companies.c, 'caixa-2'), { terminalId: caixa2, initialAmountCents: 0, operator: 'Caixa 2' }, key('abrir-c2'));
    expect((await pos.getCurrentRegister(scope))?.id).toBe(legacy.id);
    await pos.createCashMovement(scope, { type: 'suprimento', amount: 1, operator: 'Caixa 1', actorId: 'caixa-1' });
    const movements = await rows<{ register_id: string }>(companies.c, "SELECT register_id::text AS register_id FROM public.pos_cash_movements WHERE type = 'suprimento' AND tenant_id = $1", [tenantId]);
    expect(movements.map((movement) => movement.register_id)).toEqual([legacy.id]);
    expect(movements.map((movement) => movement.register_id)).not.toContain(other.shift.id);
  });

  it('empresa B não vê nem opera turno da A (404 igual ao inexistente)', async () => {
    const terminal = await newTerminal(companies.a, 'T-ISOLA');
    const opened = await shifts.open(ctx(companies.a, 'caixa-1'), { terminalId: terminal, initialAmountCents: 0, operator: 'Caixa' }, key('abrir-isola'));
    for (const attempt of [() => shifts.get(ctx(companies.b, 'dono-b'), opened.shift.id), () => shifts.startClosing(ctx(companies.b, 'dono-b'), opened.shift.id, key('b-ini'))]) {
      expect(await settle(attempt())).toMatchObject({ ok: false, status: 404, code: 'POS_SHIFT_NOT_FOUND' });
    }
    expect(await settle(shifts.open(ctx(companies.b, 'dono-b'), { terminalId: terminal, initialAmountCents: 0, operator: 'B' }, key('b-abrir'))))
      .toMatchObject({ ok: false, status: 404, code: 'POS_TERMINAL_NOT_FOUND' });
  });

  /* ------------------------------------------------------------------------------------------------
   * Cancelamento em dinheiro: estorno no turno ATUAL do terminal (ADR-0008 §2.2/§2.3, H8; acréscimo da auditoria)
   * ---------------------------------------------------------------------------------------------- */

  async function legacySale(company: string, amount = 25.5): Promise<string> {
    const sale = await pos.finalizeSale(scopeOf(company), {
      idempotencyKey: key('venda-cancelar'), actorId: 'caixa-1', discount: 0, subtotal: amount, total: amount,
      items: [{ productId: CORTE, name: 'Corte', unitPrice: amount, quantity: 1 }], payments: [{ method: 'dinheiro', amount }],
    });
    return sale.id;
  }

  const closingSnapshot = (register: string) => Promise.all([
    rows(companies.a, 'SELECT closing_seq, method, expected_cents::text, informed_cents::text, difference_cents::text, justification FROM public.pos_shift_closing_lines WHERE register_id = $1 ORDER BY closing_seq, method', [register]),
    rows(companies.a, 'SELECT status, version, expected_amount_cents::text, informed_amount_cents::text, difference_cents::text, closed_at FROM public.pos_cash_registers WHERE id = $1', [register]),
    rows(companies.a, "SELECT id FROM public.pos_cash_movements WHERE register_id = $1 AND type = 'cancelamento'", [register]),
  ]);

  it('cancelar venda em dinheiro depois de fechar o turno original: o dinheiro sai do turno ATUAL; o fechamento antigo fica intacto', async () => {
    await closeLegacyLeftovers(companies.a);
    const original = await legacyOpen(companies.a, 'caixa-1', 100);
    const saleId = await legacySale(companies.a);
    await pos.closeRegister(scopeOf(companies.a), { registerId: original, informedAmount: 125.5, actorId: 'caixa-1' });
    const before = await closingSnapshot(original);
    const current = await legacyOpen(companies.a, 'caixa-2', 100);
    await pos.cancelSale(scopeOf(companies.a), { id: saleId, reason: 'Cliente desistiu', operator: 'Gerente', actorId: 'dono-1' });
    expect(await closingSnapshot(original)).toEqual(before);
    expect(before[2]).toEqual([]);
    expect(await rows(companies.a, "SELECT amount_cents::int AS cents, sale_id::text AS sale FROM public.pos_cash_movements WHERE register_id = $1 AND type = 'cancelamento'", [current]))
      .toEqual([{ cents: 2550, sale: saleId }]);
    const preview = await shifts.closingPreview(ctx(companies.a, 'caixa-2'), current);
    expect(preview.lines[0]).toEqual({ method: 'dinheiro', expectedCents: 10000 - 2550 });
    // R-F5-10: UM evento estorno_venda na linha do tempo do turno ATUAL (venda, valor, quem cancelou, chave); nada no original.
    const events = await rows<Record<string, unknown>>(companies.a, `SELECT register_id::text AS register, amount_cents::int AS cents, cash_movement_id IS NOT NULL AS movement,
        payload ->> 'saleId' AS sale, created_by, idempotency_key IS NOT NULL AS keyed FROM public.pos_shift_events WHERE event_type = 'estorno_venda' AND payload ->> 'saleId' = $1`, [saleId]);
    expect(events).toEqual([{ register: current, cents: 2550, movement: true, sale: saleId, created_by: 'dono-1', keyed: true }]);
    const history = await shifts.history(ctx(companies.a, 'dono-1'), current);
    expect(history.events.filter((event) => event.eventType === 'estorno_venda')).toEqual([expect.objectContaining({ amountCents: 2550, payload: expect.objectContaining({ saleId }) })]);
    // O down recusa enquanto há evento estorno_venda gravado (nada muda).
    await admin.query('BEGIN');
    try {
      await expect(admin.query(estornoDown)).rejects.toMatchObject({ message: expect.stringContaining('DZ23_F5_PDV_EVENTO_ESTORNO_DOWN_COM_EVENTOS') });
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await typeCheck()).toContain("'estorno_venda'");
  });

  it('FIX-F5-O2 (item 2): venda de 80,00 paga com 100,00 em dinheiro pela rota antiga — o corpo passa no formato, o financeiro recusa (409) e nada é gravado', async () => {
    await closeLegacyLeftovers(companies.a);
    const register = await legacyOpen(companies.a, 'caixa-1', 100);
    const product = randomUUID();
    await admin.query("INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Escova SINTETICO', $4, 80.00, 'dono')",
      [product, tenantId, companies.a, `ESCOVA-${randomUUID()}`]);
    const body = {
      idempotencyKey: key('venda-troco'), discount: 0, subtotal: 80, total: 80,
      items: [{ productId: product, name: 'Escova', unitPrice: 80, quantity: 1 }], payments: [{ method: 'dinheiro' as const, amount: 100 }],
    };
    // A rota antiga aceita Σ pagamentos ≥ total no formato (pos.schemas.ts: só recusa pagamento MENOR que o total; a chave
    // vem no cabeçalho Idempotency-Key)...
    const { idempotencyKey: _header, ...httpBody } = body;
    expect(finalizeSaleBodySchema.safeParse(httpBody).success).toBe(true);
    const before = await rows(companies.a, 'SELECT type, amount_cents::int AS cents FROM public.pos_cash_movements WHERE register_id = $1 ORDER BY created_at, id', [register]);
    // ...mas o razão do financeiro (PosFinanceLedgerService.recordSale → assertAllocation) exige Σ pagamentos = total: 409 e a
    // transação inteira desfeita — nenhuma venda, pagamento, movimento de caixa, efeito ou pendência.
    expect(await settle(pos.finalizeSale(scopeOf(companies.a), { ...body, actorId: 'caixa-1' })))
      .toMatchObject({ ok: false, status: 409, code: 'POS_FINANCE_ALLOCATION_MISMATCH' });
    expect(await rows(companies.a, 'SELECT id FROM public.pos_sales WHERE register_id = $1', [register])).toEqual([]);
    expect(await rows(companies.a, 'SELECT type, amount_cents::int AS cents FROM public.pos_cash_movements WHERE register_id = $1 ORDER BY created_at, id', [register])).toEqual(before);
    expect(await rows(companies.a, 'SELECT idempotency_key FROM public.pos_finalize_idempotency WHERE idempotency_key = $1', [body.idempotencyKey])).toEqual([]);
    // Com o valor exato (80,00), a mesma venda passa — o troco do dinheiro fica na tela (o servidor confere só o formato).
    const exact = await pos.finalizeSale(scopeOf(companies.a), { ...body, idempotencyKey: key('venda-exata'), payments: [{ method: 'dinheiro', amount: 80 }], actorId: 'caixa-1' });
    expect(exact.total).toBe(80);
  });

  it('cancelar venda em dinheiro sem turno aberto no terminal → 409 POS_SHIFT_REQUIRED e nada muda', async () => {
    await closeLegacyLeftovers(companies.a);
    const original = await legacyOpen(companies.a, 'caixa-1', 100);
    const saleId = await legacySale(companies.a);
    await pos.closeRegister(scopeOf(companies.a), { registerId: original, informedAmount: 125.5, actorId: 'caixa-1' });
    const before = await closingSnapshot(original);
    const outcome = await settle(pos.cancelSale(scopeOf(companies.a), { id: saleId, reason: 'Cliente desistiu', operator: 'Gerente', actorId: 'dono-1' }));
    expect(outcome).toMatchObject({ ok: false, status: 409, code: 'POS_SHIFT_REQUIRED' });
    expect(await closingSnapshot(original)).toEqual(before);
    expect((await rows<{ status: string }>(companies.a, 'SELECT status FROM public.pos_sales WHERE id = $1', [saleId]))[0]!.status).toBe('concluida');
    expect(await rows(companies.a, "SELECT id FROM public.pos_cash_movements WHERE sale_id = $1 AND type = 'cancelamento'", [saleId])).toEqual([]);
    expect(await rows(companies.a, "SELECT id FROM public.pos_sale_integration_outbox WHERE sale_id = $1 AND integration LIKE '%reversal'", [saleId])).toEqual([]);
    expect(await rows(companies.a, "SELECT id FROM public.pos_shift_events WHERE event_type = 'estorno_venda' AND payload ->> 'saleId' = $1", [saleId])).toEqual([]);
  });

  it('duas conexões cancelando a mesma venda ao mesmo tempo → um estorno só', async () => {
    await closeLegacyLeftovers(companies.a);
    await legacyOpen(companies.a, 'caixa-1', 100);
    const saleId = await legacySale(companies.a);
    const cancel = () => settle(pos.cancelSale(scopeOf(companies.a), { id: saleId, reason: 'Duplo clique', operator: 'Gerente', actorId: 'dono-1' }));
    const outcomes = await Promise.all([cancel(), cancel()]);
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(await rows(companies.a, "SELECT id FROM public.pos_cash_movements WHERE sale_id = $1 AND type = 'cancelamento'", [saleId])).toHaveLength(1);
    expect(await rows(companies.a, "SELECT id FROM public.pos_sale_integration_outbox WHERE sale_id = $1 AND integration = 'finance_reversal'", [saleId])).toHaveLength(1);
    expect(await rows(companies.a, "SELECT id FROM public.pos_shift_events WHERE event_type = 'estorno_venda' AND payload ->> 'saleId' = $1", [saleId])).toHaveLength(1);
    // Cancelar de novo depois (a venda já está cancelada): continua um estorno e um evento.
    await pos.cancelSale(scopeOf(companies.a), { id: saleId, reason: 'Repetição', operator: 'Gerente', actorId: 'dono-1' });
    expect(await rows(companies.a, "SELECT id FROM public.pos_shift_events WHERE event_type = 'estorno_venda' AND payload ->> 'saleId' = $1", [saleId])).toHaveLength(1);
  });

  it('leitor do dono do turno respeita a unidade de negócio: empresa com duas unidades, cada "Caixa 1" com o seu dono', async () => {
    const unitD = { id: randomUUID(), code: `LD${suffix}` };
    await asApp(companies.c, () => app.query(
      "INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, 'Loja 2 SINTETICO', 'ACTIVE', 'teste:f5d2', now(), now())",
      [unitD.id, tenantId, companies.c, unitD.code],
    ), { commit: true, units: [unitC.id, unitD.id] });
    const both = [unitC.id, unitD.id];
    const scopeC = { tenantId, companyId: companies.c, businessUnitIds: both, businessUnitId: unitC.id };
    const scopeD = { tenantId, companyId: companies.c, businessUnitIds: both, businessUnitId: unitD.id };
    await closeLegacyLeftovers(companies.c);
    await asApp(companies.c, async () => {
      await app.query("UPDATE public.pos_cash_registers SET status = 'fechado', closed_at = now() WHERE company_id = $1 AND status IN ('aberto', 'fechando')", [companies.c]);
    }, { commit: true, units: both });
    const regC = await pos.openRegister({ tenantId, companyId: companies.c, businessUnitIds: [unitC.id] }, { operator: 'Loja 1', initialAmount: 0, actorId: 'caixa-c', businessUnitId: unitC.id });
    const regD = await pos.openRegister({ tenantId, companyId: companies.c, businessUnitIds: [unitD.id] }, { operator: 'Loja 2', initialAmount: 0, actorId: 'caixa-d', businessUnitId: unitD.id });
    const reader = new DatabasePosShiftOwnerReader(database);
    // F5-R1: o leitor só tem o dono do turno pelo id (o "turno aberto do Caixa 1" saiu com o corte, sem uso).
    expect(await reader.registerOwner(scopeC, regC.id)).toEqual({ found: true, ownerId: 'caixa-c' });
    expect(await reader.registerOwner(scopeD, regD.id)).toEqual({ found: true, ownerId: 'caixa-d' });
    // Sessão só da loja 2: o turno da loja 1 é invisível (igual ao inexistente).
    const onlyD = { tenantId, companyId: companies.c, businessUnitIds: [unitD.id] };
    expect(await reader.registerOwner(onlyD, regC.id)).toEqual({ found: false });
    expect(await reader.registerOwner(onlyD, regD.id)).toEqual({ found: true, ownerId: 'caixa-d' });
    // E o serviço, sob a trava: o operador da loja 2 com "só os seus" não lança sangria no turno da loja 1.
    expect(await settle(pos.createCashMovement({ tenantId, companyId: companies.c, businessUnitIds: [unitC.id] }, {
      type: 'suprimento', amount: 1, operator: 'Loja 2', actorId: 'caixa-d', ownerOnly: true,
    }))).toMatchObject({ ok: false, status: 403, code: 'ACCESS_OWN_ONLY' });
  });

  it('nenhuma transação deste arquivo ficou aberta no servidor', async () => {
    const result = await admin.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity
      WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND usename LIKE 'dz23_f5_d2%' AND pid <> pg_catalog.pg_backend_pid()`);
    expect(result.rows[0]).toEqual({ n: 0 });
  });
});

/*
 * F5-D3 (acréscimo neste arquivo da D2; ADR-0008 §2.3, risco 3 do plano): venda v2 × fechamento no Postgres real. A venda trava o
 * turno com FOR SHARE POR ÚLTIMO (depois do estoque, T3–T5); o fechamento trava o turno com FOR UPDATE. Com barreira (uma segunda
 * conexão segura o turno como um fechamento em andamento), 100 repetições: a venda fica esperando com o estoque já travado e, quando
 * o "fechamento" confirma, recebe 409 POS_SHIFT_CLOSED sem gravar nada; quando ele desiste, a venda entra e o fechamento seguinte a
 * conta no dinheiro esperado. Mais 20 rodadas sem barreira (venda e fechamento de verdade ao mesmo tempo). Nenhum impasse.
 */
const VS_ROUNDS = 100;
const VS_FREE_ROUNDS = 20;
const VS_DEADLOCK = new Set(['40P01', '40001', '55P03', 'POS_SALE_CONCURRENT_UPDATE', 'POS_SHIFT_CONCURRENT_UPDATE', 'INVENTORY_CONCURRENT_UPDATE']);

describeWithDatabase('F5-D3: venda v2 × fechamento do turno (Postgres real, turno travado por último)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const holder = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let sales: SaleV2Service<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;
  let tenant = '';
  let scope: EstoqueScope;
  let product = '';
  let terminal = '';

  const shiftCtx = (): PosActorContext => ({ scope: { ...scope, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found' });
  const saleCtx = (): SaleV2ActorContext => ({ scope: { ...scope, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found', audit: null });
  const sell = (shiftId: string) => sales.finalize(saleCtx(), {
    deviceId: randomUUID(), clientSaleId: randomUUID(), terminalId: terminal, shiftId,
    items: [{ productId: product, qtyMilli: 1000, unitPriceCents: 500, discountCents: 0 }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: 1000 }], changeCents: 500,
  });
  const adminRows = async <T>(text: string, params: unknown[]): Promise<T[]> => {
    await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false), set_config('dz23.business_unit_ids', '', false)", [scope.tenantId, scope.companyId]);
    return (await admin.query(text, params)).rows as T[];
  };
  const close = async (shiftId: string) => {
    const preview = await shifts.closingPreview(shiftCtx(), shiftId);
    return shifts.close(shiftCtx(), shiftId, { informed: preview.lines.map((line) => ({ method: line.method, informedCents: line.expectedCents ?? 0 })), previewHash: preview.previewHash, idempotencyKey: `d3-fechar-${randomUUID()}` });
  };
  const open = async () => (await shifts.open(shiftCtx(), { terminalId: terminal, initialAmountCents: 10000, operator: 'Caixa 1' }, `d3-abrir-${randomUUID()}`)).shift.id;

  beforeAll(async () => {
    await admin.connect();
    await holder.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    sales = new SaleV2Service(postgresSaleV2Backend(database));
    shifts = new ShiftService(postgresShiftBackend(database));
    const created = await createTenantWithCompanies(admin, 'd3-turno', 1);
    tenant = created.tenantId;
    scope = created.scopes[0]!;
    product = await createCatalogProduct(admin, scope, { name: 'Bala da corrida', salePrice: '5.00', costPrice: '1.00' });
    const ledger = new StockLedgerService<DatabaseTransaction>(new PostgresStockLedgerRepository());
    await database.withTenantScope({ ...scope, businessUnitIds: [] }, async (tx) => {
      const location = await ledger.resolveDefaultSalesLocation(tx, { ...scope, businessUnitIds: [] }, 'estoquista-1', null);
      await ledger.post(tx, { ...scope, businessUnitIds: [] }, 'estoquista-1', [{ kind: 'entry', productId: product, locationId: location.id, lotId: null, qtyMilli: 1_000_000, valueCents: 100_000,
        origin: { kind: 'teste_d3', id: randomUUID(), lineId: product }, effectKey: `d3-turno-entrada:${randomUUID()}`, reason: 'Entrada SINTETICO' }]);
    });
    terminal = randomUUID();
    await adminRows('SELECT 1', []);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, 'Terminal da corrida D3', $4, 'teste:f5d3', 'teste:f5d3')`,
      [terminal, scope.tenantId, scope.companyId, `D3T-${terminal.slice(0, 6).toUpperCase()}`]);
  }, 60_000);

  afterAll(async () => {
    await holder.query('ROLLBACK').catch(() => undefined);
    if (tenant) await cleanupEstoqueTenant(admin, tenant, [scope.companyId]);
    await database?.shutdown().catch(() => undefined);
    await holder.end();
    await admin.end();
  });

  it(`venda e fechamento simultâneos: a venda entra antes ou recebe 409 POS_SHIFT_CLOSED (${VS_ROUNDS} repetições com barreira + ${VS_FREE_ROUNDS} sem barreira, nenhum impasse)`, async () => {
    const problems: string[] = [];
    let entered = 0;
    let refused = 0;
    for (let round = 0; round < VS_ROUNDS; round += 1) {
      const shiftId = await open();
      const stockBefore = (await adminRows<{ stock: string }>('SELECT stock::text AS stock FROM public.inventory_item_stock WHERE product_id = $1', [product]))[0]!.stock;
      await holder.query('BEGIN');
      try {
        await holder.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', '', true)", [scope.tenantId, scope.companyId]);
        await holder.query('SELECT id FROM public.pos_cash_registers WHERE id = $1 FOR UPDATE', [shiftId]);
        const sale = settle(sell(shiftId));
        // A venda já passou pelo estoque (T3–T5) e espera o turno (T6, por último).
        if (!(await stillPending(sale, 250))) problems.push(`rodada ${round}: a venda não esperou o turno`);
        if (round % 2 === 0) {
          await holder.query("UPDATE public.pos_cash_registers SET status = 'fechado', expected_amount_cents = 10000, informed_amount_cents = 10000, difference_cents = 0, closed_at = now() WHERE id = $1", [shiftId]);
          await holder.query('COMMIT');
          const outcome = await sale;
          if (outcome.ok || outcome.code !== 'POS_SHIFT_CLOSED') problems.push(`rodada ${round}: esperava 409 POS_SHIFT_CLOSED, veio ${JSON.stringify(outcome)}`);
          else refused += 1;
          const leftovers = await adminRows('SELECT id FROM public.pos_sales WHERE register_id = $1', [shiftId]);
          if (leftovers.length > 0) problems.push(`rodada ${round}: venda gravada em turno fechado`);
          const stockAfter = (await adminRows<{ stock: string }>('SELECT stock::text AS stock FROM public.inventory_item_stock WHERE product_id = $1', [product]))[0]!.stock;
          if (stockAfter !== stockBefore) problems.push(`rodada ${round}: estoque mudou sem venda (${stockBefore} → ${stockAfter})`);
        } else {
          await holder.query('ROLLBACK');
          const outcome = await sale;
          if (!outcome.ok) problems.push(`rodada ${round}: esperava a venda, veio ${JSON.stringify(outcome)}`);
          else entered += 1;
          const closed = await close(shiftId);
          if (closed.closing.lines.find((line) => line.method === 'dinheiro')?.expectedCents !== 10500) problems.push(`rodada ${round}: dinheiro esperado sem a venda`);
        }
        if (VS_DEADLOCK.has((await sale).code ?? '')) problems.push(`rodada ${round}: impasse ${(await sale).code}`);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
      }
    }
    for (let round = 0; round < VS_FREE_ROUNDS; round += 1) {
      const shiftId = await open();
      const [sale, closing] = await Promise.all([settle(sell(shiftId)), settle(close(shiftId))]);
      for (const outcome of [sale, closing]) if (!outcome.ok && VS_DEADLOCK.has(outcome.code ?? '')) problems.push(`livre ${round}: impasse ${outcome.code}`);
      if (sale.ok && closing.ok) {
        // Os dois passaram: a venda entrou ANTES do fechamento e está no esperado (senão a prévia ficaria velha).
        const [line] = await adminRows<{ expected: number }>("SELECT expected_cents::int AS expected FROM public.pos_shift_closing_lines WHERE register_id = $1 AND method = 'dinheiro'", [shiftId]);
        if (line?.expected !== 10500) problems.push(`livre ${round}: venda e fechamento passaram, mas o esperado é ${line?.expected}`);
      } else if (sale.ok) {
        if (closing.code !== 'POS_SHIFT_PREVIEW_STALE') problems.push(`livre ${round}: fechamento ${closing.code}`);
        await close(shiftId);
      } else if (!['POS_SHIFT_CLOSED', 'POS_SHIFT_CLOSING'].includes(sale.code ?? '')) {
        problems.push(`livre ${round}: venda ${sale.code}`);
      }
      const [state] = await adminRows<{ status: string }>('SELECT status FROM public.pos_cash_registers WHERE id = $1', [shiftId]);
      if (state!.status === 'aberto') await close(shiftId);
    }
    expect(problems).toEqual([]);
    expect(entered).toBe(VS_ROUNDS / 2);
    expect(refused).toBe(VS_ROUNDS / 2);
    const idle = await admin.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND pid <> pg_catalog.pg_backend_pid()`);
    expect(idle.rows[0]).toEqual({ n: 0 });
  }, 300_000);
});