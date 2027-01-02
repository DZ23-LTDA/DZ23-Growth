import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InMemoryFinancePeriodRepository } from '../api/src/finance/period-lock/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/in-memory-ledger.repository.js';
import { FinanceLedgerService } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { CancelledReturnsService } from '../api/src/fiscal/settlement/index.js';
import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { PendingSaleOutputsService } from '../api/src/inventory/pending-sale-outputs.service.js';
import { createInMemorySalesInventoryAdapter } from '../api/src/inventory/sales-inventory.adapter.js';
import { ChargesService } from '../api/src/payments/charges/charges.service.js';
import { PaymentWebhookService } from '../api/src/payments/webhooks/payment-webhook.service.js';
import { SaleV2Service } from '../api/src/pos/sales-v2/sale-v2.service.js';
import { SalesService } from '../api/src/sales/sales.service.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { segBilling } from './helpers/billing-stripe-events.js';
import { FakeFiscalProvider, SINTETICO_EST, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { buildWebhookHarness } from './helpers/payment-webhooks-fixtures.js';
import { RecordingCommissionsPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { SaleNoteMark } from '../api/src/fiscal/alerts/sale-note-marks.js';
import type { PendingSaleOutputsBackend } from '../api/src/inventory/pending-sale-outputs.service.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * Sem assinatura, a empresa conclui o que já existe e não cria operação nova. Aqui, pelas rotas e com a conferência de assinatura de
 * verdade: completar a baixa de uma venda, acertar a devolução cancelada, resolver a pendência de mês fechado, marcar a venda sem nota,
 * conferir a diferença do valor da autoridade e tentar de novo o aviso de pagamento parado concluem e não chamam nenhum serviço que cria venda, nota, título ou cobrança; a venda nova segue barrada. A contagem no Postgres está
 * em vendas-sem-baixa, f6-vendas-devolucoes, r27-din1-trava-do-mes e r27-aviso-vendas-sem-nota (integration). Dados SINTETICOS.
 */
type Options = NonNullable<Parameters<typeof buildTestApp>[1]>;
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const SALE = '00000000-0000-4000-8000-000000000a01';
const audit = { record: async () => undefined };
const transaction = <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => work(undefined);

let criadores: Array<{ nome: string; spy: { mock: { calls: unknown[][] }; mockClear(): unknown } }> = [];
beforeEach(() => {
  const vigiar = (nome: string, alvo: object, metodos: string[]) => metodos.map((metodo) => ({ nome: `${nome}.${metodo}`, spy: vi.spyOn(alvo as Record<string, () => unknown>, metodo) }));
  criadores = [
    ...vigiar('venda', SalesService.prototype, ['create', 'createConfirmedSaleInTransaction', 'confirmPreparedSaleInTransaction', 'convert', 'invoiceOrder', 'duplicate']),
    ...vigiar('venda do caixa', SaleV2Service.prototype, ['finalize']),
    ...vigiar('nota', FiscalIssuanceService.prototype, ['issue', 'retryAfterRejection']),
    ...vigiar('título', FinanceLedgerService.prototype, ['createDocument']),
    ...vigiar('cobrança', ChargesService.prototype, ['create', 'reissue']),
  ];
});
/** O preparo do teste usa os mesmos serviços: a contagem começa depois dele. */
const esquecerPreparo = () => criadores.forEach(({ spy }) => spy.mockClear());
const criados = () => criadores.filter(({ spy }) => spy.mock.calls.length > 0).map(({ nome }) => nome);

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  vi.restoreAllMocks();
});

