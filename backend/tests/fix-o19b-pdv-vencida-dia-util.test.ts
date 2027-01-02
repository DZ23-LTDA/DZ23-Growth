import { randomUUID } from 'node:crypto';

import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { posMirrorMarker } from '../api/src/commissions/pos-commission.bridge.js';
import { inMemoryLedgerReceivables } from '../api/src/finance/ledger-receivables.adapter.js';
import { withPosLedgerReceivables } from '../api/src/pos/pos-ledger-receivables.js';
import { PartySummaryService } from '../api/src/sales-reports/party-summary.service.js';

import type { SQL } from 'drizzle-orm';
import type { SalesDocument } from '../shared/src/sales.js';
import type { DatabaseService, DatabaseTransaction } from '../api/src/database/index.js';
import type { ReceivablesPort } from '../api/src/sales/index.js';
import type { PartySummaryReaders } from '../api/src/sales-reports/party-summary.service.js';

/*
 * FIX-O19B (T-O18-02 / R8-B-02): a venda do PDV sem vínculo da C5 passa pelo embrulho `withPosLedgerReceivables`, que calculava
 * "vencida" sozinho com o dia de Brasília (`todayInBrazil`) e sem o corte de dia útil. Agora usa a MESMA regra do Financeiro
 * (`installmentStatus` do adaptador do razão): "hoje" no fuso da empresa (`companies.timezone`, lido na transação) e vencida só
 * depois do próximo dia útil do vencimento (`overdueCutoff`). Fuso ilegível: falha fechada (o erro sobe, como no adaptador do razão),
 * nunca troca em silêncio o dia da empresa pelo de Brasília.
 */
const scope = { tenantId: randomUUID(), companyId: randomUUID() };
const saleId = randomUUID();
const posSaleId = randomUUID();
const installmentId = randomUUID();
const partyId = randomUUID();

/*
 * FIX-O20A (T-O19-01): `newTitle` = parcelas do título novo da renegociação (ligado por `fin_renegotiation_items` + `fin_documents`,
 * como no adaptador do razão); `null` = título novo não achado. Padrão: uma parcela aberta vencendo no sábado 19/12.
 */
type NewTitleInstallment = { status: string; dueDate: string };
type Installment = { status: string; dueDate: string; amountCents?: string; paidCents?: string; newTitle?: NewTitleInstallment[] | null };
const newDocumentId = randomUUID();
const DEFAULT_NEW_TITLE: NewTitleInstallment[] = [{ status: 'aberta', dueDate: '2026-12-19' }];

function fakeTransaction(installment: Installment, timeZone: unknown, reads: string[] = []): DatabaseTransaction {
  const newTitle = installment.newTitle === undefined ? DEFAULT_NEW_TITLE : installment.newTitle;
  // FIX-O21A: o título novo divide o aberto da parcela antiga em partes iguais (a 1ª leva o resto); parcela paga = valor pago.
  const oldOpen = Number(installment.amountCents ?? '10000') - Number(installment.paidCents ?? '0');
  const newRows = (newTitle ?? []).map((row, index, all) => {
    const amount = Math.floor(oldOpen / all.length) + (index === 0 ? oldOpen % all.length : 0);
    return { document_id: newDocumentId, id: `${newDocumentId.slice(0, 34)}${String(index).padStart(2, '0')}`, status: row.status, due_date: row.dueDate,
      amount_cents: String(amount), paid_cents: row.status === 'paga' ? String(amount) : '0' };
  });
  const execute = async (query: SQL) => {
    const { sql: text, params } = new PgDialect().sqlToQuery(query);
    reads.push(text);
    if (text.includes('public.sales_documents')) return { rows: [{ id: params[2], internal_notes: posMirrorMarker(posSaleId) }] };
    if (text.includes('public.pos_finance_ledger_entries')) {
      return { rows: [{
        sale_id: params[2], payment_index: 0, record_id: null, amount_cents: installment.amountCents ?? '10000', installment_id: installmentId,
        installment_status: installment.status, installment_amount_cents: installment.amountCents ?? '10000',
        installment_paid_cents: installment.paidCents ?? '0', installment_due_date: installment.dueDate,
      }] };
    }
    if (text.includes('public.fin_renegotiation_items') && text.includes('open_cents')) {
      return { rows: newTitle === null ? [] : [{ document_id: newDocumentId, installment_id: installmentId, open_cents: String(oldOpen) }] };
    }
    if (text.includes('public.fin_renegotiation_items')) {
      return { rows: newTitle === null ? [] : [{ installment_id: installmentId, document_id: newDocumentId }] };
    }
    if (text.includes('public.fin_installments')) return { rows: newRows };
    if (text.includes('public.companies')) return { rows: [{ timezone: timeZone }] };
    throw new Error(`consulta inesperada: ${text}`);
  };
  return { execute } as unknown as DatabaseTransaction;
}

