import { randomUUID } from 'node:crypto';

import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { releasedCents } from '../api/src/commissions/commission-engine.js';
import { posMirrorMarker } from '../api/src/commissions/pos-commission.bridge.js';
import { renegotiationOutcome } from '../api/src/finance/ledger-receivables.adapter.js';
import { withPosLedgerReceivables } from '../api/src/pos/pos-ledger-receivables.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../api/src/database/index.js';
import type { ReceivablesPort } from '../api/src/sales/index.js';

/*
 * FIX-O20A (T-O19-01 / R9-B-01): a parcela `renegociada` da venda do PDV (sem vínculo da C5) virava sempre `cancelada` no embrulho
 * `withPosLedgerReceivables`, enquanto o Financeiro devolve o resultado do título novo. Este arquivo prova:
 *   1. a regra única (`renegotiationOutcome`, extraída do adaptador do razão) em tabela;
 *   2. o efeito no consumidor da comissão por recebimento (`releasedCents`, lido por `CommissionsService.receivablesFor` a partir do
 *      mesmo embrulho): venda do PDV renegociada e depois quitada no título novo libera a comissão inteira; título novo em aberto
 *      não libera; título novo não achado não libera (falha fechada).
 */
const scope = { tenantId: randomUUID(), companyId: randomUUID() };
const saleId = randomUUID();
const posSaleId = randomUUID();
const installmentId = randomUUID();
const newDocumentId = randomUUID();
const WEDNESDAY_23 = '2026-12-23T13:00:00.000Z';

type Row = { status: string; dueDate: string };

function receivablesWithNewTitle(newTitle: Row[] | null): ReceivablesPort<DatabaseTransaction> {
  const execute = async (query: SQL) => {
    const text = new PgDialect().sqlToQuery(query).sql;
    if (text.includes('public.sales_documents')) return { rows: [{ internal_notes: posMirrorMarker(posSaleId) }] };
    if (text.includes('public.pos_finance_ledger_entries')) {
      return { rows: [{
        payment_index: 0, record_id: null, amount_cents: '25000', installment_id: installmentId, installment_status: 'renegociada',
        installment_amount_cents: '25000', installment_paid_cents: '0', installment_due_date: '2026-12-10',
      }] };
    }
    if (text.includes('public.fin_renegotiation_items')) {
      return { rows: newTitle === null ? [] : [{ installment_id: installmentId, document_id: newDocumentId }] };
    }
    if (text.includes('public.fin_installments')) {
      return { rows: (newTitle ?? []).map((row) => ({ document_id: newDocumentId, status: row.status, due_date: row.dueDate })) };
    }
    if (text.includes('public.companies')) return { rows: [{ timezone: 'America/Sao_Paulo' }] };
    throw new Error(`consulta inesperada: ${text}`);
  };
  const tx = { execute } as unknown as DatabaseTransaction;
  const database = { withTenantScope: async (_scope: unknown, work: (tx: DatabaseTransaction) => unknown) => work(tx) } as unknown as DatabaseService;
  const noLink = { statusForSale: async () => [], openAmountForParty: async () => 0 } as unknown as ReceivablesPort<DatabaseTransaction>;
  return withPosLedgerReceivables(noLink, database, { now: () => new Date(WEDNESDAY_23) });
}

// Comissão de 1.500 centavos sobre a venda, liberada por recebimento.
const commission = { kind: 'venda', status: 'prevista', baseMode: 'recebimento', amountCents: 1500, paidCents: 0 } as const;

async function releasedFor(newTitle: Row[] | null): Promise<number> {
  const statuses = await receivablesWithNewTitle(newTitle).statusForSale(scope, saleId);
  return releasedCents(commission, statuses);
}

describe('FIX-O20A: regra única da parcela renegociada (renegotiationOutcome)', () => {
  const today = '2026-12-23';
  it.each([
    { title: 'todas pagas → paga', rows: [{ status: 'paga', dueDate: '2026-12-19' }, { status: 'paga', dueDate: '2027-01-19' }], expected: 'paga' },
    { title: 'todas canceladas → cancelada', rows: [{ status: 'cancelada', dueDate: '2026-12-19' }], expected: 'cancelada' },
    { title: 'aberta depois do corte de dia útil → vencida', rows: [{ status: 'aberta', dueDate: '2026-12-19' }], expected: 'vencida' },
    { title: 'parcial depois do corte → vencida', rows: [{ status: 'parcial', dueDate: '2026-12-19' }], expected: 'vencida' },
    { title: 'aberta no prazo → aberta', rows: [{ status: 'aberta', dueDate: '2026-12-30' }], expected: 'aberta' },
    { title: 'paga + aberta vencida → vencida', rows: [{ status: 'paga', dueDate: '2026-12-01' }, { status: 'aberta', dueDate: '2026-12-19' }], expected: 'vencida' },
    { title: 'paga + cancelada → aberta (nem todas pagas, nem todas canceladas, nada vencido)', rows: [{ status: 'paga', dueDate: '2026-12-01' }, { status: 'cancelada', dueDate: '2026-12-19' }], expected: 'aberta' },
    { title: 'sem parcelas → aberta (como no adaptador)', rows: [], expected: 'aberta' },
  ] as const)('$title', ({ rows, expected }) => {
    expect(renegotiationOutcome(rows, today)).toBe(expected);
  });

  it('corte de dia útil: título de sábado 19/12 ainda aberto na segunda 21/12', () => {
    expect(renegotiationOutcome([{ status: 'aberta', dueDate: '2026-12-19' }], '2026-12-21')).toBe('aberta');
    expect(renegotiationOutcome([{ status: 'aberta', dueDate: '2026-12-19' }], '2026-12-22')).toBe('vencida');
  });
});

describe('FIX-O20A: comissão por recebimento de venda do PDV renegociada', () => {
  it('título novo quitado: libera a comissão inteira (1500 centavos; antes 0)', async () => {
    expect(await releasedFor([{ status: 'paga', dueDate: '2026-12-19' }, { status: 'paga', dueDate: '2027-01-19' }])).toBe(1500);
  });

  it('título novo ainda em aberto (vencido): não libera', async () => {
    expect(await releasedFor([{ status: 'aberta', dueDate: '2026-12-19' }])).toBe(0);
  });

  it('título novo cancelado: não libera', async () => {
    expect(await releasedFor([{ status: 'cancelada', dueDate: '2026-12-19' }])).toBe(0);
  });

  it('título novo não achado: não libera (falha fechada)', async () => {
    expect(await releasedFor(null)).toBe(0);
  });
});
