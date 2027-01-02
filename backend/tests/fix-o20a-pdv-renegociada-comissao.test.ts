import { randomUUID } from 'node:crypto';

import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { releasedCents } from '../api/src/commissions/commission-engine.js';
import { posMirrorMarker } from '../api/src/commissions/pos-commission.bridge.js';
import {
  RENEGOTIATION_CHAIN_MAX_DEPTH, renegotiationOutcome, resolveRenegotiationChains,
} from '../api/src/finance/ledger-receivables.adapter.js';
import { withPosLedgerReceivables } from '../api/src/pos/pos-ledger-receivables.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../api/src/database/index.js';
import type { RenegotiationChainInstallment, RenegotiationChainItem, RenegotiationChainReads } from '../api/src/finance/ledger-receivables.adapter.js';
import type { ReceivablesPort } from '../api/src/sales/index.js';

/*
 * FIX-O20A (T-O19-01 / R9-B-01): a parcela `renegociada` da venda do PDV (sem vínculo da C5) virava sempre `cancelada` no embrulho
 * `withPosLedgerReceivables`, enquanto o Financeiro devolve o resultado do título novo. Este arquivo prova:
 *   1. a regra única (`renegotiationOutcome`, extraída do adaptador do razão) em tabela;
 *   2. o efeito no consumidor da comissão por recebimento (`releasedCents`, lido por `CommissionsService.receivablesFor` a partir do
 *      mesmo embrulho): venda do PDV renegociada e depois quitada no título novo libera a comissão inteira; título novo em aberto
 *      não libera; título novo não achado não libera (falha fechada).
 *
 * FIX-O21A (T-O20-01 / R10-M-01): a renegociação EM CADEIA (o título novo renegociado de novo) é seguida até as parcelas "folha"
 * por `resolveRenegotiationChains` (limite de profundidade 8, conjunto de visitados contra ciclo; cadeia quebrada/cíclica/funda
 * demais = folha "aberta" sem vencimento real, falha fechada). O adaptador e o embrulho do PDV usam a mesma função.
 * FIX-O21A (T-O20-06 / D-O20-01 e O-03): a comissão por recebimento libera pelo valor EFETIVAMENTE recebido: pago antigo + parte do
 * principal pago do título novo, rateada por `open_cents` (maior resto, `allocateProportionally`) e limitada ao aberto antigo.
 */
const scope = { tenantId: randomUUID(), companyId: randomUUID() };
const saleId = randomUUID();
const posSaleId = randomUUID();
const installmentId = randomUUID();
const WEDNESDAY_23 = '2026-12-23T13:00:00.000Z';

type Row = { status: string; dueDate: string; amountCents?: number; paidCents?: number };
/** Título do razão no fake: parcelas (com id) e, se alguma for renegociada, para onde ela foi. */
type FakeTitle = { id: string; rows: Array<Row & { id?: string; into?: FakeTitle | null }> };

const OLD_AMOUNT = 25000;

/**
 * Fake da transação do embrulho do PDV: responde às consultas do embrulho (venda espelho, lançamentos do PDV, fuso) e às do
 * Financeiro (ligação parcela → título novo, itens da renegociação com `open_cents`, parcelas do título), filtrando pelos ids que
 * a consulta pediu (parâmetro `string_to_array`), como o banco.
 */