const noLink = { statusForSale: async () => [], openAmountForParty: async () => 0 } as unknown as ReceivablesPort<DatabaseTransaction>;

function reader(installment: Installment, instant: string, timeZone: unknown = 'America/Sao_Paulo', reads: string[] = []) {
  const tx = fakeTransaction(installment, timeZone, reads);
  const database = { withTenantScope: async (_scope: unknown, work: (tx: DatabaseTransaction) => unknown) => work(tx) } as unknown as DatabaseService;
  return withPosLedgerReceivables(noLink, database, { now: () => new Date(instant) });
}

async function statusAt(installment: Installment, instant: string, timeZone: unknown = 'America/Sao_Paulo'): Promise<string | undefined> {
  const [row] = await reader(installment, instant, timeZone).statusForSale(scope, saleId);
  return row?.status;
}

async function rowAt(installment: Installment, instant: string, timeZone: unknown = 'America/Sao_Paulo') {
  const [row] = await reader(installment, instant, timeZone).statusForSale(scope, saleId);
  return row;
}

const SATURDAY_19 = { status: 'aberta', dueDate: '2026-12-19' } as const;
// Segunda 21/12 e quarta 23/12 às 10h de Brasília (13h UTC).
const MONDAY_21 = '2026-12-21T13:00:00.000Z';
const TUESDAY_22 = '2026-12-22T13:00:00.000Z';
const WEDNESDAY_23 = '2026-12-23T13:00:00.000Z';

describe('FIX-O19B: "vencida" da venda do PDV com o corte de dia útil do Financeiro', () => {
  it('parcela aberta de sábado 19/12: na segunda 21/12 ainda está aberta (vence no próximo dia útil)', async () => {
    expect(await statusAt(SATURDAY_19, MONDAY_21)).toBe('aberta');
  });

  it('a mesma parcela na terça 22/12 já está vencida (o dia útil 21/12 passou)', async () => {
    expect(await statusAt(SATURDAY_19, TUESDAY_22)).toBe('vencida');
  });

  it('na quarta 23/12 está vencida', async () => {
    expect(await statusAt(SATURDAY_19, WEDNESDAY_23)).toBe('vencida');
  });

  it('parcial segue a mesma regra; paga não muda; renegociada segue o título novo (FIX-O20A)', async () => {
    expect(await statusAt({ status: 'parcial', dueDate: '2026-12-19', paidCents: '4000' }, MONDAY_21)).toBe('aberta');
    expect(await statusAt({ status: 'parcial', dueDate: '2026-12-19', paidCents: '4000' }, WEDNESDAY_23)).toBe('vencida');
    expect(await statusAt({ status: 'paga', dueDate: '2026-12-19', paidCents: '10000' }, WEDNESDAY_23)).toBe('paga');
    // FIX-O20A (T-O19-01): antes `cancelada` sempre; agora o título novo (aberto, de sábado 19/12) vencido na quarta 23/12.
    expect(await statusAt({ status: 'renegociada', dueDate: '2026-12-19' }, WEDNESDAY_23)).toBe('vencida');
    // Título novo não achado: continua `cancelada` (falha fechada, não libera comissão).
    expect(await statusAt({ status: 'renegociada', dueDate: '2026-12-19', newTitle: null }, WEDNESDAY_23)).toBe('cancelada');
    expect(await statusAt({ status: 'cancelada', dueDate: '2026-12-19' }, WEDNESDAY_23)).toBe('cancelada');
  });

  it('o "hoje" é o da empresa: 01h30Z de 22/12 ainda é 21/12 em Brasília, mas já é 22/12 em Lisboa', async () => {
    const dueMonday = { status: 'aberta', dueDate: '2026-12-21' };
    expect(await statusAt(dueMonday, '2026-12-22T01:30:00.000Z', 'America/Sao_Paulo')).toBe('aberta');
    expect(await statusAt(dueMonday, '2026-12-22T01:30:00.000Z', 'Europe/Lisbon')).toBe('vencida');
  });

  it('empresa sem fuso gravado: vale America/Sao_Paulo', async () => {
    expect(await statusAt({ status: 'aberta', dueDate: '2026-12-21' }, '2026-12-22T01:30:00.000Z', null)).toBe('aberta');
  });

  it('fuso ilegível: falha fechada com BUSINESS_TIME_ZONE_INVALID (nunca o dia de Brasília em silêncio)', async () => {
    await expect(reader(SATURDAY_19, MONDAY_21, 'BRT').statusForSale(scope, saleId)).rejects.toMatchObject({ code: 'BUSINESS_TIME_ZONE_INVALID' });
  });

  it('lê o fuso na mesma transação da leitura das parcelas (RLS da empresa)', async () => {
    const reads: string[] = [];
    await reader(SATURDAY_19, MONDAY_21, 'America/Sao_Paulo', reads).statusForSale(scope, saleId);
    expect(reads.some((text) => text.includes('public.companies'))).toBe(true);
  });
});

