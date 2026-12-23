import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import {
  POS_SALES_REPORT_CSV_HEADER,
  POS_SALES_REPORT_MAX_DAYS,
  POS_SALES_REPORT_MAX_SALES,
  POS_SALES_REPORT_PRODUCT_LIMIT,
  PosSalesReportService,
  PostgresPosSalesReportReader,
  posSalesReportCsv,
} from '../api/src/pos/reports/index.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService } from '../api/src/database/index.js';
import type {
  PosReportItemRow, PosReportPaymentRow, PosReportSaleRow, PosSalesReportReadQuery, PosSalesReportReadResult, PosSalesReportReader, PosSalesReportScope,
} from '../api/src/pos/reports/index.js';

/*
 * F5-R1: relatório de vendas do caixa calculado no SERVIDOR (substitui a antiga aba "Relatórios" do PDV, que somava no navegador e saiu na
 * F5-L1). Serviço (somas em centavos inteiros, cancelada fora dos totais válidos, troco descontado do dinheiro, desconto do cabeçalho
 * rateado nos produtos, "só os seus") e SQL do leitor (empresa, unidade por lista, período no fuso de Brasília, filtros). Dados SINTETICOS.
 */
const NOW = new Date('2026-12-19T20:00:00.000Z');
const SCOPE: PosSalesReportScope = { tenantId: 't', companyId: 'c', businessUnitIds: [] };
const ANA = 'u-ana';
const BETO = 'u-beto';

function sale(id: string, extra: Partial<PosReportSaleRow> = {}): PosReportSaleRow {
  return {
    id, createdAt: '2026-12-18T13:00:00.000Z', businessDate: '2026-12-18', status: 'concluida', ownerId: ANA, operator: 'Ana SINTETICO', vendor: null, clientId: null,
    terminalId: 'term-1', terminalName: 'Caixa 1 SINTETICO', shiftId: 'turno-1', totalCents: 0, discountCents: 0, changeCents: 0, ...extra,
  };
}
const item = (saleId: string, productId: string, name: string, qtyMilli: number, unitPriceCents: number, discountCents = 0): PosReportItemRow =>
  ({ saleId, productId, name, qtyMilli, unitPriceCents, discountCents });
const pay = (saleId: string, method: PosReportPaymentRow['method'], amountCents: number): PosReportPaymentRow => ({ saleId, method, amountCents });

/*
 * v1 (Ana): 2 × Pão (1,10) + 1,5 kg de Queijo (39,90/kg, 0,50 de desconto na linha) − 1,00 de desconto da venda.
 *   Pão = 2,20; Queijo = round(1,5 × 39,90 = 59,85) − 0,50 = 59,35; subtotal 61,55; total 60,55.
 *   Pago 50,00 em dinheiro + 20,00 no Pix, troco 9,45 → dinheiro líquido 40,55.
 * v2 (Beto): 1 × Pão (1,10) + 1 × Café (12,00); 13,10 no débito.
 * v3 (Ana, CANCELADA): 3 × Café = 36,00 no dinheiro — fora de todo total válido.
 */
const SALES: PosReportSaleRow[] = [
  sale('v1', { totalCents: 6055, discountCents: 100, changeCents: 945, vendor: '=HYPERLINK("x")', clientId: 'cli-1', createdAt: '2026-12-18T13:00:00.000Z' }),
  sale('v2', { ownerId: BETO, operator: 'Beto SINTETICO', totalCents: 1310, createdAt: '2026-12-18T15:30:00.000Z', terminalId: 'term-2', terminalName: 'Caixa 2; fundo', shiftId: 'turno-2' }),
  sale('v3', { status: 'cancelada', totalCents: 3600, createdAt: '2026-12-18T16:00:00.000Z' }),
];
const ITEMS: PosReportItemRow[] = [
  item('v1', 'p-pao', 'Pão SINTETICO', 2000, 110),
  item('v1', 'p-queijo', 'Queijo SINTETICO', 1500, 3990, 50),
  item('v2', 'p-pao', 'Pão SINTETICO', 1000, 110),
  item('v2', 'p-cafe', 'Café SINTETICO', 1000, 1200),
  item('v3', 'p-cafe', 'Café SINTETICO', 3000, 1200),
];
const PAYMENTS: PosReportPaymentRow[] = [pay('v1', 'dinheiro', 5000), pay('v1', 'pix', 2000), pay('v2', 'debito', 1310), pay('v3', 'dinheiro', 3600)];

