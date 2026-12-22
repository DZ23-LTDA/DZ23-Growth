import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  PostgresTefRepository,
  TefSaleLinkError,
  TefService,
  TefSimulatorAdapter,
  containsCardNumber,
  linkTefToSale,
  lockApprovedTefForSale,
  postgresTefBackend,
  providerAuthorizationKey,
  tefTransactionId,
} from '../api/src/pos/tef/index.js';
import { startTefSimulator, type TefSimulator } from '../scripts/simuladores/tef-simulador.js';
import { validEnv } from './helpers/env.js';
import { undoLaterF5Migrations } from './helpers/f5-downs-posteriores.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ShiftCardSummary, StartCardChargeInput, TefActorContext, TefBackend } from '../api/src/pos/tef/index.js';

/*
 * F5-D4 no Postgres real (migração 20261213000450_f5_transacoes_cartao.sql), banco descartável dz23_f5_d4, com o simulador
 * local de TEF (127.0.0.1):
 *   - idempotência em corrida de DUAS conexões: a mesma chave ao mesmo tempo grava UMA linha e fala UMA vez com a maquininha;
 *     duas chaves no mesmo carrinho ao mesmo tempo: uma passa, a outra 409 (índice único parcial);
 *   - aprovada na maquininha e o DZ23 cai antes de gravar → a linha fica pendente no banco e a consulta pela chave reconcilia;
 *   - isolamento: empresa B não lê nem grava cobrança da A; unidade fora da sessão não vê; terminal sempre o do turno;
 *   - o banco recusa dado de cartão (formato e 13+ dígitos), transição inválida, mudança de imutável e DELETE (sem privilégio
 *     para o app e gatilho até para o dono); a venda é ligada uma vez só, com FK composta;
 *   - ciclo up → down → up (numa transação desfeita no fim) e o down recusa com cobrança gravada.
 * Nenhuma transação fica aberta: toda abertura termina em COMMIT ou ROLLBACK no `finally`.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
// Junção F5 onda 2: arquivo ausente falha alto (antes virava '' e o ciclo rodava uma migração vazia).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261213000450_f5_transacoes_cartao.sql', scriptsDir));
const downSql = read(new URL('down/20261213000450_f5_transacoes_cartao.sql', scriptsDir));

const tenantId = randomUUID();
const companies = { a: randomUUID(), b: randomUUID() };
const suffix = randomUUID().replaceAll('-', '').slice(0, 6).toUpperCase();
const units = { a1: randomUUID(), a2: randomUUID(), b1: randomUUID() };
const OWNER = 'vendedor-1';

type PgError = { code?: string; message?: string; constraint?: string; hint?: string };

describeWithDatabase('F5-D4: transações de cartão do PDV (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const app2 = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let simulator: TefSimulator;
  let service: TefService<DatabaseTransaction>;
  const ids = { terminalA: '', terminalA2: '', terminalB: '', shiftA: '', shiftA2: '', shiftB: '', saleA: '', saleB: '' };
  const events: AuditEvent[] = [];
  let seq = 0;

  const scopeA = () => ({ tenantId, companyId: companies.a, businessUnitIds: [units.a1, units.a2] });
  const ctx = (overrides: Partial<TefActorContext> = {}): TefActorContext => ({
    scope: scopeA(), actorId: OWNER, ownOnly: false, audit: async (event) => { events.push(event); }, ...overrides,
  });
  const charge = (amountCents: number, overrides: Partial<StartCardChargeInput> = {}): StartCardChargeInput => ({
    terminalId: ids.terminalA, shiftId: ids.shiftA, cartRef: `carrinho-int-${++seq}-${suffix}`, method: 'credito', installments: 1, amountCents, ...overrides,
  });
  const key = () => `chave-int-${suffix}-${String(++seq).padStart(6, '0')}`;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await app2.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    simulator = await startTefSimulator({ slowMs: 2_000 });
    service = new TefService({ backend: postgresTefBackend(database), provider: new TefSimulatorAdapter({ baseUrl: simulator.url, timeoutMs: 2_000 }) });
    await cleanup();
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F5-D4', 'active')", [tenantId, `tenant-f5d4-${tenantId}`]);
    for (const [label, companyId] of Object.entries(companies)) {
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F5-D4', 'active')",
        [companyId, tenantId, `empresa-f5d4-${label}-${companyId}`]);
    }
    for (const [company, unitIds] of [[companies.a, [units.a1, units.a2]], [companies.b, [units.b1]]] as const) {
      await asApp(company, async () => {
        for (const unit of unitIds) {
          await app.query(
            "INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'ACTIVE', 'teste:f5d4', now(), now())",
            [unit, tenantId, company, `U${unit.slice(0, 4)}${suffix}`.toUpperCase(), `Unidade SINTETICO ${unit.slice(0, 4)}`],
          );
        }
        const terminalIds = unitIds.map(() => randomUUID());
        for (const [index, unit] of unitIds.entries()) {
          await app.query(
            `INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, 'teste:f5d4', 'teste:f5d4')`,
            [terminalIds[index], tenantId, company, unit, `Terminal SINTETICO ${index}`, `CX${index}-${suffix}`],
          );
        }
        const shiftIds = unitIds.map(() => randomUUID());
        for (const [index, unit] of unitIds.entries()) {
          await app.query(
            `INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount_cents, opened_at, created_by)
             VALUES ($1, $2, $3, $4, $5, 'Operadora SINTETICO', 'aberto', 0, now(), $6)`,
            [shiftIds[index], tenantId, company, unit, terminalIds[index], OWNER],
          );
        }
        const saleId = randomUUID();
        await app.query(
          // F5-L1: a coluna antiga em reais é só leitura para o app; a venda grava só os centavos.
          `INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, business_unit_id, discount_cents, subtotal_cents, total_cents, status, created_by)
           VALUES ($1, $2, $3, $4, $5, 0, 15000, 15000, 'concluida', $6)`,
          [saleId, tenantId, company, shiftIds[0], unitIds[0], OWNER],
        );
        if (company === companies.a) {
          [ids.terminalA, ids.terminalA2] = [terminalIds[0]!, terminalIds[1]!];
          [ids.shiftA, ids.shiftA2] = [shiftIds[0]!, shiftIds[1]!];
          ids.saleA = saleId;
        } else {
          ids.terminalB = terminalIds[0]!;
          ids.shiftB = shiftIds[0]!;
          ids.saleB = saleId;
        }
      }, { commit: true, units: [...unitIds] });
    }
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await simulator?.close();
    await database?.shutdown().catch(() => undefined);
    await app2.end();
    await app.end();
    await admin.end();
  });

  /** Apaga o que este arquivo gravou (o dono desliga FORCE e os gatilhos só nesta transação). */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      const present = (await admin.query("SELECT to_regclass('public.pos_card_transactions') IS NOT NULL AS present")).rows[0].present as boolean;
      if (present) {
        await admin.query('ALTER TABLE public.pos_card_transactions DISABLE TRIGGER USER');
        await admin.query('ALTER TABLE public.pos_card_transactions NO FORCE ROW LEVEL SECURITY');
        await admin.query('DELETE FROM public.pos_card_transactions WHERE tenant_id = $1', [tenantId]);
        await admin.query('ALTER TABLE public.pos_card_transactions FORCE ROW LEVEL SECURITY');
        await admin.query('ALTER TABLE public.pos_card_transactions ENABLE TRIGGER USER');
      }
      for (const table of ['pos_sales', 'pos_cash_registers', 'business_units']) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      for (const table of ['pos_sales', 'pos_cash_registers', 'pos_terminals', 'business_units']) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      }
      for (const table of ['pos_sales', 'pos_cash_registers', 'business_units']) await admin.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError & { statusCode?: number }> {
    try {
      await promise;
    } catch (error) {
      return error as PgError & { statusCode?: number };
    }
    return { code: 'NO_ERROR' };
  }

  /** Transação do app com o escopo dado; sempre termina (COMMIT ou ROLLBACK). */
  async function asApp<T>(company: string, work: () => Promise<T>, options: { commit?: boolean; units?: string[]; client?: Client } = {}): Promise<T> {
    const client = options.client ?? app;
    await client.query('BEGIN');
    try {
      await client.query(
        "SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', $3, true)",
        [tenantId, company, (options.units ?? [units.a1, units.a2]).join(',')],
      );
      const result = await work();
      await client.query(options.commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }

  // FIX-F5-O3 (B8): o inquilino vai como parâmetro (último, depois dos do filtro), nunca interpolado no SQL.
  const count = async (client: Client, where = 'TRUE', params: unknown[] = []) =>
    Number((await client.query(`SELECT count(*)::int AS n FROM public.pos_card_transactions WHERE tenant_id = $${params.length + 1} AND ${where}`, [...params, tenantId])).rows[0].n);

  it('idempotência em corrida de duas conexões: a mesma chave ao mesmo tempo grava UMA linha e cobra UMA vez', async () => {
    const idempotencyKey = key();
    const input = charge(25_000);
    const before = simulator.approvedCount();
    const [first, second] = await Promise.all([service.start(ctx(), input, idempotencyKey), service.start(ctx(), input, idempotencyKey)]);
    expect(first.transaction.id).toBe(second.transaction.id);
    expect([first.replayed, second.replayed].sort()).toEqual([false, true]);
    const id = tefTransactionId(scopeA(), OWNER, idempotencyKey);
    expect(first.transaction.id).toBe(id);
    expect(simulator.transactionsFor(providerAuthorizationKey(id))).toBe(1);
    expect(simulator.approvedCount() - before).toBe(1);
    const rows = await asApp(companies.a, () => app.query('SELECT status, amount_cents::text AS amount, version FROM public.pos_card_transactions WHERE id = $1', [id]));
    expect(rows.rows).toEqual([{ status: 'aprovada', amount: '25000', version: 2 }]);
    // Mesma chave com outro valor → 409.
    expect((await errorOf(service.start(ctx(), { ...input, amountCents: 25_001 }, idempotencyKey))).code).toBe('POS_TEF_IDEMPOTENCY_CONFLICT');
  });

  it('na raiz: duas conexões inserindo o mesmo id — a segunda espera a primeira e não duplica (ON CONFLICT DO NOTHING)', async () => {
    const id = randomUUID();
    const insert = (client: Client) => client.query(
      `INSERT INTO public.pos_card_transactions (id, tenant_id, company_id, terminal_id, register_id, cart_ref, provider, method, installments, amount_cents,
         status, pending_operation, idempotency_key, request_fingerprint, next_check_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'simulador', 'debito', 1, 1000, 'pendente', 'autorizacao', $7, repeat('a', 64), now(), $8, $8)
       ON CONFLICT (id) DO NOTHING RETURNING id::text AS id`,
      [id, tenantId, companies.a, ids.terminalA, ids.shiftA, `carrinho-raiz-${suffix}`, `chave-raiz-${id}`, OWNER]);
    await app.query('BEGIN');
    await app2.query('BEGIN');
    try {
      for (const client of [app, app2]) {
        await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', $3, true)",
          [tenantId, companies.a, `${units.a1},${units.a2}`]);
      }
      const firstInsert = await insert(app);
      const secondPending = insert(app2);
      await new Promise((resolve) => setTimeout(resolve, 150));
      await app.query('COMMIT');
      const secondInsert = await secondPending;
      await app2.query('COMMIT');
      expect([firstInsert.rows.length, secondInsert.rows.length]).toEqual([1, 0]);
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
      await app2.query('ROLLBACK').catch(() => undefined);
    }
    expect(await asApp(companies.a, () => count(app, 'id = $1', [id]))).toBe(1);
  });

  it('duas chaves no mesmo carrinho ao mesmo tempo: uma passa, a outra 409 POS_TEF_CART_HAS_OPEN_TRANSACTION', async () => {
    const cartRef = `carrinho-corrida-${suffix}`;
    // Final 02: a maquininha deixa pendente (cliente com o cartão): o carrinho fica ocupado.
    const results = await Promise.allSettled([service.start(ctx(), charge(5_002, { cartRef }), key()), service.start(ctx(), charge(5_002, { cartRef }), key())]);
    const ok = results.filter((result) => result.status === 'fulfilled');
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed.map((result) => (result.reason as { code?: string }).code)).toEqual(['POS_TEF_CART_HAS_OPEN_TRANSACTION']);
    expect(await asApp(companies.a, () => count(app, 'cart_ref = $1', [cartRef]))).toBe(1);
  });

  it('aprovada na maquininha e o DZ23 cai antes de gravar: fica pendente no banco; a consulta pela chave reconcilia (uma cobrança só)', async () => {
    let opened = 0;
    const failing: TefBackend<DatabaseTransaction> = {
      ...postgresTefBackend(database),
      transaction: async (scope, work) => {
        opened += 1;
        if (opened === 2) throw Object.assign(new Error('banco caiu depois da maquininha aprovar'), { code: '57P01' });
        return database.withTenantScope(scope, work);
      },
    };
    const crashing = new TefService({ backend: failing, provider: new TefSimulatorAdapter({ baseUrl: simulator.url }) });
    const idempotencyKey = key();
    const before = simulator.approvedCount();
    await expect(crashing.start(ctx(), charge(33_000), idempotencyKey)).rejects.toThrow('banco caiu');
    const id = tefTransactionId(scopeA(), OWNER, idempotencyKey);
    const pending = await asApp(companies.a, () => app.query('SELECT status, provider_ref, nsu FROM public.pos_card_transactions WHERE id = $1', [id]));
    expect(pending.rows).toEqual([{ status: 'pendente', provider_ref: null, nsu: null }]);
    expect(simulator.approvedCount() - before).toBe(1);
    const reconciled = await service.check(ctx(), id);
    expect(reconciled.transaction).toMatchObject({ status: 'aprovada', amountCents: 33_000 });
    expect(simulator.approvedCount() - before).toBe(1);
  });

  it('prazo esgotado → incerta no banco; nova cobrança no carrinho recusada até a consulta; a consulta resolve', async () => {
    const slow = new TefService({ backend: postgresTefBackend(database), provider: new TefSimulatorAdapter({ baseUrl: simulator.url, timeoutMs: 250 }) });
    const cartRef = `carrinho-lento-${suffix}`;
    const uncertain = await slow.start(ctx(), charge(41_204, { cartRef }), key());
    expect(uncertain.transaction).toMatchObject({ status: 'incerta', pendingOperation: 'autorizacao' });
    expect((await errorOf(service.start(ctx(), charge(41_204, { cartRef }), key()))).code).toBe('POS_TEF_CART_HAS_OPEN_TRANSACTION');
    expect((await service.check(ctx(), uncertain.transaction.id)).transaction.status).toBe('aprovada');
  });

  it('desfazimento idempotente no banco: duas chamadas com a mesma chave → um estorno; a cancelada fica congelada', async () => {
    const approved = await service.start(ctx(), charge(6_100), key());
    const before = simulator.cancellationCount();
    const cancelKey = key();
    const [first, second] = await Promise.allSettled([
      service.cancel(ctx(), approved.transaction.id, { reason: 'Cliente desistiu da compra', idempotencyKey: cancelKey }),
      service.cancel(ctx(), approved.transaction.id, { reason: 'Cliente desistiu da compra', idempotencyKey: cancelKey }),
    ]);
    expect([first.status, second.status]).toEqual(['fulfilled', 'fulfilled']);
    expect(simulator.cancellationCount() - before).toBe(1);
    const frozen = await asApp(companies.a, () => errorOf(app.query("UPDATE public.pos_card_transactions SET status = 'aprovada', version = version + 1 WHERE id = $1",
      [approved.transaction.id])));
    expect([frozen.code, frozen.hint]).toEqual(['23514', 'DZ23_POS_TEF_TRANSITION_INVALID']);
  });

  it('isolamento: empresa B não lê nem grava cobrança da A; unidade fora da sessão não vê; terminal sempre o do turno', async () => {
    const approved = await service.start(ctx(), charge(1_500), key());
    expect(await asApp(companies.b, () => count(app), { units: [units.b1] })).toBe(0);
    expect((await asApp(companies.b, () => app.query("UPDATE public.pos_card_transactions SET updated_by = 'invasor' WHERE id = $1", [approved.transaction.id]),
      { units: [units.b1] })).rowCount).toBe(0);
    expect((await errorOf(service.get({ tenantId, companyId: companies.b, businessUnitIds: [units.b1] }, approved.transaction.id, null))).code)
      .toBe('POS_TEF_TRANSACTION_NOT_FOUND');
    // Turno da A gravado por quem está na empresa B: o gatilho não acha o turno.
    const foreign = await errorOf(service.start(ctx({ scope: { tenantId, companyId: companies.b, businessUnitIds: [units.b1] } }), charge(1_000), key()));
    expect(foreign.code).toBe('POS_TEF_SHIFT_NOT_FOUND');
    // Sessão sem a unidade da cobrança não a vê.
    expect(await asApp(companies.a, () => count(app, 'id = $1', [approved.transaction.id]), { units: [units.a2] })).toBe(0);
    // Terminal de outro turno: o banco recusa mesmo se o serviço deixasse passar.
    const mismatch = await asApp(companies.a, () => errorOf(app.query(
      `INSERT INTO public.pos_card_transactions (id, tenant_id, company_id, terminal_id, register_id, cart_ref, provider, method, installments, amount_cents,
         idempotency_key, request_fingerprint, created_by) VALUES ($1, $2, $3, $4, $5, 'carrinho-errado-01', 'simulador', 'debito', 1, 100, $6, repeat('b', 64), $7)`,
      [randomUUID(), tenantId, companies.a, ids.terminalA2, ids.shiftA, `chave-terminal-${suffix}-x`, OWNER])));
    expect([mismatch.code, mismatch.hint]).toEqual(['23514', 'DZ23_POS_TEF_TERMINAL_MISMATCH']);
    // "Só os seus": operador que não abriu o turno.
    expect((await errorOf(service.start(ctx({ actorId: 'outro-operador', ownOnly: true }), charge(1_000), key()))).code).toBe('ACCESS_OWN_ONLY');
    expect(await asApp(companies.a, () => count(app, "created_by = 'outro-operador'"))).toBe(0);
  });

  it('o banco recusa dado de cartão, transição inválida, mudança de imutável e DELETE (app sem privilégio; gatilho até para o dono)', async () => {
    const approved = await service.start(ctx(), charge(2_200), key());
    const id = approved.transaction.id;
    const asA = <T>(work: () => Promise<T>) => asApp(companies.a, work);
    const reason = await asA(() => errorOf(app.query("UPDATE public.pos_card_transactions SET decline_reason = 'cartao 4111111111111111', version = version + 1 WHERE id = $1", [id])));
    expect([reason.code, reason.constraint]).toEqual(['23514', 'pos_card_transactions_decline_reason_check']);
    const pan = await asA(() => errorOf(app.query(
      `INSERT INTO public.pos_card_transactions (id, tenant_id, company_id, terminal_id, register_id, cart_ref, provider, method, installments, amount_cents,
         idempotency_key, request_fingerprint, created_by) VALUES ($1, $2, $3, $4, $5, 'c4111111111111111', 'simulador', 'debito', 1, 100, $6, repeat('c', 64), $7)`,
      [randomUUID(), tenantId, companies.a, ids.terminalA, ids.shiftA, `chave-pan-${suffix}-xx`, OWNER])));
    expect([pan.code, pan.constraint]).toEqual(['23514', 'pos_card_transactions_cart_ref_check']);
    const immutable = await asA(() => errorOf(app.query("UPDATE public.pos_card_transactions SET nsu = '999', version = version + 1 WHERE id = $1", [id])));
    expect([immutable.code, immutable.hint]).toEqual(['42501', 'DZ23_POS_TEF_IMMUTABLE']);
    const amount = await asA(() => errorOf(app.query('UPDATE public.pos_card_transactions SET amount_cents = 1 WHERE id = $1', [id])));
    expect(amount.code).toBe('42501');
    const backwards = await asA(() => errorOf(app.query("UPDATE public.pos_card_transactions SET status = 'pendente', pending_operation = 'autorizacao', version = version + 1 WHERE id = $1", [id])));
    expect([backwards.code, backwards.hint]).toEqual(['23514', 'DZ23_POS_TEF_TRANSITION_INVALID']);
    const deleted = await asA(() => errorOf(app.query('DELETE FROM public.pos_card_transactions WHERE id = $1', [id])));
    expect(deleted.code).toBe('42501');
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.pos_card_transactions NO FORCE ROW LEVEL SECURITY');
      const byOwner = await errorOf(admin.query('DELETE FROM public.pos_card_transactions WHERE id = $1', [id]));
      expect([byOwner.code, byOwner.hint]).toEqual(['42501', 'DZ23_POS_TEF_NO_DELETE']);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('FIX-F5-O2 (itens 4 e 5): NSU com número de cartão recusado pelo banco (Luhn); id de 13 dígitos por época passa; desfazimento gravado não muda; resumo não conta o desfazendo', async () => {
    const asA = <T>(work: () => Promise<T>) => asApp(companies.a, work);
    // Pendente na maquininha (final 02): ainda sem NSU — o resultado é gravado por UPDATE (cartão SINTÉTICO de teste).
    const pending = await service.start(ctx(), charge(3_302), key());
    expect([pending.transaction.status, pending.transaction.nsu]).toEqual(['pendente', null]);
    const approve = (nsu: string) => asA(() => errorOf(app.query(
      `UPDATE public.pos_card_transactions SET status = 'aprovada', pending_operation = NULL, nsu = $2, authorization_code = 'A12345',
          version = version + 1 WHERE id = $1`, [pending.transaction.id, nsu])));
    const card = await approve('4111111111111111');
    expect([card.code, card.constraint]).toEqual(['23514', 'pos_card_transactions_nsu_check']);
    const inside = await approve('NSU4111111111111111');
    expect([inside.code, inside.constraint]).toEqual(['23514', 'pos_card_transactions_nsu_check']);
    // NSU de 13 dígitos que não é cartão (id por época em ms, começa com 1): aceito (a transação do teste é desfeita).
    expect((await approve('1765584000000')).code).toBe('NO_ERROR');

    // Pedido de desfazimento gravado: chave, impressão e motivo não mudam (gatilho de guarda, até para quem tem UPDATE).
    const approved = await service.start(ctx(), charge(6_200), key());
    const cancelled = await service.cancel(ctx(), approved.transaction.id, { reason: 'Cliente desistiu da compra', idempotencyKey: key() });
    expect(cancelled.transaction.status).toBe('cancelada');
    for (const change of ["cancel_reason = 'Outro motivo qualquer'", "cancel_idempotency_key = 'outra-chave-do-desfazimento'", "cancel_fingerprint = repeat('d', 64)"]) {
      const frozen = await asA(() => errorOf(app.query(`UPDATE public.pos_card_transactions SET ${change}, version = version + 1 WHERE id = $1`, [approved.transaction.id])));
      expect([frozen.code, frozen.hint], change).toEqual(['42501', 'DZ23_POS_TEF_IMMUTABLE']);
    }

    // Resumo do turno: aprovada com o desfazimento pedido (em curso) não conta como aprovada (transação desfeita no fim).
    const undoing = await service.start(ctx(), charge(4_400, { method: 'debito', installments: 1 }), key());
    const repository = new PostgresTefRepository();
    const summaries = await database.withTenantScope(scopeA(), async (tx) => {
      const before = await repository.shiftSummary(tx, scopeA(), ids.shiftA);
      await tx.execute(sql`UPDATE public.pos_card_transactions SET pending_operation = 'cancelamento', cancel_idempotency_key = ${`desfaz-${randomUUID()}`},
        cancel_fingerprint = repeat('e', 64), cancel_reason = 'Cliente desistiu da compra', version = version + 1 WHERE id = ${undoing.transaction.id}::uuid`);
      const during = await repository.shiftSummary(tx, scopeA(), ids.shiftA);
      throw Object.assign(new Error('desfaz'), { summaries: { before, during } });
    }).catch((error: { summaries?: unknown }) => error.summaries as { before: ShiftCardSummary; during: ShiftCardSummary });
    expect(summaries.during.approved.debito.count).toBe(summaries.before.approved.debito.count - 1);
    expect(summaries.during.approved.debito.amountCents).toBe(summaries.before.approved.debito.amountCents - 4_400);
    expect(summaries.during.open.desfazendo).toBe(summaries.before.open.desfazendo + 1);
  });

  it('FIX-F5-O3 (M1): número de cartão FORMATADO (hífen, espaço, ponto, dois-pontos) recusado pelo banco na referência, no motivo, na bandeira e no carrinho', async () => {
    const asA = <T>(work: () => Promise<T>) => asApp(companies.a, work);
    // Cobrança pendente SEM resposta do provedor (gravada antes de falar com a maquininha): o resultado vai por UPDATE na
    // mesma transação desfeita de cada tentativa (cartão SINTÉTICO de teste).
    const approve = (providerRef: string, brand: string | null = 'VISA') => asA(async () => {
      const id = randomUUID();
      await app.query(
        `INSERT INTO public.pos_card_transactions (id, tenant_id, company_id, business_unit_id, terminal_id, register_id, cart_ref, provider, method, installments, amount_cents,
           idempotency_key, request_fingerprint, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, 'simulador', 'debito', 1, 100, $8, repeat('c', 64), $9)`,
        [id, tenantId, companies.a, units.a1, ids.terminalA, ids.shiftA, `carrinho-m1-${randomUUID()}`, `chave-m1-${randomUUID()}`, OWNER]);
      return errorOf(app.query(
        `UPDATE public.pos_card_transactions SET status = 'aprovada', pending_operation = NULL, nsu = 'NSU77', authorization_code = 'A12345', provider_ref = $2, brand = $3,
            version = version + 1 WHERE id = $1`, [id, providerRef, brand]));
    });
    for (const providerRef of ['REF-4111-1111-1111-1111', '4111.1111.1111.1111', 'SIM:4111:1111:1111:1111', 'x:20261213:4111-1111-1111-1111']) {
      const refused = await approve(providerRef);
      expect([refused.code, refused.constraint], providerRef).toEqual(['23514', 'pos_card_transactions_provider_ref_check']);
    }
    const brand = await approve('SIM-REF-OK-0001', '4111 1111 1111 1111');
    expect([brand.code, brand.constraint]).toEqual(['23514', 'pos_card_transactions_brand_check']);
    // Referência que não é cartão (data e sequência) passa (a transação do teste é desfeita).
    expect((await approve('SIM-2026-12-13-000123')).code).toBe('NO_ERROR');
    const declined = await service.start(ctx(), charge(7_200), key());
    for (const reason of ['Cartão 4111 1111 1111 1111 bloqueado', 'cartao 4111-1111-1111-1111']) {
      const refused = await asA(() => errorOf(app.query(
        "UPDATE public.pos_card_transactions SET decline_reason = $2, version = version + 1 WHERE id = $1", [declined.transaction.id, reason])));
      expect([refused.code, refused.constraint], reason).toEqual(['23514', 'pos_card_transactions_decline_reason_check']);
    }
    const cart = await asA(() => errorOf(app.query(
      `INSERT INTO public.pos_card_transactions (id, tenant_id, company_id, terminal_id, register_id, cart_ref, provider, method, installments, amount_cents,
         idempotency_key, request_fingerprint, created_by) VALUES ($1, $2, $3, $4, $5, 'c-4111-1111-1111-1111', 'simulador', 'debito', 1, 100, $6, repeat('c', 64), $7)`,
      [randomUUID(), tenantId, companies.a, ids.terminalA, ids.shiftA, `chave-pan-fmt-${suffix}-xx`, OWNER])));
    expect([cart.code, cart.constraint]).toEqual(['23514', 'pos_card_transactions_cart_ref_check']);
    // A função do banco e a do serviço dizem o mesmo (cartão de teste e casos que não são cartão).
    for (const [text, expected] of [['4111 1111 1111 1111', true], ['4111-1111-1111-1112', false], ['1765-5840-0000-0', false], ['Recusado em 13/12/2026 12:30', false],
      ['41111111111111111111', false], ['pedido:20261213:4111.1111.1111.1111', true]] as const) {
      const row = (await admin.query<{ found: boolean }>('SELECT dz23_private.f5_contains_card_number($1) AS found', [text])).rows[0]!;
      expect(row.found, text).toBe(expected);
      expect(containsCardNumber(text), text).toBe(expected);
    }
  });

  it('FIX-F5-O3b (R3): o MESMO corpus SINTETICO dá o mesmo resultado na função do banco e na do serviço (contorno e falso positivo)', async () => {
    const { casos } = JSON.parse(readFileSync(new URL('./fixtures/tef/cartao-corpus.SINTETICO.json', import.meta.url), 'utf8')) as { casos: Array<{ caso: string; texto: string; cartao: boolean }> };
    expect(casos.length).toBeGreaterThan(30);
    const wrong: string[] = [];
    for (const item of casos) {
      const found = (await admin.query<{ found: boolean }>('SELECT dz23_private.f5_contains_card_number($1) AS found', [item.texto])).rows[0]!.found;
      if (found !== item.cartao) wrong.push(`banco: ${item.caso}`);
      if (containsCardNumber(item.texto) !== item.cartao) wrong.push(`serviço: ${item.caso}`);
    }
    expect(wrong).toEqual([]);
    // Como o app (CHECK do motivo da recusa roda com o papel de quem grava): o mesmo resultado.
    const asApp = (await app.query<{ found: boolean }>('SELECT dz23_private.f5_contains_card_number($1) AS found', ['4111\u00a01111\u00a01111\u00a01111'])).rows[0]!.found;
    expect(asApp).toBe(true);
  });

  it('FIX-F5-O3c (M1/B1/B2): o CHECK recusa o cartão com grupo vizinho e com espaço duplo; carimbo começando com 2026 passa', async () => {
    const asA = <T>(work: () => Promise<T>) => asApp(companies.a, work);
    const approve = (providerRef: string) => asA(async () => {
      const id = randomUUID();
      await app.query(
        `INSERT INTO public.pos_card_transactions (id, tenant_id, company_id, business_unit_id, terminal_id, register_id, cart_ref, provider, method, installments, amount_cents,
           idempotency_key, request_fingerprint, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, 'simulador', 'debito', 1, 100, $8, repeat('c', 64), $9)`,
        [id, tenantId, companies.a, units.a1, ids.terminalA, ids.shiftA, `carrinho-o3c-${randomUUID()}`, `chave-o3c-${randomUUID()}`, OWNER]);
      return errorOf(app.query(
        `UPDATE public.pos_card_transactions SET status = 'aprovada', pending_operation = NULL, nsu = 'NSU77', authorization_code = 'A12345', provider_ref = $2, brand = 'VISA',
            version = version + 1 WHERE id = $1`, [id, providerRef]));
    });
    for (const providerRef of ['SIM-4111-1111-1111-1111-12', 'SIM:150:4111:1111:1111:1111']) {
      const refused = await approve(providerRef);
      expect([refused.code, refused.constraint], providerRef).toEqual(['23514', 'pos_card_transactions_provider_ref_check']);
    }
    // Carimbo de data e hora contíguo que passa no Luhn mas começa com 2026 (fora da faixa 2221–2720): não é cartão.
    expect((await approve('SIM-20261213103025')).code).toBe('NO_ERROR');
    const declined = await service.start(ctx(), charge(7_200), key());
    for (const reason of ['Cartão 4111 1111 1111 1111 12/28 bloqueado', 'Cartão 4111  1111 1111 1111 bloqueado', 'Amex 3782 822463 10005 1234 recusado']) {
      const refused = await asA(() => errorOf(app.query(
        'UPDATE public.pos_card_transactions SET decline_reason = $2, version = version + 1 WHERE id = $1', [declined.transaction.id, reason])));
      expect([refused.code, refused.constraint], reason).toEqual(['23514', 'pos_card_transactions_decline_reason_check']);
    }
  });

  it('venda: a cobrança aprovada é ligada uma vez (FK composta; outra empresa ou outra venda recusada)', async () => {
    const approved = await service.start(ctx(), charge(15_000, { method: 'credito', installments: 3 }), key());
    const repository = new PostgresTefRepository();
    await database.withTenantScope(scopeA(), async (tx) => {
      const locked = await lockApprovedTefForSale(repository, tx, scopeA(), { transactionId: approved.transaction.id, shiftId: ids.shiftA, method: 'credito', installments: 3, amountCents: 15_000 });
      await linkTefToSale(repository, tx, scopeA(), locked, ids.saleA, OWNER);
    });
    await expect(database.withTenantScope(scopeA(), (tx) => lockApprovedTefForSale(repository, tx, scopeA(),
      { transactionId: approved.transaction.id, shiftId: ids.shiftA, method: 'credito', installments: 3, amountCents: 15_000 }))).rejects.toBeInstanceOf(TefSaleLinkError);
    const relink = await asApp(companies.a, () => errorOf(app.query('UPDATE public.pos_card_transactions SET sale_id = $2, version = version + 1 WHERE id = $1',
      [approved.transaction.id, randomUUID()])));
    expect(relink.code).toBe('42501');
    const other = await service.start(ctx(), charge(1_000), key());
    const foreignSale = await asApp(companies.a, () => errorOf(app.query('UPDATE public.pos_card_transactions SET sale_id = $2, version = version + 1 WHERE id = $1',
      [other.transaction.id, ids.saleB])));
    expect([foreignSale.code, foreignSale.constraint]).toEqual(['23503', 'pos_card_transactions_sale_fkey']);
    const summary = await database.withTenantScope(scopeA(), (tx) => repository.shiftSummary(tx, scopeA(), ids.shiftA));
    expect(summary.approved.credito.count).toBeGreaterThanOrEqual(2);
    expect(summary.approvedWithoutSale).toBeGreaterThanOrEqual(1);
  });

  it('rotina: a consulta enxerga as cobranças de todas as unidades e a fila vem em ordem (próxima consulta, id)', async () => {
    const repository = new PostgresTefRepository();
    const unitsOfA = await database.withTenantScope({ tenantId, companyId: companies.a }, (tx) => repository.businessUnitIds(tx, { tenantId, companyId: companies.a }));
    expect(unitsOfA).toEqual([units.a1, units.a2].sort());
    const report = await service.recheckDue({ tenantId, companyId: companies.a }, { audit: async () => undefined });
    expect(report.errors).toEqual([]);
  });

  it('ciclo up → down → up (desfeito no fim); o down recusa com cobrança gravada', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT recusa');
      const refused = await errorOf(admin.query(downSql));
      expect(refused.message).toMatch(/^DZ23_F5_TEF_DOWN_HAS_ROWS:/u);
      await admin.query('ROLLBACK TO SAVEPOINT recusa');
      // Junção O6: a venda offline (D6) sai antes (o CHECK do corpo offline usa a função do detector de cartão desta migração).
      expect(await undoLaterF5Migrations(admin, '000450')).toEqual(['20261213002000_f5_lgpd_pdv_cliente_texto.sql', '20261213001800_f5_lgpd_pdv_os.sql', '20261213001000_f5_sincronizacao_offline.sql']);
      await admin.query('ALTER TABLE public.pos_card_transactions DISABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.pos_card_transactions NO FORCE ROW LEVEL SECURITY');
      await admin.query('DELETE FROM public.pos_card_transactions');
      await admin.query('ALTER TABLE public.pos_card_transactions ENABLE TRIGGER USER');
      await admin.query(downSql);
      expect((await admin.query("SELECT to_regclass('public.pos_card_transactions') AS t")).rows[0].t).toBeNull();
      // A chave composta de pos_sales é da F2-FIX17 e fica.
      expect((await admin.query("SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'pos_sales_tenant_company_id_key'")).rows[0].n).toBe(1);
      expect((await admin.query("SELECT count(*)::int AS n FROM pg_proc WHERE proname LIKE 'f5_pos_card_transactions_%'")).rows[0].n).toBe(0);
      await admin.query(upSql);
      expect((await admin.query("SELECT relrowsecurity AS r, relforcerowsecurity AS f FROM pg_class WHERE oid = 'public.pos_card_transactions'::regclass")).rows[0])
        .toEqual({ r: true, f: true });
      expect((await admin.query("SELECT count(*)::int AS n FROM pg_policy WHERE polrelid = 'public.pos_card_transactions'::regclass")).rows[0].n).toBe(4);
      expect((await admin.query("SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'pos_sales_tenant_company_id_key'")).rows[0].n).toBe(1);
    } finally {
      await admin.query('ROLLBACK');
    }
    // Desfeito: a tabela e as cobranças continuam como antes do teste.
    expect(await asApp(companies.a, () => count(app))).toBeGreaterThan(0);
  });
});