describe('FIX-O20A (T-O19-01): parcela renegociada da venda do PDV segue o título novo, com a regra do Financeiro', () => {
  const RENEGOTIATED = { status: 'renegociada', dueDate: '2026-12-10', amountCents: '10000', paidCents: '0' } as const;

  it('título novo aberto vencendo sábado 19/12: na segunda 21/12 a parcela está aberta (corte de dia útil)', async () => {
    expect(await statusAt(RENEGOTIATED, MONDAY_21)).toBe('aberta');
  });

  it('o mesmo título novo na terça 22/12 e na quarta 23/12 está vencido', async () => {
    expect(await statusAt(RENEGOTIATED, TUESDAY_22)).toBe('vencida');
    expect(await statusAt(RENEGOTIATED, WEDNESDAY_23)).toBe('vencida');
  });

  it('o "hoje" é o da empresa: título novo vencendo 21/12, às 01h30Z de 22/12 aberto em Brasília e vencido em Lisboa', async () => {
    const dueMonday = { ...RENEGOTIATED, newTitle: [{ status: 'aberta', dueDate: '2026-12-21' }] };
    expect(await statusAt(dueMonday, '2026-12-22T01:30:00.000Z', 'America/Sao_Paulo')).toBe('aberta');
    expect(await statusAt(dueMonday, '2026-12-22T01:30:00.000Z', 'Europe/Lisbon')).toBe('vencida');
  });

  it('título novo com uma parcela paga e outra aberta vencida: vencida (basta uma passar do corte)', async () => {
    const mixed = { ...RENEGOTIATED, newTitle: [{ status: 'paga', dueDate: '2026-12-15' }, { status: 'aberta', dueDate: '2026-12-19' }] };
    expect(await statusAt(mixed, WEDNESDAY_23)).toBe('vencida');
    expect(await statusAt(mixed, MONDAY_21)).toBe('aberta');
  });

  it('título novo todo pago: paga, com o pago igual ao valor da parcela (10000 centavos)', async () => {
    const row = await rowAt({ ...RENEGOTIATED, newTitle: [{ status: 'paga', dueDate: '2026-12-19' }, { status: 'paga', dueDate: '2027-01-19' }] }, WEDNESDAY_23);
    expect(row).toMatchObject({ status: 'paga', amountCents: 10000, paidCents: 10000, receivableId: installmentId });
  });

  it('título novo todo cancelado: cancelada, pago 0', async () => {
    const row = await rowAt({ ...RENEGOTIATED, newTitle: [{ status: 'cancelada', dueDate: '2026-12-19' }] }, WEDNESDAY_23);
    expect(row).toMatchObject({ status: 'cancelada', paidCents: 0 });
  });

  it('título novo não achado: cancelada (falha fechada, como antes)', async () => {
    const row = await rowAt({ ...RENEGOTIATED, newTitle: null }, WEDNESDAY_23);
    expect(row).toMatchObject({ status: 'cancelada', paidCents: 0 });
  });

  it('lê o título novo na mesma transação (fin_renegotiation_items + fin_documents, depois as parcelas dele)', async () => {
    const reads: string[] = [];
    await reader(RENEGOTIATED, WEDNESDAY_23, 'America/Sao_Paulo', reads).statusForSale(scope, saleId);
    const link = reads.find((text) => text.includes('public.fin_renegotiation_items'));
    expect(link).toContain('public.fin_documents');
    expect(reads.some((text) => text.includes('public.fin_installments') && !text.includes('pos_finance_ledger_entries'))).toBe(true);
  });

  it('parcela que não é renegociada não consulta a renegociação', async () => {
    const reads: string[] = [];
    await reader(SATURDAY_19, WEDNESDAY_23, 'America/Sao_Paulo', reads).statusForSale(scope, saleId);
    expect(reads.some((text) => text.includes('public.fin_renegotiation_items'))).toBe(false);
  });
});