function receivablesWith(newTitle: FakeTitle | null, old: { amountCents?: number; paidCents?: number } = {}): ReceivablesPort<DatabaseTransaction> {
  const links = new Map<string, string>();
  const items = new Map<string, Array<{ installment_id: string; open_cents: string }>>();
  const titles = new Map<string, Array<Record<string, unknown>>>();
  const oldAmount = old.amountCents ?? OLD_AMOUNT;
  const oldPaid = old.paidCents ?? 0;
  const register = (from: string, open: number, title: FakeTitle | null | undefined) => {
    if (!title) return;
    links.set(from, title.id);
    items.set(title.id, [...(items.get(title.id) ?? []), { installment_id: from, open_cents: String(open) }]);
    if (titles.has(title.id)) return;
    const count = title.rows.length;
    titles.set(title.id, title.rows.map((row, index) => {
      const id = row.id ?? randomUUID();
      const amount = row.amountCents ?? Math.floor(open / count) + (index === 0 ? open % count : 0);
      const paid = row.paidCents ?? (row.status === 'paga' ? amount : 0);
      if (row.status === 'renegociada') register(id, amount - paid, row.into);
      return { document_id: title.id, id, status: row.status, due_date: row.dueDate, amount_cents: String(amount), paid_cents: String(paid) };
    }));
  };
  register(installmentId, oldAmount - oldPaid, newTitle);
  const execute = async (query: SQL) => {
    const { sql: text, params } = new PgDialect().sqlToQuery(query);
    const asked = new Set(params.filter((param): param is string => typeof param === 'string').flatMap((param) => param.split(',')));
    if (text.includes('public.sales_documents')) return { rows: [{ id: params[2], internal_notes: posMirrorMarker(posSaleId) }] };
    if (text.includes('public.pos_finance_ledger_entries')) {
      return { rows: [{
        sale_id: params[2], payment_index: 0, record_id: null, amount_cents: String(oldAmount), installment_id: installmentId, installment_status: 'renegociada',
        installment_amount_cents: String(oldAmount), installment_paid_cents: String(oldPaid), installment_due_date: '2026-12-10',
      }] };
    }
    if (text.includes('public.fin_renegotiation_items') && text.includes('open_cents')) {
      return { rows: [...items].filter(([documentId]) => asked.has(documentId)).flatMap(([documentId, rows]) => rows.map((row) => ({ document_id: documentId, ...row }))) };
    }
    if (text.includes('public.fin_renegotiation_items')) {
      return { rows: [...links].filter(([from]) => asked.has(from)).map(([from, documentId]) => ({ installment_id: from, document_id: documentId })) };
    }
    if (text.includes('public.fin_installments')) return { rows: [...titles].filter(([documentId]) => asked.has(documentId)).flatMap(([, rows]) => rows) };
    if (text.includes('public.companies')) return { rows: [{ timezone: 'America/Sao_Paulo' }] };
    throw new Error(`consulta inesperada: ${text}`);
  };
  const tx = { execute } as unknown as DatabaseTransaction;
  const database = { withTenantScope: async (_scope: unknown, work: (tx: DatabaseTransaction) => unknown) => work(tx) } as unknown as DatabaseService;
  const noLink = { statusForSale: async () => [], openAmountForParty: async () => 0 } as unknown as ReceivablesPort<DatabaseTransaction>;
  return withPosLedgerReceivables(noLink, database, { now: () => new Date(WEDNESDAY_23) });
}

const title = (rows: FakeTitle['rows']): FakeTitle => ({ id: randomUUID(), rows });
const flat = (rows: Row[] | null): FakeTitle | null => (rows === null ? null : title(rows));

// Comissão de 1.500 centavos sobre a venda, liberada por recebimento.
const commission = { kind: 'venda', status: 'prevista', baseMode: 'recebimento', amountCents: 1500, paidCents: 0 } as const;

async function releasedFor(newTitle: FakeTitle | null, old: { amountCents?: number; paidCents?: number } = {}): Promise<number> {
  const statuses = await receivablesWith(newTitle, old).statusForSale(scope, saleId);
  return releasedCents(commission, statuses);
}

