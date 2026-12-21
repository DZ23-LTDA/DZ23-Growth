import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { releasedCents } from '../api/src/commissions/commission-engine.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { PosFinanceLedgerService } from '../api/src/finance/pos-finance-ledger.service.js';
import { withPosLedgerReceivables } from '../api/src/pos/pos-ledger-receivables.js';
import { createPostgresPosSalesBridge, posMirrorSaleId } from '../api/src/pos/pos-sales.bridge.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ReceivablesPort } from '../api/src/sales/index.js';

/*
 * FIX-O20A (T-O19-01 / R9-B-01) no Postgres real (banco descartável dz23_o20a, todas as migrações), como dz23_app com RLS:
 * venda do PDV com fiado de 40,00 → espelho da venda (ponte F2-F1) → a parcela do fiado é renegociada pelo Financeiro num título
 * novo de uma parcela (vencendo no sábado 16/01/2027). O embrulho `withPosLedgerReceivables` (sem vínculo da C5) passa a devolver o
 * resultado do título novo, com a regra do Financeiro (`renegotiationOutcome`): aberta na segunda 18/01 (corte de dia útil),
 * vencida na terça 19/01; quitado o título novo, paga com o pago igual ao valor (4000) e a comissão por recebimento libera.
 * Antes da correção as três leituras devolviam `cancelada` com pago 0. A empresa B não lê nada da A (RLS).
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
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;

// Título novo vence no sábado 16/01/2027; o próximo dia útil é a segunda 18/01 (vencida só depois dele, na terça 19/01).
const NEW_DUE = '2027-01-16';
const MONDAY_18 = '2027-01-18T13:00:00.000Z';
const TUESDAY_19 = '2027-01-19T13:00:00.000Z';

describeWithDatabase('FIX-O20A: parcela renegociada da venda do PDV segue o título novo (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  const pos = new PosFinanceLedgerService();
  const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
  const noLink = {
    createForSale: async () => { throw new Error('não usado'); }, cancelForSale: async () => ({ cancelled: 0, paid: 0 }), statusForSale: async () => [],
    openAmountForParty: async () => 0, transferOwner: async () => ({ moved: 0 }),
  } as unknown as ReceivablesPort<DatabaseTransaction>;
  let mirrorId = '';
  let oldInstallmentId = '';
  let newInstallmentId = '';

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino FIX-O20A', 'active')", [tenantId, `tenant-o20a-${tenantId}`]);
    for (const company of [companyA, companyB]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa FIX-O20A', 'active')", [company, tenantId, `company-o20a-${company}`]);
    }
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Maria Cliente SINTETICO', 'cpf', '39053344705', 'dono', 'dono', 'dono')`, [PARTY_A, tenantId, companyA],
    );
    await admin.query('INSERT INTO public.catalog_categories (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', [CATEGORY_A, tenantId, companyA, 'Cabelo']);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, category_id, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço', $4, $5, 'dono')`,
      [ITEM_A, tenantId, companyA, `SKU-O20A-${randomUUID()}`, CATEGORY_A]);
    await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by) VALUES ($1, $2, $3, 'Lucas', 'user-lucas', 'teste:fixture')`, [LUCAS, tenantId, companyA]);
    const terminalA = randomUUID();
    await admin.query("INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, 'Caixa FIX-O20A', 'O20A', 'dono', 'dono')", [terminalA, tenantId, companyA]);
    await asAppCommit(companyA, `INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount_cents, opened_at) VALUES ($1, $2, $3, $4, 'Operadora', 'aberto', 0, now())`,
      [REGISTER_A, tenantId, companyA, terminalA]);

    // Venda do PDV: fiado de 40,00 (parcela aberta de 4000 no razão) e o espelho da venda com a marca do PDV.
    const saleId = randomUUID();
    await asAppCommit(companyA, `INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, client_id, discount_cents, subtotal_cents, total_cents, status)
      VALUES ($1, $2, $3, $4, $5, 0, 4000, 4000, 'concluida')`, [saleId, tenantId, companyA, REGISTER_A, PARTY_A]);
    await inA((tx) => pos.recordSale({ db: tx, ...scopeA, saleId, effectKey: `pos-sale-effect:${tenantId}:${companyA}:legacy:${saleId}:finance`, total: 40,
      actorId: 'user-operadora', clientId: PARTY_A, payments: [{ method: 'fiado', amount: 40 }] }));
    const mirror = await createPostgresPosSalesBridge(database).recordSale({ scope: scopeA, actorId: 'user-operadora', audit: async () => undefined, sale: {
      id: saleId, registerId: REGISTER_A, clientId: PARTY_A, vendor: 'Lucas', items: [{ productId: ITEM_A, name: 'Serviço', unitPrice: 40, quantity: 1 }],
      discount: 0, subtotal: 40, total: 40, payments: [{ method: 'fiado', amount: 40 }], createdAt: new Date().toISOString(), status: 'concluida', synced: true,
    } });
    mirrorId = mirror.salesDocumentId ?? posMirrorSaleId(scopeA, saleId);
    oldInstallmentId = (await admin.query("SELECT fin_installment_id::text AS id FROM pos_finance_ledger_entries WHERE tenant_id = $1 AND sale_id = $2 AND movement_type = 'pos_sale'",
      [tenantId, saleId])).rows[0].id as string;

    // O Financeiro renegocia a parcela do fiado num título novo de uma parcela (via do PDV: o título é da origem pdv).
    const view = await inA((tx) => ledger.renegotiate(tx, { actorId: 'financeiro', access: 'system', via: 'pdv' }, scopeA, {
      installmentIds: [oldInstallmentId], adjustmentCents: 0, reason: 'Cliente pediu novo prazo (SINTETICO)',
      installments: [{ dueDate: NEW_DUE, amountCents: 4000 }], idempotencyKey: `o20a-reneg-${randomUUID()}`,
    }));
    newInstallmentId = view.installments[0]!.id;
  }, 120_000);

  afterAll(async () => {
    await cleanup().catch((error: unknown) => console.error('limpeza FIX-O20A', error));
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.pos_finance_ledger_entries WHERE tenant_id = $1 AND movement_type = $2', [tenantId, 'pos_reversal']);
    await admin.query('DELETE FROM public.pos_finance_ledger_entries WHERE tenant_id = $1', [tenantId]);
    await asAppCommit(companyA, 'DELETE FROM public.pos_sales WHERE tenant_id = $1', [tenantId]);
    await asAppCommit(companyA, 'DELETE FROM public.pos_cash_registers WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1 AND reversed_entry_id IS NOT NULL', [tenantId]);
    await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1', [tenantId]);
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    await admin.query('BEGIN');
    try {
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of LEDGER_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.pos_terminals WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const table of ['commission_rules', 'salespeople', 'catalog_items', 'catalog_categories', 'parties', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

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

  const inA = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeA, work);
  const statusAt = async (instant: string, scope = scopeA) =>
    (await withPosLedgerReceivables(noLink, database, { now: () => new Date(instant) }).statusForSale(scope, mirrorId))
      .map(({ status, amountCents, paidCents, receivableId }) => ({ status, amountCents, paidCents, receivableId }));

  it('a renegociação gravou a ligação parcela antiga → título novo e a parcela antiga ficou renegociada', async () => {
    const { rows } = await admin.query(`SELECT old.status AS old_status, novo.status AS new_status, novo.due_date::text AS due, novo.amount_cents::int AS amount
      FROM fin_renegotiation_items AS item
      JOIN fin_documents AS doc ON doc.tenant_id = item.tenant_id AND doc.company_id = item.company_id AND doc.renegotiation_id = item.renegotiation_id
      JOIN fin_installments AS old ON old.id = item.installment_id
      JOIN fin_installments AS novo ON novo.document_id = doc.id
      WHERE item.tenant_id = $1 AND item.installment_id = $2`, [tenantId, oldInstallmentId]);
    expect(rows).toEqual([{ old_status: 'renegociada', new_status: 'aberta', due: NEW_DUE, amount: 4000 }]);
  });

  it('título novo aberto: aberta na segunda 18/01 (corte de dia útil) e vencida na terça 19/01 (antes: cancelada)', async () => {
    expect(await statusAt(MONDAY_18)).toEqual([{ status: 'aberta', amountCents: 4000, paidCents: 0, receivableId: oldInstallmentId }]);
    expect(await statusAt(TUESDAY_19)).toEqual([{ status: 'vencida', amountCents: 4000, paidCents: 0, receivableId: oldInstallmentId }]);
  });

  it('empresa B não lê a venda nem a renegociação da A (RLS)', async () => {
    expect(await statusAt(TUESDAY_19, scopeB)).toEqual([]);
  });

  it('quitado o título novo: paga com pago 4000 e a comissão por recebimento libera inteira (1500 de 1500)', async () => {
    const caixa = (await admin.query('SELECT id::text AS id FROM fin_bank_accounts WHERE company_id = $1 AND is_default', [companyA])).rows[0].id as string;
    const today = (await admin.query("SELECT (now() AT TIME ZONE 'America/Sao_Paulo')::date::text AS d")).rows[0].d as string;
    await inA((tx) => ledger.settle(tx, { actorId: 'financeiro', access: 'system', via: 'pdv' }, scopeA, { installmentId: newInstallmentId, paidOn: today,
      bankAccountId: caixa, method: 'pix', principalCents: 4000, fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `o20a-baixa-${randomUUID()}` }));
    const statuses = await withPosLedgerReceivables(noLink, database, { now: () => new Date(TUESDAY_19) }).statusForSale(scopeA, mirrorId);
    expect(statuses.map(({ status, amountCents, paidCents }) => ({ status, amountCents, paidCents }))).toEqual([{ status: 'paga', amountCents: 4000, paidCents: 4000 }]);
    expect(releasedCents({ kind: 'venda', status: 'prevista', baseMode: 'recebimento', amountCents: 1500, paidCents: 0 }, statuses)).toBe(1500);
  });
});