describe('FIX-O19B: resumo do cliente com venda fiada do PDV', () => {
  function summaryAt(instant: string, installment: Installment = SATURDAY_19) {
    const readers: PartySummaryReaders = {
      sales: {
        list: async () => ({
          items: [{ id: saleId, partyId, status: 'confirmada', issueDate: '2026-12-12', totals: { totalCents: 10000 } }],
          total: 1, page: 1, pageSize: 200,
        }),
      } as unknown as PartySummaryReaders['sales'],
      receivables: reader(installment, instant),
      creditChecks: { list: async () => [] },
    };
    return new PartySummaryService(readers).summary(scope, { id: partyId, creditStatus: 'ok' }, {
      sales: { mode: 'none' }, receivables: true, creditChecks: false,
    });
  }

  it('segunda 21/12: a parcela de sábado 19/12 NÃO soma em "Vencido" (o Financeiro mostra "Aberta")', async () => {
    expect((await summaryAt(MONDAY_21)).overdueReceivablesCents).toBe(0);
  });

  it('quarta 23/12: a mesma parcela soma em "Vencido"', async () => {
    expect((await summaryAt(WEDNESDAY_23)).overdueReceivablesCents).toBe(10000);
  });

  it('FIX-O20A: parcela renegociada com título novo vencido soma em "Vencido" na quarta 23/12 (antes 0)', async () => {
    const renegotiated = { status: 'renegociada', dueDate: '2026-12-10' };
    expect((await summaryAt(WEDNESDAY_23, renegotiated)).overdueReceivablesCents).toBe(10000);
    expect((await summaryAt(MONDAY_21, renegotiated)).overdueReceivablesCents).toBe(0);
  });
});

/*
 * FIX-O21A (T-O20-02 / R10-B-01, decisão R-O20-02): o "Vencido" do resumo do cliente vem do razão (`overdueAmountForParty` =
 * `listTitles(...).sums.overdueCents`, o mesmo corte de dia útil no fuso da empresa), como o "Em aberto" já vem. Antes somava o
 * aberto da parcela ANTIGA de cada venda com status `vencida`: na parcela renegociada, bastava uma parcela do título novo passar do
 * corte para o valor antigo inteiro entrar, e o "Vencido" ficava maior que o "Em aberto".
 */