async function rowFor(newTitle: FakeTitle | null, old: { amountCents?: number; paidCents?: number } = {}) {
  const [row] = await receivablesWith(newTitle, old).statusForSale(scope, saleId);
  return row;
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
    // FIX-O21A (O-03, decisão D-O20-01): era `aberta` para sempre; a parte cancelada é descartada e o que foi pago decide (o pago
    // real em centavos vai no `paidCents`, ver os casos de comissão abaixo).
    { title: 'paga + cancelada → paga (O-03: a cancelada é descartada; o pago real decide a comissão)', rows: [{ status: 'paga', dueDate: '2026-12-01' }, { status: 'cancelada', dueDate: '2026-12-19' }], expected: 'paga' },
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
    expect(await releasedFor(flat([{ status: 'paga', dueDate: '2026-12-19' }, { status: 'paga', dueDate: '2027-01-19' }]))).toBe(1500);
  });

  it('título novo ainda em aberto (vencido): não libera', async () => {
    expect(await releasedFor(flat([{ status: 'aberta', dueDate: '2026-12-19' }]))).toBe(0);
  });

  it('título novo cancelado: não libera', async () => {
    expect(await releasedFor(flat([{ status: 'cancelada', dueDate: '2026-12-19' }]))).toBe(0);
  });

  it('título novo não achado: não libera (falha fechada)', async () => {
    expect(await releasedFor(null)).toBe(0);
  });
});

/* ------------------------------------------------------------------------------------------------
 * FIX-O21A (T-O20-01): a cadeia de renegociação, com leituras simuladas
 * ---------------------------------------------------------------------------------------------- */

type GraphTitle = Array<Omit<RenegotiationChainInstallment, 'amountCents' | 'paidCents'> & { amountCents?: number; paidCents?: number }>;

/** Leituras injetadas sobre um grafo em memória; `calls` registra quantas consultas cada nível fez. */
function graph(spec: { links: Record<string, string>; titles: Record<string, GraphTitle>; open?: Record<string, number> }): RenegotiationChainReads & { calls: string[] } {
  const calls: string[] = [];
  const titles = new Map(Object.entries(spec.titles).map(([documentId, rows]) => [documentId, rows.map((row): RenegotiationChainInstallment => {
    const amountCents = row.amountCents ?? 10000;
    return { ...row, amountCents, paidCents: row.paidCents ?? (row.status === 'paga' ? amountCents : 0) };
  })]));
  const items = new Map<string, RenegotiationChainItem[]>();
  for (const [from, documentId] of Object.entries(spec.links)) {
    items.set(documentId, [...(items.get(documentId) ?? []), { installmentId: from, openCents: spec.open?.[from] ?? 10000 }]);
  }
  return {
    calls,
    async into(ids) {
      calls.push(`into:${[...ids].sort().join(',')}`);
      return new Map(ids.filter((id) => spec.links[id] !== undefined).map((id) => [id, spec.links[id]!]));
    },
    async itemsOf(documentIds) {
      calls.push(`itemsOf:${[...documentIds].sort().join(',')}`);
      return new Map(documentIds.filter((id) => items.has(id)).map((id) => [id, items.get(id)!]));
    },
    async installmentsOf(documentIds) {
      calls.push(`installmentsOf:${[...documentIds].sort().join(',')}`);
      return new Map(documentIds.filter((id) => titles.has(id)).map((id) => [id, titles.get(id)!]));
    },
  };
}

const TODAY = '2026-12-23';
const paid = (id: string): GraphTitle[number] => ({ id, status: 'paga', dueDate: '2026-12-19' });
const overdue = (id: string): GraphTitle[number] => ({ id, status: 'aberta', dueDate: '2026-12-19' });
const onTime = (id: string): GraphTitle[number] => ({ id, status: 'aberta', dueDate: '2027-01-30' });
const renegotiated = (id: string): GraphTitle[number] => ({ id, status: 'renegociada', dueDate: '2026-12-10' });

/** Cadeia linear a → t1 → t2 → … → tN, com a última parcela como `last`. */
function chain(length: number, last: (id: string) => GraphTitle[number]) {
  const links: Record<string, string> = {};
  const titles: Record<string, GraphTitle> = {};
  let from = 'a';
  for (let level = 1; level <= length; level += 1) {
    const documentId = `t${level}`;
    links[from] = documentId;
    const id = `i${level}`;
    titles[documentId] = [level === length ? last(id) : renegotiated(id)];
    from = id;
  }
  return { links, titles };
}

