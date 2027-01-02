import { randomUUID } from 'node:crypto';

import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { posMirrorMarker } from '../api/src/commissions/pos-commission.bridge.js';
import { LedgerReceivablesAdapter, inMemoryLedgerReceivables, renegotiatedPaidCents } from '../api/src/finance/ledger-receivables.adapter.js';
import { withPosLedgerReceivables } from '../api/src/pos/pos-ledger-receivables.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../api/src/database/index.js';
import type { InMemoryLedgerReceivables, LedgerReceivablesDeps, RenegotiationChainInstallment, RenegotiationChainItem } from '../api/src/finance/ledger-receivables.adapter.js';
import type { ReceivablesPort } from '../api/src/sales/index.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * FIX-O22A (T-O21-02 / R11-B-02): no adaptador da venda com vínculo da C5, `installmentsOf` da cadeia de renegociação lia UM título
 * por vez com `findDocument` (no Postgres, 5 consultas por título: documento, rateios, parcelas, baixas, anexos). Agora usa a leitura
 * em lote `renegotiationInstallments` da interface `LedgerReceivablesStore` (no Postgres, uma consulta por nível, a mesma do PDV).
 *
 * FIX-O22A (T-O21-04 / R11-O-02): o PDV zerava o dinheiro que entrou antes de uma cadeia cujo final foi cancelado; o adaptador
 * contava. Agora os dois usam a mesma função (`renegotiatedPaidCents` = min(valor, pago antes + recebido)); o status não muda.
 */

/* ------------------------------------------------------------------------------------------------
 * T-O21-02: contador de consultas da cadeia (adaptador sobre o razão em memória)
 * ---------------------------------------------------------------------------------------------- */

const scope = { tenantId: 'tenant-o22a', companyId: 'empresa-o22a' };
const tx = { scope };
const SALE = '11111111-1111-4111-8111-111111111111';
const PARTY = '22222222-2222-4222-8222-222222222222';
const ITEM = '33333333-3333-4333-8333-333333333333';
const now = () => new Date('2026-12-23T13:00:00.000Z');

/** Venda de 40,00 renegociada em cadeia `levels` vezes (a 1ª pela venda, as outras pelo Financeiro); o último título no prazo. */
async function chainOf(levels: number): Promise<{ env: InMemoryLedgerReceivables; lastInstallmentId: string }> {
  const env = inMemoryLedgerReceivables({ now });
  await env.setup.provisionDefaults(scope);
  env.parties.add(scope, { id: PARTY, kind: 'pf', documentKind: 'cpf' });
  const category = (await env.setup.saveCategory(null, scope, { name: 'Vendas SINTETICO', kind: 'receita', dreGroup: 'receita_bruta' }, 'dono')).id;
  const sale: SalesDocument = {
    id: SALE, kind: 'venda', number: 9, status: 'confirmada', partyId: PARTY, issueDate: '2026-11-01', financeCategoryId: category,
    items: [{ id: 'linha-1', itemId: ITEM, description: 'Serviço SINTETICO', quantity: '1', unitPriceCents: 4000, lineTotalCents: 4000, allocatedDiscountCents: 0 }],
    discount: { type: 'valor', value: 0 }, freightCents: 0, otherCostsCents: 0,
    totals: { itemsCents: 4000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 4000 },
    installments: [{ number: 1, dueDate: '2026-12-01', amountCents: 4000, method: 'boleto' }],
    origin: 'manual', ownerId: 'user-vendedor', isDemo: false, createdAt: '2026-11-01T12:00:00.000Z', updatedAt: '2026-11-01T12:00:00.000Z',
  };
  const { receivableIds } = await env.adapter.createForSale(tx, { sale, party: { id: PARTY, name: 'Ana SINTETICO' }, effectKey: `sale:${SALE}:receivables` });
  let view = await env.adapter.renegotiateForSale(tx, {
    saleId: SALE, installmentIds: [receivableIds[0]!], adjustmentCents: 0, reason: 'Novo prazo SINTETICO',
    installments: [{ dueDate: '2027-03-01', amountCents: 4000 }], idempotencyKey: 'o22a-cadeia-1',
  });
  for (let level = 2; level <= levels; level += 1) {
    view = await env.service.renegotiate(tx, { actorId: 'financeiro', access: 'system', via: 'api' }, scope, {
      installmentIds: [view.installments[0]!.id], adjustmentCents: 0, reason: 'De novo SINTETICO',
      installments: [{ dueDate: '2027-03-01', amountCents: 4000 }], idempotencyKey: `o22a-cadeia-${level}`,
    });
  }
  return { env, lastInstallmentId: view.installments[0]!.id };
}