describe('FIX-O21A (T-O20-02): "Vencido" do resumo do cliente vem do razão', () => {
  const ledgerScope = { tenantId: 'tenant-o21a', companyId: 'empresa-o21a' };
  const SALE = '11111111-1111-4111-8111-111111111111';
  const PARTY = '22222222-2222-4222-8222-222222222222';
  const ITEM = '33333333-3333-4333-8333-333333333333';
  const tx = { scope: ledgerScope };

  /** Venda de 100,00 (uma parcela vencida em 30/11) renegociada em `plan` (soma 10000 + `adjustmentCents`); `paidIndexes` quitadas. */
  async function ledgerWith(plan: Array<{ dueDate: string; amountCents: number }>, paidIndexes: number[] = [], adjustmentCents = 0) {
    const env = inMemoryLedgerReceivables({ now: () => new Date(WEDNESDAY_23) });
    await env.setup.provisionDefaults(ledgerScope);
    env.parties.add(ledgerScope, { id: PARTY, kind: 'pf', documentKind: 'cpf' });
    const category = (await env.setup.saveCategory(null, ledgerScope, { name: 'Vendas SINTETICO', kind: 'receita', dreGroup: 'receita_bruta' }, 'dono')).id;
    const account = (await env.setup.listBankAccounts(null, ledgerScope)).find((row) => row.isDefault)!.id;
    const sale: SalesDocument = {
      id: SALE, kind: 'venda', number: 7, status: 'confirmada', partyId: PARTY, issueDate: '2026-11-01', financeCategoryId: category,
      items: [{ id: 'linha-1', itemId: ITEM, description: 'Serviço SINTETICO', quantity: '1', unitPriceCents: 10000, lineTotalCents: 10000, allocatedDiscountCents: 0 }],
      discount: { type: 'valor', value: 0 }, freightCents: 0, otherCostsCents: 0,
      totals: { itemsCents: 10000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 10000 },
      installments: [{ number: 1, dueDate: '2026-11-30', amountCents: 10000, method: 'boleto' }],
      origin: 'manual', ownerId: 'user-vendedor', isDemo: false, createdAt: '2026-11-01T12:00:00.000Z', updatedAt: '2026-11-01T12:00:00.000Z',
    };
    const { receivableIds } = await env.adapter.createForSale(tx, { sale, party: { id: PARTY, name: 'Maria SINTETICO' }, effectKey: `sale:${SALE}:receivables` });
    const view = await env.adapter.renegotiateForSale(tx, {
      saleId: SALE, installmentIds: [receivableIds[0]!], adjustmentCents, reason: 'Novo prazo SINTETICO', installments: plan, idempotencyKey: 'o21a-vencido-1',
    });
    for (const index of paidIndexes) {
      await env.service.settle(tx, { actorId: 'financeiro', access: 'system', via: 'api' }, ledgerScope, {
        installmentId: view.installments[index]!.id, paidOn: '2026-12-23', bankAccountId: account, method: 'pix', source: 'manual',
        fineCents: 0, interestCents: 0, idempotencyKey: `o21a-baixa-${index}`,
      });
    }
    return env;
  }

  async function summaryOf(receivables: PartySummaryReaders['receivables']) {
    const readers: PartySummaryReaders = {
      sales: {
        list: async () => ({ items: [{ id: SALE, partyId: PARTY, status: 'confirmada', issueDate: '2026-11-01', totals: { totalCents: 10000 } }], total: 1, page: 1, pageSize: 200 }),
      } as unknown as PartySummaryReaders['sales'],
      receivables,
      creditChecks: { list: async () => [] },
    };
    return new PartySummaryService(readers).summary(ledgerScope, { id: PARTY, creditStatus: 'ok' }, { sales: { mode: 'none' }, receivables: true, creditChecks: false });
  }

  it('renegociada em duas de 50,00 (uma vencida, outra no prazo): "Vencido" 5000 (antes 10000) e nunca maior que o "Em aberto" (10000)', async () => {
    const env = await ledgerWith([{ dueDate: '2026-12-15', amountCents: 5000 }, { dueDate: '2027-01-15', amountCents: 5000 }]);
    const summary = await summaryOf(env.adapter);
    expect(summary).toMatchObject({ overdueReceivablesCents: 5000, openReceivablesCents: 10000 });
    expect(summary.overdueReceivablesCents!).toBeLessThanOrEqual(summary.openReceivablesCents!);
  });

  it('uma paga e a outra vencida: "Vencido" 5000 = "Em aberto" 5000', async () => {
    const env = await ledgerWith([{ dueDate: '2026-12-01', amountCents: 5000 }, { dueDate: '2026-12-15', amountCents: 5000 }], [0]);
    expect(await summaryOf(env.adapter)).toMatchObject({ overdueReceivablesCents: 5000, openReceivablesCents: 5000 });
  });

  it('juros da renegociação contam no vencido (o valor do título novo, 11000), igual ao "Em aberto" (antes: 10000)', async () => {
    const env = await ledgerWith([{ dueDate: '2026-12-15', amountCents: 11000 }], [], 1000);
    expect(await summaryOf(env.adapter)).toMatchObject({ overdueReceivablesCents: 11000, openReceivablesCents: 11000 });
  });

  it('título novo todo pago: "Vencido" 0', async () => {
    const env = await ledgerWith([{ dueDate: '2026-12-01', amountCents: 5000 }, { dueDate: '2026-12-15', amountCents: 5000 }], [0, 1]);
    expect(await summaryOf(env.adapter)).toMatchObject({ overdueReceivablesCents: 0, openReceivablesCents: 0 });
  });

  // FIX-O22A (T-O21-03): o método opcional da porta passou de `overdueAmountForParty` para `receivableTotalsForParty` (os dois
  // valores numa leitura); as mesmas asserções (5000 e "ausente sem o método"), mais o "Em aberto" que agora vem junto.
  it('o embrulho do PDV repassa os totais do razão; porta sem o método opcional → o embrulho também não tem', async () => {
    const env = await ledgerWith([{ dueDate: '2026-12-15', amountCents: 5000 }, { dueDate: '2027-01-15', amountCents: 5000 }]);
    const database = { withTenantScope: async () => { throw new Error('não usado'); } } as unknown as DatabaseService;
    const wrapped = withPosLedgerReceivables(env.adapter as unknown as ReceivablesPort<DatabaseTransaction>, database);
    expect(await wrapped.receivableTotalsForParty?.(ledgerScope, PARTY)).toEqual({ openCents: 10000, overdueCents: 5000 });
    expect(withPosLedgerReceivables(noLink, database).receivableTotalsForParty).toBeUndefined();
  });
});

