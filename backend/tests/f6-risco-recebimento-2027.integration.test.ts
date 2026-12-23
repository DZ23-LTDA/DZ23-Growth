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
import { postgresXmlEntryBackend } from '../api/src/purchases/xml-entry/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { cleanupTenant } from './helpers/f6-risco-limpeza.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { accessWith } from './helpers/purchase-fixtures.js';
import { EMITTER_CNPJ } from './helpers/purchase-xml-entry-fixtures.js';
import { chaveNota } from './helpers/nfe-reforma-fixtures.js';
import { ReceiptNoteLinkService } from '../api/src/purchases/payables/index.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';

/*
 * FIX-F6-RISCO, item b (R-F6-46 e R-F6-49): recebimento feito à mão em 2027, sem a nota. O custo digitado não tem CBS nem IBS, e a
 * conta nascia por ele. A pessoa informa o valor cobrado, ou é avisada de que ele falta; existe a lista dos recebimentos que nunca
 * receberam a nota; e a conta já criada nunca muda sozinha. Como dz23_app, no Postgres real.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const MIGRATION = '20261222000897_f6_valor_cobrado_informado.sql';
const script = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}`, import.meta.url), 'utf8').replace(/\r\n/gu, '\n');
const BUYER = accessWith(['view', 'create', 'edit', 'approve']);
const auditRequest = { id: 'req-risco-b', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

describeWithDatabase('FIX-F6-RISCO b: valor cobrado do recebimento manual de 2027 (PostgreSQL, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let tenantId = '';
  let A: PurchaseScope;
  let B: PurchaseScope;
  let clock = '2027-02-10T12:00:00.000Z';
  let establishment = '';
  let numero = 700;
  const ids = { supplier: randomUUID(), one: randomUUID(), two: randomUUID(), location: '' };
  const now = () => new Date(clock);
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => clock.slice(0, 10) });
  const recebimentos = () => new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(database, ledger), payable: postgresPurchaseReceiptEffects({ now }), now });
  const devolucoes = () => new PurchaseReturnService({ backend: postgresPurchaseReturnBackend(database, ledger), finance: postgresPurchaseReturnFinance({ now }), now });
  const ctx = (actorId = 'comprador-risco'): PurchaseActorContext => ({ scope: A, actorId, access: BUYER, businessUnitIds: [],
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!) });
  const sql = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> => {
    await adminCompanyScope(admin, A);
    return (await admin.query<T>(text, values)).rows;
  };
  const conta = async (id: string | null) => (await sql<{ total: string; notes: string | null }>('SELECT total_cents::text AS total, notes FROM public.fin_documents WHERE id = $1', [id]))[0]!;

  /** Recebimento manual conferido: 10 UN a 66,67 e 10 UN a 33,33 (custo 1.000,00). */
  async function conferido(actor = 'comprador-risco') {
    const { receipt } = await recebimentos().start(ctx(actor), { purchaseOrderId: null, supplierPartyId: ids.supplier, locationId: ids.location }, `inicio-${randomUUID()}`);
    const line = (productId: string, unitPriceCents: number) => ({ orderLineId: null, productId, qtyMilli: 10_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents, discountCents: 0, ipiCents: 0, icmsStCents: 0 });
    await recebimentos().setLines(ctx(actor), receipt.id, [line(ids.one, 6_667), line(ids.two, 3_333)], receipt.version);
    return { id: receipt.id, preview: await recebimentos().preview(ctx(actor), receipt.id) };
  }
  async function confirmado(chargedCents?: number, actor?: string) {
    const { id, preview } = await conferido(actor);
    return recebimentos().confirm(ctx(actor), id, { previewHash: preview.previewHash, idempotencyKey: `conf-${randomUUID()}`, acceptedDivergenceIds: preview.pendingDivergenceIds,
      ...(chargedCents === undefined ? {} : { chargedCents }) });
  }
  async function nota(dueCents: number): Promise<string> {
    numero += 1;
    const id = randomUUID();
    await database.withTenantScope(A, async (tx: DatabaseTransaction) => {
      const { sql: raw } = await import('drizzle-orm');
      await tx.execute(raw`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj, issuer_name,
          total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
        VALUES (${id}, ${A.tenantId}, ${A.companyId}, ${establishment}, 'open_notas_br', 'producao', 'nfe', ${chaveNota(numero, '2702')}, ${EMITTER_CNPJ}, 'Fornecedor SINTETICO Ltda',
          100000, '2027-02-09T10:00:00-03:00', 'autorizada', 'completo', 'ciencia', 'teste:risco')`);
      await tx.execute(raw`UPDATE public.fiscal_received_documents SET xml_downloaded = true, amount_due_source = 'vnftot', amount_due_cents = ${dueCents} WHERE id = ${id}`);
    });
    return id;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'risco-2027', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [PurchaseScope, PurchaseScope];
    establishment = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICA', '11222333000181', 'America/Sao_Paulo', 'teste:risco') RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows[0]!.id;
    await sql(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], 'Fornecedor SINTETICO', 'cnpj', $4, 'r', 'r', 'r')`, [ids.supplier, A.tenantId, A.companyId, EMITTER_CNPJ]);
    for (const [id, sku] of [[ids.one, 'RISCO-SINT-1'], [ids.two, 'RISCO-SINT-2']]) {
      await sql(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id, tracks_lots, tracks_expiry)
        VALUES ($1, $2, $3, 'produto', $4, $4, 10.00, 'dono', false, false)`, [id, A.tenantId, A.companyId, sku]);
    }
    ids.location = (await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;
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
      await cleanupTenant(admin, tenantId, [A.companyId, B.companyId], ['fiscal_received_documents']);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('sem o valor cobrado, a prévia avisa e a conta diz que saiu pelo custo; o recebimento continua entrando', async () => {
    const { preview } = await conferido();
    expect(preview.chargedAmount).toEqual({ status: 'nao_informado', message: expect.stringMatching(/CBS.*IBS.*valor cobrado/su) as string });
    const result = await confirmado();
    expect(result.chargedAmount).toEqual({ status: 'nao_informado' });
    expect(await conta(result.receipt.payableDocumentId)).toEqual({ total: '100000', notes: expect.stringContaining('valor cobrado não informado') as string });
  });

  it('com o valor cobrado, a conta nasce por ele e o custo do estoque não muda', async () => {
    const result = await confirmado(108_610);
    expect(result.chargedAmount).toEqual({ status: 'informado', chargedCents: 108_610 });
    expect(await conta(result.receipt.payableDocumentId)).toEqual({ total: '108610', notes: expect.stringContaining('valor cobrado informado') as string });
    expect(result.receipt.totalCostCents).toBe(100_000);
    const shares = await sql<{ share: number; source: string; credit: number }>(`SELECT t.payable_cents::int AS share, t.amount_due_source AS source, (t.cbs_credit_cents + t.ibs_credit_cents)::int AS credit
      FROM public.purchase_receipt_line_reform_taxes AS t WHERE t.receipt_id = $1 ORDER BY t.payable_cents DESC`, [result.receipt.id]);
    expect(shares.map((row) => [row.source, row.credit])).toEqual([['informado', 0], ['informado', 0]]);
    expect(shares.reduce((sum, row) => sum + row.share, 0)).toBe(108_610);
  });

  it('devolver tudo em duas partes zera a conta pelo valor cobrado, sem sobrar centavo', async () => {
    const { receipt } = await confirmado(108_611);
    for (const qtyMilli of [3_000, 7_000]) {
      const lines = receipt.lines.map((line) => ({ receiptLineId: line.id, qtyMilli }));
      const preview = await devolucoes().preview(ctx(), { receiptId: receipt.id, lines });
      await devolucoes().confirm(ctx(), { receiptId: receipt.id, lines, previewHash: preview.previewHash, idempotencyKey: `dev-${randomUUID()}` });
    }
    expect(await sql('SELECT (i.amount_cents - i.paid_cents)::int AS aberto FROM public.fin_installments AS i WHERE i.document_id = $1', [receipt.payableDocumentId])).toEqual([{ aberto: 0 }]);
    expect(await sql("SELECT count(*)::int AS n FROM public.fin_documents WHERE direction = 'receber' AND company_id = $1", [A.companyId])).toEqual([{ n: 0 }]);
  });

  it('a mesma chave com outro valor cobrado é recusada; repetir o mesmo pedido não cria outra conta', async () => {
    const { id, preview } = await conferido();
    const body = { previewHash: preview.previewHash, idempotencyKey: `conf-${randomUUID()}`, acceptedDivergenceIds: preview.pendingDivergenceIds, chargedCents: 108_610 };
    const first = await recebimentos().confirm(ctx(), id, body);
    const again = await recebimentos().confirm(ctx(), id, body);
    expect([again.replayed, again.receipt.payableDocumentId, again.chargedAmount]).toEqual([true, first.receipt.payableDocumentId, { status: 'informado', chargedCents: 108_610 }]);
    await expect(recebimentos().confirm(ctx(), id, { ...body, chargedCents: 108_611 })).rejects.toMatchObject({ code: 'PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT' });
  });

  it('virada do ano no fuso da empresa: 31/12/2026 às 23h59 não pede o valor (e o recusa); um minuto depois, pede', async () => {
    try {
      clock = '2027-01-01T02:59:00.000Z';
      const vespera = await conferido();
      expect(vespera.preview.chargedAmount).toBeUndefined();
      await expect(recebimentos().confirm(ctx(), vespera.id, { previewHash: vespera.preview.previewHash, idempotencyKey: `conf-${randomUUID()}`,
        acceptedDivergenceIds: vespera.preview.pendingDivergenceIds, chargedCents: 108_610 })).rejects.toMatchObject({ code: 'PURCHASE_RECEIPT_INVALID' });
      clock = '2027-01-01T03:00:00.000Z';
      expect((await recebimentos().preview(ctx(), vespera.id)).chargedAmount).toMatchObject({ status: 'nao_informado' });
    } finally {
      clock = '2027-02-10T12:00:00.000Z';
    }
  });

  it('lista de quem nunca recebeu a nota: só manual, confirmado e sem nota; a nota ligada depois sai da lista e a conta não muda', async () => {
    const own = 'comprador-lista';
    const missing = await confirmado(undefined, own);
    clock = '2027-02-10T12:01:00.000Z'; // o relógio do teste é parado: a ordem da lista precisa de horários diferentes
    const informed = await confirmado(108_610, own);
    await conferido(own);
    const list = async () => (await recebimentos().list(ctx(own), { withoutNote: true, limit: 100 })).items.filter((item) => item.createdBy === own);
    expect((await list()).map((item) => [item.id, item.chargedAmount])).toEqual([
      [informed.receipt.id, { status: 'informado', chargedCents: 108_610 }], [missing.receipt.id, { status: 'nao_informado' }],
    ]);
    // Um perfil que vê só os seus não alcança o recebimento de outra pessoa pela lista nova.
    const onlyOwn: PurchaseActorContext = { ...ctx('outra-pessoa'), access: accessWith(['view'], { ownOnly: true }) };
    expect(await recebimentos().list(onlyOwn, { withoutNote: true })).toMatchObject({ items: [], total: 0, partial: true });

    const entries = postgresXmlEntryBackend(database, { storage: { getObject: async () => ({ body: new Uint8Array() }) }, ledger, now, payable: postgresPurchaseReceiptEffects({ now }) });
    const effects = postgresPurchaseReceiptEffects({ now });
    const links = new ReceiptNoteLinkService<DatabaseTransaction>({ backend: { receipts: recebimentos(), entries: entries.entries, payables: effects.payables, openReceipts: effects.openReceipts }, now });
    await links.link(ctx(own), missing.receipt.id, { receivedDocumentId: await nota(108_610), idempotencyKey: `liga-${randomUUID()}` });
    expect(await conta(missing.receipt.payableDocumentId)).toMatchObject({ total: '100000' });
    expect((await list()).map((item) => item.id)).toEqual([informed.receipt.id]);

    // "Confirmar e ligar": a conta ainda não existe e a pessoa viu o valor da nota; ela nasce pelo que a nota cobra.
    const open = await conferido(own);
    const linked = await links.link(ctx(own), open.id, { receivedDocumentId: await nota(108_610), idempotencyKey: `liga-${randomUUID()}`,
      confirm: { previewHash: open.preview.previewHash, acceptedDivergenceIds: open.preview.pendingDivergenceIds } });
    expect(await conta(linked.payableDocumentId)).toMatchObject({ total: '108610' });
  });

  it('o banco só aceita a parte informada no recebimento manual em conferência e sem imposto; o down recusa com dado e volta a regra antiga', async () => {
    const { receipt } = await confirmado(108_610);
    const line = receipt.lines[0]!.id;
    const insert = (source: string, cbs = 0) => database.withTenantScope(A, async (tx: DatabaseTransaction) => {
      const { sql: raw } = await import('drizzle-orm');
      await tx.execute(raw`INSERT INTO public.purchase_receipt_line_reform_taxes (tenant_id, company_id, receipt_id, receipt_line_id, issued_on, treatment, cbs_cents, ibs_cents, mono_cbs_cents,
        mono_ibs_cents, selective_cents, added_to_cost_cents, cbs_credit_cents, ibs_credit_cents, credit_status, payable_cents, amount_due_source, created_by)
        VALUES (${A.tenantId}, ${A.companyId}, ${receipt.id}, ${line}, '2027-02-10', 'soma_ao_custo', ${cbs}, 0, 0, 0, 0, 0, 0, 0, 'sem_credito', 1, ${source}, 'x')`);
    });
    const code = (work: Promise<unknown>) => work.then(() => null, (error: { cause?: { code?: string }; code?: string }) => error.cause?.code ?? error.code);
    expect(await code(insert('informado'))).toBe('23514');
    const open = await conferido();
    const openLine = open.preview.receipt.lines[0]!.id;
    const into = (source: string, cbs: number) => database.withTenantScope(A, async (tx: DatabaseTransaction) => {
      const { sql: raw } = await import('drizzle-orm');
      await tx.execute(raw`INSERT INTO public.purchase_receipt_line_reform_taxes (tenant_id, company_id, receipt_id, receipt_line_id, issued_on, treatment, cbs_cents, ibs_cents, mono_cbs_cents,
        mono_ibs_cents, selective_cents, added_to_cost_cents, cbs_credit_cents, ibs_credit_cents, credit_status, payable_cents, amount_due_source, created_by)
        VALUES (${A.tenantId}, ${A.companyId}, ${open.id}, ${openLine}, '2027-02-10', 'soma_ao_custo', ${cbs}, 0, 0, 0, 0, 0, 0, 0, 'sem_credito', 1, ${source}, 'x')`);
      throw new Error('desfaz');
    });
    expect(await code(into('informado', 1))).toBe('23514');
    expect(await code(into('vnftot', 0))).toBe('23514');
    expect(await code(into('informado', 0))).toBeUndefined();

    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT antes');
      await expect(admin.query(script(`down/${MIGRATION}`))).rejects.toMatchObject({ code: 'P0001' });
      await admin.query('ROLLBACK TO SAVEPOINT antes');
      await admin.query("DELETE FROM public.purchase_receipt_line_reform_taxes WHERE amount_due_source = 'informado'");
      await admin.query(script(`down/${MIGRATION}`));
      const check = async () => (await admin.query<{ def: string }>("SELECT pg_catalog.pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint WHERE conname = 'purchase_receipt_line_reform_taxes_source_check'")).rows[0]!.def;
      expect(await check()).not.toContain('informado');
      await admin.query(script(MIGRATION));
      expect(await check()).toContain('informado');
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});