describe('FIX-O21A (T-O20-01): a cadeia de renegociação é seguida até as folhas (resolveRenegotiationChains)', () => {
  it('limite fixo e exportado: 8 níveis', () => {
    expect(RENEGOTIATION_CHAIN_MAX_DEPTH).toBe(8);
  });

  it.each([
    { title: 'renegociada → C todo pago → paga', last: paid, expected: 'paga' },
    { title: 'renegociada → C com parcela vencida → vencida', last: overdue, expected: 'vencida' },
    { title: 'renegociada → C no prazo → aberta', last: onTime, expected: 'aberta' },
  ] as const)('$title (antes: vencida pela data da parcela renegociada de B)', async ({ last, expected }) => {
    const result = await resolveRenegotiationChains(['a'], graph(chain(2, last)), TODAY);
    expect(result.get('a')?.status).toBe(expected);
  });

  it('cadeia de 3 níveis (A→B→C→D, D pago) → paga', async () => {
    expect((await resolveRenegotiationChains(['a'], graph(chain(3, paid)), TODAY)).get('a')?.status).toBe('paga');
  });

  it('cadeia de 8 títulos, o último pago → paga; de 9 títulos → aberta (passou do limite: falha fechada)', async () => {
    expect((await resolveRenegotiationChains(['a'], graph(chain(8, paid)), TODAY)).get('a')?.status).toBe('paga');
    const nine = graph(chain(9, paid));
    expect((await resolveRenegotiationChains(['a'], nine, TODAY)).get('a')).toEqual({ status: 'aberta', receivedCents: 0 });
    // Nunca lê além do limite: 8 níveis de ligação, nenhum título t9.
    expect(nine.calls.filter((call) => call.startsWith('into:'))).toHaveLength(8);
    expect(nine.calls.some((call) => call.includes('t9'))).toBe(false);
  });

  it('ciclo (B→C→B) → aberta e não trava', async () => {
    const cycle = graph({
      links: { a: 'tb', b1: 'tc', c1: 'tb' },
      titles: { tb: [renegotiated('b1')], tc: [renegotiated('c1')] },
    });
    expect((await resolveRenegotiationChains(['a'], cycle, TODAY)).get('a')).toEqual({ status: 'aberta', receivedCents: 0 });
  });

  it('renegociada sem título novo no meio da cadeia → aberta (mesmo com a outra parcela do título paga)', async () => {
    const broken = graph({ links: { a: 'tb' }, titles: { tb: [paid('b1'), renegotiated('b2')] } });
    expect((await resolveRenegotiationChains(['a'], broken, TODAY)).get('a')?.status).toBe('aberta');
  });

  it('raiz sem título novo achado: fica fora do resultado (o chamador decide)', async () => {
    expect((await resolveRenegotiationChains(['a'], graph({ links: {}, titles: {} }), TODAY)).has('a')).toBe(false);
  });

  it('duas parcelas renegociadas no mesmo título novo: cada uma recebe só a parte dela (sem contar em dobro), em uma leitura por nível', async () => {
    const shared = graph({
      links: { a1: 'tb', a2: 'tb' }, open: { a1: 6000, a2: 4000 },
      titles: { tb: [{ id: 'b1', status: 'paga', dueDate: '2026-12-19', amountCents: 10000 }] },
    });
    const result = await resolveRenegotiationChains(['a1', 'a2'], shared, TODAY);
    expect(result.get('a1')).toEqual({ status: 'paga', receivedCents: 6000 });
    expect(result.get('a2')).toEqual({ status: 'paga', receivedCents: 4000 });
    expect(shared.calls).toEqual(['into:a1,a2', 'itemsOf:tb', 'installmentsOf:tb']);
  });

  it('título novo com parte paga e parte renegociada de novo (paga no terceiro): paga, recebido inteiro', async () => {
    const mixed = graph({
      links: { a: 'tb', b2: 'tc' }, open: { a: 10000, b2: 5000 },
      titles: {
        tb: [{ id: 'b1', status: 'paga', dueDate: '2026-12-19', amountCents: 5000 }, { id: 'b2', status: 'renegociada', dueDate: '2026-12-10', amountCents: 5000 }],
        tc: [{ id: 'c1', status: 'paga', dueDate: '2026-12-21', amountCents: 5000 }],
      },
    });
    expect((await resolveRenegotiationChains(['a'], mixed, TODAY)).get('a')).toEqual({ status: 'paga', receivedCents: 10000 });
  });
});