/*
 * FIX-O22A (T-O21-03 / R11-O-01, decisão do coordenador): "Em aberto" e "Vencido" do resumo do cliente saíam de duas leituras
 * (`openAmountForParty` e `overdueAmountForParty`, cada uma na própria transação e com a mesma `listTitles`): um estorno de baixa ou
 * um título lançado já vencido entre as duas podia mostrar "Vencido" maior que "Em aberto". Agora uma leitura só
 * (`receivableTotalsForParty`): os dois somatórios da MESMA `listTitles`.
 */
describe('FIX-O22A (T-O21-03): "Em aberto" e "Vencido" do resumo do cliente numa leitura só', () => {
  const ledgerScope = { tenantId: 'tenant-o22a', companyId: 'empresa-o22a' };
  const SALE = '44444444-4444-4444-8444-444444444444';
  const PARTY = '55555555-5555-4555-8555-555555555555';
  const ITEM = '66666666-6666-4666-8666-666666666666';
  const tx = { scope: ledgerScope };

  async function ledgerWithSale() {
    const env = inMemoryLedgerReceivables({ now: () => new Date(WEDNESDAY_23) });
    await env.setup.provisionDefaults(ledgerScope);
    env.parties.add(ledgerScope, { id: PARTY, kind: 'pf', documentKind: 'cpf' });
    const category = (await env.setup.saveCategory(null, ledgerScope, { name: 'Vendas SINTETICO', kind: 'receita', dreGroup: 'receita_bruta' }, 'dono')).id;
    const sale: SalesDocument = {
      id: SALE, kind: 'venda', number: 8, status: 'confirmada', partyId: PARTY, issueDate: '2026-11-01', financeCategoryId: category,
      items: [{ id: 'linha-1', itemId: ITEM, description: 'Serviço SINTETICO', quantity: '1', unitPriceCents: 10000, lineTotalCents: 10000, allocatedDiscountCents: 0 }],
      discount: { type: 'valor', value: 0 }, freightCents: 0, otherCostsCents: 0,
      totals: { itemsCents: 10000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 10000 },
      installments: [{ number: 1, dueDate: '2026-12-01', amountCents: 4000, method: 'boleto' }, { number: 2, dueDate: '2027-01-15', amountCents: 6000, method: 'boleto' }],
      origin: 'manual', ownerId: 'user-vendedor', isDemo: false, createdAt: '2026-11-01T12:00:00.000Z', updatedAt: '2026-11-01T12:00:00.000Z',
    };
    await env.adapter.createForSale(tx, { sale, party: { id: PARTY, name: 'Ana SINTETICO' }, effectKey: `sale:${SALE}:receivables` });
    return env;
  }

  function summaryWith(receivables: PartySummaryReaders['receivables']) {
    const readers: PartySummaryReaders = {
      sales: {
        list: async () => ({ items: [{ id: SALE, partyId: PARTY, status: 'confirmada', issueDate: '2026-11-01', totals: { totalCents: 10000 } }], total: 1, page: 1, pageSize: 200 }),
      } as unknown as PartySummaryReaders['sales'],
      receivables,
      creditChecks: { list: async () => [] },
    };
    return new PartySummaryService(readers).summary(ledgerScope, { id: PARTY, creditStatus: 'ok' }, { sales: { mode: 'none' }, receivables: true, creditChecks: false });
  }

  it('adaptador do razão: uma chamada a listTitles (antes duas) e os dois valores dela, vencido 4000 ≤ em aberto 10000', async () => {
    const env = await ledgerWithSale();
    const reads: unknown[] = [];
    const listTitles = env.ledger.listTitles.bind(env.ledger);
    env.ledger.listTitles = async (...args: Parameters<typeof listTitles>) => {
      reads.push(args[2]);
      return listTitles(...args);
    };
    const summary = await summaryWith(env.adapter);
    expect(reads).toHaveLength(1);
    expect(summary).toMatchObject({ openReceivablesCents: 10000, overdueReceivablesCents: 4000 });
    expect(summary.overdueReceivablesCents!).toBeLessThanOrEqual(summary.openReceivablesCents!);
  });

  it('com a transação de quem chama, trava a pessoa (como openAmountForParty) e devolve os mesmos números', async () => {
    const env = await ledgerWithSale();
    expect(await env.adapter.receivableTotalsForParty(ledgerScope, PARTY, tx)).toEqual({ openCents: 10000, overdueCents: 4000 });
    expect(env.store.lockedParties(ledgerScope)).toEqual([PARTY]);
    expect(await env.adapter.receivableTotalsForParty(ledgerScope, 'nao-e-uuid')).toEqual({ openCents: 0, overdueCents: 0 });
  });

  it('porta com o método novo: o resumo usa os dois valores dele, sem chamar openAmountForParty nem statusForSale', async () => {
    const port = {
      receivableTotalsForParty: async () => ({ openCents: 10000, overdueCents: 4000 }),
      openAmountForParty: async () => { throw new Error('não deveria ler o aberto separado'); },
      statusForSale: async () => { throw new Error('não deveria ler as vendas'); },
    } as PartySummaryReaders['receivables'];
    expect(await summaryWith(port)).toMatchObject({ openReceivablesCents: 10000, overdueReceivablesCents: 4000 });
  });

  it('porta sem o método (fakes): caminho de hoje — aberto por openAmountForParty, vencido pelas parcelas vencidas das vendas', async () => {
    const port: PartySummaryReaders['receivables'] = {
      openAmountForParty: async () => 7000,
      statusForSale: async () => [{ installment: 1, receivableId: 'r1', status: 'vencida', amountCents: 5000, paidCents: 1000, dueDate: '2026-12-01' }],
    };
    expect(await summaryWith(port)).toMatchObject({ openReceivablesCents: 7000, overdueReceivablesCents: 4000 });
  });
});