class FakeReader implements PosSalesReportReader {
  readonly calls: Array<{ scope: PosSalesReportScope; query: PosSalesReportReadQuery }> = [];
  constructor(private readonly result: PosSalesReportReadResult = { kind: 'ok', sales: SALES, items: ITEMS, payments: PAYMENTS }) {}
  async read(scope: PosSalesReportScope, query: PosSalesReportReadQuery): Promise<PosSalesReportReadResult> {
    this.calls.push({ scope, query });
    return this.result;
  }
}

const service = (reader: PosSalesReportReader = new FakeReader()) => new PosSalesReportService({ reader, now: () => NOW });
const ALL = { actorId: 'u-gerente', ownOnly: false } as const;
const PERIOD = { from: '2026-12-01', to: '2026-12-19' } as const;

async function failure(promise: Promise<unknown>): Promise<{ statusCode?: number; code?: string; message?: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { statusCode?: number; code?: string; message?: string };
  }
  throw new Error('esperava erro');
}

describe('F5-R1: serviço do relatório de vendas do caixa (somas no servidor, centavos inteiros)', () => {
  it('totais do período: vendas válidas, descontos (linha + venda), ticket médio; a cancelada só conta como cancelamento', async () => {
    const report = await service().report(SCOPE, PERIOD, ALL);
    expect(report.totals).toEqual({
      salesCount: 2,
      totalCents: 7365,
      // 0,50 na linha do queijo + 1,00 na venda v1.
      discountCents: 150,
      // 73,65 / 2 = 36,825 → meio para o par: 36,82.
      averageTicketCents: 3682,
      canceledCount: 1,
      canceledTotalCents: 3600,
    });
    expect(report).toMatchObject({ from: '2026-12-01', to: '2026-12-19', timeZone: 'America/Sao_Paulo', generatedAt: '2026-12-19T20:00:00.000Z', ownOnly: false });
  });

  it('por forma de pagamento: só vendas válidas, troco sai do dinheiro, e a soma das formas é o total válido', async () => {
    const report = await service().report(SCOPE, PERIOD, ALL);
    expect(report.byPayment).toEqual([
      { method: 'dinheiro', salesCount: 1, amountCents: 4055 },
      { method: 'pix', salesCount: 1, amountCents: 2000 },
      { method: 'debito', salesCount: 1, amountCents: 1310 },
    ]);
    expect(report.byPayment.reduce((sum, row) => sum + row.amountCents, 0)).toBe(report.totals.totalCents);
  });

  it('por vendedor (dono do turno): total, descontos e quantidade de vendas válidas, maior total primeiro', async () => {
    const report = await service().report(SCOPE, PERIOD, ALL);
    expect(report.bySeller).toEqual([
      { sellerId: ANA, sellerName: 'Ana SINTETICO', salesCount: 1, totalCents: 6055, discountCents: 150 },
      { sellerId: BETO, sellerName: 'Beto SINTETICO', salesCount: 1, totalCents: 1310, discountCents: 0 },
    ]);
  });

  it('FIX-R1 D-04: turno sem nome de operador nunca mostra o id interno como nome do vendedor (relatório e CSV)', async () => {
    const reader = new FakeReader({
      kind: 'ok',
      sales: [sale('s1', { ownerId: 'f0e1d2c3-0000-4000-8000-000000000001', operator: '  ', totalCents: 500 }), sale('s2', { ownerId: null, operator: null, totalCents: 300 })],
      items: [],
      payments: [pay('s1', 'pix', 500), pay('s2', 'pix', 300)],
    });
    const report = await service(reader).report(SCOPE, PERIOD, ALL);
    expect(report.bySeller).toEqual([
      { sellerId: 'f0e1d2c3-0000-4000-8000-000000000001', sellerName: 'Operador sem nome', salesCount: 1, totalCents: 500, discountCents: 0 },
      { sellerId: null, sellerName: 'Sem vendedor', salesCount: 1, totalCents: 300, discountCents: 0 },
    ]);
    const csv = await service(reader).csv(SCOPE, PERIOD, ALL);
    expect(csv.body).not.toContain(';f0e1d2c3-0000-4000-8000-000000000001;');
    expect(csv.body.split('\r\n')[1]).toContain(';Operador sem nome;');
  });

  it('por produto: quantidade em milésimos e total líquido (com o desconto da venda rateado); a soma dos produtos é o total válido', async () => {
    const report = await service().report(SCOPE, PERIOD, ALL);
    // Desconto da v1 (1,00) rateado por 2,20 e 59,35: 0,04 no pão e 0,96 no queijo (maior resto).
    expect(report.byProduct).toEqual({
      count: 3,
      limit: POS_SALES_REPORT_PRODUCT_LIMIT,
      items: [
        { productId: 'p-pao', name: 'Pão SINTETICO', qtyMilli: 3000, totalCents: 216 + 110 },
        { productId: 'p-queijo', name: 'Queijo SINTETICO', qtyMilli: 1500, totalCents: 5839 },
        { productId: 'p-cafe', name: 'Café SINTETICO', qtyMilli: 1000, totalCents: 1200 },
      ],
    });
    expect(report.byProduct.items.reduce((sum, row) => sum + row.totalCents, 0)).toBe(report.totals.totalCents);
  });

  it('linha com meio centavo arredonda pelo par (NBR 5891), como a venda gravada', async () => {
    // 0,250 × 0,10 = 0,025 → 0,02 (par); 0,750 × 0,10 = 0,075 → 0,08 (par).
    const reader = new FakeReader({
      kind: 'ok',
      sales: [sale('a', { totalCents: 2 }), sale('b', { totalCents: 8 })],
      items: [item('a', 'p', 'Prego SINTETICO', 250, 10), item('b', 'p', 'Prego SINTETICO', 750, 10)],
      payments: [pay('a', 'pix', 2), pay('b', 'pix', 8)],
    });
    const report = await service(reader).report(SCOPE, PERIOD, ALL);
    expect(report.byProduct.items).toEqual([{ productId: 'p', name: 'Prego SINTETICO', qtyMilli: 1000, totalCents: 10 }]);
  });

  it('período sem venda: zeros reais e listas vazias (não "indisponível")', async () => {
    const report = await service(new FakeReader({ kind: 'ok', sales: [], items: [], payments: [] })).report(SCOPE, PERIOD, ALL);
    expect(report.totals).toEqual({ salesCount: 0, totalCents: 0, discountCents: 0, averageTicketCents: 0, canceledCount: 0, canceledTotalCents: 0 });
    expect(report.byPayment).toEqual([]);
    expect(report.bySeller).toEqual([]);
    expect(report.byProduct).toEqual({ count: 0, limit: POS_SALES_REPORT_PRODUCT_LIMIT, items: [] });
  });

  it('lista de produtos limitada (os mais vendidos primeiro), com a contagem total do servidor', async () => {
    const many = Array.from({ length: POS_SALES_REPORT_PRODUCT_LIMIT + 5 }, (_, index) => item('v', `p-${String(index).padStart(3, '0')}`, `Produto ${index}`, (index + 1) * 1000, 100));
    const total = many.reduce((sum, row) => sum + (row.qtyMilli / 1000) * 100, 0);
    const report = await service(new FakeReader({ kind: 'ok', sales: [sale('v', { totalCents: total })], items: many, payments: [pay('v', 'pix', total)] })).report(SCOPE, PERIOD, ALL);
    expect(report.byProduct.count).toBe(POS_SALES_REPORT_PRODUCT_LIMIT + 5);
    expect(report.byProduct.items).toHaveLength(POS_SALES_REPORT_PRODUCT_LIMIT);
    expect(report.byProduct.items[0]!.productId).toBe(`p-${String(POS_SALES_REPORT_PRODUCT_LIMIT + 4).padStart(3, '0')}`);
  });

  it('filtros vão ao leitor; o período vai com o fuso de Brasília e o limite de vendas', async () => {
    const reader = new FakeReader();
    await service(reader).report({ ...SCOPE, businessUnitIds: ['u2', 'u1', 'u2'] }, { ...PERIOD, shiftId: 'turno-1', terminalId: 'term-1', sellerId: BETO }, ALL);
    expect(reader.calls[0]).toEqual({
      scope: { tenantId: 't', companyId: 'c', businessUnitIds: ['u1', 'u2'] },
      query: { from: '2026-12-01', to: '2026-12-19', timeZone: 'America/Sao_Paulo', ownerId: BETO, visibleOwnerId: null, shiftId: 'turno-1', terminalId: 'term-1', maxSales: POS_SALES_REPORT_MAX_SALES },
    });
  });

  it('"só os seus": o leitor recebe a própria pessoa como dono (lista e turno); sem filtro de vendedor ou com o próprio, passa', async () => {
    const reader = new FakeReader();
    const own = { actorId: ANA, ownOnly: true } as const;
    const report = await service(reader).report(SCOPE, PERIOD, own);
    expect(report.ownOnly).toBe(true);
    expect(reader.calls[0]!.query).toMatchObject({ ownerId: ANA, visibleOwnerId: ANA });
    await service(reader).report(SCOPE, { ...PERIOD, sellerId: ANA }, own);
    expect(reader.calls[1]!.query).toMatchObject({ ownerId: ANA, visibleOwnerId: ANA });
  });

  it('"só os seus" pedindo outro vendedor: 404 igual ao inexistente, sem ler nada', async () => {
    const reader = new FakeReader();
    const error = await failure(service(reader).report(SCOPE, { ...PERIOD, sellerId: BETO }, { actorId: ANA, ownOnly: true }));
    expect(error).toMatchObject({ statusCode: 404, code: 'POS_REPORT_SELLER_NOT_FOUND' });
    expect(reader.calls).toEqual([]);
  });

  it('turno ou terminal que a pessoa não enxerga: 404', async () => {
    expect(await failure(service(new FakeReader({ kind: 'shift_not_found' })).report(SCOPE, { ...PERIOD, shiftId: 'x' }, ALL)))
      .toMatchObject({ statusCode: 404, code: 'POS_REPORT_SHIFT_NOT_FOUND' });
    expect(await failure(service(new FakeReader({ kind: 'terminal_not_found' })).report(SCOPE, { ...PERIOD, terminalId: 'x' }, ALL)))
      .toMatchObject({ statusCode: 404, code: 'POS_REPORT_TERMINAL_NOT_FOUND' });
  });

  it('período invertido, inexistente ou maior que 366 dias: 422 antes de ler; vendas demais: 422 pedindo período menor', async () => {
    const reader = new FakeReader();
    for (const period of [{ from: '2026-12-19', to: '2026-12-01' }, { from: '2026-02-30', to: '2026-03-01' }]) {
      expect(await failure(service(reader).report(SCOPE, period, ALL)), JSON.stringify(period)).toMatchObject({ statusCode: 422, code: 'POS_REPORT_PERIOD_INVALID' });
    }
    const tooLong = await failure(service(reader).report(SCOPE, { from: '2025-01-01', to: '2026-12-19' }, ALL));
    expect(tooLong).toMatchObject({ statusCode: 422, code: 'POS_REPORT_PERIOD_TOO_LONG' });
    // FIX-R1 D-05: a mensagem sai da mesma constante do limite (nada de "um ano" fixo).
    expect(tooLong.message).toBe(`O período passa de ${POS_SALES_REPORT_MAX_DAYS} dias. Escolha um período de até ${POS_SALES_REPORT_MAX_DAYS} dias.`);
    expect(reader.calls).toEqual([]);
    expect(await failure(service(new FakeReader({ kind: 'too_large', count: POS_SALES_REPORT_MAX_SALES + 1 })).report(SCOPE, PERIOD, ALL)))
      .toMatchObject({ statusCode: 422, code: 'POS_REPORT_TOO_LARGE' });
  });
});

