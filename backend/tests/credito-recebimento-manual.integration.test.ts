import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { postgresPurchaseReceiptEffects } from '../api/src/purchases/payables/index.js';
import { postgresReceiptBackend } from '../api/src/purchases/receipts/receipt.backend.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { postgresPurchaseReturnBackend } from '../api/src/purchases/returns/return.backend.js';
import { postgresPurchaseReturnFinance } from '../api/src/purchases/returns/return.finance.js';
import { PurchaseReturnService } from '../api/src/purchases/returns/return.service.js';
import { postgresPurchaseCredits } from '../api/src/reports/library/purchase-credits.reader.js';
import { boughtCredits } from '../api/src/reports/reconciliation/raw-sale-taxes.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { cleanupTenant } from './helpers/f6-risco-limpeza.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { accessWith } from './helpers/purchase-fixtures.js';
import { EMITTER_CNPJ } from './helpers/purchase-xml-entry-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';
import type { ReceiptInvoiceInput } from '../api/src/purchases/receipts/receipt.types.js';

/*
 * Crédito de imposto no recebimento feito à mão, como dz23_app, no Postgres real: o custo do estoque sai sem o crédito, a conta a pagar e a
 * devolução ficam no valor da compra, as colunas não mudam depois de gravadas, e a migração volta. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const MIGRATION = '20270101000050_f5_credito_no_recebimento_manual.sql';
const script = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}`, import.meta.url), 'utf8').replace(/\r\n/gu, '\n');
const BUYER = accessWith(['view', 'create', 'edit', 'approve']);
const auditRequest = { id: 'req-credito-manual', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const JANEIRO: ReceiptInvoiceInput = { issuedOn: '2027-01-10', supplierRegime: 'normal' };

describeWithDatabase('crédito de imposto no recebimento feito à mão (PostgreSQL, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let tenantId = '';
  let A: PurchaseScope;
  let B: PurchaseScope;
  const clock = '2027-01-15T12:00:00.000Z';
  const ids = { supplier: randomUUID(), one: randomUUID(), two: randomUUID(), location: '' };
  const now = () => new Date(clock);
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => clock.slice(0, 10) });
  const recebimentos = () => new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(database, ledger), payable: postgresPurchaseReceiptEffects({ now }), now });
  const devolucoes = () => new PurchaseReturnService({ backend: postgresPurchaseReturnBackend(database, ledger), finance: postgresPurchaseReturnFinance({ now }), now });
  const ctx = (actorId = 'comprador-credito'): PurchaseActorContext => ({ scope: A, actorId, access: BUYER, businessUnitIds: [],
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!) });
  const sql = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> => {
    await adminCompanyScope(admin, A);
    return (await admin.query<T>(text, values)).rows;
  };
  /** 10 UN a 100,00 com ICMS de 180,00 e 10 UN a 50,00 sem PIS e Cofins. */
  async function conferido(invoice: ReceiptInvoiceInput | undefined = JANEIRO, { one = 18_000, ownUse = false } = {}) {
    const { receipt } = await recebimentos().start(ctx(), { purchaseOrderId: null, supplierPartyId: ids.supplier, locationId: ids.location }, `inicio-${randomUUID()}`);
    const line = (productId: string, unitPriceCents: number, invoiceTax: { icmsCents: number; pisCofinsTaxed: boolean; ownUse: boolean }) => ({ orderLineId: null, productId, qtyMilli: 10_000, purchaseUnit: 'UN',
      conversionFactor4: 10_000, unitPriceCents, discountCents: 0, ipiCents: 0, icmsStCents: 0, invoiceTax });
    const saved = await recebimentos().setLines(ctx(), receipt.id, [line(ids.one, 10_000, { icmsCents: one, pisCofinsTaxed: true, ownUse: false }), line(ids.two, 5_000, { icmsCents: 0, pisCofinsTaxed: false, ownUse })],
      receipt.version, undefined, invoice);
    return { id: receipt.id, saved, preview: await recebimentos().preview(ctx(), receipt.id) };
  }

  /** O crédito das compras de janeiro: o que a DRE lê, o que a conferência refaz e o que a outra empresa vê. */
  const creditos = async () => [
    await database.withTenantScope(A, (tx: DatabaseTransaction) => postgresPurchaseCredits(tx, A, { from: '2027-01-01', to: '2027-02-28' })),
    await database.withTenantScope(A, (tx: DatabaseTransaction) => boughtCredits(tx, { ...A, timeZone: 'America/Sao_Paulo', today: '2027-01-15', from: '2027-01-01', to: '2027-02-28' })),
    await database.withTenantScope(B, (tx: DatabaseTransaction) => postgresPurchaseCredits(tx, A, { from: '2027-01-01', to: '2027-02-28' })),
  ];

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'credito-manual', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [PurchaseScope, PurchaseScope];
    const establishment = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICA', '11222333000181', 'America/Sao_Paulo', 'teste:credito-manual') RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows[0]!.id;
    await sql(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], 'Fornecedor SINTETICO', 'cnpj', $4, 'r', 'r', 'r')`, [ids.supplier, A.tenantId, A.companyId, EMITTER_CNPJ]);
    for (const [id, sku] of [[ids.one, 'CREDMAN-1'], [ids.two, 'CREDMAN-2']]) {
      await sql(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id, tracks_lots, tracks_expiry, ncm)
        VALUES ($1, $2, $3, 'produto', $4, $4, 10.00, 'dono', false, false, '73181500')`, [id, A.tenantId, A.companyId, sku]);
    }
    ids.location = (await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;
    await adminCompanyScope(admin, B);
    const other = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz B SINTETICA', '11222333000181', 'America/Sao_Paulo', 'teste:credito-manual') RETURNING id::text AS id`, [B.tenantId, B.companyId])).rows[0]!.id;
    for (const [scope, id, regime, crt, pis, ibs] of [[A, establishment, 'lucro_real', '3', 'nao_cumulativo', 'regular'], [B, other, 'simples_nacional', '1', 'simples', 'simples']] as const) {
      await adminCompanyScope(admin, scope);
      await admin.query(`INSERT INTO public.fiscal_profile_versions (tenant_id, company_id, establishment_id, regime, crt, pis_cofins_regime, ibs_cbs_regime, valid_from, reason, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-01-01', 'teste credito manual', 'teste:credito-manual')`, [scope.tenantId, scope.companyId, id, regime, crt, pis, ibs]);
    }
  }, 60_000);

  afterAll(async () => {
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        const tables = ['purchase_return_lines', 'purchase_returns', 'purchase_receipt_line_reform_taxes', 'purchase_cost_alerts', 'purchase_xml_entries',
          'purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts'];
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await admin.query('ALTER TABLE public.catalog_items DISABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('UPDATE public.catalog_items SET last_purchase_cost_cents = NULL, last_purchase_at = NULL, last_purchase_receipt_id = NULL WHERE tenant_id = $1', [tenantId]);
        await admin.query('ALTER TABLE public.catalog_items ENABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await cleanupTenant(admin, tenantId, [A.companyId, B.companyId], ['fiscal_profile_versions']);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('o estoque entra por 744,15, a conta sai por 1.500,00 e a devolução em duas vezes zera a conta', async () => {
    const { id, saved, preview } = await conferido();
    // O que foi gravado é o que se lê de volta, com o crédito calculado pelo servidor.
    expect((await recebimentos().get(ctx(), id)).lines).toMatchObject(saved.lines);
    expect(saved.lines.map((line) => [line.costCents, line.invoiceTax!.credits])).toEqual([
      [74_415, { icmsCents: 18_000, pisCents: 1_353, cofinsCents: 6_232 }], [50_000, { icmsCents: 0, pisCents: 0, cofinsCents: 0 }]]);
    expect(preview.acquisitionCredit).toMatchObject({ status: 'calculado' });
    const { receipt } = await recebimentos().confirm(ctx(), id, { previewHash: preview.previewHash, idempotencyKey: `conf-${randomUUID()}`, acceptedDivergenceIds: preview.pendingDivergenceIds });
    expect(await sql('SELECT value_cents::int AS v FROM public.inventory_stock_movements WHERE origin_id = $1 ORDER BY value_cents DESC', [id])).toEqual([{ v: 74_415 }, { v: 50_000 }]);
    expect(await sql('SELECT total_cents::int AS t FROM public.fin_documents WHERE id = $1', [receipt.payableDocumentId])).toEqual([{ t: 150_000 }]);
    expect(await sql('SELECT amount_due_source AS s, payable_cents::int AS p, issued_on::text AS d FROM public.purchase_receipt_line_reform_taxes WHERE receipt_id = $1 ORDER BY payable_cents DESC', [id]))
      .toEqual([{ s: 'digitado', p: 100_000, d: '2027-01-10' }, { s: 'digitado', p: 50_000, d: '2027-01-10' }]);
    // A DRE abate o crédito no mês da conta, e a devolução o desfaz; a conferência diária chega ao mesmo valor por outro caminho.
    const nenhum = { purchaseCredits: [], reformCredits: [] };
    expect(await creditos()).toEqual([{ purchaseCredits: [{ month: '2027-01', cents: 25_585 }], reformCredits: [] }, { credits: 25_585n, reform: 0n }, nenhum]);
    const back: number[] = [];
    for (const qtyMilli of [3_333, 6_667]) {
      const lines = receipt.lines.map((line) => ({ receiptLineId: line.id, qtyMilli }));
      const dev = await devolucoes().preview(ctx(), { receiptId: id, lines });
      const done = await devolucoes().confirm(ctx(), { receiptId: id, lines, previewHash: dev.previewHash, idempotencyKey: `dev-${randomUUID()}` });
      back.push(done.purchaseReturn.payableValueCents!);
      const rest = back.length === 1 ? 25_585 - (back[0]! - done.purchaseReturn.valueCents) : 0;
      expect(await creditos()).toEqual([{ purchaseCredits: rest === 0 ? [] : [{ month: '2027-01', cents: rest }], reformCredits: [] }, { credits: BigInt(rest), reform: 0n }, nenhum]);
    }
    expect(back.reduce((sum, value) => sum + value, 0)).toBe(150_000);
    expect(await sql('SELECT (i.amount_cents - i.paid_cents)::int AS aberto FROM public.fin_installments AS i WHERE i.document_id = $1', [receipt.payableDocumentId])).toEqual([{ aberto: 0 }]);
  });

  it('o NCM do cadastro e o uso da empresa tiram o crédito: perfume do Simples e material de uso ficam pelo valor cheio', async () => {
    await sql('UPDATE public.catalog_items SET ncm = $2 WHERE id = $1', [ids.one, '33030010']);
    try {
      const { saved, preview } = await conferido({ issuedOn: '2027-01-10', supplierRegime: 'simples' }, { one: 0, ownUse: true });
      expect(saved.lines.map((line) => [line.costCents, line.invoiceTax!.ownUse])).toEqual([[100_000, false], [50_000, true]]);
      expect(preview.acquisitionCredit!.items!.map((item) => item.reason)).toEqual(['concentrado', 'uso_proprio']);
      expect((await recebimentos().get(ctx(), saved.id)).lines).toMatchObject(saved.lines);
    } finally {
      await sql('UPDATE public.catalog_items SET ncm = $2 WHERE id = $1', [ids.one, '73181500']);
    }
  });

  it('o regime lido é só o da empresa da sessão', async () => {
    const backend = postgresReceiptBackend(database, ledger);
    const regimes = async (scope: PurchaseScope, day: string) => (await database.withTenantScope(scope, (tx: DatabaseTransaction) => backend.acquisitionPolicies!(tx, scope, day))).map((policy) => policy.regime);
    expect(await regimes(A, '2027-01-10')).toEqual(['lucro_real']);
    expect(await regimes(B, '2027-01-10')).toEqual(['simples_nacional']);
    expect(await regimes(A, '2025-12-31')).toEqual([null]);
    // O texto da empresa B numa sessão da empresa A não lê nada.
    expect(await database.withTenantScope(A, (tx: DatabaseTransaction) => backend.acquisitionPolicies!(tx, B, '2027-01-10'))).toEqual([]);
  });

  it('o banco recusa alterar o imposto gravado, meia nota, crédito de MEI, de compra para uso da empresa e maior que o ICMS da nota', async () => {
    const { id, saved } = await conferido();
    const { sql: raw } = await import('drizzle-orm');
    const code = (work: (tx: DatabaseTransaction) => Promise<unknown>) => database.withTenantScope(A, work).then(() => null, (error: { cause?: { code?: string }; code?: string }) => error.cause?.code ?? error.code);
    const lineId = saved.lines[0]!.id;
    expect(await code((tx) => tx.execute(raw`UPDATE public.purchase_receipt_lines SET credit_icms_cents = 0 WHERE id = ${lineId}::uuid`))).toBe('42501');
    const insert = (issued: string | null, regime: string, icms: number, credit: number, pis: number, ownUse = false) => code((tx) => tx.execute(raw`INSERT INTO public.purchase_receipt_lines (id, tenant_id, company_id, receipt_id,
        line_no, product_id, qty, purchase_unit, conversion_factor, stock_qty, unit_price_cents, discount_cents, ipi_cents, icms_st_cents, product_cents, cost_cents, invoice_issued_on,
        invoice_supplier_regime, invoice_icms_cents, invoice_pis_cofins_taxed, invoice_own_use, credit_icms_cents, credit_pis_cents, credit_cofins_cents, created_by, updated_by)
      VALUES (${randomUUID()}::uuid, ${A.tenantId}, ${A.companyId}, ${id}::uuid, 99, ${ids.one}::uuid, 1, 'UN', 1, 1, 100, 0, 0, 0, 100, 100, ${issued}::date, ${regime}, ${icms}, true, ${ownUse}, ${credit}, ${pis}, 0, 'x', 'x')`));
    expect(await insert(null, 'normal', 10, 10, 0)).toBe('23514');
    expect(await insert('2027-01-10', 'mei', 0, 0, 1)).toBe('23514');
    expect(await insert('2027-01-10', 'normal', 10, 11, 0)).toBe('23514');
    expect(await insert('2027-01-10', 'outro', 10, 10, 0)).toBe('23514');
    expect(await insert('2027-01-10', 'normal', 10, 10, 0, true)).toBe('23514');
  });

  it('a volta recusa com dado gravado e, sem ele, deixa o esquema como estava; a ida repete', async () => {
    const shape = async () => (await admin.query<{ texto: string }>(`SELECT (SELECT string_agg(column_name || data_type, ',' ORDER BY column_name) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'purchase_receipt_lines')
      || (SELECT string_agg(conname || pg_catalog.pg_get_constraintdef(oid), ',' ORDER BY conname) FROM pg_catalog.pg_constraint WHERE conrelid IN ('public.purchase_receipt_lines'::regclass, 'public.purchase_receipt_line_reform_taxes'::regclass))
      || pg_catalog.pg_get_functiondef('dz23_private.purchase_receipt_line_reform_taxes_guard()'::regprocedure) AS texto`)).rows[0]!.texto;
    await conferido();
    const novo = await shape();
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT antes');
      await expect(admin.query(script(`down/${MIGRATION}`))).rejects.toMatchObject({ code: 'P0001', message: 'DZ23_F5_CREDITO_MANUAL_DOWN_HAS_ROWS' });
      await admin.query('ROLLBACK TO SAVEPOINT antes');
      for (const table of ['purchase_return_lines', 'purchase_receipt_line_reform_taxes', 'purchase_receipt_divergences', 'purchase_receipt_lines']) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      }
      await admin.query(script(`down/${MIGRATION}`));
      const velho = await shape();
      expect(velho).not.toMatch(/invoice_|credit_icms|digitado/u);
      await admin.query(script(MIGRATION));
      expect(await shape()).toBe(novo);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
