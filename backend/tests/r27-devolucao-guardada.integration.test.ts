import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { FiscalCancellationService } from '../api/src/fiscal/events/index.js';
import { FiscalReturnService, postgresFiscalReturnBackend, returnFinanceEffects, withFiscalReturns } from '../api/src/fiscal/events/returns/index.js';
import { liveReturnQuery } from '../api/src/fiscal/events/returns/live-return.query.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { postgresFiscalFinanceContract, withSettlementEffects } from '../api/src/fiscal/settlement/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { PendingSaleReturnsService, postgresPendingSaleReturnsBackend } from '../api/src/inventory/pending-sale-returns.service.js';
import { createSalesInventoryWithReservations } from '../api/src/inventory/sales-inventory.wiring.js';
import { postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { apagarClientes, gravarClientes, gravarVendas } from './helpers/f6-vendas-em-massa.js';
import { cancelRegistered } from './helpers/fiscal-cancellation-fakes.js';
import { operationFor, profileFor } from './helpers/fiscal-cenarios.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { NFE_MODEL_CAPABILITIES } from './helpers/fiscal-return-harness.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { FastifyRequest } from 'fastify';
import type { FiscalAccountingPort } from '../api/src/accounting-events/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { EmittedReturnOriginals, HeldReturnView } from '../api/src/fiscal/events/returns/index.js';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { FiscalEnvironment } from '../api/src/fiscal/providers/index.js';
import type { FiscalPreview } from '../api/src/fiscal/tax-engine/preview.service.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * R27, no Postgres real: devolução de venda de 2026 pedida em 2027 com a nota ainda travada. Dinheiro, fila do estoque, tarefa, duas pessoas ao mesmo
 * tempo, repetição, desfazer, a nota que sai depois e a volta da migração 20261228000390. Emissor e imposto são dublês. Dados SINTETICO, apagados no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const DOWN = readFileSync(new URL('../api/src/database/migration/scripts/down/20261228000390_fiscal_devolucao_guardada.sql', import.meta.url), 'utf8');
const noopRecorder: FiscalAccountingPort = {
  onDocumentAuthorized: async () => ({ recorded: true, eventId: null }),
  onDocumentCancelled: async () => ({ recorded: true, eventId: null }),
  onReceivedRegistered: async () => ({ recorded: false, eventId: null }),
};
type Refusal = Error & { code: string; details: { held?: HeldReturnView } };

describeWithDatabase('devolução guardada, com banco', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const stock = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-31' });
  let database: DatabaseService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let unit = '';
  let product = '';
  let location = '';
  let party = '';
  let establishmentId = '';
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let returns: FiscalReturnService;
  let issuance: FiscalIssuanceService;
  let cancellation: FiscalCancellationService;
  let list: PendingSaleReturnsService<DatabaseTransaction>;
  let environment: FiscalEnvironment;
  let day = '2026-12-10';
  let sales = 0;
  let notes = 0;
  const composer = fakeComposer();
  const person = (actorId: string, scope = A): FiscalActorContext => ({ ...scope, actorId, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'guardada', 2);
    ({ tenantId } = created);
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    unit = await createBusinessUnit(admin, A, 'U1');
    establishmentId = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste') RETURNING id::text AS id`, [tenantId, A.companyId])).rows[0]!.id;
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    party = randomUUID();
    await gravarClientes(admin, A, [party]);
    product = await createCatalogProduct(admin, A, { name: 'Mesa' });
    location = (await database.withTenantScope(A, (tx) => stock.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;
    await move({ kind: 'purchase_receipt', qtyMilli: 1_000_000, valueCents: 1_000_000 });

    const audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const record = (event: Parameters<AuditTrailService['recordInTransaction']>[1], tx: DatabaseTransaction, actor: FinanceActor) =>
      audit.recordInTransaction({ id: 'req-guardada', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest, { ...event, actorId: actor.actorId }, tx);
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: record }));
    const contract = postgresFiscalFinanceContract({ audit: record, calculations: { get: async () => null } });
    const clock = { now: () => new Date(`${day}T15:00:00.000Z`) };
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type, ++notes, { authorizedAt: `${day}T15:00:01.000Z` });
    provider.cancelScript = (_reference, type) => cancelRegistered(type, 1, { registeredAt: `${day}T16:00:00.000Z` });
    const capabilities = provider.capabilities();
    provider.capabilities = () => ({ ...capabilities, byModel: { ...capabilities.byModel, nfe: NFE_MODEL_CAPABILITIES } });
    const providers = fakeResolver(provider);
    const forIssue = providers.forIssue.bind(providers);
    environment = 'simulacao';
    providers.forIssue = async (...args: Parameters<typeof forIssue>) => ({ ...await forIssue(...args), environment });
    const emitter = { profile: profileFor(establishmentId) };
    const documents = postgresFiscalIssuanceBackend(database);
    const backend = postgresFiscalReturnBackend(database);
    // A nota vale o que o pedido diz: R$ 100,00 por mesa; a original, a venda inteira.
    const withAmount: typeof composer = { ...composer, compose: async (tx, input) => {
      const composed = await composer.compose(tx, input);
      const cents = input.origin.kind === 'devolucao' ? Number((await requestOf(input.origin.id)).quantity) * 10_000 : 100_000;
      return { ...composed, totals: { documentCents: cents, withheldCents: 0, expectedNetCents: cents, payableCents: cents },
        calculation: { ...composed.calculation, totalCents: 0, input: { ...(composed.calculation.input as object), emitter }, result: { items: [], totals: {} } } } as typeof composed;
    } };
    const requestOf = async (id: string) => (await admin.query<{ quantity: string }>("SELECT lines -> 0 ->> 'quantity' AS quantity FROM public.fiscal_return_requests WHERE id = $1", [id])).rows[0]!;
    const routing = withFiscalReturns({ origins: fakeOrigins(), composer: withAmount }, backend, { establishment: async () => null });
    issuance = new FiscalIssuanceService({ backend: documents, origins: routing.origins, composer: routing.composer, calculations: new PostgresTaxCalculationRepository(), providers, quota: fakeQuota(), clock,
      returnEffects: returnFinanceEffects(contract.returns as never, backend.requests as never) });
    cancellation = new FiscalCancellationService({ backend: documents, providers, clock: { now: () => new Date(`${day}T15:30:00.000Z`) }, accounting: withSettlementEffects(noopRecorder, contract.settlement) });
    const originals: EmittedReturnOriginals = {
      async load(tx, asked, documentId) {
        const row = await documents.repository.findById(tx as never, asked, documentId);
        if (!row) throw Object.assign(new Error('nota de outra empresa'), { code: 'FISCAL_RETURN_ORIGINAL_NOT_FOUND' });
        const line = (await admin.query<{ id: string }>(`SELECT i.id::text AS id FROM public.fiscal_document_origins AS o JOIN public.sales_document_items AS i ON i.document_id = o.sales_document_id WHERE o.fiscal_document_id = $1`, [documentId])).rows[0]!.id;
        return { row, original: { source: 'emitida', documentId: row.id, receivedId: null, model: 'nfe', accessKey: row.accessKey!, establishmentId, factDate: '2026-12-10', ownerUserId: 'dono-1', recipientPartyId: null,
          recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false }, counterpart: null, header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
          items: [{ itemId: line, description: 'Mesa SINTETICO', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: '000001', indOp: null, quantity: '10', unitCents: 10_000, discountCents: 0, grossCents: 100_000 }] } };
      },
    };
    const drafts = { establishment: async () => ({ id: establishmentId, timeZone: 'America/Sao_Paulo', uf: 'SP', cityIbge: '3550308' }),
      operationRules: async () => [operationFor({ id: '55555555-5555-4555-8555-555555555555', name: 'Devolução SINTETICO', purpose: 'devolucao', cfopInternal: '1202', cfopInterstate: '2202', cfopExport: null })],
    } as unknown as ConstructorParameters<typeof FiscalReturnService>[0]['drafts'];
    const preview = { preview: async (_scope: unknown, request: { draft: { items: Array<{ quantity: string }> } }) => {
      const cents = Number(request.draft.items[0]!.quantity) * 10_000;
      return { previewHash: composer.previewHash(), input: { emitter }, warnings: [], items: [], result: { items: [], totals: { documentCents: cents, payableCents: cents } } } as unknown as FiscalPreview;
    } } as unknown as ConstructorParameters<typeof FiscalReturnService>[0]['preview'];
    returns = new FiscalReturnService({ backend, documents, originals, drafts, issuance, providers, clock, preview, effects: contract.held as never });
    list = new PendingSaleReturnsService(postgresPendingSaleReturnsBackend(database, postgresSalesStore(database)), createSalesInventoryWithReservations({ audit: async () => undefined }));
    await adminCompanyScope(admin, A);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [unit]);
  }, 300_000);

  afterAll(async () => {
    if (tenantId) {
      const tables = ['fin_late_facts', 'accounting_events', 'fiscal_return_holds', 'fiscal_return_requests', 'fiscal_document_events', 'fiscal_document_origins', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
      await admin.query('BEGIN');
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
      await adminCompanyScope(admin, A);
      await deleteSalesDocumentsOfTenant(admin, tenantId);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
      await apagarClientes(admin, A);
    }
    await database?.shutdown();
    await admin.end();
  }, 300_000);

  const move = (request: Record<string, unknown>) => database.withTenantScope(A, (tx) => stock.post(tx, A, 'teste', [{ productId: product, locationId: location, lotId: null, origin: { kind: 'venda', id: randomUUID() },
    effectKey: `guardada:${randomUUID()}`, reason: 'SINTETICO', ...request } as never]));

  /** Venda de 10 mesas (R$ 1.000,00) de 2026, com título aberto, saída do estoque e nota autorizada; depois, 15/01/2027 em produção. */
  async function soldIn2026() {
    const [id, line] = [randomUUID(), randomUUID()];
    await gravarVendas(admin, A, { vendas: [{ id, number: sales += 1, status: 'confirmada', party_id: party, salesperson_id: null, issue_date: '2026-12-10', origin: 'manual', owner_id: 'dono-1',
      lines: [{ id: line, item_id: product, description: 'Mesa SINTETICO', quantity: 10, line_cents: 100_000, allocated_cents: 0 }] } as never] }, [unit]);
    await move({ kind: 'sale_output', qtyMilli: 10_000, origin: { kind: 'venda', id, lineId: line } });
    await database.withTenantScope(A, (tx) => ledger.createDocument(tx, { actorId: 'sistema:venda', access: 'system', via: 'venda' }, A, { direction: 'receber', description: 'Venda SINTETICO', competenceDate: '2026-12-10', origin: 'venda', originRef: id,
      ownerId: 'dono-1', allocations: [{ categoryId: defaultCategoryId(A, 'servicos'), amountCents: 100_000 }], installments: [{ dueDate: '2027-01-30', amountCents: 100_000 }], idempotencyKey: `venda-${id}` }));
    [environment, day] = ['simulacao', '2026-12-10'];
    const { document } = await issuance.issue(person('dono-1'), { origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId, previewHash: composer.previewHash(), idempotencyKey: `original-${randomUUID()}` });
    await admin.query(`INSERT INTO public.fiscal_document_origins (tenant_id, company_id, fiscal_document_id, origin_kind, origin_id, sales_document_id, pos_sale_id, total_cents, created_by)
      VALUES ($1, $2, $3, 'venda', $4::text, $4::text::uuid, NULL, 100000, 'teste')`, [tenantId, A.companyId, document.id, id]);
    [environment, day] = ['producao', '2027-01-15'];
    const ref = { source: 'emitida' as const, documentId: document.id };
    const ask = (quantity: number, actorId = 'dono-1', more: { settledByHandCents?: number; idempotencyKey?: string } = {}) =>
      returns.issue(person(actorId), ref, { lines: [{ itemId: line, quantity: String(quantity) }], previewHash: composer.previewHash(), idempotencyKey: `devolucao-${randomUUID()}`, ...more });
    const one = async <T,>(text: string, values: unknown[]) => (await admin.query(text, values)).rows[0] as T;
    const open = async () => Number((await one<{ cents: string }>(`SELECT (i.amount_cents - i.paid_cents)::text AS cents FROM public.fin_installments AS i JOIN public.fin_documents AS d ON d.id = i.document_id
      WHERE d.tenant_id = $1 AND d.origin = 'venda' AND d.origin_ref = $2`, [tenantId, id])).cents);
    const counts = async () => one<{ requests: number; holds: number; undone: number; notes: number }>(`SELECT count(DISTINCT r.id)::int AS requests, count(DISTINCT g.request_id) FILTER (WHERE g.event = 'guardada')::int AS holds,
        count(DISTINCT g.request_id) FILTER (WHERE g.event = 'desfeita')::int AS undone, count(DISTINCT f.id)::int AS notes
      FROM public.fiscal_return_requests AS r LEFT JOIN public.fiscal_return_holds AS g ON g.request_id = r.id LEFT JOIN public.fiscal_documents AS f ON f.origin_kind = 'devolucao' AND f.origin_id = r.id::text
      WHERE r.original_document_id = $1`, [document.id]);
    const live = () => database.withTenantScope(A, async (tx) => (await tx.execute(liveReturnQuery(A, sql`d.id = ${document.id}::uuid`))).rows[0]);
    const openTasks = async () => (await one<{ total: number }>(`SELECT count(*)::int AS total FROM public.workspace_records WHERE tenant_id::text = $1 AND resource = 'tasks' AND data ->> 'documentId' = $2 AND data ->> 'status' = 'open'`, [tenantId, document.id])).total;
    return { id, document, ask, open, counts, live, openTasks };
  }

  const refusal = (promise: Promise<unknown>): Promise<Refusal> => promise.then(() => { throw new Error('era para recusar'); }, (error: Refusal) => error);
  const issueHeld = async (requestId: string, key: string = randomUUID()) => {
    const seen = await returns.previewHeld(person('dono-1'), requestId);
    return returns.issueHeld(person('dono-1'), requestId, { previewHash: seen.previewHash, idempotencyKey: `guardada-${key}` });
  };
  const balance = async () => Number((await admin.query<{ milli: string }>('SELECT COALESCE(SUM(quantity) * 1000, 0)::bigint::text AS milli FROM public.inventory_stock_movements WHERE tenant_id = $1 AND product_id = $2', [tenantId, product])).rows[0]!.milli);

  it('dois pedidos iguais ao mesmo tempo guardam uma devolução só; a nota que sai depois não abate de novo', async () => {
    const sale = await soldIn2026();
    const answers = await Promise.all([refusal(sale.ask(3, 'ana')), refusal(sale.ask(3, 'bia')), refusal(sale.ask(3, 'ana'))]);
    expect(answers.map((answer) => answer.code)).toEqual(Array(3).fill('FISCAL_RELEASE_BLOCKED'));
    const [requestId, ...others] = [...new Set(answers.map((answer) => answer.details.held!.requestId))];
    expect(others).toEqual([]);
    expect([await sale.open(), await sale.counts(), await sale.openTasks()]).toEqual([70_000, { requests: 1, holds: 1, undone: 0, notes: 0 }, 1]);
    expect(await sale.live()).toMatchObject({ status: 'guardada' });

    environment = 'simulacao';
    const issued = await Promise.all([issueHeld(requestId!, 'mesma-chave-SINTETICO'), issueHeld(requestId!, 'mesma-chave-SINTETICO')].map((promise) => promise.then((answer) => answer.document.id, (error: Refusal) => error.code)));
    expect(issued.some((answer) => /^[0-9a-f-]{36}$/u.test(answer))).toBe(true);
    expect([await sale.open(), await sale.counts(), await sale.openTasks()]).toEqual([70_000, { requests: 1, holds: 1, undone: 0, notes: 1 }, 0]);
  }, 120_000);

  it('R$ 1.000,00 com R$ 300,00 já abatidos à mão continuam em R$ 700,00 ao guardar e quando a nota sai', async () => {
    const sale = await soldIn2026();
    const { rows } = await admin.query<{ id: string }>("SELECT i.id::text AS id FROM public.fin_installments AS i JOIN public.fin_documents AS d ON d.id = i.document_id WHERE d.tenant_id = $1 AND d.origin_ref = $2", [tenantId, sale.id]);
    await admin.query('ALTER TABLE public.fin_bank_accounts DISABLE TRIGGER USER');
    await admin.query("UPDATE public.fin_bank_accounts SET opening_date = '2026-01-01' WHERE tenant_id = $1", [tenantId]);
    await admin.query('ALTER TABLE public.fin_bank_accounts ENABLE TRIGGER USER');
    await database.withTenantScope(A, (tx) => ledger.settle(tx, { actorId: 'dono-1', access: 'system', via: 'api' } as never, A, { installmentId: rows[0]!.id, paidOn: '2026-12-20', bankAccountId: defaultBankAccountId(A), method: 'pix',
      principalCents: 30_000, fineCents: 0, interestCents: 0, discountCents: 30_000, source: 'manual', idempotencyKey: `a-mao-${randomUUID()}` }));
    expect(await refusal(sale.ask(3))).toMatchObject({ code: 'FISCAL_RETURN_HAND_SETTLEMENT_UNCONFIRMED', details: { handDiscountCents: 30_000 } });
    const held = (await refusal(sale.ask(3, 'dono-1', { settledByHandCents: 30_000 }))).details.held!;
    expect(await sale.open()).toBe(70_000);
    environment = 'simulacao';
    await issueHeld(held.requestId);
    expect(await sale.open()).toBe(70_000);
  }, 120_000);

  it('dois pedidos diferentes ao mesmo tempo que passam do vendido: só um entra', async () => {
    const sale = await soldIn2026();
    const answers = await Promise.all([refusal(sale.ask(7, 'ana')), refusal(sale.ask(6, 'bia'))]);
    expect(answers.map((answer) => answer.code).sort()).toEqual(['FISCAL_RELEASE_BLOCKED', 'FISCAL_RETURN_EXCEEDS_ORIGINAL']);
    expect(await sale.counts()).toMatchObject({ requests: 1, holds: 1 });
    expect([30_000, 40_000]).toContain(await sale.open());
  }, 120_000);

  it('a mercadoria entra na fila do estoque ao guardar; desfazer, mesmo por duas pessoas, estorna uma vez dinheiro e mercadoria', async () => {
    const sale = await soldIn2026();
    const before = await balance();
    const held = (await refusal(sale.ask(3))).details.held!;
    const item = (await list.preview(A, null)).items.find((row) => row.saleId === sale.id)!;
    expect(item).toMatchObject({ returnId: held.requestId });
    await list.complete({ scope: A, actorId: 'dono-1', audit: async () => undefined } as never, item, item.previewHash, item.lines.map((line) => ({ productId: line.productId, putBack: true })));
    expect(await balance()).toBe(before + 3_000);
    const undone = await Promise.all([returns.undoHeld(person('ana'), held.requestId, 'O cliente desistiu'), returns.undoHeld(person('bia'), held.requestId, 'Foi engano nosso')]);
    expect(undone[0]!.undone).toEqual(undone[1]!.undone);
    expect([await sale.open(), await balance(), await sale.counts(), await sale.openTasks()]).toEqual([100_000, before, { requests: 1, holds: 1, undone: 1, notes: 0 }, 0]);
    expect(await sale.live()).toBeUndefined();
    // Depois de desfeita, o mesmo pedido pode ser feito de novo.
    expect((await refusal(sale.ask(3))).details.held!.requestId).not.toBe(held.requestId);
    expect(await sale.open()).toBe(70_000);
  }, 120_000);

  it('emitir e desfazer ao mesmo tempo: uma coisa ou a outra, nunca as duas', async () => {
    const sale = await soldIn2026();
    const held = (await refusal(sale.ask(3))).details.held!;
    environment = 'simulacao';
    await Promise.allSettled([issueHeld(held.requestId), returns.undoHeld(person('ana'), held.requestId, 'O cliente desistiu')]);
    const counts = await sale.counts();
    expect(counts.notes + counts.undone).toBe(1);
    expect(await sale.open()).toBe(counts.notes === 1 ? 70_000 : 100_000);
  }, 120_000);

  it('cancelar a nota que saiu de uma guardada devolve o dinheiro uma vez', async () => {
    const sale = await soldIn2026();
    const held = (await refusal(sale.ask(3))).details.held!;
    environment = 'simulacao';
    const { document } = await issueHeld(held.requestId);
    const { previewHash } = await cancellation.preview(person('dono-1'), document.id);
    await cancellation.cancel(person('dono-1'), document.id, { justification: 'Devolução SINTETICO emitida por engano', previewHash, idempotencyKey: `cancelamento-${randomUUID()}` });
    expect(await sale.open()).toBe(100_000);
    expect(await sale.live()).toBeUndefined();
  }, 120_000);

  it('o banco: outra empresa não vê nem grava, o programa não altera nem apaga, e a mesma guardada não entra duas vezes', async () => {
    const sale = await soldIn2026();
    const held = (await refusal(sale.ask(2))).details.held!;
    const seenBy = (scope: EstoqueScope) => database.withTenantScope(scope, async (tx) => (await tx.execute(sql`SELECT 1 FROM public.fiscal_return_holds WHERE request_id = ${held.requestId}::uuid`)).rows.length);
    expect([await seenBy(A), await seenBy(B)]).toEqual([1, 0]);
    expect(await refusal(returns.undoHeld(person('ana', B), held.requestId, 'De outra empresa'))).toMatchObject({ code: 'FISCAL_RETURN_HOLD_NOT_FOUND' });
    const denied = (query: ReturnType<typeof sql>, scope = A) => database.withTenantScope(scope, (tx) => tx.execute(query)).then(() => 'passou', (error: { code?: string; cause?: { code?: string } }) => error.cause?.code ?? error.code);
    expect(await denied(sql`UPDATE public.fiscal_return_holds SET amount_cents = 1`)).toBe('42501');
    expect(await denied(sql`DELETE FROM public.fiscal_return_holds`)).toBe('42501');
    const copy = (requestId: string, scope: EstoqueScope) => sql`INSERT INTO public.fiscal_return_holds (request_id, event, tenant_id, company_id, same_key, sequence, amount_cents, environment, task_id, created_by)
      SELECT ${requestId}::uuid, 'guardada', ${scope.tenantId}::uuid, ${scope.companyId}::uuid, g.same_key, g.sequence, g.amount_cents, g.environment, g.task_id, 'teste' FROM public.fiscal_return_holds AS g WHERE g.request_id = ${held.requestId}::uuid`;
    expect(await denied(copy(held.requestId, A))).toBe('23505');
    expect(await denied(copy(held.requestId, B))).toBe('42501');
  }, 120_000);

  it('a volta da migração recusa com devolução guardada e funciona sem nenhuma', async () => {
    await admin.query('BEGIN');
    await expect(admin.query(DOWN)).rejects.toThrow(/DZ23_DEVOLUCAO_GUARDADA_DOWN_HAS_ROWS/u);
    await admin.query('ROLLBACK');
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.fiscal_return_holds DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.fiscal_return_holds');
      await admin.query('ALTER TABLE public.fiscal_return_requests DISABLE TRIGGER USER');
      await admin.query('UPDATE public.fiscal_return_requests SET settled_by_hand_cents = 0');
      await admin.query('ALTER TABLE public.fiscal_return_requests ENABLE TRIGGER USER');
      await admin.query(DOWN);
      expect((await admin.query("SELECT to_regclass('public.fiscal_return_holds') AS t, (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'fiscal_return_requests' AND column_name = 'settled_by_hand_cents') AS c")).rows).toEqual([{ t: null, c: 0 }]);
    } finally {
      await admin.query('ROLLBACK');
    }
  }, 60_000);
});