describe('FIX-O21A (T-O20-06 / D-O20-01): o recebido do título novo, rateado por open_cents e limitado ao aberto antigo', () => {
  it('desconto: aberto 4000, título novo de 3000 quitado → recebido 3000 (não 4000)', async () => {
    const discount = graph({ links: { a: 'tb' }, open: { a: 4000 }, titles: { tb: [{ id: 'b1', status: 'paga', dueDate: '2026-12-19', amountCents: 3000 }] } });
    expect((await resolveRenegotiationChains(['a'], discount, TODAY)).get('a')).toEqual({ status: 'paga', receivedCents: 3000 });
  });

  it('juros: aberto 4000, título novo de 4400 quitado → recebido 4000 (juros não aumentam a comissão)', async () => {
    const interest = graph({ links: { a: 'tb' }, open: { a: 4000 }, titles: { tb: [{ id: 'b1', status: 'paga', dueDate: '2026-12-19', amountCents: 4400 }] } });
    expect((await resolveRenegotiationChains(['a'], interest, TODAY)).get('a')).toEqual({ status: 'paga', receivedCents: 4000 });
  });

  it('título novo pago em parte (parcial no prazo) → aberta, recebido = o principal abatido', async () => {
    const partial = graph({ links: { a: 'tb' }, open: { a: 4000 }, titles: { tb: [{ id: 'b1', status: 'parcial', dueDate: '2027-01-30', amountCents: 4000, paidCents: 1500 }] } });
    expect((await resolveRenegotiationChains(['a'], partial, TODAY)).get('a')).toEqual({ status: 'aberta', receivedCents: 1500 });
  });

  it('O-03: título novo com uma parcela paga e outra cancelada → paga, recebido só a parte paga', async () => {
    const o3 = graph({
      links: { a: 'tb' }, open: { a: 4000 },
      titles: { tb: [{ id: 'b1', status: 'paga', dueDate: '2026-12-19', amountCents: 2000 }, { id: 'b2', status: 'cancelada', dueDate: '2027-01-19', amountCents: 2000 }] },
    });
    expect((await resolveRenegotiationChains(['a'], o3, TODAY)).get('a')).toEqual({ status: 'paga', receivedCents: 2000 });
  });

  // Maior resto (`allocateProportionally`): pisos 3333/3332/3332 (soma 9997); os 2 centavos vão aos maiores restos (6667 de a2 e
  // de a3, contra 6666 de a1) → 3333/3333/3333. Sem perder centavo e sem depender da ordem de chegada.
  it('rateio determinístico sem perder centavo: 3 parcelas (3334/3333/3333) num título de 9999 quitado → 3333/3333/3333 (soma 9999)', async () => {
    const three = graph({
      links: { a1: 'tb', a2: 'tb', a3: 'tb' }, open: { a1: 3334, a2: 3333, a3: 3333 },
      titles: { tb: [{ id: 'b1', status: 'paga', dueDate: '2026-12-19', amountCents: 9999 }] },
    });
    const result = await resolveRenegotiationChains(['a1', 'a2', 'a3'], three, TODAY);
    const received = ['a1', 'a2', 'a3'].map((id) => result.get(id)!.receivedCents);
    expect(received).toEqual([3333, 3333, 3333]);
    expect(received.reduce((sum, value) => sum + value, 0)).toBe(9999);
    // Pedindo só uma parcela, o rateio continua sobre TODOS os itens do título (a mesma parte).
    expect((await resolveRenegotiationChains(['a1'], three, TODAY)).get('a1')?.receivedCents).toBe(3333);
  });

  it('desconto na cadeia: 10000 → 8000 (pago) … renegociado de novo sem desconto → recebido 8000', async () => {
    const chained = graph({
      links: { a: 'tb', b1: 'tc' }, open: { a: 10000, b1: 8000 },
      titles: { tb: [{ id: 'b1', status: 'renegociada', dueDate: '2026-12-10', amountCents: 8000 }], tc: [{ id: 'c1', status: 'paga', dueDate: '2026-12-21', amountCents: 8000 }] },
    });
    expect((await resolveRenegotiationChains(['a'], chained, TODAY)).get('a')).toEqual({ status: 'paga', receivedCents: 8000 });
  });
});