describe('F5-R1: CSV venda a venda (gerado no servidor)', () => {
  it('BOM, ";", cabeçalho fixo, uma linha por venda em ordem de data, valores em reais com vírgula e situação; texto seguro para planilha', async () => {
    const csv = await service().csv(SCOPE, PERIOD, ALL);
    expect(csv.filename).toBe('vendas-caixa-2026-12-01-a-2026-12-19.csv');
    const lines = csv.body.split('\r\n');
    expect(lines[0]).toBe(`\uFEFF${POS_SALES_REPORT_CSV_HEADER}`);
    expect(POS_SALES_REPORT_CSV_HEADER).toBe('Data;Venda;Vendedor;Vendedor informado;Cliente;Terminal;Turno;Total (R$);Desconto (R$);Situação;Itens');
    expect(lines.slice(1, -1)).toEqual([
      // 13:00 UTC = 10:00 em Brasília. Texto que começa com "=" ganha apóstrofo e o que tem ";" ou aspas vai entre aspas.
      `18/12/2026 10:00;v1;Ana SINTETICO;"'=HYPERLINK(""x"")";cli-1;Caixa 1 SINTETICO;turno-1;60,55;1,50;Concluída;2`,
      '18/12/2026 12:30;v2;Beto SINTETICO;;;"Caixa 2; fundo";turno-2;13,10;0,00;Concluída;2',
      '18/12/2026 13:00;v3;Ana SINTETICO;;;Caixa 1 SINTETICO;turno-1;36,00;0,00;Cancelada;1',
    ]);
    expect(lines.at(-1)).toBe('');
  });

  it('o CSV segue as mesmas regras de acesso ("só os seus" pedindo outro vendedor: 404)', async () => {
    expect(await failure(service().csv(SCOPE, { ...PERIOD, sellerId: BETO }, { actorId: ANA, ownOnly: true }))).toMatchObject({ statusCode: 404 });
  });

  it('posSalesReportCsv é puro: sem venda, só o cabeçalho', () => {
    expect(posSalesReportCsv([], [])).toBe(`\uFEFF${POS_SALES_REPORT_CSV_HEADER}\r\n`);
  });
});

