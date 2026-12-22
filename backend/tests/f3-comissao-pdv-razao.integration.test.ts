import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { postgresLedgerCommissionPayables } from '../api/src/commissions/ledger-commission-payables.adapter.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PosFinanceLedgerService } from '../api/src/finance/pos-finance-ledger.service.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { withPosLedgerReceivables } from '../api/src/pos/pos-ledger-receivables.js';
import { createPostgresPosSalesBridge, posMirrorSaleId } from '../api/src/pos/pos-sales.bridge.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { CommissionWriteContext } from '../api/src/commissions/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ReceivablesPort, SalesDocumentDraft } from '../api/src/sales/index.js';

/*
 * F3-C2 no Postgres real (banco descartável dz23_f3_c2, migrações até a 000600 + 000900), como dz23_app:
 *   - comissão: o serviço de comissões da F2 com a porta nova (LedgerCommissionPayables) paga → título a
 *     pagar no razão (origem comissão, categoria Comissões), commission_payouts.fin_installment_id ligado
 *     pelo gatilho; cancelar sem baixa cancela o título; com baixa → 409; trilha na transação;
 *   - PDV: dinheiro 50,00 + fiado 30,00 → baixa de 5000 no caixa e título aberto de 3000; mesma chave de
 *     efeito → nada novo; estorno zera o caixa da venda; a leitura da comissão por recebimento vem da parcela;
 *   - migração: FK composta (parcela de outra empresa recusada), vínculo do PDV só com o título do PDV
 *     desta venda, "pelo menos um dos dois ids", vínculo imutável para o app, pagamento ligado só à
 *     parcela do próprio título; empresa B não lê o efeito nem o pagamento da A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const PARTY_A = randomUUID();
const ITEM_A = randomUUID();
const CATEGORY_A = randomUUID();
const LUCAS = randomUUID();
const REGISTER_A = randomUUID();
const actor = 'user-c2-dono';
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;

type PgError = { code?: string; constraint?: string; message?: string; cause?: { code?: string; constraint?: string; message?: string } };

let saleNumber = 0;
function draft(overrides: Partial<SalesDocumentDraft> = {}): SalesDocumentDraft {
  saleNumber += 1;
  return {
    kind: 'venda',
    number: 500_000 + saleNumber,
    partyId: PARTY_A,
    salespersonId: LUCAS,
    issueDate: '2026-11-10',
    ownerId: 'user-dono',
    items: [{ itemId: ITEM_A, description: 'Corte', quantity: '1', unitPriceCents: 100_000 }],
    discount: { type: 'percentual', value: 0 },
    freightCents: 0,
    installments: [{ number: 1, dueDate: '2026-11-10', amountCents: 100_000, method: 'pix' }],
    ...overrides,
  };
}

describeWithDatabase('F3-C2: comissões e PDV no razão (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let sales: DrizzleSalesRepository;
  let commissions: CommissionsService<DatabaseTransaction>;
  const pos = new PosFinanceLedgerService();
  const audited: string[] = [];

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    sales = new DrizzleSalesRepository(database);
    commissions = new CommissionsService({ ...drizzleCommissionStore(database), payables: postgresLedgerCommissionPayables() },
      { receivables: { statusForSale: async () => [] } });
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-C2', 'active')", [tenantId, `tenant-f3c2-${tenantId}`]);
    for (const company of [companyA, companyB]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-C2', 'active')", [company, tenantId, `company-f3c2-${company}`]);
    }
    // A empresa B recebe os padrões do financeiro agora; a A recebe na primeira gravação (o PDV/comissão provisiona).
    await database.withTenantScope(scopeB, (tx) => provisionFinanceDefaults(tx, scopeB));
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Maria Cliente C2', 'cpf', '39053344705', 'dono', 'dono', 'dono')`, [PARTY_A, tenantId, companyA],
    );
    await admin.query('INSERT INTO public.catalog_categories (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', [CATEGORY_A, tenantId, companyA, 'Cabelo']);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, category_id, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço', $4, $5, 'dono')`,
      [ITEM_A, tenantId, companyA, `SKU-C2-${randomUUID()}`, CATEGORY_A]);
    await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by) VALUES ($1, $2, $3, 'Lucas', 'user-lucas', 'teste:fixture')`, [LUCAS, tenantId, companyA]);
    await admin.query(`INSERT INTO public.commission_rules (tenant_id, company_id, salesperson_id, scope, percent_bp, base, created_by) VALUES ($1, $2, NULL, 'geral', 150, 'faturamento', 'teste:fixture')`, [tenantId, companyA]);
    // F5-L1: turno com terminal (NOT NULL) e dinheiro só em centavos (a coluna antiga em reais é só leitura para o app).
    const terminalA = randomUUID();
    await admin.query("INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, 'Caixa F3-C2', 'F3C2', 'dono', 'dono')", [terminalA, tenantId, companyA]);
    await asAppCommit(companyA, `INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount_cents, opened_at) VALUES ($1, $2, $3, $4, 'Operadora', 'aberto', 0, now())`,
      [REGISTER_A, tenantId, companyA, terminalA]);
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch((error: unknown) => console.error('limpeza F3-C2', error));
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.pos_finance_ledger_entries WHERE tenant_id = $1 AND movement_type = $2', [tenantId, 'pos_reversal']);
    await admin.query('DELETE FROM public.pos_finance_ledger_entries WHERE tenant_id = $1', [tenantId]);
    // pos_sales e pos_cash_registers só têm política para o app (RLS da v1): limpa como o app, por empresa.
    await asAppCommit(companyA, 'DELETE FROM public.pos_sales WHERE tenant_id = $1', [tenantId]);
    await asAppCommit(companyA, 'DELETE FROM public.pos_cash_registers WHERE tenant_id = $1', [tenantId]);
    for (const table of ['commission_payout_lines', 'commission_payouts']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1 AND reversed_entry_id IS NOT NULL', [tenantId]);
    await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1', [tenantId]);
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    await admin.query('BEGIN');
    try {
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of LEDGER_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      // FIX-CI-O12: a FK adiada fin_recurrence_runs -> fin_documents deixa evento pendente; sem isto o ALTER falha com
      // 'pending trigger events' e a limpeza para no meio (mesma solução de helpers/ledger-test-company.ts).
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const table of ['commission_rules', 'salespeople', 'catalog_items', 'catalog_categories', 'parties', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }
  const pgCode = (error: PgError) => error.code ?? error.cause?.code;
  const pgMessage = (error: PgError) => `${error.message ?? ''} ${error.cause?.message ?? ''}`;

  /** Grava como o app (RLS da empresa) e confirma: tabelas da v1 sem política para o migrador. */
  async function asAppCommit(companyId: string, text: string, params: unknown[]): Promise<void> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      await app.query(text, params);
      await app.query('COMMIT');
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  async function asApp<T>(companyId: string, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  const inA = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeA, work);
  const context = (): CommissionWriteContext => ({ scope: scopeA, actorId: actor, audit: async (event) => { audited.push(event.action); }, authorize: () => undefined });

  async function isolate(): Promise<void> {
    await admin.query("UPDATE public.commission_entries SET status = 'estornada' WHERE tenant_id = $1 AND kind = 'comissao' AND status = 'prevista'", [tenantId]);
  }

  async function confirmSale(overrides: Partial<SalesDocumentDraft> = {}) {
    return inA(async (tx) => {
      const created = await sales.create(tx, scopeA, draft(overrides), actor);
      await commissions.onSaleConfirmed(tx, created);
      return created;
    });
  }

  /**
   * F5-L1 (antigo → novo): a venda do PDV era gravada pelo app nas colunas em reais (discount, subtotal, total) e o gatilho
   * da D1 calculava os centavos. Desde o corte o app grava só os centavos (a coluna em reais é só leitura e o banco a
   * calcula); a garantia do teste (o efeito da venda no razão) é a mesma.
   */
  async function newPosSale(total: number): Promise<string> {
    const id = randomUUID();
    await asAppCommit(companyA, `INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, client_id, discount_cents, subtotal_cents, total_cents, status)
      VALUES ($1, $2, $3, $4, $5, 0, $6, $6, 'concluida')`, [id, tenantId, companyA, REGISTER_A, PARTY_A, Math.round(total * 100)]);
    return id;
  }

  const effectKeyOf = (saleId: string, integration = 'finance') => `pos-sale-effect:${tenantId}:${companyA}:legacy:${saleId}:${integration}`;

  async function cashOfSale(saleId: string): Promise<number> {
    const { rows } = await admin.query<{ total: string }>(`
      SELECT COALESCE(sum(e.amount_cents), 0)::text AS total
        FROM fin_ledger_entries AS e
        JOIN fin_documents AS d ON d.id = e.document_id
       WHERE e.tenant_id = $1 AND e.company_id = $2 AND e.basis = 'caixa' AND d.origin = 'pdv' AND d.origin_ref LIKE $3`, [tenantId, companyA, `${saleId}:%`]);
    return Number(rows[0]!.total);
  }

  it('comissão de 1500 centavos paga vira título a pagar no razão; o pagamento liga a parcela; cancelar sem baixa cancela o título', async () => {
    await isolate();
    await confirmSale({ issueDate: '2026-11-10' });
    const payout = await commissions.createPayout(context(), { salespersonId: LUCAS, from: '2026-11-01', to: '2026-11-30', dueDate: '2026-12-10', idempotencyKey: `c2-pay-${randomUUID()}` });
    expect(payout.payout).toMatchObject({ totalCents: 1500, status: 'aberto' });

    const { rows: links } = await admin.query('SELECT payable_record_id::text AS record_id, fin_installment_id::text AS installment_id FROM commission_payouts WHERE id = $1', [payout.payout.id]);
    expect(links[0]).toEqual({ record_id: payout.payout.payableRecordId, installment_id: payout.payout.payableRecordId });
    const { rows: titles } = await admin.query(`
      SELECT d.direction, d.origin, d.origin_ref, d.total_cents::int AS total, d.competence_date::text AS competence, i.due_date::text AS due, i.status, i.owner_id, c.system_key
        FROM fin_installments AS i JOIN fin_documents AS d ON d.id = i.document_id
        JOIN fin_allocations AS a ON a.document_id = d.id JOIN fin_categories AS c ON c.id = a.category_id
       WHERE i.id = $1`, [payout.payout.payableRecordId]);
    expect(titles[0]).toEqual({ direction: 'pagar', origin: 'comissao', origin_ref: payout.payout.id, total: 1500, competence: '2026-11-30', due: '2026-12-10',
      status: 'aberta', owner_id: 'user-lucas', system_key: 'comissoes' });
    expect((await admin.query("SELECT count(*)::int AS n FROM workspace_records WHERE tenant_id = $1 AND resource = 'finance'", [tenantId])).rows[0]).toEqual({ n: 0 });
    const trail = await admin.query('SELECT action, actor_id FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 AND record_id = $3', [tenantId, companyA,
      (await admin.query('SELECT document_id::text AS id FROM fin_installments WHERE id = $1', [payout.payout.payableRecordId])).rows[0].id]);
    expect(trail.rows).toEqual([{ action: 'finance.document.create', actor_id: actor }]);

    const cancelled = await commissions.cancelPayout(context(), payout.payout.id, { reason: 'valor errado' });
    expect(cancelled.status).toBe('cancelado');
    const { rows: after } = await admin.query('SELECT status, cancel_reason FROM fin_installments WHERE id = $1', [payout.payout.payableRecordId]);
    expect(after[0]).toEqual({ status: 'cancelada', cancel_reason: 'Pagamento de comissão cancelado: valor errado' });
  });

  it('comissão com baixa no Financeiro: cancelar o pagamento é recusado (409) e nada muda', async () => {
    await isolate();
    await confirmSale({ issueDate: '2026-10-10' });
    const payout = await commissions.createPayout(context(), { salespersonId: LUCAS, from: '2026-10-01', to: '2026-10-31', dueDate: '2026-11-10', idempotencyKey: `c2-paid-${randomUUID()}` });
    const caixa = (await admin.query('SELECT id::text AS id FROM fin_bank_accounts WHERE company_id = $1 AND is_default', [companyA])).rows[0].id as string;
    const payables = postgresLedgerCommissionPayables();
    // Baixa parcial de 5,00 pelo Financeiro (a baixa é livre no título travado).
    const { FinanceLedgerService, postgresFinanceLedgerDeps } = await import('../api/src/finance/ledger/ledger.service.js');
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    const today = (await admin.query("SELECT (now() AT TIME ZONE 'America/Sao_Paulo')::date::text AS d")).rows[0].d as string;
    await inA((tx) => ledger.settle(tx, { actorId: 'financeiro', access: 'system', via: 'api' }, scopeA, { installmentId: payout.payout.payableRecordId, paidOn: today,
      bankAccountId: caixa, method: 'pix', principalCents: 500, fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `c2-baixa-${randomUUID()}` }));

    await expect(commissions.cancelPayout(context(), payout.payout.id, {})).rejects.toMatchObject({ code: 'COMMISSION_PAYOUT_PARTIALLY_PAID', statusCode: 409 });
    expect(await inA((tx) => payables.statusOf(tx, scopeA, payout.payout.payableRecordId))).toBe('parcial');
    await expect(inA((tx) => payables.cancel(tx, scopeA, payout.payout.payableRecordId, { reason: 'forçar', actorId: actor })))
      .rejects.toMatchObject({ code: 'INSTALLMENT_HAS_SETTLEMENTS', statusCode: 409 });
    expect((await admin.query('SELECT status FROM fin_installments WHERE id = $1', [payout.payout.payableRecordId])).rows[0]).toEqual({ status: 'parcial' });
    // Empresa B não vê o título da A (RLS).
    expect(await database.withTenantScope(scopeB, (tx) => payables.statusOf(tx, scopeB, payout.payout.payableRecordId))).toBeNull();
  });

  it('PDV: dinheiro 50,00 + fiado 30,00 → baixa de 5000 no caixa e título aberto de 3000; mesma chave de efeito → nada novo', async () => {
    const saleId = await newPosSale(80);
    const input = { db: undefined as unknown as DatabaseTransaction, ...scopeA, saleId, effectKey: effectKeyOf(saleId), total: 80, actorId: 'user-operadora',
      clientId: PARTY_A, payments: [{ method: 'dinheiro' as const, amount: 50 }, { method: 'fiado' as const, amount: 30 }] };
    await inA((tx) => pos.recordSale({ ...input, db: tx }));
    await inA((tx) => pos.recordSale({ ...input, db: tx }));

    const { rows } = await admin.query(`
      SELECT e.payment_index, e.payment_method, e.status AS entry_status, e.workspace_record_id, i.status, i.amount_cents::int AS amount, i.paid_cents::int AS paid,
             d.origin, d.origin_ref, d.party_id::text AS party_id
        FROM pos_finance_ledger_entries AS e JOIN fin_installments AS i ON i.id = e.fin_installment_id JOIN fin_documents AS d ON d.id = i.document_id
       WHERE e.tenant_id = $1 AND e.sale_id = $2 ORDER BY e.payment_index`, [tenantId, saleId]);
    expect(rows).toEqual([
      { payment_index: 0, payment_method: 'dinheiro', entry_status: 'paid', workspace_record_id: null, status: 'paga', amount: 5000, paid: 5000, origin: 'pdv', origin_ref: `${saleId}:0`, party_id: PARTY_A },
      { payment_index: 1, payment_method: 'fiado', entry_status: 'receivable', workspace_record_id: null, status: 'aberta', amount: 3000, paid: 0, origin: 'pdv', origin_ref: `${saleId}:1`, party_id: PARTY_A },
    ]);
    expect(await cashOfSale(saleId)).toBe(5000);
    const { rows: settlements } = await admin.query(`SELECT s.source, s.source_ref, a.is_default FROM fin_settlements AS s JOIN fin_bank_accounts AS a ON a.id = s.bank_account_id
      WHERE s.tenant_id = $1 AND s.source_ref LIKE $2`, [tenantId, `${saleId}:%`]);
    expect(settlements).toEqual([{ source: 'pdv', source_ref: `${saleId}:0`, is_default: true }]);
    expect((await admin.query("SELECT count(*)::int AS n FROM workspace_records WHERE tenant_id = $1 AND resource = 'finance'", [tenantId])).rows[0]).toEqual({ n: 0 });
    const actions = (await admin.query("SELECT DISTINCT action FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 AND action LIKE 'finance.%' ORDER BY action", [tenantId, companyA])).rows.map((row) => row.action);
    expect(actions).toEqual(expect.arrayContaining(['finance.document.create', 'finance.settlement.create']));
  });

  it('PDV: conta do dinheiro configurada recebe a baixa; estorno do PDV zera o caixa da venda e cancela as parcelas', async () => {
    const gaveta = randomUUID();
    await admin.query(`INSERT INTO fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_balance_cents, opening_date, created_by)
      VALUES ($1, $2, $3, 'Gaveta do PDV', 'caixa', 0, '2026-01-01', 'teste')`, [gaveta, tenantId, companyA]);
    await admin.query('UPDATE fin_settings SET pos_cash_account_id = $1, updated_by = $2 WHERE tenant_id = $3 AND company_id = $4', [gaveta, 'teste', tenantId, companyA]);
    try {
      const saleId = await newPosSale(80);
      const base = { ...scopeA, saleId, total: 80, actorId: 'user-operadora', payments: [{ method: 'dinheiro' as const, amount: 50 }, { method: 'pix' as const, amount: 30 }] };
      await inA((tx) => pos.recordSale({ ...base, db: tx, effectKey: effectKeyOf(saleId) }));
      const { rows: byAccount } = await admin.query(`SELECT a.name, s.total_cents::int AS total FROM fin_settlements AS s JOIN fin_bank_accounts AS a ON a.id = s.bank_account_id
        WHERE s.tenant_id = $1 AND s.source_ref LIKE $2 ORDER BY s.total_cents DESC`, [tenantId, `${saleId}:%`]);
      expect(byAccount).toEqual([{ name: 'Gaveta do PDV', total: 5000 }, { name: 'Caixa da empresa', total: 3000 }]);
      expect(await cashOfSale(saleId)).toBe(8000);

      const reversal = { ...base, effectKey: effectKeyOf(saleId, 'finance_reversal'), originalEffectKey: effectKeyOf(saleId), reason: 'cliente desistiu' };
      await inA((tx) => pos.reverseSale({ ...reversal, db: tx }));
      await inA((tx) => pos.reverseSale({ ...reversal, db: tx }));
      expect(await cashOfSale(saleId)).toBe(0);
      const { rows } = await admin.query(`SELECT e.movement_type, e.status, i.status AS installment_status FROM pos_finance_ledger_entries AS e
        JOIN fin_installments AS i ON i.id = e.fin_installment_id WHERE e.tenant_id = $1 AND e.sale_id = $2 ORDER BY e.movement_type, e.payment_index`, [tenantId, saleId]);
      expect(rows).toEqual([
        { movement_type: 'pos_reversal', status: 'reversed', installment_status: 'cancelada' },
        { movement_type: 'pos_reversal', status: 'reversed', installment_status: 'cancelada' },
        { movement_type: 'pos_sale', status: 'reversed', installment_status: 'cancelada' },
        { movement_type: 'pos_sale', status: 'reversed', installment_status: 'cancelada' },
      ]);
    } finally {
      await admin.query('UPDATE fin_settings SET pos_cash_account_id = NULL, updated_by = $1 WHERE tenant_id = $2 AND company_id = $3', ['teste', tenantId, companyA]);
    }
  });

  it('comissão por recebimento lê a parcela do PDV no razão: Pix pago, fiado em aberto', async () => {
    const saleId = await newPosSale(90);
    await inA((tx) => pos.recordSale({ db: tx, ...scopeA, saleId, effectKey: effectKeyOf(saleId), total: 90, actorId: 'user-operadora',
      payments: [{ method: 'pix', amount: 50 }, { method: 'fiado', amount: 40 }] }));
    // Espelho da venda do PDV no domínio de vendas (ponte da F2-F1): a marca aponta para a venda do PDV.
    const bridge = createPostgresPosSalesBridge(database);
    const mirror = await bridge.recordSale({ scope: scopeA, actorId: 'user-operadora', audit: async () => undefined, sale: {
      id: saleId, registerId: REGISTER_A, clientId: PARTY_A, vendor: 'Lucas', items: [{ productId: ITEM_A, name: 'Serviço', unitPrice: 90, quantity: 1 }],
      discount: 0, subtotal: 90, total: 90, payments: [{ method: 'pix', amount: 50 }, { method: 'fiado', amount: 40 }], createdAt: new Date().toISOString(),
      status: 'concluida', synced: true,
    } });
    const mirrorId = mirror.salesDocumentId ?? posMirrorSaleId(scopeA, saleId);
    const empty: ReceivablesPort<DatabaseTransaction> = {
      createForSale: async () => { throw new Error('não usado'); }, cancelForSale: async () => ({ cancelled: 0, paid: 0 }), statusForSale: async () => [],
      openAmountForParty: async () => 0, transferOwner: async () => ({ moved: 0 }),
    } as unknown as ReceivablesPort<DatabaseTransaction>;
    const statuses = await withPosLedgerReceivables(empty, database).statusForSale(scopeA, mirrorId);
    expect(statuses.map(({ installment, status, amountCents, paidCents }) => ({ installment, status, amountCents, paidCents }))).toEqual([
      { installment: 1, status: 'paga', amountCents: 5000, paidCents: 5000 },
      { installment: 2, status: 'aberta', amountCents: 4000, paidCents: 0 },
    ]);
  });

  it('migração: vínculo só com parcela da mesma empresa e do título do PDV desta venda; pelo menos um id; imutável para o app; B não lê a A', async () => {
    const saleId = await newPosSale(10);
    await inA((tx) => pos.recordSale({ db: tx, ...scopeA, saleId, effectKey: effectKeyOf(saleId), total: 10, actorId: 'user-operadora', payments: [{ method: 'pix', amount: 10 }] }));
    const { rows } = await admin.query('SELECT id::text AS id, fin_installment_id::text AS installment FROM pos_finance_ledger_entries WHERE sale_id = $1', [saleId]);
    const entryId = rows[0].id as string;
    const installmentA = rows[0].installment as string;
    const otherSale = await newPosSale(10);
    // F5-L1: o efeito grava o valor só em centavos (amount_cents); a coluna antiga em reais é só leitura para o app.
    const insert = (installment: string | null, record: string | null, sale = otherSale) => app.query(`INSERT INTO pos_finance_ledger_entries
      (id, tenant_id, company_id, sale_id, workspace_record_id, fin_installment_id, movement_type, payment_index, payment_method, amount_cents, status, effect_key, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'pos_sale', 0, 'pix', 1000, 'paid', $7, 'teste')`, [randomUUID(), tenantId, companyA, sale, record, installment, `teste-${randomUUID()}`]);

    // Parcela de outra venda (mesma empresa) → recusada pelo gatilho.
    const mismatch = await errorOf(asApp(companyA, () => insert(installmentA, null)));
    expect(pgMessage(mismatch)).toContain('POS_FINANCE_ENTRY_INSTALLMENT_MISMATCH');
    // Sem título antigo nem parcela → CHECK.
    const none = await errorOf(asApp(companyA, () => insert(null, null)));
    expect(pgCode(none)).toBe('23514');
    // Parcela de outra empresa: a guarda não acha a parcela na B e recusa; a FK é composta pela empresa.
    const crossEntry = await errorOf(admin.query(`INSERT INTO pos_finance_ledger_entries
      (id, tenant_id, company_id, sale_id, fin_installment_id, movement_type, payment_index, payment_method, amount_cents, status, effect_key, created_by)
      VALUES ($1, $2, $3, $4, $5, 'pos_reversal', 0, 'pix', -1000, 'reversed', $6, 'teste')`, [randomUUID(), tenantId, companyB, saleId, installmentA, `teste-${randomUUID()}`]));
    expect(pgMessage(crossEntry)).toContain('POS_FINANCE_ENTRY_INSTALLMENT_MISMATCH');
    const fks = await admin.query(`SELECT con.conname, pg_catalog.array_length(con.conkey, 1) AS columns, con.confrelid::regclass::text AS target
      FROM pg_constraint AS con WHERE con.conname IN ('pos_finance_ledger_entries_fin_installment_fkey', 'commission_payouts_fin_installment_fkey') ORDER BY con.conname`);
    expect(fks.rows).toEqual([
      { conname: 'commission_payouts_fin_installment_fkey', columns: 3, target: 'fin_installments' },
      { conname: 'pos_finance_ledger_entries_fin_installment_fkey', columns: 3, target: 'fin_installments' },
    ]);
    // Sem a guarda (só o migrador, numa transação desfeita): a FK composta recusa sozinha a parcela da A na B.
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE pos_finance_ledger_entries DISABLE TRIGGER trg_pos_finance_entries_installment_guard');
      const fkOnly = await errorOf(admin.query(`INSERT INTO pos_finance_ledger_entries
        (id, tenant_id, company_id, sale_id, fin_installment_id, movement_type, payment_index, payment_method, amount_cents, status, effect_key, created_by)
        VALUES ($1, $2, $3, $4, $5, 'pos_reversal', 0, 'pix', -1000, 'reversed', $6, 'teste')`, [randomUUID(), tenantId, companyB, saleId, installmentA, `teste-${randomUUID()}`]));
      expect(pgCode(fkOnly)).toBe('23503');
    } finally {
      await admin.query('ROLLBACK');
    }
    // Vínculo imutável para o app (status continua mudando).
    const moved = await errorOf(asApp(companyA, () => app.query('UPDATE pos_finance_ledger_entries SET fin_installment_id = NULL WHERE id = $1', [entryId])));
    expect(pgMessage(moved)).toContain('POS_FINANCE_ENTRY_TITLE_IMMUTABLE');
    const status = await asApp(companyA, () => app.query("UPDATE pos_finance_ledger_entries SET status = 'paid' WHERE id = $1", [entryId]));
    expect(status.rowCount).toBe(1);
    // Empresa B não lê o efeito da A.
    const seenByB = await asApp(companyB, () => app.query('SELECT count(*)::int AS n FROM pos_finance_ledger_entries WHERE sale_id = $1', [saleId]));
    expect(seenByB.rows[0]).toEqual({ n: 0 });
  });

  it('migração: pagamento de comissão só liga a parcela do próprio título; id antigo (sem parcela) recusado desde o corte (F3-C5); B não lê', async () => {
    await isolate();
    await confirmSale({ issueDate: '2026-09-10' });
    const payout = await commissions.createPayout(context(), { salespersonId: LUCAS, from: '2026-09-01', to: '2026-09-30', dueDate: '2026-10-10', idempotencyKey: `c2-mig-${randomUUID()}` });
    const insertPayout = (record: string, installment: string | null = null) => app.query(`INSERT INTO commission_payouts
      (id, tenant_id, company_id, salesperson_id, period_from, period_to, due_date, total, payable_record_id, fin_installment_id, idempotency_key, owner_id, created_by)
      VALUES ($1, $2, $3, $4, '2026-01-01', '2026-01-31', '2026-02-10', 10, $5, $6, $7, 'dono', 'teste') RETURNING fin_installment_id::text AS installment`,
    [randomUUID(), tenantId, companyA, LUCAS, record, installment, `c2-key-${randomUUID()}`]);

    // A parcela do título de OUTRO pagamento → recusada.
    const stolen = await errorOf(asApp(companyA, () => insertPayout(payout.payout.payableRecordId)));
    expect(pgCode(stolen)).toBe('23514'); // F3-FIX13: o código também, não só o nome
    expect(pgMessage(stolen)).toContain('COMMISSION_PAYOUT_INSTALLMENT_MISMATCH');
    // fin_installment_id diferente do payable_record_id → CHECK.
    const different = await errorOf(asApp(companyA, () => insertPayout(randomUUID(), payout.payout.payableRecordId)));
    expect(pgCode(different)).toBe('23514');
    // Título antigo (id sem parcela no razão): F3-C5 — desde o corte, pagamento novo sem parcela do razão é recusado
    // (commission_payouts_fin_installment_required); antes do corte gravava sem vínculo.
    const legacy = await errorOf(asApp(companyA, () => insertPayout(randomUUID())));
    expect(pgCode(legacy)).toBe('23514');
    expect(pgMessage(legacy)).toContain('commission_payouts_fin_installment_required');
    // O app não troca o vínculo (sem UPDATE na coluna).
    const update = await errorOf(asApp(companyA, () => app.query('UPDATE commission_payouts SET fin_installment_id = NULL WHERE id = $1', [payout.payout.id])));
    expect(pgCode(update)).toBe('42501');
    const seenByB = await asApp(companyB, () => app.query('SELECT count(*)::int AS n FROM commission_payouts WHERE id = $1', [payout.payout.id]));
    expect(seenByB.rows[0]).toEqual({ n: 0 });
  });
});
