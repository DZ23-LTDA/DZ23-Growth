import { randomUUID } from 'node:crypto';

import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { posMirrorMarker } from '../api/src/commissions/pos-commission.bridge.js';
import { withPosLedgerReceivables } from '../api/src/pos/pos-ledger-receivables.js';
import { PartySummaryService } from '../api/src/sales-reports/party-summary.service.js';

import type { SQL } from 'drizzle-orm';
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

type Installment = { status: string; dueDate: string; amountCents?: string; paidCents?: string };

function fakeTransaction(installment: Installment, timeZone: unknown, reads: string[] = []): DatabaseTransaction {
  const execute = async (query: SQL) => {
    const text = new PgDialect().sqlToQuery(query).sql;
    reads.push(text);
    if (text.includes('public.sales_documents')) return { rows: [{ internal_notes: posMirrorMarker(posSaleId) }] };
    if (text.includes('public.pos_finance_ledger_entries')) {
      return { rows: [{
        payment_index: 0, record_id: null, amount_cents: installment.amountCents ?? '10000', installment_id: installmentId,
        installment_status: installment.status, installment_amount_cents: installment.amountCents ?? '10000',
        installment_paid_cents: installment.paidCents ?? '0', installment_due_date: installment.dueDate,
      }] };
    }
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

  it('parcial segue a mesma regra; paga e renegociada não mudam', async () => {
    expect(await statusAt({ status: 'parcial', dueDate: '2026-12-19', paidCents: '4000' }, MONDAY_21)).toBe('aberta');
    expect(await statusAt({ status: 'parcial', dueDate: '2026-12-19', paidCents: '4000' }, WEDNESDAY_23)).toBe('vencida');
    expect(await statusAt({ status: 'paga', dueDate: '2026-12-19', paidCents: '10000' }, WEDNESDAY_23)).toBe('paga');
    expect(await statusAt({ status: 'renegociada', dueDate: '2026-12-19' }, WEDNESDAY_23)).toBe('cancelada');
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

describe('FIX-O19B: resumo do cliente com venda fiada do PDV', () => {
  function summaryAt(instant: string) {
    const readers: PartySummaryReaders = {
      sales: {
        list: async () => ({
          items: [{ id: saleId, partyId, status: 'confirmada', issueDate: '2026-12-12', totals: { totalCents: 10000 } }],
          total: 1, page: 1, pageSize: 200,
        }),
      } as unknown as PartySummaryReaders['sales'],
      receivables: reader(SATURDAY_19, instant),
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
});