const STORE_READS = ['links', 'installmentDocuments', 'renegotiatedInto', 'renegotiationItems', 'renegotiationInstallments'] as const;

/**
 * Conta, numa leitura `statusForSale`: as chamadas de cada leitura do armazenamento (no Postgres, cada uma é UMA consulta) e as
 * chamadas a `ledger.findDocument` feitas DIRETO pelo adaptador (no Postgres, 5 consultas cada). As que o armazenamento em memória
 * faz por dentro (ele imita o banco com o razão em memória) não contam: no Postgres não existem.
 */
function instrument(env: InMemoryLedgerReceivables) {
  const calls = new Map<string, number[]>();
  let inside = 0;
  let direct = 0;
  const store = env.store as unknown as Record<string, unknown>;
  for (const name of STORE_READS) {
    const original = store[name];
    if (typeof original !== 'function') continue;
    store[name] = async (...args: unknown[]) => {
      const ids = args[2];
      calls.set(name, [...(calls.get(name) ?? []), Array.isArray(ids) ? ids.length : 1]);
      inside += 1;
      try {
        return await (original as (...rest: unknown[]) => Promise<unknown>).apply(env.store, args);
      } finally {
        inside -= 1;
      }
    };
  }
  const findDocument = env.ledger.findDocument.bind(env.ledger);
  env.ledger.findDocument = async (...args: Parameters<typeof findDocument>) => {
    if (inside === 0) direct += 1;
    return findDocument(...args);
  };
  return { calls, direct: () => direct };
}