describe('F5-R1: SQL do leitor do relatório do caixa', () => {
  type Answer = Array<Record<string, unknown>>;
  async function run(scope: PosSalesReportScope, query: PosSalesReportReadQuery, answers: Answer[]) {
    const seen: SQL[] = [];
    const database = {
      withTenantScope: async (_scope: unknown, work: (tx: { execute: (statement: SQL) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) => work({
        execute: async (statement: SQL) => {
          seen.push(statement);
          return { rows: answers[seen.length - 1] ?? [] };
        },
      }),
    } as unknown as DatabaseService;
    const result = await new PostgresPosSalesReportReader(database).read(scope, query);
    const dialect = new PgDialect();
    return { result, queries: seen.map((statement) => dialect.sqlToQuery(statement)) };
  }
  const base: PosSalesReportReadQuery = { from: '2026-12-01', to: '2026-12-19', timeZone: 'America/Sao_Paulo', ownerId: null, visibleOwnerId: null, shiftId: null, terminalId: null, maxSales: 10 };
  const saleRow = {
    id: 'v1', created_at: new Date('2026-12-18T13:00:00.000Z'), business_date: '2026-12-18', status: 'concluida', owner_id: ANA, operator: 'Ana', vendor: null, client_id: null,
    terminal_id: 'term-1', terminal_name: 'Caixa 1', shift_id: 'turno-1', total_cents: '6055', discount_cents: '100', change_cents: '945',
  };

  it('conta primeiro; lê vendas, itens e pagamentos da empresa, não apagadas, no período pelo dia gravado na venda, em centavos e milésimos inteiros', async () => {
    const { result, queries } = await run(SCOPE, base, [
      [{ n: '1' }],
      [saleRow],
      [{ sale_id: 'v1', product_id: 'p-queijo', name: 'Queijo', quantity: '1.500', unit_price_cents: '3990', discount_cents: '50' }],
      [{ sale_id: 'v1', method: 'dinheiro', amount_cents: '5000' }],
    ]);
    expect(result).toEqual({
      kind: 'ok',
      sales: [{ id: 'v1', createdAt: '2026-12-18T13:00:00.000Z', businessDate: '2026-12-18', status: 'concluida', ownerId: ANA, operator: 'Ana', vendor: null, clientId: null, terminalId: 'term-1', terminalName: 'Caixa 1', shiftId: 'turno-1', totalCents: 6055, discountCents: 100, changeCents: 945 }],
      items: [{ saleId: 'v1', productId: 'p-queijo', name: 'Queijo', qtyMilli: 1500, unitPriceCents: 3990, discountCents: 50 }],
      payments: [{ saleId: 'v1', method: 'dinheiro', amountCents: 5000 }],
    });
    expect(queries).toHaveLength(4);
    const text = queries.map((query) => query.sql).join('\n');
    expect(queries[0]!.sql).toMatch(/count\(\*\)/u);
    expect(text).toContain('public.pos_sales');
    expect(text).toContain('public.pos_sale_items');
    expect(text).toContain('public.pos_sale_payments');
    expect(text).toContain('s.deleted_at IS NULL');
    expect(text).toMatch(/s\.business_date BETWEEN \$\d+::date AND \$\d+::date/u);
    expect(text).not.toMatch(/AT TIME ZONE/u);
    expect(text).toContain('total_cents');
    expect(text).not.toMatch(/\bs\.total\b|\bamount\b,/u);
    expect(queries.flatMap((query) => query.params)).toEqual(expect.arrayContaining(['t', 'c', '2026-12-01', '2026-12-19']));
  });

  it('mais vendas que o limite: devolve too_large sem ler as linhas', async () => {
    const { result, queries } = await run(SCOPE, base, [[{ n: '11' }]]);
    expect(result).toEqual({ kind: 'too_large', count: 11 });
    expect(queries).toHaveLength(1);
  });

  it('unidade: lista vazia vira "só sem unidade" (nunca sem filtro); com unidades, a sem unidade e as da lista', async () => {
    const none = (await run(SCOPE, base, [[{ n: '0' }]])).queries[0]!.sql;
    expect(none).toContain('s.business_unit_id IS NULL');
    expect(none).not.toContain('ANY');
    const some = (await run({ ...SCOPE, businessUnitIds: ['d0000000-0000-4000-8000-000000000001'] }, base, [[{ n: '0' }]])).queries[0]!.sql;
    expect(some).toMatch(/s\.business_unit_id IS NULL OR s\.business_unit_id = ANY/u);
  });

  it('vendedor (dono do turno), turno e terminal entram como filtro; o turno e o terminal pedidos são conferidos antes (404 se não visíveis)', async () => {
    const shiftId = 'a0000000-0000-4000-8000-000000000001';
    const terminalId = 'b0000000-0000-4000-8000-000000000002';
    const ok = await run(SCOPE, { ...base, ownerId: ANA, visibleOwnerId: ANA, shiftId, terminalId }, [[{ found: 1 }], [{ found: 1 }], [{ n: '0' }]]);
    const text = ok.queries.map((query) => query.sql).join('\n');
    expect(text).toContain('r.created_by = $');
    expect(text).toContain('s.register_id = $');
    expect(text).toContain('s.terminal_id = $');
    expect(ok.result).toEqual({ kind: 'ok', sales: [], items: [], payments: [] });
    // Turno: confere unidade e, para "só os seus", o dono.
    expect(ok.queries[0]!.sql).toContain('public.pos_cash_registers');
    expect(ok.queries[0]!.params).toEqual(expect.arrayContaining([shiftId, ANA]));
    expect((await run(SCOPE, { ...base, shiftId }, [[]])).result).toEqual({ kind: 'shift_not_found' });
    expect((await run(SCOPE, { ...base, terminalId }, [[]])).result).toEqual({ kind: 'terminal_not_found' });
    // Id fora do formato UUID nem vai ao banco.
    expect(await run(SCOPE, { ...base, shiftId: 'lixo' }, [])).toEqual({ result: { kind: 'shift_not_found' }, queries: [] });
  });

  it('sem filtro de vendedor, nenhuma condição por dono', async () => {
    const text = (await run(SCOPE, base, [[{ n: '0' }]])).queries[0]!.sql;
    expect(text).not.toContain('r.created_by = $');
  });
});
