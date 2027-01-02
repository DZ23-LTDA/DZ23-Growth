import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { FinanceReturnService } from '../api/src/finance/returns/return.service.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { FinancePurchaseReturnAdapter } from '../api/src/purchases/returns/return.finance.js';
import { ContractsService, postgresContractLookups, postgresContractsStore, postgresIndexProjection } from '../api/src/recurring-contracts/contracts.service.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { businessToday } from '../shared/src/finance.js';
import { awayFromMidnight } from './helpers/away-from-midnight.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { cleanupTenant } from './helpers/f6-risco-limpeza.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { PurchaseActorContext } from '../api/src/purchases/purchases.types.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';

await awayFromMidnight();

/*
 * FIX-F6-RISCO (item a) no Postgres real, como dz23_app: conta feita ANTES da trava. Cada caso usa duas transações de
 * verdade e uma barreira: a primeira faz o seu trabalho e fica aberta; a segunda começa e ou espera a trava (vista em
 * pg_locks) ou termina; só então a primeira confirma. A segunda tem de decidir com o que a primeira gravou. SINTETICO.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const PERSON: FinanceActor = { actorId: 'pessoa-SINTETICO', access: 'system', via: 'api' };
const SALE_ACTOR: FinanceActor = { actorId: 'sistema:venda-SINTETICO', access: 'system', via: 'venda' };
// A conta padrão abre no dia em que a empresa nasce: as baixas deste arquivo são de hoje.
const DAY = businessToday(new Date(), 'America/Sao_Paulo');
type Scope = { tenantId: string; companyId: string };
type Outcome<T> = { ok: true; value: T } | { ok: false; code: string };

describeWithDatabase('FIX-F6-RISCO: conta feita antes da trava (PostgreSQL, duas conexões)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let scope: Scope;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let customer = '';
  let service = '';
  const audit = async () => undefined;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    [scope] = (await createTenantWithCompanies(admin, 'f6-risco', 1)).scopes as [Scope];
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit }));
    await adminCompanyScope(admin, scope);
    customer = (await admin.query<{ id: string }>(`INSERT INTO public.parties (tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, 'pj', ARRAY['customer', 'supplier'], 'Cliente SINTETICO RISCO', 'dono', 'dono', 'dono') RETURNING id::text AS id`, [scope.tenantId, scope.companyId])).rows[0]!.id;
    service = await createCatalogProduct(admin, scope, { name: 'Consultoria SINTETICO RISCO', type: 'servico', salePrice: '100.00' });
  }, 120_000);

  afterAll(async () => {
    if (scope?.tenantId) await cleanupTenant(admin, scope.tenantId, [scope.companyId], ['sales_contract_adjustments', 'sales_contract_billings', 'sales_contract_items', 'sales_contracts', 'sales_receivable_links', 'fin_ledger_entries', 'fin_settlements', 'fin_renegotiation_items', 'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations']);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  const inTx = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const outcome = <T>(promise: Promise<T>): Promise<Outcome<T>> => promise.then((value) => ({ ok: true as const, value }),
    (error: { code?: string; message?: string }) => ({ ok: false as const, code: String(error.code ?? error.message) }));

  async function rows<T>(text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, scope);
    return (await admin.query(text, params)).rows as T[];
  }

  async function waitingForLock(): Promise<boolean> {
    const [row] = await rows<{ n: number }>(`SELECT count(*)::int AS n FROM pg_catalog.pg_locks AS l JOIN pg_catalog.pg_stat_activity AS a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = pg_catalog.current_database()`);
    return row!.n > 0;
  }

  /** `first` trabalha e fica aberta; `second` começa e espera a trava ou termina; `first` confirma. */
  async function race<A, B>(first: (tx: DatabaseTransaction) => Promise<A>, second: () => Promise<B>): Promise<[Outcome<A>, Outcome<B>]> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let worked!: () => void;
    const ready = new Promise<void>((resolve) => { worked = resolve; });
    const a = outcome(inTx(async (tx) => {
      const value = await first(tx);
      worked();
      await gate;
      return value;
    }));
    await Promise.race([ready, a]);
    let finished = false;
    const b = outcome(second()).then((value) => { finished = true; return value; });
    const limit = Date.now() + 10_000;
    while (!finished && Date.now() < limit && !(await waitingForLock())) await new Promise((resolve) => { setTimeout(resolve, 20); });
    release();
    return Promise.all([a, b]);
  }

  /** As duas pontas entraram; a recusa aparece pelo código. */
  const accepted = (...results: Array<Outcome<unknown>>) => expect(results.flatMap((result) => (result.ok ? [] : [result.code]))).toEqual([]);

  const category = (key: string) => defaultCategoryId(scope, key);

  async function title(input: { installments: number[]; allocations?: Array<{ key: string; amountCents: number }>; direction?: 'receber' | 'pagar'; origin?: 'manual' | 'venda'; originRef?: string }) {
    const total = input.installments.reduce((sum, value) => sum + value, 0);
    const direction = input.direction ?? 'receber';
    return inTx(async (tx) => {
      const [expense] = direction === 'pagar' ? await rows<{ id: string }>(
        "SELECT id::text AS id FROM public.fin_categories WHERE tenant_id = $1 AND company_id = $2 AND kind = 'despesa' AND active ORDER BY position, id LIMIT 1", [scope.tenantId, scope.companyId]) : [];
      return ledger.createDocument(tx, input.origin === 'venda' ? SALE_ACTOR : PERSON, scope, {
        direction, description: 'Título SINTETICO RISCO', competenceDate: DAY, origin: input.origin ?? 'manual', ...(input.originRef ? { originRef: input.originRef } : {}),
        ownerId: 'dono-1', allocations: expense ? [{ categoryId: expense.id, amountCents: total }]
          : (input.allocations ?? [{ key: 'servicos', amountCents: total }]).map((row) => ({ categoryId: category(row.key), amountCents: row.amountCents })),
        installments: input.installments.map((amountCents, index) => ({ dueDate: `2027-0${index + 1}-10`, amountCents })), idempotencyKey: `risco-${randomUUID()}`,
      });
    });
  }

  const settle = (tx: DatabaseTransaction, installmentId: string, principalCents: number) => ledger.settle(tx, PERSON, scope, {
    installmentId, paidOn: DAY, bankAccountId: defaultBankAccountId(scope), method: 'pix', principalCents, fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual',
    idempotencyKey: `risco-baixa-${randomUUID()}`,
  });

  /** A devolução de venda da F3, com os títulos da nota resolvidos pelo teste (quem é da nota é assunto da F4). */
  const saleReturn = (documentIds: string[], amountCents: number) => {
    const fiscalDocumentId = randomUUID();
    const deps = postgresFinanceLedgerDeps({ audit });
    const returns = new FinanceReturnService<DatabaseTransaction>({ ledger, repository: deps.ledger, setup: deps.setup, titles: { titlesOf: async () => documentIds } });
    return { fiscalDocumentId, record: (tx: DatabaseTransaction) => returns.recordReturn(tx, scope, { fiscalDocumentId, originalDocumentId: randomUUID(), amountCents, factDate: DAY }) };
  };

  const paidOf = async (documentId: string) => (await rows<{ paid: number }>('SELECT sum(paid_cents)::int AS paid FROM public.fin_installments WHERE document_id = $1::uuid', [documentId]))[0]!.paid;
  const creditOf = async (originRef: string) => (await rows<{ total: number }>('SELECT coalesce(sum(total_cents), 0)::int AS total FROM public.fin_documents WHERE company_id = $1 AND origin_ref = $2',
    [scope.companyId, originRef]))[0]!.total;
  const byCategory = async (documentId: string, basis: 'caixa' | 'competencia') => Object.fromEntries((await rows<{ id: string; total: number }>(
    'SELECT category_id::text AS id, sum(amount_cents)::int AS total FROM public.fin_ledger_entries WHERE document_id = $1::uuid AND basis = $2 GROUP BY category_id', [documentId, basis]))
    .map((row) => [row.id, row.total]));

  it('D1: duas devoluções da mesma venda — a segunda reparte sobre o que sobrou e o resto vira crédito do cliente', async () => {
    const sale = await title({ installments: [4_000, 6_000], origin: 'venda', originRef: randomUUID() });
    const one = saleReturn([sale.document.id], 7_000);
    const two = saleReturn([sale.document.id], 5_000);
    const [first, second] = await race(one.record, () => inTx(two.record));
    expect(first).toEqual({ ok: true, value: { outcome: 'abatimento', replayed: false } });
    expect(second).toEqual({ ok: true, value: { outcome: 'misto', replayed: false } });
    expect(await paidOf(sale.document.id)).toBe(10_000);
    expect(await creditOf(two.fiscalDocumentId)).toBe(2_000);
  });

  it('D1: recebimento × devolução da venda — o que já foi recebido vira crédito, a nota autorizada não é desfeita', async () => {
    const sale = await title({ installments: [10_000], origin: 'venda', originRef: randomUUID() });
    const back = saleReturn([sale.document.id], 4_000);
    const [paid, returned] = await race((tx) => settle(tx, sale.installments[0]!.id, 9_000), () => inTx(back.record));
    accepted(paid);
    expect(returned).toEqual({ ok: true, value: { outcome: 'misto', replayed: false } });
    expect(await paidOf(sale.document.id)).toBe(10_000);
    expect(await creditOf(back.fiscalDocumentId)).toBe(3_000);
  });

  it('D1: a mesma nota de devolução duas vezes ao mesmo tempo — um efeito só, a segunda é repetição', async () => {
    const sale = await title({ installments: [10_000], origin: 'venda', originRef: randomUUID() });
    const back = saleReturn([sale.document.id], 4_000);
    const [, second] = await race(back.record, () => inTx(back.record));
    expect(second).toEqual({ ok: true, value: { outcome: 'abatimento', replayed: true } });
    expect(await paidOf(sale.document.id)).toBe(4_000);
  });

  it('D1 (compra): pagamento ao fornecedor × devolução de compra — o que já foi pago vira crédito do fornecedor', async () => {
    const payable = await title({ installments: [10_000], direction: 'pagar' });
    const deps = postgresFinanceLedgerDeps({ audit });
    const adapter = new FinancePurchaseReturnAdapter<DatabaseTransaction>({ ledger: deps, auditTransaction: (tx) => tx, now: () => new Date(`${DAY}T15:00:00.000Z`) });
    const ctx = { scope, actorId: 'pessoa-SINTETICO', audit } as Partial<PurchaseActorContext> as PurchaseActorContext;
    const [paid, returned] = await race((tx) => settle(tx, payable.installments[0]!.id, 9_000), () => inTx((tx) => adapter.record(tx, ctx, {
      returnId: randomUUID(), receiptId: randomUUID(), payableDocumentId: payable.document.id, supplierPartyId: customer, amountCents: 4_000,
    })));
    accepted(paid);
    expect(returned).toMatchObject({ ok: true, value: { outcome: 'misto', abatedCents: 1_000, supplierCreditCents: 3_000 } });
  });

  it('D2: baixa × mudança do rateio — a mudança espera e é recusada; o caixa e a competência ficam na mesma categoria', async () => {
    const doc = await title({ installments: [10_000] });
    const [paid, changed] = await race((tx) => settle(tx, doc.installments[0]!.id, 10_000), () => inTx((tx) => ledger.updateDocument(tx, PERSON, scope, doc.document.id, {
      allocations: [{ categoryId: category('vendas_produtos'), amountCents: 10_000 }] })));
    accepted(paid);
    expect(changed).toEqual({ ok: false, code: 'FINANCE_DOCUMENT_HAS_MOVEMENT' });
    expect(await byCategory(doc.document.id, 'caixa')).toEqual({ [category('servicos')]: 10_000 });
    expect(await byCategory(doc.document.id, 'competencia')).toEqual({ [category('servicos')]: 10_000 });
  });

  it('D2 (ordem inversa): mudança do rateio × baixa — a baixa usa o rateio novo', async () => {
    const doc = await title({ installments: [10_000] });
    const [changed, paid] = await race((tx) => ledger.updateDocument(tx, PERSON, scope, doc.document.id, {
      allocations: [{ categoryId: category('vendas_produtos'), amountCents: 10_000 }] }), () => inTx((tx) => settle(tx, doc.installments[0]!.id, 10_000)));
    accepted(changed, paid);
    expect(await byCategory(doc.document.id, 'caixa')).toEqual({ [category('vendas_produtos')]: 10_000 });
  });

  const THREE = [{ key: 'servicos', amountCents: 1 }, { key: 'vendas_produtos', amountCents: 1 }, { key: 'outras_receitas', amountCents: 1 }];

  it('D3: cancelar as duas parcelas do título ao mesmo tempo — título cancelado e competência zerada em cada categoria', async () => {
    const doc = await title({ installments: [1, 2], allocations: THREE });
    const cancel = (index: number) => (tx: DatabaseTransaction) => ledger.cancelInstallments(tx, PERSON, scope, { installmentIds: [doc.installments[index]!.id], reason: 'Desistiu SINTETICO' });
    const [first, second] = await race(cancel(0), () => inTx(cancel(1)));
    accepted(first, second);
    expect(await rows('SELECT status FROM public.fin_documents WHERE id = $1::uuid', [doc.document.id])).toEqual([{ status: 'cancelado' }]);
    expect(Object.values(await byCategory(doc.document.id, 'competencia'))).toEqual([0, 0, 0]);
  });

  it('D3: baixar as duas parcelas do título ao mesmo tempo — o caixa fecha no centavo em cada categoria', async () => {
    const doc = await title({ installments: [1, 2], allocations: THREE });
    const [first, second] = await race((tx) => settle(tx, doc.installments[0]!.id, 1), () => inTx((tx) => settle(tx, doc.installments[1]!.id, 2)));
    accepted(first, second);
    expect(await byCategory(doc.document.id, 'caixa')).toEqual({ [category('servicos')]: 1, [category('vendas_produtos')]: 1, [category('outras_receitas')]: 1 });
  });

  it('D3: renegociar as duas parcelas do título ao mesmo tempo — o título antigo fica renegociado', async () => {
    const doc = await title({ installments: [5_000, 5_000] });
    const renegotiate = (index: number) => (tx: DatabaseTransaction) => ledger.renegotiate(tx, PERSON, scope, { installmentIds: [doc.installments[index]!.id], adjustmentCents: 0,
      reason: 'Prazo SINTETICO', installments: [{ dueDate: '2027-06-10', amountCents: 5_000 }], idempotencyKey: `risco-reneg-${randomUUID()}` });
    const [first, second] = await race(renegotiate(0), () => inTx(renegotiate(1)));
    accepted(first, second);
    expect(await rows('SELECT status FROM public.fin_documents WHERE id = $1::uuid', [doc.document.id])).toEqual([{ status: 'renegociado' }]);
  });

  it('sem impasse: baixa, cancelamento, mudança de rateio, dono e devolução ao mesmo tempo nos mesmos dois títulos (15 rodadas)', async () => {
    const codes: string[] = [];
    for (let round = 0; round < 15; round += 1) {
      const docs = await Promise.all([title({ installments: [2_000, 3_000] }), title({ installments: [2_000, 3_000] })]);
      const back = saleReturn(docs.map((doc) => doc.document.id), 6_000);
      const results = await Promise.all([
        ...docs.map((doc) => outcome(inTx((tx) => settle(tx, doc.installments[0]!.id, 1_000)))),
        outcome(inTx((tx) => ledger.cancelInstallments(tx, PERSON, scope, { installmentIds: docs.map((doc) => doc.installments[1]!.id).reverse(), reason: 'Desistiu SINTETICO' }))),
        outcome(inTx((tx) => ledger.updateDocument(tx, PERSON, scope, docs[0]!.document.id, { competenceDate: '2026-11-30' }))),
        outcome(inTx((tx) => ledger.transferOwner(tx, PERSON, scope, { documentIds: docs.map((doc) => doc.document.id).reverse(), ownerId: 'dono-2' }))),
        outcome(inTx(back.record)),
      ]);
      codes.push(...results.flatMap((result) => (result.ok ? [] : [result.code])));
      accepted(results.at(-1)!); // a devolução da nota autorizada nunca é desfeita pela corrida
    }
    const expected = new Set(['FINANCE_DOCUMENT_HAS_MOVEMENT', 'FINANCE_DOCUMENT_NOT_ACTIVE', 'INSTALLMENT_HAS_SETTLEMENTS', 'INSTALLMENT_NOT_OPEN', 'SETTLEMENT_EXCEEDS_OPEN']);
    expect(codes.filter((code) => !expected.has(code))).toEqual([]);
  }, 120_000);

  /* ---------------------------------------------- vendas ------------------------------------------------ */

  const ctxSales = (): SalesContext => ({ scope, actorId: 'dono-1', canApprove: true, audit, authorize: () => undefined });

  /** `beforeWrite` roda uma vez, entre a leitura do serviço e a transação dele (é a outra pessoa agindo no meio). */
  function sales(beforeWrite?: () => Promise<void>) {
    const store = postgresSalesStore(database);
    let pending = beforeWrite;
    return new SalesService<DatabaseTransaction>({
      store: { ...store, transaction: async (target, work) => {
        const run = pending;
        pending = undefined;
        await run?.();
        return store.transaction(target, work);
      } },
      lookups: postgresSalesLookups(database), receivables: createLedgerReceivablesAdapter(database), commissions: new RecordingCommissionsPort<DatabaseTransaction>(),
      inventory: new NoopInventoryPort<DatabaseTransaction>(), today: () => DAY,
    });
  }

  const saleInput = (kind: 'orcamento' | 'pedido' | 'venda') => ({
    kind, idempotencyKey: `risco-${kind}-${randomUUID()}`, partyId: customer, items: [{ itemId: service, quantity: '1' }],
    installments: [{ number: 1, dueDate: '2027-01-10', amountCents: 10_000, method: 'pix' as const }],
  });
  const changedItems = () => ({ items: [{ itemId: service, quantity: '3' }], installments: [{ number: 1, dueDate: '2027-01-10', amountCents: 30_000, method: 'pix' as const }] });

  it('D4: orçamento alterado, convertido e com a venda cancelada no meio da conversão de outra pessoa → 409; a venda velha não nasce', async () => {
    const other = sales();
    const quote = await other.create(ctxSales(), saleInput('orcamento'));
    const late = sales(async () => {
      await other.update(ctxSales(), quote.id, { ...changedItems(), version: quote.version });
      const sale = await other.convert(ctxSales(), quote.id, { to: 'venda', idempotencyKey: `risco-${randomUUID()}` });
      await other.cancel(ctxSales(), sale.id, { reason: 'Desistiu SINTETICO' });
    });
    const result = await outcome(late.convert(ctxSales(), quote.id, { to: 'venda', idempotencyKey: `risco-${randomUUID()}` }));
    expect(result).toEqual({ ok: false, code: 'SALES_DOCUMENT_CHANGED' });
    expect(await rows("SELECT total::text AS total FROM public.sales_documents WHERE source_document_id = $1::uuid AND status = 'confirmada'", [quote.id])).toEqual([]);
  });

  it('D4: o mesmo com o pedido faturado, alterado e com a venda cancelada no meio → 409', async () => {
    const other = sales();
    const order = await other.create(ctxSales(), saleInput('pedido'));
    const late = sales(async () => {
      await other.update(ctxSales(), order.id, { ...changedItems(), version: order.version });
      const sale = await other.invoiceOrder(ctxSales(), order.id, { idempotencyKey: `risco-${randomUUID()}` });
      await other.cancel(ctxSales(), sale.id, { reason: 'Desistiu SINTETICO' });
    });
    expect(await outcome(late.invoiceOrder(ctxSales(), order.id, { idempotencyKey: `risco-${randomUUID()}` }))).toEqual({ ok: false, code: 'SALES_DOCUMENT_CHANGED' });
  });

  it('SEGURO: receber × cancelar a venda — o cancelamento espera a baixa e é recusado; na ordem inversa a baixa é recusada', async () => {
    const api = sales();
    const installmentOf = async (saleId: string) => (await rows<{ id: string }>(
      `SELECT i.id::text AS id FROM public.fin_installments AS i JOIN public.fin_documents AS d ON d.id = i.document_id WHERE d.company_id = $1 AND d.origin = 'venda' AND d.origin_ref = $2`,
      [scope.companyId, saleId]))[0]!.id;
    const paidSale = await api.create(ctxSales(), saleInput('venda'));
    const paidInstallment = await installmentOf(paidSale.id);
    const [paid, cancelled] = await race((tx) => settle(tx, paidInstallment, 10_000), () => api.cancel(ctxSales(), paidSale.id, { reason: 'Desistiu SINTETICO' }));
    accepted(paid);
    expect(cancelled).toEqual({ ok: false, code: 'SALE_HAS_PAYMENTS' });
    expect(await rows('SELECT status FROM public.sales_documents WHERE id = $1::uuid', [paidSale.id])).toEqual([{ status: 'confirmada' }]);

    const other = await api.create(ctxSales(), saleInput('venda'));
    const target = await installmentOf(other.id);
    const adapter = createLedgerReceivablesAdapter(database);
    const [gone, late] = await race((tx) => adapter.cancelForSale(tx, { saleId: other.id, reason: 'Desistiu SINTETICO', actorId: 'dono-1' }), () => inTx((tx) => settle(tx, target, 10_000)));
    expect(gone).toEqual({ ok: true, value: { cancelled: 1, paid: 0 } });
    expect(late).toEqual({ ok: false, code: 'INSTALLMENT_NOT_OPEN' });
  });

  it('D5: duas pessoas mudando a cobrança do contrato — a segunda recebe 409 e a primeira mudança não se perde', async () => {
    const store = postgresContractsStore(database);
    const contracts = (beforeWrite?: () => Promise<void>) => {
      let pending = beforeWrite;
      return new ContractsService<DatabaseTransaction>({ store: { ...store, transaction: async (target, work) => {
        const run = pending;
        pending = undefined;
        await run?.();
        return store.transaction(target, work);
      } }, lookups: postgresContractLookups(database), indexProjection: postgresIndexProjection(database) });
    };
    const ctx = { scope, actorId: 'dono-1', audit, authorize: () => undefined };
    const contract = await contracts().create(ctx, { idempotencyKey: `risco-${randomUUID()}`, partyId: customer, items: [{ itemId: service, quantity: '1' }],
      billing: { frequency: 'mensal', dayOfMonth: 5, startDate: '2027-01-05', paymentMethod: 'pix' } });
    const late = contracts(async () => { await contracts().update(ctx, contract.id, { billing: { dayOfMonth: 20 } }); });
    expect(await outcome(late.update(ctx, contract.id, { billing: { paymentMethod: 'boleto' } }))).toEqual({ ok: false, code: 'CONTRACT_CHANGED' });
    expect((await store.repository.get(scope, contract.id))!.billing).toMatchObject({ dayOfMonth: 20, paymentMethod: 'pix' });
  });
});
