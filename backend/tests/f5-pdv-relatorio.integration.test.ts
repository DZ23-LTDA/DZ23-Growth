import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PosSalesReportService, PostgresPosSalesReportReader } from '../api/src/pos/reports/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createBusinessUnit, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-R1 no Postgres REAL (banco descartável dz23_f5_r1; leituras como dz23_app, com RLS forçado): o relatório de vendas do caixa lê as
 * tabelas v2 do PDV (centavos e milésimos inteiros) e prova o que os testes sem banco só descrevem:
 *   1. totais, cancelamento fora dos válidos, forma de pagamento com o troco tirado do dinheiro, vendedor (dono do turno) e produto
 *      (quantidade 1,500 lida do numeric sem float; desconto da venda rateado) batendo ao centavo com as linhas gravadas;
 *   2. o período são dias em Brasília (23h30 de Brasília do dia anterior fica fora; 23h30 do último dia entra);
 *   3. unidade de negócio por lista (vazia = só sem unidade), "só os seus" pelo dono do turno (turno alheio = 404) e filtros;
 *   4. empresa A × B: B nunca vê venda, turno ou terminal da A — nem pela consulta explícita nem pelo RLS (SELECT sem filtro);
 *   5. o CSV venda a venda sai do banco; e nada é gravado pelo relatório.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const NOW = new Date('2026-12-20T12:00:00.000Z');
const PERIOD = { from: '2026-12-18', to: '2026-12-19' } as const;
const ALL = { actorId: 'u-gerente', ownOnly: false } as const;