describe('FIX-O21A (T-O20-06 / D-O20-01): comissão por recebimento libera pelo valor efetivamente recebido (embrulho do PDV)', () => {
  it('sem desconto: continua liberando 100% (1500 de 1500)', async () => {
    expect(await releasedFor(flat([{ status: 'paga', dueDate: '2026-12-19' }]))).toBe(1500);
  });

  it('desconto de 5000 (título novo de 20000 quitado): pago 20000 e libera 1200 de 1500 (antes: pago 25000 e 1500)', async () => {
    const discounted = flat([{ status: 'paga', dueDate: '2026-12-19', amountCents: 20000 }]);
    expect(await rowFor(discounted)).toMatchObject({ status: 'paga', amountCents: 25000, paidCents: 20000 });
    expect(await releasedFor(discounted)).toBe(1200);
  });

  it('juros (título novo de 27500 quitado): pago limitado a 25000, libera 1500', async () => {
    const withInterest = flat([{ status: 'paga', dueDate: '2026-12-19', amountCents: 27500 }]);
    expect(await rowFor(withInterest)).toMatchObject({ status: 'paga', paidCents: 25000 });
    expect(await releasedFor(withInterest)).toBe(1500);
  });

  it('pago antigo conta: parcela de 25000 com 5000 pagos antes, aberto 20000 renegociado sem desconto e quitado → pago 25000', async () => {
    const row = await rowFor(flat([{ status: 'paga', dueDate: '2026-12-19', amountCents: 20000 }]), { paidCents: 5000 });
    expect(row).toMatchObject({ status: 'paga', amountCents: 25000, paidCents: 25000 });
  });

  it('título novo pago em parte (parcial no prazo): aberta com o pago real (10000) e libera 600 (antes: 0)', async () => {
    const partial = flat([{ status: 'parcial', dueDate: '2027-01-30', amountCents: 25000, paidCents: 10000 }]);
    expect(await rowFor(partial)).toMatchObject({ status: 'aberta', paidCents: 10000 });
    expect(await releasedFor(partial)).toBe(600);
  });

  it('O-03: título novo com uma parcela paga (12500) e outra cancelada: paga com pago 12500, libera 750 (antes: aberta, 0)', async () => {
    const o3 = flat([{ status: 'paga', dueDate: '2026-12-19', amountCents: 12500 }, { status: 'cancelada', dueDate: '2027-01-19', amountCents: 12500 }]);
    expect(await rowFor(o3)).toMatchObject({ status: 'paga', paidCents: 12500 });
    expect(await releasedFor(o3)).toBe(750);
  });

  it('título novo todo cancelado: continua cancelada com pago 0 (não libera)', async () => {
    expect(await rowFor(flat([{ status: 'cancelada', dueDate: '2026-12-19' }]))).toMatchObject({ status: 'cancelada', paidCents: 0 });
  });
});