async function semAssinatura(options: Options = {}) {
  const context = await buildTestApp({}, { billing: segBilling({ status: 'canceled' }).billing, licenseGate: 'real', ...accessTestMemberData(), ...options } as Options);
  closers.push(() => context.close());
  await context.app.ready();
  return {
    post: (url: string, payload: object) => sendAs(context.app, 'dono-1', { method: 'POST', url, payload }),
    get: (url: string) => sendAs(context.app, 'dono-1', { method: 'GET', url }),
  };
}
const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('sem assinatura: conclui o que já existe, não cria operação nova', () => {
  it('completa a baixa de estoque de uma venda que já existe', async () => {
    const repository = new InMemoryStockLedgerRepository();
    const ledger = new StockLedgerService<unknown>(repository, { today: () => '2027-01-04' });
    const produto = randomUUID();
    repository.seedProduct(SCOPE, { productId: produto, name: 'Caneta', type: 'produto' });
    const { id: locationId } = await ledger.resolveDefaultSalesLocation(undefined, SCOPE, 'estoquista', null);
    await repository.transaction((tx) => ledger.post(tx, SCOPE, 'estoquista', [{ kind: 'purchase_receipt', productId: produto, locationId, lotId: null, qtyMilli: 10_000, valueCents: 10_000,
      origin: { kind: 'teste', id: randomUUID() }, effectKey: `entrada:${randomUUID()}`, reason: 'Compra SINTETICO' }]));
    const sale = { id: SALE, number: 7, kind: 'venda', status: 'confirmada', origin: 'pdv', sourceDocumentId: randomUUID(), issueDate: '2026-12-10', partyId: 'p1',
      items: [{ id: randomUUID(), itemId: produto, variantId: null, description: 'Caneta', quantity: '2' }] } as unknown as SalesDocument;
    const concluidas: string[] = [];
    const inventory = createInMemorySalesInventoryAdapter(repository, { scope: SCOPE, actorId: 'quem-vendeu' });
    const backend: PendingSaleOutputsBackend<unknown> = {
      transaction: (_scope, work) => repository.transaction(work), auditTransaction: () => undefined,
      candidates: async () => concluidas.length > 0 ? [] : [SALE], lockCandidate: async () => concluidas.length === 0, sale: async () => sale, customerName: async () => 'Cliente SINTETICO',
      stockFacts: async () => ({ corrections: new Map(), returnedByLine: new Map(), counting: new Set<string>(), onHand: new Map([[produto, 10_000]]) }),
      markCompleted: async (_tx, _scope, { saleId }) => { concluidas.push(saleId); },
    };
    const service = new PendingSaleOutputsService<unknown>(backend, inventory);
    // Com o razão do estoque e sem armazenamento em memória, a rota monta o serviço do Postgres; aqui ele atende sobre os dados acima.
    const complete = PendingSaleOutputsService.prototype.complete;
    vi.spyOn(PendingSaleOutputsService.prototype, 'complete').mockImplementation((...args) => complete.apply(service, args as never));
    const { post } = await semAssinatura({ sales: { inventory, audit, receivables: new RecordingReceivablesPort(), commissions: new RecordingCommissionsPort() } as unknown as Options['sales'] & object });

    const [item] = (await service.preview(SCOPE, null)).items;
    const response = await post(`/api/sales/pending-stock-outputs/${SALE}/complete`, { previewHash: item!.previewHash, items: [{ productId: produto, takeFromStock: true }] });
    expect(response.statusCode, response.body).toBe(200);
    expect(data(response)).toEqual({ saleId: SALE, taken: 1, kept: 0 });
    expect([repository.companyRow(SCOPE, produto)?.qtyMilli, concluidas]).toEqual([8_000, [SALE]]);
    expect(criados()).toEqual([]);
  });

  it('acerta no financeiro a nota de devolução que já foi cancelada', async () => {
    const nota = { fiscalDocumentId: randomUUID(), originalDocumentId: randomUUID(), number: '1', series: '1', documentCents: 10_001, cancelledOn: '2026-12-15' };
    const zero = { reversedCents: 0, cancelledCreditCents: 0, usedCreditCents: 0, blockedCents: 0 };
    const falta = { ...zero, reversedCents: 10_001 };
    const desfeitas: string[] = [];
    const { post } = await semAssinatura({ financeCancelledReturns: { audit, backend: { transaction, auditTransaction: () => undefined, notes: async () => [nota],
      cancellations: { plan: async () => desfeitas.length > 0 ? zero : falta, lock: async () => undefined, undoReturn: async (_tx, _scope, input) => { desfeitas.push(input.fiscalDocumentId); return falta; } } } } });
    const stale = await post('/api/finance/cancelled-returns/fix', { previewHash: '0'.repeat(64) });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'FINANCE_CANCELLED_RETURNS_CHANGED']);
    const { previewHash } = await new CancelledReturnsService({ transaction, auditTransaction: () => undefined, notes: async () => [nota],
      cancellations: { plan: async () => falta, lock: async () => undefined, undoReturn: async () => falta } }).preview(SCOPE);
    const response = await post('/api/finance/cancelled-returns/fix', { previewHash });
    expect(response.statusCode, response.body).toBe(200);
    expect(data(response)).toEqual({ notes: 1, totals: falta });
    expect(desfeitas).toEqual([nota.fiscalDocumentId]);
    expect(criados()).toEqual([]);
  });

  it('resolve a pendência de mês fechado com a observação do que foi conferido', async () => {
    const now = () => new Date('2027-01-04T15:00:00.000Z');
    const ledger = new InMemoryFinanceLedgerRepository({ setup: new InMemoryFinanceSetupRepository({ now }), now });
    const repository = new InMemoryFinancePeriodRepository(ledger, now);
    await ledger.insertLateFact('tx', SCOPE, { source: 'cobranca', subjectKind: 'baixa', subjectId: randomUUID(), documentId: null, factDate: '2026-12-20', postedOn: '2027-01-04',
      direction: 'receber', amountCents: 10_003, ownerId: 'dono-1', createdBy: 'sistema:cobranca' });
    const { post, get } = await semAssinatura({ financePeriodLock: { now, audit, backend: { repository, transaction, auditTransaction: () => undefined } } });
    const [fato] = data(await get('/api/finance/late-facts')).items;
    const response = await post(`/api/finance/late-facts/${fato.id}/resolve`, { note: 'Conferi com o banco' });
    expect(response.statusCode, response.body).toBe(200);
    expect(data(response).lateFact).toMatchObject({ status: 'resolvida', resolvedBy: 'dono-1', resolutionNote: 'Conferi com o banco', amountCents: 10_003 });
    expect(criados()).toEqual([]);
  });

  it('marca a venda que já existe como nota por outro sistema; desfazer a marcação continua pedindo assinatura', async () => {
    const marcas: SaleNoteMark[] = [];
    const marks = {
      transaction: (_scope: unknown, _units: unknown, work: (tx: unknown) => Promise<unknown>) => work(undefined),
      findSale: async () => ({ salesDocumentId: SALE, posSaleId: null, label: '128' }),
      insert: async (_tx: unknown, _scope: unknown, sale: { salesDocumentId: string; posSaleId: null }, input: object) => {
        marcas.push({ id: randomUUID(), ...sale, ...input, undoneBy: null, undoneAt: null, undoneReason: null } as SaleNoteMark);
        return marcas.at(-1)!;
      },
    };
    const { post } = await semAssinatura({ fiscalBell: { marks, audit, clock: { now: () => new Date('2027-01-04T15:00:00.000Z') } } as unknown as Options['fiscalBell'] & object });
    const response = await post('/api/fiscal/v2/sale-note-marks', { source: 'vendas', saleId: SALE, kind: 'outro_sistema', reason: 'Nota emitida no sistema antigo', documentNumber: '4512' });
    expect(response.statusCode, response.body).toBe(201);
    expect(marcas).toMatchObject([{ salesDocumentId: SALE, kind: 'outro_sistema', documentNumber: '4512' }]);
    expect(criados()).toEqual([]);
    const undo = await post(`/api/fiscal/v2/sale-note-marks/${marcas[0]!.id}/undo`, { reason: 'Marquei a venda errada' });
    expect([undo.statusCode, errorCode(undo.body)]).toEqual([402, 'BILLING_LICENSE_REQUIRED']);
  });

  it('confere a diferença do valor da autoridade numa nota que já está autorizada', async () => {
    const backend = inMemoryFiscalIssuanceBackend();
    const composer = fakeComposer();
    const clock = { now: () => new Date('2027-01-04T15:00:00.000Z') };
    const fiscalDocuments = { backend, composer, calculations: calculations(), providers: fakeResolver(new FakeFiscalProvider()), quota: fakeQuota(), clock, audit };
    const ctx = { ...SCOPE, actorId: 'dono-1', actorKind: 'pessoa' as const, ownOnly: false, audit: async () => undefined };
    const origem = randomUUID();
    const { document } = await new FiscalIssuanceService({ ...fiscalDocuments, clock: { now: () => new Date('2026-12-10T15:00:00.000Z') }, origins: fakeOrigins({ [origem]: 'dono-1' }) }).issue(ctx, { origin: { kind: 'manual', id: origem }, type: 'nfe', establishmentId: SINTETICO_EST,
      previewHash: composer.previewHash(), idempotencyKey: `nota-${randomUUID()}` });
    await backend.repository.recordAuthorityDivergences(undefined, SCOPE, document.id, [{ field: 'vTotNF', dz23Cents: 10_000, authorityCents: 10_001 }], clock.now());
    const { post } = await semAssinatura({ fiscalDocuments } as unknown as Options);
    esquecerPreparo();

    const response = await post(`/api/fiscal/v2/documents/${document.id}/authority-divergences/review`, {});
    expect(response.statusCode, response.body).toBe(200);
    expect(data(response).authorityDivergences).toMatchObject([{ field: 'vTotNF', dz23Cents: 10_000, authorityCents: 10_001, reviewedBy: 'dono-1', reviewedAt: '2027-01-04T15:00:00.000Z' }]);
    expect(criados()).toEqual([]);
  });

  it('tenta de novo o aviso de pagamento parado e dá a baixa do que o cliente já pagou', async () => {
    const h = await buildWebhookHarness();
    const [parcela] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents: 40_003 }]);
    const { id, provider, providerChargeId } = h.charge(h.scopes.a, parcela!, { amountCents: 40_003 });
    h.provider.remote.set(providerChargeId, { providerChargeId, status: 'paga', paidCents: 40_003, paidAt: '2026-12-03T14:00:00.000Z' });
    await h.repository.scheduleRecheck(undefined, h.scopes.a, { chargeId: id, provider, providerChargeId, at: '2026-11-01T12:00:00.000Z', nextCheckAt: '2026-11-01T12:05:00.000Z', actorId: 'sistema:cobranca' });
    await h.repository.updateRecheck(undefined, h.scopes.a, id, { resolvedAt: '2026-12-02T12:00:00.000Z', resolution: 'prazo_esgotado', lastProviderStatus: 'sem_resposta', actorId: 'sistema:cobranca' });
    // A rota monta o serviço da empresa da sessão; aqui ele atende sobre a cobrança preparada acima.
    const retry = PaymentWebhookService.prototype.retryStoppedNotice;
    vi.spyOn(PaymentWebhookService.prototype, 'retryStoppedNotice').mockImplementation((actor, _scope, chargeId) =>
      retry.call(h.service, { actorId: actor.actorId, audit: async () => undefined }, h.scopes.a, chargeId));
    const { post } = await semAssinatura();
    esquecerPreparo();

    const response = await post(`/api/finance/payment-notices/${id}/retry`, {});
    expect(response.statusCode, response.body).toBe(200);
    expect(data(response)).toEqual({ state: 'pago', reason: null });
    expect(await h.settlements(h.scopes.a, parcela!)).toHaveLength(1);
    expect(criados()).toEqual([]);
  });

  it('venda nova, nota nova e cobrança nova seguem barradas, e nenhum serviço é chamado', async () => {
    const { post } = await semAssinatura();
    for (const url of ['/api/sales/documents', `/api/sales/documents/${SALE}/convert`, `/api/sales/documents/${SALE}/invoice`, `/api/sales/documents/${SALE}/duplicate`,
      '/api/pos/v2/sales', `/api/pos/v2/devices/${SALE}/sales`, '/api/pos/sales/finalize', `/api/sales/${SALE}/fiscal-documents`, '/api/fiscal/v2/documents', '/api/finance/documents',
      `/api/finance/installments/${SALE}/charges`, '/api/sales/uncollected-taxes/charge', `/api/sales/contracts/${SALE}/waiting-charge/due-date`,
      `/api/sales/contracts/${SALE}/hand-charge`]) {
      const response = await post(url, { kind: 'venda', idempotencyKey: `nova-${randomUUID()}`, items: [] });
      expect([url, response.statusCode, errorCode(response.body)]).toEqual([url, 402, 'BILLING_LICENSE_REQUIRED']);
    }
    expect(criados()).toEqual([]);
  });
});