describeWithDatabase('F5-R1: relatório de vendas do caixa no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: PosSalesReportService;
  let A: EstoqueScope;
  let B: EstoqueScope;
  const ids: Record<string, string> = {};

  /** O PDV tem RLS também pelas unidades da sessão: o migrador enxerga as unidades da empresa do escopo (só a A tem unidades). */
  async function seeUnits(scope: EstoqueScope): Promise<void> {
    await adminCompanyScope(admin, scope);
    const units = scope.companyId === A.companyId ? [ids.u1, ids.u2].filter(Boolean) : [];
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [units.join(',')]);
  }

  async function insertTerminal(scope: EstoqueScope, code: string, unit: string | null = null): Promise<string> {
    const id = randomUUID();
    await seeUnits(scope);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'teste:r1', 'teste:r1')`, [id, scope.tenantId, scope.companyId, unit, `Caixa ${code} SINTETICO`, `${code}-${id.slice(0, 6).toUpperCase()}`]);
    return id;
  }

  async function insertShift(scope: EstoqueScope, terminalId: string, options: { owner: string; operator: string; unit?: string | null }): Promise<string> {
    const id = randomUUID();
    await seeUnits(scope);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'fechado', 0, 0, '2026-12-17T10:00:00Z', $7)`, [id, scope.tenantId, scope.companyId, options.unit ?? null, terminalId, options.operator, options.owner]);
    return id;
  }

  type Line = { product: string; name: string; quantity: string; unitCents: number; discountCents?: number };
  async function insertSale(scope: EstoqueScope, shiftId: string, terminalId: string, sale: {
    at: string; totalCents: number; subtotalCents: number; discountCents?: number; changeCents?: number; status?: 'concluida' | 'cancelada'; unit?: string | null;
    vendor?: string; lines: Line[]; payments: Array<{ method: string; cents: number }>;
  }): Promise<string> {
    const id = randomUUID();
    await seeUnits(scope);
    const reais = (cents: number) => (cents / 100).toFixed(2);
    await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, vendor, discount, subtotal, total, status,
        discount_cents, subtotal_cents, total_cents, change_cents, created_at, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'teste:r1')`,
    [id, scope.tenantId, scope.companyId, sale.unit ?? null, shiftId, terminalId, sale.vendor ?? null, reais(sale.discountCents ?? 0), reais(sale.subtotalCents), reais(sale.totalCents),
      sale.status ?? 'concluida', sale.discountCents ?? 0, sale.subtotalCents, sale.totalCents, sale.changeCents ?? 0, sale.at]);
    for (const line of sale.lines) {
      await admin.query(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [randomUUID(), scope.tenantId, scope.companyId, id, line.product, line.name, line.quantity, reais(line.unitCents), line.unitCents, reais(line.discountCents ?? 0), line.discountCents ?? 0]);
    }
    for (const payment of sale.payments) {
      await admin.query(`INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`, [randomUUID(), scope.tenantId, scope.companyId, id, payment.method, reais(payment.cents), payment.cents]);
    }
    return id;
  }

  const PAO = randomUUID();
  const QUEIJO = randomUUID();
  const CAFE = randomUUID();

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    service = new PosSalesReportService({ reader: new PostgresPosSalesReportReader(database), now: () => NOW });
    const created = await createTenantWithCompanies(admin, 'f5r1', 2);
    A = created.scopes[0]!;
    B = created.scopes[1]!;
    ids.u1 = await createBusinessUnit(admin, A, `R1U1${randomUUID().slice(0, 4).toUpperCase()}`);
    ids.u2 = await createBusinessUnit(admin, A, `R1U2${randomUUID().slice(0, 4).toUpperCase()}`);

    ids.t1 = await insertTerminal(A, 'T1');
    ids.t2 = await insertTerminal(A, 'T2', ids.u1);
    ids.sAna = await insertShift(A, ids.t1, { owner: 'u-ana', operator: 'Ana SINTETICO' });
    ids.sBeto = await insertShift(A, ids.t2, { owner: 'u-beto', operator: 'Beto SINTETICO', unit: ids.u1 });
    // v1 (Ana, 18/12 10h em Brasília): 2 × Pão 1,10 + 1,500 kg Queijo 39,90 (−0,50 na linha) − 1,00 na venda = 60,55; 50,00 dinheiro + 20,00 Pix, troco 9,45.
    ids.v1 = await insertSale(A, ids.sAna, ids.t1, {
      at: '2026-12-18T13:00:00Z', subtotalCents: 6155, discountCents: 100, totalCents: 6055, changeCents: 945, vendor: 'Vera digitada SINTETICO',
      lines: [{ product: PAO, name: 'Pão SINTETICO', quantity: '2.000', unitCents: 110 }, { product: QUEIJO, name: 'Queijo SINTETICO', quantity: '1.500', unitCents: 3990, discountCents: 50 }],
      payments: [{ method: 'dinheiro', cents: 5000 }, { method: 'pix', cents: 2000 }],
    });
    // v2 (Beto, unidade U1, 19/12 23h30 em Brasília = 20/12 02h30 UTC: AINDA no período): Pão + Café = 13,10 no débito.
    ids.v2 = await insertSale(A, ids.sBeto, ids.t2, {
      at: '2026-12-20T02:30:00Z', subtotalCents: 1310, totalCents: 1310, unit: ids.u1,
      lines: [{ product: PAO, name: 'Pão SINTETICO', quantity: '1.000', unitCents: 110 }, { product: CAFE, name: 'Café SINTETICO', quantity: '1.000', unitCents: 1200 }],
      payments: [{ method: 'debito', cents: 1310 }],
    });
    // v3 (Ana, CANCELADA no período): 3 × Café = 36,00.
    ids.v3 = await insertSale(A, ids.sAna, ids.t1, {
      at: '2026-12-19T15:00:00Z', subtotalCents: 3600, totalCents: 3600, status: 'cancelada',
      lines: [{ product: CAFE, name: 'Café SINTETICO', quantity: '3.000', unitCents: 1200 }], payments: [{ method: 'dinheiro', cents: 3600 }],
    });
    // v4 (Ana, 17/12 23h30 em Brasília = 18/12 02h30 UTC: FORA do período).
    ids.v4 = await insertSale(A, ids.sAna, ids.t1, {
      at: '2026-12-18T02:30:00Z', subtotalCents: 999, totalCents: 999,
      lines: [{ product: CAFE, name: 'Café SINTETICO', quantity: '1.000', unitCents: 999 }], payments: [{ method: 'pix', cents: 999 }],
    });
    // v5 (16/12, fora de todos os outros períodos): operador com ";" e aspas e vendedor digitado que parece fórmula — o CSV do banco escapa.
    ids.sCaio = await insertShift(A, ids.t1, { owner: 'u-caio', operator: 'Caio; "noite" SINTETICO' });
    ids.v5 = await insertSale(A, ids.sCaio, ids.t1, {
      at: '2026-12-16T15:00:00Z', subtotalCents: 250, totalCents: 250, vendor: '=HYPERLINK("x")',
      lines: [{ product: PAO, name: 'Pão SINTETICO', quantity: '1.000', unitCents: 250 }], payments: [{ method: 'pix', cents: 250 }],
    });
    // Empresa B: uma venda no período.
    ids.tB = await insertTerminal(B, 'TB');
    ids.sB = await insertShift(B, ids.tB, { owner: 'u-ana', operator: 'Bia SINTETICO' });
    ids.vB = await insertSale(B, ids.sB, ids.tB, {
      at: '2026-12-18T14:00:00Z', subtotalCents: 500, totalCents: 500,
      lines: [{ product: PAO, name: 'Pão B SINTETICO', quantity: '1.000', unitCents: 500 }], payments: [{ method: 'pix', cents: 500 }],
    });
  });

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  const unitsA = () => ({ ...A, businessUnitIds: [ids.u1!, ids.u2!] });

  it('totais, cancelamento, forma de pagamento, vendedor e produto batem ao centavo com as linhas gravadas', async () => {
    const report = await service.report(unitsA(), PERIOD, ALL);
    expect(report.totals).toEqual({ salesCount: 2, totalCents: 7365, discountCents: 150, averageTicketCents: 3682, canceledCount: 1, canceledTotalCents: 3600 });
    expect(report.byPayment).toEqual([
      { method: 'dinheiro', salesCount: 1, amountCents: 4055 },
      { method: 'pix', salesCount: 1, amountCents: 2000 },
      { method: 'debito', salesCount: 1, amountCents: 1310 },
    ]);
    expect(report.bySeller).toEqual([
      { sellerId: 'u-ana', sellerName: 'Ana SINTETICO', salesCount: 1, totalCents: 6055, discountCents: 150 },
      { sellerId: 'u-beto', sellerName: 'Beto SINTETICO', salesCount: 1, totalCents: 1310, discountCents: 0 },
    ]);
    expect(report.byProduct.items).toEqual([
      { productId: PAO, name: 'Pão SINTETICO', qtyMilli: 3000, totalCents: 326 },
      { productId: QUEIJO, name: 'Queijo SINTETICO', qtyMilli: 1500, totalCents: 5839 },
      { productId: CAFE, name: 'Café SINTETICO', qtyMilli: 1000, totalCents: 1200 },
    ]);
    expect(report.byProduct.items.reduce((sum, row) => sum + row.totalCents, 0)).toBe(report.totals.totalCents);
  });

  it('período em dias de Brasília: a venda das 23h30 do dia anterior fica fora; com o dia 17 no período, entra', async () => {
    const wider = await service.report(unitsA(), { from: '2026-12-17', to: '2026-12-19' }, ALL);
    expect(wider.totals.salesCount).toBe(3);
    expect(wider.totals.totalCents).toBe(7365 + 999);
    const onlyLastDay = await service.report(unitsA(), { from: '2026-12-19', to: '2026-12-19' }, ALL);
    // 19/12: só a v2 (23h30) válida e a v3 cancelada.
    expect(onlyLastDay.totals).toMatchObject({ salesCount: 1, totalCents: 1310, canceledCount: 1 });
  });

  it('unidade por lista: sem a U1, a venda da U1 some (lista vazia = só sem unidade)', async () => {
    const noUnit = await service.report({ ...A, businessUnitIds: [] }, PERIOD, ALL);
    expect(noUnit.totals).toMatchObject({ salesCount: 1, totalCents: 6055 });
    expect(noUnit.bySeller.map((row) => row.sellerId)).toEqual(['u-ana']);
  });

  it('filtros de turno, terminal e vendedor no banco; turno, terminal e vendedor alheios = 404 / vazio', async () => {
    expect((await service.report(unitsA(), { ...PERIOD, shiftId: ids.sBeto }, ALL)).totals).toMatchObject({ salesCount: 1, totalCents: 1310 });
    expect((await service.report(unitsA(), { ...PERIOD, terminalId: ids.t1 }, ALL)).totals).toMatchObject({ salesCount: 1, totalCents: 6055, canceledCount: 1 });
    expect((await service.report(unitsA(), { ...PERIOD, sellerId: 'u-beto' }, ALL)).totals).toMatchObject({ salesCount: 1, totalCents: 1310 });
    // Turno da U1 para quem não enxerga a U1: 404 igual ao inexistente.
    await expect(service.report({ ...A, businessUnitIds: [] }, { ...PERIOD, shiftId: ids.sBeto }, ALL)).rejects.toMatchObject({ statusCode: 404, code: 'POS_REPORT_SHIFT_NOT_FOUND' });
    await expect(service.report({ ...A, businessUnitIds: [] }, { ...PERIOD, terminalId: ids.t2 }, ALL)).rejects.toMatchObject({ statusCode: 404, code: 'POS_REPORT_TERMINAL_NOT_FOUND' });
  });

  it('"só os seus": Ana vê só as vendas dos turnos que abriu; o turno do Beto e o vendedor Beto = 404', async () => {
    const own = { actorId: 'u-ana', ownOnly: true } as const;
    const mine = await service.report(unitsA(), PERIOD, own);
    expect(mine.totals).toMatchObject({ salesCount: 1, totalCents: 6055, canceledCount: 1 });
    expect(JSON.stringify(mine)).not.toContain('Beto');
    await expect(service.report(unitsA(), { ...PERIOD, shiftId: ids.sBeto }, own)).rejects.toMatchObject({ statusCode: 404, code: 'POS_REPORT_SHIFT_NOT_FOUND' });
    await expect(service.report(unitsA(), { ...PERIOD, sellerId: 'u-beto' }, own)).rejects.toMatchObject({ statusCode: 404, code: 'POS_REPORT_SELLER_NOT_FOUND' });
  });

  it('empresa A × B: B só vê a dela; turno e terminal da A pedidos por B = 404; o RLS esconde a A mesmo sem filtro na consulta', async () => {
    // "u-ana" existe nas duas empresas: B nunca soma a venda da A.
    const inB = await service.report({ ...B, businessUnitIds: [] }, PERIOD, ALL);
    expect(inB.totals).toMatchObject({ salesCount: 1, totalCents: 500 });
    expect(JSON.stringify(inB)).not.toContain('Queijo');
    await expect(service.report({ ...B, businessUnitIds: [] }, { ...PERIOD, shiftId: ids.sAna }, ALL)).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.report({ ...B, businessUnitIds: [] }, { ...PERIOD, terminalId: ids.t1 }, ALL)).rejects.toMatchObject({ statusCode: 404 });
    // RLS forçado (dz23_app): no escopo de B, a tabela inteira só tem a venda de B — mesmo pedindo pelo id da A.
    const seen = await database.withTenantScope({ ...B, businessUnitIds: [] }, async (tx) => (await tx.execute(sql`
      SELECT (SELECT pg_catalog.count(*) FROM public.pos_sales)::text AS all_rows,
             (SELECT pg_catalog.count(*) FROM public.pos_sales WHERE id = ${ids.v1!}::uuid)::text AS a_by_id,
             (SELECT pg_catalog.count(*) FROM public.pos_sale_items WHERE sale_id = ${ids.v1!}::uuid)::text AS a_items,
             (SELECT pg_catalog.count(*) FROM public.pos_sale_payments WHERE sale_id = ${ids.v1!}::uuid)::text AS a_payments`)).rows[0]);
    expect(seen).toEqual({ all_rows: '1', a_by_id: '0', a_items: '0', a_payments: '0' });
  });

  it('CSV venda a venda sai do banco (válidas e canceladas, em ordem de data); nada é gravado pelo relatório', async () => {
    const before = await database.withTenantScope(unitsA(), async (tx) => (await tx.execute(sql`SELECT pg_catalog.count(*)::text AS n FROM public.pos_sales`)).rows[0]);
    const csv = await service.csv(unitsA(), PERIOD, ALL);
    const lines = csv.body.split('\r\n');
    expect(lines.slice(1, -1)).toEqual([
      `18/12/2026 10:00;${ids.v1};Ana SINTETICO;Vera digitada SINTETICO;;Caixa T1 SINTETICO;${ids.sAna};60,55;1,50;Concluída;2`,
      `19/12/2026 12:00;${ids.v3};Ana SINTETICO;;;Caixa T1 SINTETICO;${ids.sAna};36,00;0,00;Cancelada;1`,
      `19/12/2026 23:30;${ids.v2};Beto SINTETICO;;;Caixa T2 SINTETICO;${ids.sBeto};13,10;0,00;Concluída;2`,
    ]);
    const after = await database.withTenantScope(unitsA(), async (tx) => (await tx.execute(sql`SELECT pg_catalog.count(*)::text AS n FROM public.pos_sales`)).rows[0]);
    expect(after).toEqual(before);
  });

  it('FIX-R1 H-04: o CSV lido do banco escapa ";" e aspas e neutraliza fórmula (vendedor, vendedor informado)', async () => {
    const csv = await service.csv(unitsA(), { from: '2026-12-16', to: '2026-12-16' }, ALL);
    expect(csv.body.split('\r\n').slice(1, -1)).toEqual([
      `16/12/2026 12:00;${ids.v5};"Caio; ""noite"" SINTETICO";"'=HYPERLINK(""x"")";;Caixa T1 SINTETICO;${ids.sCaio};2,50;0,00;Concluída;1`,
    ]);
  });
});