describe('FIX-O21A (T-O20-01): venda do PDV renegociada duas vezes (embrulho)', () => {
  it('terceiro título quitado: paga com pago 25000 e a comissão libera inteira (antes: vencida e 0)', async () => {
    const third = title([{ status: 'paga', dueDate: '2026-12-21' }]);
    const second = title([{ status: 'renegociada', dueDate: '2026-12-15', into: third }]);
    expect(await rowFor(second)).toMatchObject({ status: 'paga', amountCents: 25000, paidCents: 25000, receivableId: installmentId });
    expect(await releasedFor(second)).toBe(1500);
  });

  it('terceiro título vencido: vencida, não libera', async () => {
    const third = title([{ status: 'aberta', dueDate: '2026-12-19' }]);
    expect(await rowFor(title([{ status: 'renegociada', dueDate: '2026-12-15', into: third }]))).toMatchObject({ status: 'vencida', paidCents: 0 });
  });

  it('terceiro título no prazo: aberta (antes: vencida pela data do segundo)', async () => {
    const third = title([{ status: 'aberta', dueDate: '2027-01-30' }]);
    expect(await rowFor(title([{ status: 'renegociada', dueDate: '2026-12-15', into: third }]))).toMatchObject({ status: 'aberta', paidCents: 0 });
  });

  it('segundo título renegociado sem terceiro achado: aberta e não libera (falha fechada)', async () => {
    const row = await rowFor(title([{ status: 'renegociada', dueDate: '2026-12-15', into: null }]));
    expect(row).toMatchObject({ status: 'aberta', paidCents: 0 });
  });
});

/*
 * FIX-O22A (T-O21-01 / R11-B-01, decisão D-O20-01 estendida ao pagamento parcial): só o PRINCIPAL conta como recebido. Antes, o
 * recebido do título novo inteiro era rateado pelo `open_cents` e só limitado ao aberto antigo: com o título novo pago em parte, a
 * parte de juros/multa de cada pagamento contava como principal e adiantava a comissão. Agora, quando o título novo vale mais que a
 * soma dos abertos (juros/multa), o recebido é primeiro dividido entre principal e acréscimo (`allocateProportionally`) e só o
 * principal segue para o rateio. Desconto ou valor igual: como antes.
 */