describe('FIX-O22A (T-O21-02): a cadeia de renegociação do adaptador lê as parcelas em lote, uma vez por nível', () => {
  it('cadeia de 8 títulos: renegotiationInstallments 8 vezes (um título por nível); findDocument direto não cresce por título', async () => {
    const one = await chainOf(1);
    const eight = await chainOf(8);
    const countOne = instrument(one.env);
    const countEight = instrument(eight.env);
    expect((await one.env.adapter.statusForSale(scope, SALE))[0]).toMatchObject({ status: 'aberta', amountCents: 4000, paidCents: 0 });
    expect((await eight.env.adapter.statusForSale(scope, SALE))[0]).toMatchObject({ status: 'aberta', amountCents: 4000, paidCents: 0 });

    // Uma leitura por nível, em lote: 8 níveis → 8 chamadas de cada leitura da cadeia (no Postgres: 3 consultas por nível, 24).
    expect(countEight.calls.get('renegotiationInstallments')).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
    expect(countEight.calls.get('renegotiatedInto')).toHaveLength(8);
    expect(countEight.calls.get('renegotiationItems')).toHaveLength(8);
    expect(countOne.calls.get('renegotiationInstallments')).toEqual([1]);
    // O adaptador não lê título nenhum um a um, nem o da parcela da venda: todas as parcelas vêm em lote.
    expect(countEight.direct()).toBe(0);
    expect(countOne.direct()).toBe(0);
  });

  it('o resultado não muda: quitado o 8º título, a parcela da venda fica paga com 4000', async () => {
    const { env, lastInstallmentId } = await chainOf(8);
    const account = (await env.setup.listBankAccounts(null, scope)).find((row) => row.isDefault)!.id;
    await env.service.settle(tx, { actorId: 'financeiro', access: 'system', via: 'api' }, scope, {
      installmentId: lastInstallmentId, paidOn: '2026-12-23', bankAccountId: account, method: 'pix', source: 'manual',
      fineCents: 0, interestCents: 0, idempotencyKey: 'o22a-baixa-cadeia-8',
    });
    expect((await env.adapter.statusForSale(scope, SALE, tx))[0]).toMatchObject({ status: 'paga', amountCents: 4000, paidCents: 4000 });
  });

  it('memória e Postgres na mesma forma: ids em minúsculas e parcelas na ordem do número', async () => {
    const { env } = await chainOf(2);
    const links = await env.store.links(tx, scope, SALE);
    const into = await env.store.renegotiatedInto(tx, scope, [links[0]!.finInstallmentId!]);
    const documentId = [...into.values()][0]!;
    const result = await env.store.renegotiationInstallments(tx, scope, [documentId.toUpperCase(), 'nao-e-uuid']);
    expect([...result.keys()]).toEqual([documentId.toLowerCase()]);
    expect(result.get(documentId.toLowerCase())).toEqual([expect.objectContaining({ status: 'renegociada', amountCents: 4000, paidCents: 0 })]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * T-O21-04: o mesmo grafo pelos dois caminhos (embrulho do PDV e adaptador da venda com vínculo)
 * ---------------------------------------------------------------------------------------------- */

type Row = { name: string; status: RenegotiationChainInstallment['status']; dueDate: string; amountCents: number; paidCents?: number };
interface Graph {
  oldAmount: number;
  oldPaid: number;
  /** parcela → título novo ('root' é a parcela da venda). */
  links: Record<string, string>;
  titles: Record<string, Row[]>;
  /** aberto de cada parcela antiga na renegociação (padrão: valor − pago). */
  open?: Record<string, number>;
}

const UUID = new Map<string, string>();
const idOf = (name: string) => {
  if (!UUID.has(name)) UUID.set(name, randomUUID());
  return UUID.get(name)!;
};

/** O grafo em mapas, com ids UUID por nome (os dois caminhos leem os mesmos dados). */
function maps(graph: Graph, prefix: string) {
  const id = (name: string) => idOf(`${prefix}:${name}`);
  const rowsByName = new Map<string, Row>();
  for (const rows of Object.values(graph.titles)) for (const row of rows) rowsByName.set(row.name, row);
  const openOf = (name: string) => graph.open?.[name] ?? (name === 'root' ? graph.oldAmount - graph.oldPaid
    : rowsByName.get(name)!.amountCents - (rowsByName.get(name)!.paidCents ?? 0));
  const into = new Map(Object.entries(graph.links).map(([from, documentName]) => [id(from), id(documentName)] as const));
  const items = new Map<string, RenegotiationChainItem[]>();
  for (const [from, documentName] of Object.entries(graph.links)) {
    items.set(id(documentName), [...(items.get(id(documentName)) ?? []), { installmentId: id(from), openCents: openOf(from) }]);
  }
  const installments = new Map(Object.entries(graph.titles).map(([documentName, rows]) => [id(documentName), rows.map((row): RenegotiationChainInstallment => ({
    id: id(row.name), status: row.status, dueDate: row.dueDate, amountCents: row.amountCents, paidCents: row.paidCents ?? (row.status === 'paga' ? row.amountCents : 0),
  }))] as const));
  return { root: id('root'), rootDocument: id('venda'), into, items, installments };
}

const pick = <T>(map: ReadonlyMap<string, T>, ids: readonly string[]) => new Map(ids.map((key) => key.toLowerCase()).filter((key) => map.has(key)).map((key) => [key, map.get(key)!]));

/** Caminho 1: embrulho da venda do PDV (sem vínculo da C5), sobre uma transação falsa que responde às consultas do Postgres. */
async function viaPos(graph: Graph, prefix: string) {
  const data = maps(graph, prefix);
  const execute = async (query: SQL) => {
    const { sql: text, params } = new PgDialect().sqlToQuery(query);
    const asked = params.filter((param): param is string => typeof param === 'string').flatMap((param) => param.split(','));
    if (text.includes('public.sales_documents')) return { rows: [{ id: params[2], internal_notes: posMirrorMarker(randomUUID()) }] };
    if (text.includes('public.pos_finance_ledger_entries')) {
      return { rows: [{
        sale_id: params[2], payment_index: 0, record_id: null, amount_cents: String(graph.oldAmount), installment_id: data.root, installment_status: 'renegociada',
        installment_amount_cents: String(graph.oldAmount), installment_paid_cents: String(graph.oldPaid), installment_due_date: '2026-12-10',
      }] };
    }
    if (text.includes('public.fin_renegotiation_items') && text.includes('open_cents')) {
      return { rows: [...pick(data.items, asked)].flatMap(([documentId, rows]) => rows.map((row) => ({ document_id: documentId, installment_id: row.installmentId, open_cents: String(row.openCents) }))) };
    }
    if (text.includes('public.fin_renegotiation_items')) {
      return { rows: [...pick(data.into, asked)].map(([from, documentId]) => ({ installment_id: from, document_id: documentId })) };
    }
    if (text.includes('public.fin_installments')) {
      return { rows: [...pick(data.installments, asked)].flatMap(([documentId, rows]) => rows.map((row) => ({
        document_id: documentId, id: row.id, status: row.status, due_date: row.dueDate, amount_cents: String(row.amountCents), paid_cents: String(row.paidCents),
      }))) };
    }
    if (text.includes('public.companies')) return { rows: [{ timezone: 'America/Sao_Paulo' }] };
    throw new Error(`consulta inesperada: ${text}`);
  };
  const fakeTx = { execute } as unknown as DatabaseTransaction;
  const database = { withTenantScope: async (_scope: unknown, work: (inner: DatabaseTransaction) => unknown) => work(fakeTx) } as unknown as DatabaseService;
  const noLink = { statusForSale: async () => [], openAmountForParty: async () => 0 } as unknown as ReceivablesPort<DatabaseTransaction>;
  const [row] = await withPosLedgerReceivables(noLink, database, { now }).statusForSale(scope, randomUUID());
  return row!;
}

/** Caminho 2: adaptador do razão (venda com vínculo da C5), com o armazenamento e o razão respondendo do mesmo grafo. */
async function viaAdapter(graph: Graph, prefix: string) {
  const data = maps(graph, prefix);
  const rootRow = { id: data.root, documentId: data.rootDocument, status: 'renegociada', dueDate: '2026-12-10', amountCents: graph.oldAmount, paidCents: graph.oldPaid };
  const store = {
    links: async () => [{ installment: 1, finInstallmentId: data.root, workspaceRecordId: null, effectKey: 'efeito-o22a' }],
    installmentDocuments: async () => new Map([[data.root, data.rootDocument]]),
    renegotiatedInto: async (_tx: unknown, _scope: unknown, ids: readonly string[]) => pick(data.into, ids),
    renegotiationItems: async (_tx: unknown, _scope: unknown, ids: readonly string[]) => pick(data.items, ids),
    renegotiationInstallments: async (_tx: unknown, _scope: unknown, ids: readonly string[]) => pick(data.installments, ids),
  };
  // O razão também responde pelos títulos da cadeia (o caminho antigo, título por título, leria daqui o mesmo dado).
  const ledger = {
    findDocument: async (_tx: unknown, _scope: unknown, documentId: string) => (documentId === data.rootDocument ? { installments: [rootRow] }
      : data.installments.has(documentId) ? { installments: data.installments.get(documentId) } : null),
    readInstallments: async () => [rootRow],
  };
  const adapter = new LedgerReceivablesAdapter<unknown>({
    store, ledger, setup: {}, service: {}, transaction: (_scope: unknown, work: (inner: unknown) => Promise<unknown>) => work({}),
    actorAccess: async () => 'system', now,
  } as unknown as LedgerReceivablesDeps<unknown>);
  const [row] = await adapter.statusForSale(scope, SALE);
  return row!;
}

const due = '2027-01-30';
/** Cadeia linear root → t1 → … → tN, cada título com uma parcela de 4000; a última com `last`. */
function linear(length: number, last: Omit<Row, 'name' | 'amountCents'>): Pick<Graph, 'links' | 'titles'> {
  const links: Record<string, string> = {};
  const titles: Record<string, Row[]> = {};
  let from = 'root';
  for (let level = 1; level <= length; level += 1) {
    links[from] = `t${level}`;
    titles[`t${level}`] = [level === length ? { name: `i${level}`, amountCents: 4000, ...last } : { name: `i${level}`, status: 'renegociada', dueDate: '2026-12-15', amountCents: 4000 }];
    from = `i${level}`;
  }
  return { links, titles };
}

describe('FIX-O22A (T-O21-04): PDV e adaptador dão o mesmo pago para o mesmo grafo', () => {
  it.each([
    { title: 'título novo quitado', graph: { oldAmount: 4000, oldPaid: 0, ...linear(1, { status: 'paga', dueDate: '2026-12-19' }) }, paid: 4000 },
    { title: 'título novo pago em parte', graph: { oldAmount: 4000, oldPaid: 0, ...linear(1, { status: 'parcial', dueDate: due, paidCents: 1500 }) }, paid: 1500 },
    { title: 'título novo cancelado com 1000 pagos antes (PDV: antes 0)', graph: { oldAmount: 4000, oldPaid: 1000, links: { root: 'tb' }, titles: { tb: [{ name: 'b1', status: 'cancelada', dueDate: due, amountCents: 3000 }] } }, paid: 1000 },
    { title: 'título novo não achado com 1000 pagos antes (PDV: antes 0)', graph: { oldAmount: 4000, oldPaid: 1000, links: {}, titles: {} }, paid: 1000 },
    { title: 'ciclo (B→C→B) com 500 pagos antes', graph: { oldAmount: 4000, oldPaid: 500, links: { root: 'tb', b1: 'tc', c1: 'tb' },
      titles: { tb: [{ name: 'b1', status: 'renegociada', dueDate: '2026-12-15', amountCents: 3500 }], tc: [{ name: 'c1', status: 'renegociada', dueDate: '2026-12-16', amountCents: 3500 }] } }, paid: 500 },
    { title: 'profundidade 9 (passa do limite), último pago', graph: { oldAmount: 4000, oldPaid: 0, ...linear(9, { status: 'paga', dueDate: '2026-12-19' }) }, paid: 0 },
    { title: 'juros, uma de duas parcelas paga (T-O21-01)', graph: { oldAmount: 4000, oldPaid: 0, links: { root: 'tb' },
      titles: { tb: [{ name: 'b1', status: 'paga', dueDate: '2026-12-19', amountCents: 2200 }, { name: 'b2', status: 'aberta', dueDate: due, amountCents: 2200 }] } }, paid: 2000 },
  ] as const)('$title → pago $paid nos dois caminhos', async ({ title, graph, paid }) => {
    const pos = await viaPos(graph as Graph, title);
    const ledger = await viaAdapter(graph as Graph, title);
    expect(pos.paidCents).toBe(paid);
    expect(ledger.paidCents).toBe(paid);
    expect(pos.amountCents).toBe(ledger.amountCents);
  });

  it('o status não muda: título novo cancelado → cancelada nos dois; não achado → cancelada no PDV e aberta no adaptador (decisão da O19)', async () => {
    const cancelled: Graph = { oldAmount: 4000, oldPaid: 1000, links: { root: 'tb' }, titles: { tb: [{ name: 'b1', status: 'cancelada', dueDate: due, amountCents: 3000 }] } };
    expect((await viaPos(cancelled, 'status-cancelada')).status).toBe('cancelada');
    expect((await viaAdapter(cancelled, 'status-cancelada')).status).toBe('cancelada');
    const missing: Graph = { oldAmount: 4000, oldPaid: 1000, links: {}, titles: {} };
    expect((await viaPos(missing, 'status-sem-titulo')).status).toBe('cancelada');
    expect((await viaAdapter(missing, 'status-sem-titulo')).status).toBe('aberta');
  });

  it('a função única: min(valor, pago antes + recebido), sem negativo', () => {
    expect(renegotiatedPaidCents({ amountCents: 4000, paidBeforeCents: 1000, receivedCents: 0 })).toBe(1000);
    expect(renegotiatedPaidCents({ amountCents: 4000, paidBeforeCents: 1000, receivedCents: 3000 })).toBe(4000);
    expect(renegotiatedPaidCents({ amountCents: 4000, paidBeforeCents: 1000, receivedCents: 3500 })).toBe(4000);
    expect(renegotiatedPaidCents({ amountCents: 4000, paidBeforeCents: -5, receivedCents: -7 })).toBe(0);
  });
});
