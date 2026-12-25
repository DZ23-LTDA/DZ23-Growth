import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ReceivedPayableService, postgresReceivedPayableBackend } from '../api/src/fiscal/received/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { PostgresOpenManualReceiptStore, ReceiptNoteLinkService, postgresPayablesBackend, postgresPurchaseReceiptEffects } from '../api/src/purchases/payables/index.js';
import { postgresReceiptBackend } from '../api/src/purchases/receipts/receipt.backend.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { postgresPurchaseReturnBackend } from '../api/src/purchases/returns/return.backend.js';
import { postgresPurchaseReturnFinance } from '../api/src/purchases/returns/return.finance.js';
import { PurchaseReturnService } from '../api/src/purchases/returns/return.service.js';
import { PostgresXmlEntryRepository } from '../api/src/purchases/xml-entry/xml-entry.repository.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { cleanupTenant } from './helpers/f6-risco-limpeza.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { chaveNota } from './helpers/nfe-reforma-fixtures.js';
import { accessWith } from './helpers/purchase-fixtures.js';
import { EMITTER_CNPJ } from './helpers/purchase-xml-entry-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';

/*
 * FIX-REV-B, M2 (R-F6-35 e R-F6-46): devolver compra de 2027 não pode deixar em aberto dívida que não existe, também quando a conta da
 * nota nasceu antes na tela fiscal ou foi acertada à mão no Financeiro. Custo 100,00; a nota cobra 126,50 (CBS e IBS por fora).
 * Fonte segura (a nota lida e a conta dizem o mesmo valor): a parte cobrada de cada linha é gravada e a devolução volta por ela.
 * Sem fonte segura: nada é baixado por chute e a prévia diz quanto sobra e o que fazer. Como dz23_app, no Postgres real.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const auditRequest = { id: 'req-revb', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const CHARGED = 12_650;

describeWithDatabase('FIX-REV-B M2: devolução de compra de 2027 com a conta lançada antes (PostgreSQL, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let tenantId = '';
  let A: PurchaseScope;
  let B: PurchaseScope;
  let establishment = '';
  let numero = 4_100;
  const ids = { supplier: randomUUID(), one: randomUUID(), two: randomUUID(), account: randomUUID(), location: '' };
  const now = () => new Date('2027-02-10T12:00:00.000Z');
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2027-02-10' });
  const effects = postgresPurchaseReceiptEffects({ now });
  const receipts = () => new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(database, ledger), payable: effects, now });
  const returns = () => new PurchaseReturnService({ backend: postgresPurchaseReturnBackend(database, ledger), finance: postgresPurchaseReturnFinance({ now }), now });
  const links = () => new ReceiptNoteLinkService<DatabaseTransaction>({ backend: { receipts: receipts(), entries: new PostgresXmlEntryRepository(), payables: effects.payables,
    openReceipts: new PostgresOpenManualReceiptStore() }, now });
  const audit = async (event: unknown, transaction: unknown) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId: 'comprador-revb' }, transaction as DatabaseTransaction);
  const ctx = (): PurchaseActorContext => ({ scope: A, actorId: 'comprador-revb', access: accessWith(['view', 'create', 'edit', 'approve']), businessUnitIds: [],
    audit: (event, transaction) => audit(event, transaction) as never });
  const actor: FinanceActor = { actorId: 'financeiro-revb', access: 'system', via: 'api' };
  const finance = <T>(work: (service: FinanceLedgerService<DatabaseTransaction>, tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(A, (tx: DatabaseTransaction) =>
    work(new FinanceLedgerService<DatabaseTransaction>({ ...postgresPayablesBackend().ledger, now, audit: (event, transaction) => audit(event, transaction) as never }), tx));
  const sql = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> => {
    await adminCompanyScope(admin, A);
    return (await admin.query<T>(text, values)).rows;
  };
  const key = (label: string) => `${label}-${randomUUID()}`;
  const openOf = async (documentId: string | null) => (await sql<{ aberto: number }>(`SELECT COALESCE(sum(amount_cents - paid_cents) FILTER (WHERE status IN ('aberta', 'parcial')), 0)::int AS aberto
    FROM public.fin_installments WHERE document_id = $1`, [documentId]))[0]!.aberto;
  const sharesOf = (receiptId: string) => sql<{ share: number; source: string }>(`SELECT payable_cents::int AS share, amount_due_source AS source FROM public.purchase_receipt_line_reform_taxes
    WHERE receipt_id = $1 ORDER BY payable_cents DESC`, [receiptId]);

  /** Nota SINTETICA de 2027: vNF 100,00; `due` = o que ela cobra com CBS e IBS (null = XML ainda não lido). */
  async function note(due: number | null): Promise<string> {
    numero += 1;
    const id = randomUUID();
    await database.withTenantScope(A, async (tx: DatabaseTransaction) => {
      const { sql: raw } = await import('drizzle-orm');
      await tx.execute(raw`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj, issuer_name,
          total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
        VALUES (${id}, ${A.tenantId}, ${A.companyId}, ${establishment}, 'open_notas_br', 'producao', 'nfe', ${chaveNota(numero, '2702')}, ${EMITTER_CNPJ}, 'Fornecedor SINTETICO Ltda',
          10000, '2027-02-09T10:00:00-03:00', 'autorizada', 'completo', 'ciencia', 'teste:revb')`);
      if (due !== null) await tx.execute(raw`UPDATE public.fiscal_received_documents SET xml_downloaded = true, amount_due_source = 'vnftot', amount_due_cents = ${due} WHERE id = ${id}`);
    });
    return id;
  }
  /** Conta da nota por outro valor (as duplicatas do XML somam diferente e a pessoa aceitou): direto pelo razão, ligada à nota. */
  const otherPayable = (noteId: string, total: number) => finance(async (service, tx) => {
    const view = await service.createDocument(tx, { ...actor, via: 'fiscal' }, A, { direction: 'pagar', partyId: ids.supplier, description: 'Nota SINTETICA', competenceDate: '2027-02-09',
      origin: 'nota_recebida', originRef: noteId, ownerId: 'financeiro-revb', allocations: [{ categoryId: defaultCategoryId(A, 'fornecedores_insumos'), amountCents: total }],
      installments: [{ dueDate: '2027-03-10', amountCents: total }], idempotencyKey: key('conta-manual') });
    await postgresPayablesBackend().notes.setPayable(tx, A, noteId, view.document.id, 'financeiro-revb');
    return view.document.id;
  });
  /** A conta da nota pela tela fiscal (F4), pelo que a nota cobra. */
  async function fiscalPayable(noteId: string): Promise<string> {
    const service = new ReceivedPayableService({ backend: postgresReceivedPayableBackend(database) });
    const created = await service.createPayable({ ...A, actorId: 'financeiro-revb', access: 'system', requestId: 'req-revb', audit: async (event, tx) => { await audit(event, tx); } }, noteId, {
      categoryId: defaultCategoryId(A, 'fornecedores_insumos'), idempotencyKey: key('conta-f4') });
    return created.payable.documentId;
  }
  /** Recebimento à mão conferido, custo 100,00: 10 UN a 6,67 e 10 UN a 3,33. */
  async function inReview() {
    const { receipt } = await receipts().start(ctx(), { purchaseOrderId: null, supplierPartyId: ids.supplier, locationId: ids.location }, key('inicio'));
    const line = (productId: string, unitPriceCents: number) => ({ orderLineId: null, productId, qtyMilli: 10_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents, discountCents: 0, ipiCents: 0, icmsStCents: 0 });
    await receipts().setLines(ctx(), receipt.id, [line(ids.one, 667), line(ids.two, 333)], receipt.version);
    return { id: receipt.id, preview: await receipts().preview(ctx(), receipt.id) };
  }
  /** "Confirmar e ligar" o recebimento à nota que já tem conta. */
  async function confirmedAndLinked(noteId: string) {
    const open = await inReview();
    return (await links().link(ctx(), open.id, { receivedDocumentId: noteId, idempotencyKey: key('liga'),
      confirm: { previewHash: open.preview.previewHash, acceptedDivergenceIds: open.preview.pendingDivergenceIds } })).receipt;
  }
  type Linked = Awaited<ReturnType<typeof confirmedAndLinked>>;
  const linesOf = (receipt: Linked, qtyMilli: number) => receipt.lines.map((line) => ({ receiptLineId: line.id, qtyMilli }));
  const preview = (receipt: Linked, qtyMilli = 10_000) => returns().preview(ctx(), { receiptId: receipt.id, lines: linesOf(receipt, qtyMilli) });
  async function giveBack(receipt: Linked, qtyMilli = 10_000) {
    const { previewHash } = await preview(receipt, qtyMilli);
    return (await returns().confirm(ctx(), { receiptId: receipt.id, lines: linesOf(receipt, qtyMilli), previewHash, idempotencyKey: key('dev') })).purchaseReturn;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'revb-m2', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [PurchaseScope, PurchaseScope];
    establishment = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICA', '11222333000181', 'America/Sao_Paulo', 'teste:revb') RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows[0]!.id;
    await sql(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], 'Fornecedor SINTETICO', 'cnpj', $4, 'r', 'r', 'r')`, [ids.supplier, A.tenantId, A.companyId, EMITTER_CNPJ]);
    for (const [id, sku] of [[ids.one, 'REVB-SINT-1'], [ids.two, 'REVB-SINT-2']]) {
      await sql(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id, tracks_lots, tracks_expiry)
        VALUES ($1, $2, $3, 'produto', $4, $4, 10.00, 'dono', false, false)`, [id, A.tenantId, A.companyId, sku]);
    }
    await database.withTenantScope(A, (tx: DatabaseTransaction) => provisionFinanceDefaults(tx, A));
    await sql(`INSERT INTO public.fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_date, created_by) VALUES ($1, $2, $3, 'Banco SINTETICO', 'corrente', '2027-01-01', 'teste:revb')`,
      [ids.account, A.tenantId, A.companyId]);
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
      await cleanupTenant(admin, tenantId, [A.companyId, B.companyId], ['fin_renegotiation_items', 'fiscal_received_documents']);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('conta da nota lançada antes pela tela fiscal por 126,50: a parte cobrada é gravada e devolver tudo zera a conta', async () => {
    const noteId = await note(CHARGED);
    const payable = await fiscalPayable(noteId);
    const receipt = await confirmedAndLinked(noteId);
    expect([receipt.payableDocumentId, receipt.totalCostCents, await openOf(payable)]).toEqual([payable, 10_000, CHARGED]);
    const shares = await sharesOf(receipt.id);
    expect(shares.reduce((sum, row) => sum + row.share, 0)).toBe(CHARGED);
    const shown = await preview(receipt);
    expect(shown.finance).toMatchObject({ estimatedAbatementCents: CHARGED, estimatedSupplierCreditCents: 0 });
    expect(shown.finance.notices).toBeUndefined();
    const done = await giveBack(receipt);
    expect(done).toMatchObject({ valueCents: 10_000, payableValueCents: CHARGED, abatedCents: CHARGED, supplierCreditCents: 0 });
    expect(await openOf(payable)).toBe(0);
  });

  it('três devoluções parciais somam o cobrado ao centavo', async () => {
    const noteId = await note(12_651);
    const payable = await fiscalPayable(noteId);
    const receipt = await confirmedAndLinked(noteId);
    const abated: number[] = [];
    for (const qty of [3_000, 3_000, 4_000]) abated.push((await giveBack(receipt, qty)).abatedCents);
    expect(abated.reduce((sum, value) => sum + value, 0)).toBe(12_651);
    expect(await openOf(payable)).toBe(0);
  });

  it('conta já paga em parte: abate o aberto e o resto do cobrado vira crédito do fornecedor', async () => {
    const noteId = await note(CHARGED);
    const payable = await fiscalPayable(noteId);
    const receipt = await confirmedAndLinked(noteId);
    const [installment] = await sql<{ id: string }>('SELECT id::text AS id FROM public.fin_installments WHERE document_id = $1', [payable]);
    await finance((service, tx) => service.settle(tx, actor, A, { installmentId: installment!.id, paidOn: '2027-02-10', bankAccountId: ids.account, method: 'pix', principalCents: 4_000, fineCents: 0,
      interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: key('baixa') }));
    expect(await giveBack(receipt)).toMatchObject({ abatedCents: 8_650, supplierCreditCents: 4_000, financeOutcome: 'misto' });
    expect(await openOf(payable)).toBe(0);
  });

  it('duas devoluções ao mesmo tempo: a soma das baixas nunca passa do cobrado', async () => {
    const noteId = await note(CHARGED);
    const payable = await fiscalPayable(noteId);
    const receipt = await confirmedAndLinked(noteId);
    const { previewHash } = await preview(receipt, 5_000);
    const send = () => returns().confirm(ctx(), { receiptId: receipt.id, lines: linesOf(receipt, 5_000), previewHash, idempotencyKey: key('dev') });
    const outcome = await Promise.allSettled([send(), send()]);
    const refused = outcome.filter((item): item is PromiseRejectedResult => item.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect(['PURCHASE_RETURN_PREVIEW_STALE', 'PURCHASE_RETURN_CONCURRENT_UPDATE']).toContain((refused[0]!.reason as { code: string }).code);
    expect(await openOf(payable)).toBe(CHARGED / 2);
    await giveBack(receipt, 5_000);
    expect(await openOf(payable)).toBe(0);
    const [sum] = await sql<{ total: number }>('SELECT sum(payable_value_cents)::int AS total FROM public.purchase_returns WHERE receipt_id = $1', [receipt.id]);
    expect(sum!.total).toBe(CHARGED);
  });

  it('a conta tem valor diferente do que a nota cobra: nada é gravado por chute, e a prévia diz quanto sobra e o que fazer', async () => {
    const noteId = await note(CHARGED);
    const payable = await otherPayable(noteId, 12_000);
    const receipt = await confirmedAndLinked(noteId);
    expect(await sharesOf(receipt.id)).toEqual([]);
    // Na parcial, o que sobraria se tudo fosse devolvido; na que completa, o que sobra mesmo.
    expect((await preview(receipt, 4_000)).finance.notices).toEqual([{ kind: 'sobra_em_aberto', cents: 2_000, message: expect.stringMatching(/R\$\s*20,00.*Marcar como pago.*Desconto/su) as string }]);
    await giveBack(receipt, 4_000);
    expect((await preview(receipt, 6_000)).finance.notices).toMatchObject([{ kind: 'sobra_em_aberto', cents: 2_000 }]);
    expect(await giveBack(receipt, 6_000)).toMatchObject({ abatedCents: 6_000, supplierCreditCents: 0 });
    expect(await openOf(payable)).toBe(2_000);
    // O que o aviso manda fazer funciona: baixa do resto com desconto no valor inteiro (nenhum dinheiro sai da conta).
    const [installment] = await sql<{ id: string }>('SELECT id::text AS id FROM public.fin_installments WHERE document_id = $1', [payable]);
    const { settlement } = await finance((service, tx) => service.settle(tx, actor, A, { installmentId: installment!.id, paidOn: '2027-02-10', bankAccountId: ids.account, method: 'pix',
      principalCents: 2_000, fineCents: 0, interestCents: 0, discountCents: 2_000, source: 'manual', idempotencyKey: key('resto') }));
    expect([settlement.totalCents, await openOf(payable)]).toEqual([0, 0]);
  });

  it('mesma diferença com a conta já paga em parte: avisa que o crédito sai menor que o pago a mais', async () => {
    const noteId = await note(CHARGED);
    const payable = await otherPayable(noteId, 12_000);
    const receipt = await confirmedAndLinked(noteId);
    const [installment] = await sql<{ id: string }>('SELECT id::text AS id FROM public.fin_installments WHERE document_id = $1', [payable]);
    await finance((service, tx) => service.settle(tx, actor, A, { installmentId: installment!.id, paidOn: '2027-02-10', bankAccountId: ids.account, method: 'pix', principalCents: 5_000, fineCents: 0,
      interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: key('baixa') }));
    const shown = await preview(receipt);
    expect(shown.finance).toMatchObject({ estimatedAbatementCents: 7_000, estimatedSupplierCreditCents: 3_000 });
    expect(shown.finance.notices).toEqual([{ kind: 'credito_menor', cents: 2_000, message: expect.stringContaining('fornecedor') as string }]);
  });

  it('recebimento já confirmado e ligado depois: a conta não muda sozinha, e a prévia avisa que a nota cobra mais', async () => {
    const open = await inReview();
    const { receipt } = await receipts().confirm(ctx(), open.id, { previewHash: open.preview.previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: open.preview.pendingDivergenceIds });
    expect((await preview(receipt)).finance.notices).toBeUndefined();
    const linked = (await links().link(ctx(), receipt.id, { receivedDocumentId: await note(CHARGED), idempotencyKey: key('liga') })).receipt;
    expect((await preview(linked)).finance.notices).toEqual([{ kind: 'nota_cobra_mais', cents: 2_650, message: expect.stringMatching(/126,50.*100,00.*26,50/su) as string }]);
  });

  it('conta acertada à mão por renegociação (126,50): a prévia avisa que ela continua inteira em aberto', async () => {
    const open = await inReview();
    const { receipt } = await receipts().confirm(ctx(), open.id, { previewHash: open.preview.previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: open.preview.pendingDivergenceIds });
    const linked = (await links().link(ctx(), receipt.id, { receivedDocumentId: await note(CHARGED), idempotencyKey: key('liga') })).receipt;
    const [installment] = await sql<{ id: string }>('SELECT id::text AS id FROM public.fin_installments WHERE document_id = $1', [linked.payableDocumentId]);
    const fresh = await finance((service, tx) => service.renegotiate(tx, actor, A, { installmentIds: [installment!.id], adjustmentCents: 2_650, reason: 'Acerto do valor cobrado SINTETICO',
      installments: [{ dueDate: '2027-03-10', amountCents: CHARGED }], idempotencyKey: key('reneg') }));
    const shown = await preview(linked);
    expect(shown.finance).toMatchObject({ estimatedAbatementCents: 0, estimatedSupplierCreditCents: 10_000 });
    expect(shown.finance.notices).toEqual([{ kind: 'conta_renegociada', cents: CHARGED, message: expect.stringMatching(/renegociada.*126,50/su) as string }]);
    await giveBack(linked);
    expect(await openOf(fresh.document.id)).toBe(CHARGED);
  });

  it('XML ainda não lido: o confirmar e ligar continua valendo, sem parte cobrada', async () => {
    const noteId = await note(null);
    const payable = await otherPayable(noteId, CHARGED);
    const receipt = await confirmedAndLinked(noteId);
    expect([receipt.payableDocumentId, await sharesOf(receipt.id)]).toEqual([payable, []]);
    expect((await preview(receipt)).finance.notices).toMatchObject([{ kind: 'sobra_em_aberto', cents: 2_650 }]);
  });
});