describe('FIX-O22A (T-O21-01): juros da renegociação nunca contam como recebido, nem em pagamento parcial', () => {
  const interestTitle = (second: GraphTitle[number]) => graph({
    links: { a: 'tb' }, open: { a: 4000 },
    titles: { tb: [{ id: 'b1', status: 'paga', dueDate: '2026-12-19', amountCents: 2200 }, { ...second, amountCents: 2200 }] },
  });

  it('aberto 4000, título novo de 4400 em 2 de 2200, uma paga → recebido 2000 (antes 2200), aberta', async () => {
    expect((await resolveRenegotiationChains(['a'], interestTitle(onTime('b2')), TODAY)).get('a')).toEqual({ status: 'aberta', receivedCents: 2000 });
  });

  it('as duas pagas (quitação) → recebido 4000, paga (o principal inteiro, como antes)', async () => {
    expect((await resolveRenegotiationChains(['a'], interestTitle(paid('b2')), TODAY)).get('a')).toEqual({ status: 'paga', receivedCents: 4000 });
  });

  it('juros no meio da cadeia: A 4000 → B 4400 (b1 2200 paga, b2 2200 renegociada sem juros em C) → C aberto: recebido 2000 (antes 2200); C pago: 4000', async () => {
    const middle = (last: GraphTitle[number]) => graph({
      links: { a: 'tb', b2: 'tc' }, open: { a: 4000, b2: 2200 },
      titles: {
        tb: [{ id: 'b1', status: 'paga', dueDate: '2026-12-19', amountCents: 2200 }, { id: 'b2', status: 'renegociada', dueDate: '2026-12-10', amountCents: 2200 }],
        tc: [{ ...last, amountCents: 2200 }],
      },
    });
    expect((await resolveRenegotiationChains(['a'], middle(onTime('c1')), TODAY)).get('a')).toEqual({ status: 'aberta', receivedCents: 2000 });
    expect((await resolveRenegotiationChains(['a'], middle(paid('c1')), TODAY)).get('a')).toEqual({ status: 'paga', receivedCents: 4000 });
  });

  it('juros com duas parcelas antigas no mesmo título: só o principal é rateado (6000/4000 → título de 11000 pago em 5500 → 3000/2000)', async () => {
    const shared = graph({
      links: { a1: 'tb', a2: 'tb' }, open: { a1: 6000, a2: 4000 },
      titles: { tb: [{ id: 'b1', status: 'paga', dueDate: '2026-12-19', amountCents: 5500 }, { id: 'b2', status: 'aberta', dueDate: '2027-01-30', amountCents: 5500 }] },
    });
    const result = await resolveRenegotiationChains(['a1', 'a2'], shared, TODAY);
    expect([result.get('a1')?.receivedCents, result.get('a2')?.receivedCents]).toEqual([3000, 2000]);
  });

  it('embrulho do PDV: parcela de 4000 renegociada em 2 de 2200, uma paga → pago 2000 e a comissão de 1000 libera 500 (antes 2200 e 550)', async () => {
    const partial = flat([{ status: 'paga', dueDate: '2026-12-19', amountCents: 2200 }, { status: 'aberta', dueDate: '2027-01-30', amountCents: 2200 }]);
    const statuses = await receivablesWith(partial, { amountCents: 4000 }).statusForSale(scope, saleId);
    expect(statuses).toMatchObject([{ status: 'aberta', amountCents: 4000, paidCents: 2000 }]);
    expect(releasedCents({ ...commission, amountCents: 1000 }, statuses)).toBe(500);
  });

  it('embrulho do PDV: quitado o título de 4400 → pago 4000 e libera os 1000 (a quitação não muda)', async () => {
    const settled = flat([{ status: 'paga', dueDate: '2026-12-19', amountCents: 2200 }, { status: 'paga', dueDate: '2027-01-19', amountCents: 2200 }]);
    const statuses = await receivablesWith(settled, { amountCents: 4000 }).statusForSale(scope, saleId);
    expect(statuses).toMatchObject([{ status: 'paga', amountCents: 4000, paidCents: 4000 }]);
    expect(releasedCents({ ...commission, amountCents: 1000 }, statuses)).toBe(1000);
  });
});

/*
 * FIX-O22A (T-O21-04 / R11-O-02): o PDV zerava o dinheiro que entrou antes de uma cadeia cujo final foi cancelado; o adaptador conta
 * `min(valor, pago antes + recebido)`. Agora os dois usam a mesma função (`renegotiatedPaidCents`). O STATUS não muda.
 */
describe('FIX-O22A (T-O21-04): pago da parcela renegociada com o título novo cancelado (embrulho do PDV)', () => {
  it('parcela de 4000 com 1000 pagos antes, renegociada num título de 3000 todo cancelado → cancelada com pago 1000 (antes 0)', async () => {
    const row = await rowFor(flat([{ status: 'cancelada', dueDate: '2026-12-19' }]), { amountCents: 4000, paidCents: 1000 });
    expect(row).toMatchObject({ status: 'cancelada', amountCents: 4000, paidCents: 1000 });
  });

  it('título novo não achado com 1000 pagos antes: continua cancelada (decisão da O19) e o pago é o de antes (1000)', async () => {
    expect(await rowFor(null, { amountCents: 4000, paidCents: 1000 })).toMatchObject({ status: 'cancelada', paidCents: 1000 });
  });

  it('sem pago antes, nada muda: título novo todo cancelado e título não achado → pago 0', async () => {
    expect(await rowFor(flat([{ status: 'cancelada', dueDate: '2026-12-19' }]))).toMatchObject({ status: 'cancelada', paidCents: 0 });
    expect(await rowFor(null)).toMatchObject({ status: 'cancelada', paidCents: 0 });
  });
});
