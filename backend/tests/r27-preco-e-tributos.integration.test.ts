import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresPriceCompositionRepository } from '../api/src/fiscal/price-composition/composition.repository.js';
import { cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { validEnv } from './helpers/env.js';
import { asPreCutLegacy } from './helpers/fiscal-legacy-rows.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { CompositionOrigin, CompositionRecord, RecordedLine } from '../api/src/fiscal/price-composition/composition.repository.js';
import type { PriceTaxMode } from '../shared/src/price-tax.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * R27-A3 no Postgres real (dz23_app, RLS forçado), com os valores da seção 5 do plano (V01, V02, V05, V09, V11, V12, V17, V25, V27):
 *   - o banco recusa a conta que não fecha, por linha, no total e contra o total da venda, mesmo sem passar pela aplicação;
 *   - composição gravada não muda nem some; correção é versão nova ligada à anterior;
 *   - uma origem tem uma composição vigente, com duas gravações ao mesmo tempo;
 *   - fato sem tributo por fora (2026, guia única, MEI) segue sem composição;
 *   - a empresa B não lê, não usa e não corrige a composição da A;
 *   - orçamento, contrato, venda e nota que já existiam: nenhum valor muda; ciclo up → down → up.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const MIGRATION = '20261228000100_r27_preco_e_tributos.sql';
const TABLES = ['fiscal_price_compositions', 'fiscal_price_composition_lines'] as const;
const DAY = '2027-05-04';
const HASH = (char: string) => char.repeat(64);

type PgError = Error & { code?: string; constraint?: string; cause?: PgError };

/** Linha composta: combinado, sem imposto, CBS, IBS da UF e do município. O produto leva o valor sem imposto inteiro. */
function line(lineIndex: number, itemId: string, [agreedCents, net, cbsCents, ibsUfCents, ibsMunCents]: readonly [number, number, number, number, number],
  extra: Partial<RecordedLine> = {}): RecordedLine {
  return {
    lineIndex, itemId, documentModel: 'nfe', agreedCents,
    net: { productCents: net, discountCents: 0, freightCents: 0, insuranceCents: 0, otherCents: 0, totalCents: net },
    taxes: { cbsCents, ibsUfCents, ibsMunCents }, adjusted: [], payableCents: net + cbsCents + ibsUfCents + ibsMunCents, unadjustedCents: 0, ...extra,
  };
}
const V01 = [100_000, 100_000, 8_528, 41, 41] as const;
const V02 = [100_000, 92_072, 7_852, 38, 38] as const;

describeWithDatabase('R27-A3: composição de preço no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const repository = new PostgresPriceCompositionRepository();
  let database: DatabaseService;
  let tenantId: string;
  let A: EstoqueScope;
  let B: EstoqueScope;
  const party: Record<string, string> = {};
  const item: Record<string, string> = {};
  const matriz: Record<string, string> = {};
  let sequence = 0;

  const record = (lines: RecordedLine[], overrides: Partial<CompositionRecord> = {}): CompositionRecord => ({
    mode: 'inclui', factDate: DAY, knownAt: new Date('2027-01-04T12:00:00.000Z'), establishmentId: matriz[A.companyId]!, compositionHash: HASH('a'),
    engineVersion: 'fiscal-engine:v2', rules: [{ id: 'nacional.cbs.referencia-2027', version: 2 }, { id: 'nacional.ibs-uf.teste-2027', version: 1 }],
    input: { factDate: DAY, itens: lines.length }, lines, createdBy: 'teste:r27a3', ...overrides,
  });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'r27a3', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    for (const scope of [A, B]) {
      party[scope.companyId] = randomUUID();
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente SINTETICO', 'dono', 'dono', 'dono')`, [party[scope.companyId], tenantId, scope.companyId]);
      item[scope.companyId] = await createCatalogProduct(admin, scope, { name: 'Item R27' });
      matriz[scope.companyId] = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
        VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste:r27a3') RETURNING id::text AS id`, [tenantId, scope.companyId])).rows[0]!.id;
    }
    await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false)");
  });

  afterAll(async () => {
    await cleanup();
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    if (!tenantId) return;
    await admin.query('BEGIN');
    for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
    await admin.query('DELETE FROM public.fiscal_price_composition_lines WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.fiscal_price_compositions WHERE tenant_id = $1 AND version > 1', [tenantId]);
    await admin.query('DELETE FROM public.fiscal_price_compositions WHERE tenant_id = $1', [tenantId]);
    for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
    await admin.query('COMMIT');
    await admin.query('DELETE FROM public.sales_contract_billings WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.fiscal_documents WHERE tenant_id = $1::uuid', [tenantId]);
    await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
    await admin.query('DELETE FROM public.sales_contracts WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
  }

  const inScope = <T>(scope: EstoqueScope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);

  /** Mensagem do banco (ou do repositório); o Drizzle embrulha o erro do driver. */
  async function refusal(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (error) {
      const root = (error as PgError).cause ?? (error as PgError);
      return [root.code, root.constraint, root.message].filter(Boolean).join(' | ');
    }
    return 'NADA RECUSADO';
  }

  interface SaleOptions { totalCents: number; onTopCents?: number; kind?: string; status?: string; origin?: string; serviceOrderId?: string; mode?: PriceTaxMode; issueDate?: string }
  async function sale(tx: DatabaseTransaction, scope: EstoqueScope, options: SaleOptions): Promise<string> {
    const id = randomUUID();
    const onTop = options.onTopCents ?? 0;
    const agreed = options.totalCents - onTop;
    sequence += 1;
    await tx.execute(sql`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, taxes_on_top_cents,
        price_tax_mode, origin, service_order_id, owner_id, created_by)
      VALUES (${id}, ${scope.tenantId}, ${scope.companyId}, ${options.kind ?? 'venda'}, ${sequence}, ${options.status ?? 'confirmada'}, ${party[scope.companyId]}::uuid,
        ${options.issueDate ?? DAY}::date, ${agreed}::numeric / 100, ${options.totalCents}::numeric / 100, ${onTop}, ${options.mode ?? 'inclui'}, ${options.origin ?? 'manual'},
        ${options.serviceOrderId ?? null}::uuid, 'dono', 'teste:r27a3')`);
    await tx.execute(sql`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${id}, 1, ${item[scope.companyId]}::uuid, 'Item SINTETICO', 1, ${agreed}::numeric / 100, ${agreed}::numeric / 100, 'teste:r27a3')`);
    return id;
  }

  /** Venda confirmada e composição na mesma transação, como a C2 fará. */
  const saleWith = (scope: EstoqueScope, options: SaleOptions, composition: CompositionRecord) => inScope(scope, async (tx) => {
    const id = await sale(tx, scope, options);
    const saved = await repository.record(tx, scope, { kind: 'venda', id }, composition);
    return { id, saved };
  });
  const find = (scope: EstoqueScope, kind: CompositionOrigin['kind'], id: string) => inScope(scope, (tx) => repository.find(tx, scope, { kind, id }));

  /* ----------------------------------------------------------------------------------------------
   * O que grava
   * -------------------------------------------------------------------------------------------- */

  it('privilégio mínimo: o app só lê e insere; os outros papéis e PUBLIC não alcançam; RLS forçado', async () => {
    for (const table of TABLES) {
      const { rows } = await admin.query(`SELECT has_table_privilege('dz23_app', $1, 'SELECT') AS le, has_table_privilege('dz23_app', $1, 'INSERT') AS insere,
          has_table_privilege('dz23_app', $1, 'DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege('dz23_app', $1, 'UPDATE') AS muda,
          has_table_privilege('dz23_scheduler', $1, 'SELECT,INSERT,UPDATE,DELETE') OR has_table_privilege('public', $1, 'SELECT,INSERT,UPDATE,DELETE') AS outros,
          (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = $1::regclass) AS rls`, [`public.${table}`]);
      expect(rows[0], table).toEqual({ le: true, insere: true, muda: false, outros: false, rls: true });
    }
  });

  it('V02 (imposto dentro): grava versão do motor, regras, modo e hash, e devolve o que o cliente paga separado do tributo', async () => {
    const { id, saved } = await saleWith(A, { totalCents: 100_000 }, record([line(0, 'linha-1', V02)]));
    expect(saved).toMatchObject({ version: 1, replay: false });
    const split = await find(A, 'venda', id);
    expect(split).toEqual({ compositionId: saved.split.compositionId, compositionHash: HASH('a'), mode: 'inclui', payableCents: 100_000, netCents: 92_072, cbsCents: 7_852, ibsCents: 76,
      lines: [{ itemId: 'linha-1', lineIndex: 0, netCents: 92_072, cbsCents: 7_852, ibsCents: 76, payableCents: 100_000 }],
      confirmed: { knownAt: '2027-01-04T12:00:00.000Z', icmsBase: {} } });
    expect(saved.split).toEqual(split);
    const { rows } = await admin.query('SELECT engine_version, mode, composition_hash, rules, fact_date::text AS fact_date, input_sha256 ~ \'^[0-9a-f]{64}$\' AS insumo FROM public.fiscal_price_compositions WHERE id = $1', [split!.compositionId]);
    expect(rows[0]).toEqual({ engine_version: 'fiscal-engine:v2', mode: 'inclui', composition_hash: HASH('a'), fact_date: DAY, insumo: true,
      rules: [{ id: 'nacional.cbs.referencia-2027', version: 2 }, { id: 'nacional.ibs-uf.teste-2027', version: 1 }] });
  });

  it('V01 (imposto por cima): o total da venda leva os tributos', async () => {
    const { id } = await saleWith(A, { totalCents: 108_610, onTopCents: 8_610, mode: 'sem' }, record([line(0, 'linha-1', V01)], { mode: 'sem' }));
    expect(await find(A, 'venda', id)).toMatchObject({ mode: 'sem', payableCents: 108_610, netCents: 100_000, cbsCents: 8_528, ibsCents: 82 });
  });

  it('V05 e V12: desconto e frete por linha e três reduções fecham com a venda', async () => {
    const v05 = line(0, 'a', [88_500, 81_485, 6_949, 33, 33], { net: { productCents: 92_074, discountCents: 13_351, freightCents: 2_762, insuranceCents: 0, otherCents: 0, totalCents: 81_485 } });
    await saleWith(A, { totalCents: 88_500 }, record([v05]));
    const v12 = [line(0, 'A', [45_500, 41_893, 3_573, 17, 17]), line(1, 'B', [27_300, 26_392, 900, 4, 4]), line(2, 'C', [18_200, 18_200, 0, 0, 0])];
    const { id } = await saleWith(A, { totalCents: 91_000 }, record(v12));
    expect(await find(A, 'venda', id)).toMatchObject({ payableCents: 91_000, netCents: 86_485, cbsCents: 4_473, ibsCents: 42 });
  });

  it('V17 (produto e serviço na mesma venda): uma composição só, com o modelo da nota em cada linha', async () => {
    const lines = [line(0, 'produto', V02), line(1, 'servico', [50_000, 45_464, 4_492, 22, 22], { documentModel: 'nfse' })];
    const { saved } = await saleWith(A, { totalCents: 150_000 }, record(lines));
    const { rows } = await admin.query('SELECT document_model, payable_cents::int AS paga FROM public.fiscal_price_composition_lines WHERE composition_id = $1 ORDER BY line_index', [saved.split.compositionId]);
    expect(rows).toEqual([{ document_model: 'nfe', paga: 100_000 }, { document_model: 'nfse', paga: 50_000 }]);
  });

  it('V09 (NFS-e, falta 1 centavo): a venda sai por 89,99, e só com a composição que explica o centavo', async () => {
    const v09 = line(0, 'servico', [9_000, 8_183, 808, 4, 4], { documentModel: 'nfse', unadjustedCents: 1 });
    await saleWith(A, { totalCents: 8_999, onTopCents: -1 }, record([v09]));
    expect(await refusal(inScope(A, (tx) => sale(tx, A, { totalCents: 8_999, onTopCents: -1 })))).toContain('SALES_TAXES_ON_TOP_WITHOUT_COMPOSITION');
  });

  it('IPI e ICMS-ST (D7) somam por cima do combinado, nos dois modos, sem outra migração', async () => {
    const onTop = { otherOnTop: [{ taxKind: 'ipi', amountCents: 5_000 }, { taxKind: 'icms_st', amountCents: 1_234 }] } as const;
    const inclui = line(0, 'a', V02, { ...onTop, payableCents: 106_234 });
    const { id } = await saleWith(A, { totalCents: 106_234, onTopCents: 6_234 }, record([inclui]));
    expect(await find(A, 'venda', id)).toMatchObject({ payableCents: 106_234, netCents: 92_072, otherOnTopCents: 6_234, lines: [{ otherOnTopCents: 6_234 }] });
    const so2026 = line(0, 'a', [100_000, 100_000, 0, 0, 0], { ...onTop, payableCents: 106_234 });
    const venda2026 = await saleWith(A, { totalCents: 106_234, onTopCents: 6_234, issueDate: '2026-12-31' }, record([so2026], { mode: 'sem', factDate: '2026-12-31' }));
    expect(await find(A, 'venda', venda2026.id)).toMatchObject({ mode: 'sem', payableCents: 106_234, netCents: 100_000, cbsCents: 0, ibsCents: 0, otherOnTopCents: 6_234 });
  });

  it('contrato (V11), OS (V25) e caixa (V27) gravam pela origem deles; a venda que nasceu lá não aceita composição como venda', async () => {
    const contractId = randomUUID();
    const billingId = randomUUID();
    const v11 = record([line(0, 'mensalidade', [150_000, 150_000, 14_820, 71, 71], { documentModel: 'nfse' })], { mode: 'sem' });
    const contractSale = await inScope(A, async (tx) => {
      await tx.execute(sql`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, start_date, owner_id, created_by)
        VALUES (${contractId}, ${tenantId}, ${A.companyId}, ${++sequence}, ${party[A.companyId]}::uuid, '2027-01-01', 'dono', 'teste:r27a3')`);
      const saleId = await sale(tx, A, { totalCents: 164_962, onTopCents: 14_962, origin: 'contrato', mode: 'sem' });
      await tx.execute(sql`INSERT INTO public.sales_contract_billings (id, tenant_id, company_id, contract_id, competence, due_date, amount, sales_document_id)
        VALUES (${billingId}, ${tenantId}, ${A.companyId}, ${contractId}, '2027-01', '2027-01-10', 1649.62, ${saleId}::uuid)`);
      await repository.record(tx, A, { kind: 'contrato_ciclo', id: `${contractId}:${billingId}`, salesDocumentId: saleId }, v11);
      return saleId;
    });
    expect(await find(A, 'contrato_ciclo', `${contractId}:${billingId}`)).toMatchObject({ payableCents: 164_962 });
    expect(await refusal(inScope(A, (tx) => repository.record(tx, A, { kind: 'venda', id: contractSale }, v11)))).toContain('PRICE_COMPOSITION_ORIGIN_MISMATCH');

    const orderId = randomUUID();
    const v25 = record([line(0, 'servico', [20_000, 20_000, 1_976, 10, 10], { documentModel: 'nfse' }), line(1, 'peca', [30_000, 30_000, 2_558, 12, 12])], { mode: 'sem' });
    await inScope(A, async (tx) => {
      await tx.execute(sql`INSERT INTO public.service_orders (id, tenant_id, company_id, number, sequence_number, customer_party_id, reported_issue, created_by)
        VALUES (${orderId}, ${tenantId}, ${A.companyId}, 'OS-000001', 1, ${party[A.companyId]}::uuid, 'Defeito SINTETICO', 'teste:r27a3')`);
      const saleId = await sale(tx, A, { totalCents: 54_578, onTopCents: 4_578, origin: 'ordem_servico', serviceOrderId: orderId, mode: 'sem' });
      await repository.record(tx, A, { kind: 'ordem_servico', id: orderId, salesDocumentId: saleId }, v25);
    });
    expect(await find(A, 'ordem_servico', orderId)).toMatchObject({ payableCents: 54_578 });

    const posSaleId = await posSale(A, 28_985);
    const v27 = record([line(0, 'a', [8_995, 8_283, 706, 3, 3], { documentModel: 'nfce' }), line(1, 'b', [19_990, 18_404, 1_570, 8, 8], { documentModel: 'nfce', adjusted: ['cbs'] })]);
    await inScope(A, (tx) => repository.record(tx, A, { kind: 'pdv', id: posSaleId }, v27));
    expect(await find(A, 'pdv', posSaleId)).toMatchObject({ payableCents: 28_985, netCents: 26_687, cbsCents: 2_276, ibsCents: 22 });
    const outra = await posSale(A, 28_984);
    expect(await refusal(inScope(A, (tx) => repository.record(tx, A, { kind: 'pdv', id: outra }, v27)))).toContain('PRICE_COMPOSITION_ORIGIN_MISMATCH');
  });

  async function posSale(scope: EstoqueScope, totalCents: number): Promise<string> {
    const [terminal, register, id] = [randomUUID(), randomUUID(), randomUUID()];
    await admin.query('BEGIN');
    await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, 'dono', 'dono')`,
      [terminal, scope.tenantId, scope.companyId, `Caixa SINTETICO ${terminal.slice(0, 8)}`, `R27-${terminal.slice(0, 8).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount_cents, opened_at) VALUES ($1, $2, $3, $4, 'Operador', 'fechado', 0, now())`,
      [register, scope.tenantId, scope.companyId, terminal]);
    await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, discount_cents, subtotal_cents, total_cents, status) VALUES ($1, $2, $3, $4, 0, $5, $5, 'concluida')`,
      [id, scope.tenantId, scope.companyId, register, totalCents]);
    await admin.query('COMMIT');
    return id;
  }

  /* ----------------------------------------------------------------------------------------------
   * O que o banco recusa (SQL direto, sem a aplicação)
   * -------------------------------------------------------------------------------------------- */

  const HEADER = { agreed_cents: 100_000, net_cents: 92_072, cbs_cents: 7_852, ibs_uf_cents: 38, ibs_mun_cents: 38, ipi_cents: 0, icms_st_cents: 0, payable_cents: 100_000, unadjusted_cents: 0 };
  const LINE = { ...HEADER, product_cents: 92_072, discount_cents: 0, freight_cents: 0, insurance_cents: 0, other_cents: 0 };
  type Values = Record<string, unknown>;

  async function rawInsert(table: string, values: Values): Promise<void> {
    const names = Object.keys(values);
    await app.query(`INSERT INTO public.${table} (${names.join(', ')}) VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')})`, Object.values(values));
  }
  /** Grava direto como dz23_app: venda de 1.000,00 "inclui", cabeçalho e linhas com o que o caso trocar. */
  async function raw(header: Values, lines: Values[], options: { scope?: EstoqueScope; saleId?: string; extra?: (compositionId: string) => Promise<unknown> } = {}): Promise<string> {
    const scope = options.scope ?? A;
    const saleId = options.saleId ?? await inScope(scope, (tx) => sale(tx, scope, { totalCents: 100_000 }));
    const id = randomUUID();
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      await rawInsert('fiscal_price_compositions', { id, tenant_id: scope.tenantId, company_id: scope.companyId, establishment_id: matriz[scope.companyId], origin_kind: 'venda', origin_id: saleId,
        sales_document_id: saleId, version: 1, mode: 'inclui', fact_date: DAY, known_at: '2027-01-04T12:00:00Z', engine_version: 'fiscal-engine:v2', rules: JSON.stringify([{ id: 'r', version: 1 }]),
        input: '{}', input_sha256: HASH('b'), composition_hash: HASH('a'), line_count: lines.length || 1, created_by: 'teste:r27a3', ...HEADER, ...header });
      for (const [index, values] of lines.entries()) {
        await rawInsert('fiscal_price_composition_lines', { tenant_id: scope.tenantId, company_id: scope.companyId, composition_id: id, line_index: index, item_id: `linha-${index}`, document_model: 'nfe', ...LINE, ...values });
      }
      await options.extra?.(id);
      await app.query('COMMIT');
      return id;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  it('o caso certo passa pelo mesmo caminho (as recusas abaixo são pela conta, não pelo jeito de gravar)', async () => {
    await expect(raw({}, [{}])).resolves.toMatch(/^[0-9a-f-]{36}$/u);
  });

  it.each<[string, Values, Values[], string]>([
    ['linha que paga 1 centavo a mais do que as partes', { payable_cents: 100_000 }, [{ payable_cents: 100_001 }], 'fiscal_price_composition_lines_payable_check'],
    ['total que paga 1 centavo a menos do que as partes', { payable_cents: 99_999 }, [{}], 'fiscal_price_compositions_payable_check'],
    ['total certo por dentro, mas diferente da soma das linhas', { net_cents: 92_071, cbs_cents: 7_853 }, [{}], 'PRICE_COMPOSITION_TOTALS_MISMATCH'],
    ['CBS trocada com o IBS entre a linha e o total', { ibs_uf_cents: 39, ibs_mun_cents: 37 }, [{}], 'PRICE_COMPOSITION_TOTALS_MISMATCH'],
    ['composição sem linha', { line_count: 1 }, [], 'PRICE_COMPOSITION_TOTALS_MISMATCH'],
    ['linha a mais do que o cabeçalho diz', { line_count: 1 }, [{}, { agreed_cents: 0, net_cents: 0, product_cents: 0, cbs_cents: 0, ibs_uf_cents: 0, ibs_mun_cents: 0, payable_cents: 0 }], 'PRICE_COMPOSITION_LINE_NOT_ALLOWED'],
    ['partes da nota que não somam o valor sem imposto', {}, [{ freight_cents: 1 }], 'fiscal_price_composition_lines_parts_check'],
    ['"inclui" que cobra mais do que o combinado', { agreed_cents: 99_999 }, [{ agreed_cents: 99_999 }], 'PRICE_COMPOSITION_MODE_MISMATCH'],
    ['"sem" com o valor sem imposto diferente do combinado', { mode: 'sem' }, [{}], 'PRICE_COMPOSITION_MODE_MISMATCH'],
    ['valor negativo', {}, [{ cbs_cents: -1, ibs_uf_cents: 7_891 }], 'fiscal_price_composition_lines_amounts_check'],
    ['centavo ajustado em NFS-e (quem calcula é a SEFIN)', {}, [{ document_model: 'nfse', adjusted: ['cbs'] }], 'fiscal_price_composition_lines_residue_check'],
    ['centavo de fora em NF-e', { payable_cents: 99_999, cbs_cents: 7_851, unadjusted_cents: 1 }, [{ payable_cents: 99_999, cbs_cents: 7_851, unadjusted_cents: 1 }], 'fiscal_price_composition_lines_residue_check'],
    ['regra sem versão', { rules: JSON.stringify([{ id: 'r' }]) }, [{}], 'fiscal_price_compositions_rules_check'],
    ['sem regra nenhuma', { rules: '[]' }, [{}], 'fiscal_price_compositions_rules_check'],
    ['hash que não é SHA-256', { composition_hash: 'abc' }, [{}], 'fiscal_price_compositions_hash_check'],
    ['modo desconhecido', { mode: 'talvez' }, [{}], 'fiscal_price_compositions_mode_check'],
    ['id de origem que não é o da venda ligada', { origin_id: randomUUID() }, [{}], 'fiscal_price_compositions_origin_check'],
  ])('recusa: %s', async (_name, header, lines, expected) => {
    expect(await refusal(raw(header, lines))).toContain(expected);
  });

  it('recusa composição que fecha sozinha mas não é o total da venda', async () => {
    const saleId = await inScope(A, (tx) => sale(tx, A, { totalCents: 100_001 }));
    expect(await refusal(raw({}, [{}], { saleId }))).toContain('PRICE_COMPOSITION_ORIGIN_MISMATCH');
  });

  it('recusa total da venda que não soma os tributos por fora, e tributo por fora sem composição na venda confirmada', async () => {
    const venda = (totalCents: number, onTopCents: number, extra: Partial<SaleOptions> = {}) => inScope(A, (tx) => sale(tx, A, { totalCents, onTopCents, mode: 'sem', ...extra }));
    expect(await refusal(venda(108_610, 8_610))).toContain('SALES_TAXES_ON_TOP_WITHOUT_COMPOSITION');
    expect(await refusal(venda(108_610, 8_610, { kind: 'orcamento', status: 'rascunho' }))).toBe('NADA RECUSADO');
    // R-R27-B6-04: o orçamento também mostra o ajuste de centavo do serviço; acima do limite recusa.
    expect(await refusal(venda(99_999, -1, { kind: 'orcamento', status: 'rascunho' }))).toBe('NADA RECUSADO');
    expect(await refusal(venda(96_999, -3_001, { kind: 'orcamento', status: 'rascunho' }))).toContain('sales_documents_taxes_on_top_check');
    const quote = await inScope(A, (tx) => sale(tx, A, { totalCents: 108_610, onTopCents: 8_610, kind: 'orcamento', status: 'rascunho', mode: 'sem' }));
    expect(await refusal(inScope(A, (tx) => tx.execute(sql`UPDATE public.sales_documents SET taxes_on_top_cents = 8611 WHERE id = ${quote}`)))).toContain('sales_documents_total_check');
  });

  it('linha não entra depois: nem em outra transação, nem forçando a conferência antes', async () => {
    const zero = { agreed_cents: 0, net_cents: 0, product_cents: 0, cbs_cents: 0, ibs_uf_cents: 0, ibs_mun_cents: 0, payable_cents: 0 };
    const id = await raw({}, [{}]);
    const late = (index: number) => rawInsert('fiscal_price_composition_lines', { tenant_id: tenantId, company_id: A.companyId, composition_id: id, line_index: index, item_id: `tarde-${index}`, document_model: 'nfe', ...LINE, ...zero });
    for (const index of [0, 1]) {
      expect(await refusal(asApp(A, () => late(index)))).toContain('PRICE_COMPOSITION_LINE_NOT_ALLOWED');
    }
    expect(await refusal(raw({}, [{}], { extra: async (compositionId) => {
      await app.query('SET CONSTRAINTS ALL IMMEDIATE');
      await rawInsert('fiscal_price_composition_lines', { tenant_id: tenantId, company_id: A.companyId, composition_id: compositionId, line_index: 1, item_id: 'extra', document_model: 'nfe', ...LINE });
    } }))).toContain('PRICE_COMPOSITION_LINE_NOT_ALLOWED');
  });

  it('gravar dentro de um SAVEPOINT da mesma transação continua valendo', async () => {
    await expect(inScope(A, async (tx) => {
      const id = await sale(tx, A, { totalCents: 100_000 });
      await tx.transaction((nested) => repository.record(nested as DatabaseTransaction, A, { kind: 'venda', id }, record([line(0, 'a', V02)])));
    })).resolves.toBeUndefined();
  });

  async function asApp<T>(scope: EstoqueScope, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query('COMMIT');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  it('composição gravada não é editada, apagada nem esvaziada, nem pelo dono das tabelas', async () => {
    const id = await raw({}, [{}]);
    for (const table of TABLES) {
      const key = table === 'fiscal_price_compositions' ? 'id' : 'composition_id';
      expect(await refusal(asApp(A, () => app.query(`UPDATE public.${table} SET net_cents = net_cents WHERE ${key} = $1`, [id])))).toContain('42501');
      expect(await refusal(asApp(A, () => app.query(`DELETE FROM public.${table} WHERE ${key} = $1`, [id])))).toContain('42501');
      expect(await refusal(admin.query(`UPDATE public.${table} SET net_cents = net_cents WHERE ${key} = $1`, [id]))).toContain('DZ23_FISCAL_APPEND_ONLY');
      expect(await refusal(admin.query(`DELETE FROM public.${table} WHERE ${key} = $1`, [id]))).toContain('DZ23_FISCAL_APPEND_ONLY');
      expect(await refusal(admin.query(`TRUNCATE public.${table} CASCADE`))).toContain('DZ23_FISCAL_APPEND_ONLY');
    }
  });

  /* ----------------------------------------------------------------------------------------------
   * Correção e corrida
   * -------------------------------------------------------------------------------------------- */

  it('correção é outra versão ligada à anterior; vale a última, e a primeira continua lá', async () => {
    const { id, saved } = await saleWith(A, { totalCents: 100_000 }, record([line(0, 'a', V02)]));
    const origin = { kind: 'venda', id } as const;
    const fixed = record([line(0, 'a', [100_000, 92_073, 7_851, 38, 38])], { compositionHash: HASH('c') });
    const correction = { supersedesId: saved.split.compositionId, reason: 'Regra da CBS corrigida na fonte' };
    const second = await inScope(A, (tx) => repository.correct(tx, A, origin, fixed, correction));
    expect(second.version).toBe(2);
    expect(await find(A, 'venda', id)).toMatchObject({ compositionId: second.split.compositionId, netCents: 92_073, compositionHash: HASH('c') });
    const { rows } = await admin.query('SELECT version, supersedes_id::text AS anterior, correction_reason AS motivo, net_cents::int AS liquido FROM public.fiscal_price_compositions WHERE origin_id = $1 ORDER BY version', [id]);
    expect(rows).toEqual([{ version: 1, anterior: null, motivo: null, liquido: 92_072 }, { version: 2, anterior: saved.split.compositionId, motivo: correction.reason, liquido: 92_073 }]);

    // Corrigir de novo a versão que já foi trocada, sem motivo, ou mudando o que o cliente já pagou: recusa.
    expect(await refusal(inScope(A, (tx) => repository.correct(tx, A, origin, fixed, correction)))).toContain('PRICE_COMPOSITION_SUPERSEDED');
    expect(await refusal(inScope(A, (tx) => repository.correct(tx, A, origin, fixed, { supersedesId: second.split.compositionId, reason: '  ' })))).toContain('fiscal_price_compositions_version_check');
    expect(await refusal(inScope(A, (tx) => repository.correct(tx, A, origin, record([line(0, 'a', [100_001, 92_073, 7_852, 38, 38])]), { supersedesId: second.split.compositionId, reason: 'cobrança' }))))
      .toContain('PRICE_COMPOSITION_ORIGIN_MISMATCH');
  });

  it('versão solta, pulada ou ligada à composição de outra venda é recusada', async () => {
    const { id, saved } = await saleWith(A, { totalCents: 100_000 }, record([line(0, 'a', V02)]));
    const other = await saleWith(A, { totalCents: 100_000 }, record([line(0, 'a', V02)]));
    const version = (values: Values) => refusal(raw({ correction_reason: 'motivo', ...values }, [{}], { saleId: id }));
    expect(await version({ version: 2 })).toContain('fiscal_price_compositions_version_check');
    expect(await version({ version: 3, supersedes_id: saved.split.compositionId })).toContain('fiscal_price_compositions_supersedes_fkey');
    expect(await version({ version: 2, supersedes_id: other.saved.split.compositionId })).toContain('fiscal_price_compositions_supersedes_fkey');
  });

  it('gravar de novo a mesma conta devolve a que já existe; conta diferente é 409', async () => {
    const { id, saved } = await saleWith(A, { totalCents: 100_000 }, record([line(0, 'a', V02)]));
    const again = (composition: CompositionRecord) => inScope(A, (tx) => repository.record(tx, A, { kind: 'venda', id }, composition));
    expect(await again(record([line(0, 'a', V02)]))).toEqual({ ...saved, replay: true });
    await expect(again(record([line(0, 'a', V02)], { compositionHash: HASH('d') }))).rejects.toMatchObject({ code: 'PRICE_COMPOSITION_ALREADY_RECORDED', statusCode: 409 });
  });

  it('duas gravações ao mesmo tempo: uma composição só (mesma conta repete; conta diferente é recusada)', async () => {
    for (const other of ['a', 'd']) {
      const id = await inScope(A, (tx) => sale(tx, A, { totalCents: 100_000 }));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let firstWrote!: () => void;
      const wrote = new Promise<void>((resolve) => { firstWrote = resolve; });
      const first = inScope(A, async (tx) => {
        const saved = await repository.record(tx, A, { kind: 'venda', id }, record([line(0, 'a', V02)]));
        firstWrote();
        await gate;
        return saved;
      });
      await wrote;
      const second = inScope(A, (tx) => repository.record(tx, A, { kind: 'venda', id }, record([line(0, 'a', V02)], { compositionHash: HASH(other) })));
      const settled = Promise.allSettled([first, second]);
      // A segunda fica esperando a primeira de verdade antes de soltar.
      await expect.poll(async () => (await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype = 'transactionid'")).rows[0]?.n, { timeout: 10_000 }).toBeGreaterThan(0);
      release();
      const [one, two] = await settled;
      expect(one.status).toBe('fulfilled');
      if (other === 'a') expect(two).toMatchObject({ status: 'fulfilled', value: { version: 1, replay: true } });
      else expect(two).toMatchObject({ status: 'rejected', reason: { code: 'PRICE_COMPOSITION_ALREADY_RECORDED' } });
      expect((await admin.query('SELECT count(*)::int AS n FROM public.fiscal_price_compositions WHERE origin_id = $1', [id])).rows).toEqual([{ n: 1 }]);
    }
  });

  /*
   * FIX-R27-W1 (CI 51185261014): as duas correções passam juntas pela conferência do ON CONFLICT e só depois gravam nos índices. O ritmo é
   * controlado: um índice de teste, lido antes dos dois únicos, segura a segunda nesse ponto até a primeira confirmar. O REINDEX CONCURRENTLY
   * só muda a ordem dos índices (as restrições valem o tempo todo) e o índice de teste sai no fim.
   */
  it('duas correções que passam juntas pela conferência: a segunda recebe 409, nunca o erro cru do banco', async () => {
    const { id, saved } = await saleWith(A, { totalCents: 100_000 }, record([line(0, 'a', V02)]));
    const supersedesId = saved.split.compositionId;
    const correct = (tx: DatabaseTransaction, char: string) => repository.correct(tx, A, { kind: 'venda', id }, record([line(0, 'a', V02)], { compositionHash: HASH(char) }),
      { supersedesId, reason: `Correção ${char}` });
    const waiting = async () => (await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = 27 AND objid = 1")).rows[0]?.n;
    try {
      await admin.query(`CREATE FUNCTION public.r27_teste_pausa(uuid) RETURNS uuid LANGUAGE plpgsql IMMUTABLE AS $f$
        BEGIN IF pg_catalog.current_setting('r27.pausa', true) = 'sim' THEN PERFORM pg_catalog.pg_advisory_xact_lock(27, 1); END IF; RETURN $1; END $f$`);
      await admin.query('GRANT EXECUTE ON FUNCTION public.r27_teste_pausa(uuid) TO dz23_app');
      await admin.query('CREATE INDEX r27_teste_pausa_idx ON public.fiscal_price_compositions (public.r27_teste_pausa(id))');
      for (const name of ['version', 'supersedes']) await admin.query(`REINDEX INDEX CONCURRENTLY public.fiscal_price_compositions_${name}_key`);
      await admin.query('SELECT pg_advisory_lock(27, 1)');
      const late = refusal(inScope(A, async (tx) => {
        await tx.execute(sql`SELECT pg_catalog.set_config('r27.pausa', 'sim', true)`);
        return correct(tx, 'e');
      }));
      await expect.poll(waiting, { timeout: 10_000 }).toBe(1);
      expect(await inScope(A, (tx) => correct(tx, 'd'))).toMatchObject({ version: 2, replay: false });
      await admin.query('SELECT pg_advisory_unlock(27, 1)');
      expect(await late).toContain('PRICE_COMPOSITION_SUPERSEDED');
    } finally {
      await admin.query('SELECT pg_advisory_unlock_all()');
      await admin.query('DROP INDEX IF EXISTS public.r27_teste_pausa_idx');
      await admin.query('DROP FUNCTION IF EXISTS public.r27_teste_pausa(uuid)');
    }
    expect((await admin.query('SELECT max(version) AS v, count(*)::int AS n FROM public.fiscal_price_compositions WHERE origin_id = $1', [id])).rows).toEqual([{ v: 2, n: 2 }]);
  });
  it('dez correções ao mesmo tempo da mesma versão: só uma entra', async () => {
    const { id, saved } = await saleWith(A, { totalCents: 100_000 }, record([line(0, 'a', V02)]));
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, index) => inScope(A, (tx) => repository.correct(tx, A, { kind: 'venda', id },
      record([line(0, 'a', V02)], { compositionHash: index.toString(16).repeat(64) }), { supersedesId: saved.split.compositionId, reason: `Correção ${index}` }))));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'PRICE_COMPOSITION_SUPERSEDED', statusCode: 409 });
    expect((await admin.query('SELECT max(version) AS v, count(*)::int AS n FROM public.fiscal_price_compositions WHERE origin_id = $1', [id])).rows).toEqual([{ v: 2, n: 2 }]);
  });

  /* ----------------------------------------------------------------------------------------------
   * Sem composição, isolamento e relatório
   * -------------------------------------------------------------------------------------------- */

  it('o banco só aceita CBS e IBS cobrados em operação a partir de 01/03/2027, e a venda recusada não fica gravada', async () => {
    const vendas = async () => (await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM public.sales_documents WHERE tenant_id = $1', [tenantId])).rows[0]!.n;
    const antes = await vendas();
    for (const factDate of ['2026-12-31', '2027-01-04', '2027-02-28']) {
      const [ano, mes, dia] = factDate.split('-');
      const recusa = new RegExp(`^23514 .*só são cobrados do cliente em operação a partir de 01/03/2027; esta é de ${dia}/${mes}/${ano}`, 'u');
      expect(await refusal(saleWith(A, { totalCents: 100_000, issueDate: factDate }, record([line(0, 'a', V02)], { factDate }))), factDate).toMatch(recusa);
      expect(await refusal(saleWith(A, { totalCents: 108_610, onTopCents: 8_610, mode: 'sem', issueDate: factDate }, record([line(0, 'a', V01)], { mode: 'sem', factDate }))), factDate).toMatch(recusa);
    }
    expect(await vendas()).toBe(antes);
    const { id } = await saleWith(B, { totalCents: 100_000, issueDate: '2027-03-01' }, record([line(0, 'a', V02)], { factDate: '2027-03-01', establishmentId: matriz[B.companyId]! }));
    expect(await find(B, 'venda', id)).toMatchObject({ payableCents: 100_000, cbsCents: 7_852 });
  });

  it('desfazer essa trava do banco antes de 01/03/2027 pede ordem explícita', async () => {
    const down = readFileSync(new URL('../api/src/database/migration/scripts/down/20261228000380_cbs_ibs_cobrados_desde_marco.sql', import.meta.url), 'utf8');
    const desfazer = async (ordem: boolean) => {
      await admin.query('BEGIN');
      try {
        if (ordem) await admin.query("SELECT pg_catalog.set_config('dz23.allow_weaker_security_down', 'on', true)");
        await admin.query(down);
        return (await admin.query("SELECT count(*)::int AS n FROM pg_catalog.pg_trigger WHERE tgname = 'trg_fiscal_price_compositions_charge_start'")).rows[0] as { n: number };
      } finally {
        await admin.query('ROLLBACK');
      }
    };
    const semOrdem = await desfazer(false).catch((error: Error) => error.message);
    expect(semOrdem).toEqual(new Date() < new Date('2027-03-01T03:00:00Z') ? 'DZ23_INICIO_DA_COBRANCA_DOWN_ANTES_DE_MARCO' : { n: 0 });
    expect(await desfazer(true)).toEqual({ n: 0 });
  });

  it('fato de 31/12/2026, guia única e MEI: a venda confirma sem composição, com o mesmo total, e isso não é erro', async () => {
    for (const issueDate of ['2026-12-31', '2027-01-01']) {
      const id = await inScope(A, (tx) => sale(tx, A, { totalCents: 100_000, issueDate }));
      expect(await find(A, 'venda', id)).toBeNull();
      expect((await admin.query('SELECT total::text AS total, taxes_on_top_cents::int AS por_fora FROM public.sales_documents WHERE id = $1', [id])).rows).toEqual([{ total: '1000.00', por_fora: 0 }]);
    }
  });

  it('a empresa B não vê, não corrige e não usa a composição, a venda nem a matriz da A', async () => {
    const { id, saved } = await saleWith(A, { totalCents: 100_000 }, record([line(0, 'a', V02)]));
    const compositionId = saved.split.compositionId;
    expect(await find(B, 'venda', id)).toBeNull();
    expect(await inScope(B, (tx) => repository.find(tx, A, { kind: 'venda', id }))).toBeNull();
    expect(await inScope(B, (tx) => repository.totalsByPeriod(tx, A, { from: '2000-01-01', to: '2100-01-01' }))).toMatchObject({ compositions: 0, payableCents: 0 });
    for (const table of TABLES) expect((await asApp(B, () => app.query(`SELECT count(*)::int AS n FROM public.${table} WHERE company_id = $1`, [A.companyId]))).rows).toEqual([{ n: 0 }]);

    const saleB = await inScope(B, (tx) => sale(tx, B, { totalCents: 100_000 }));
    const asB = (header: Values) => refusal(raw(header, [{}], { scope: B, saleId: saleB }));
    expect(await asB({ origin_id: id, sales_document_id: id })).toMatch(/fiscal_price_compositions_sale_fkey|PRICE_COMPOSITION_ORIGIN_MISMATCH/u);
    expect(await asB({ establishment_id: matriz[A.companyId] })).toContain('fiscal_price_compositions_establishment_fkey');
    expect(await asB({ version: 2, supersedes_id: compositionId, correction_reason: 'x' })).toContain('fiscal_price_compositions_supersedes_fkey');
    expect(await asB({ company_id: A.companyId })).toContain('row-level security');
    expect(await refusal(asApp(B, () => rawInsert('fiscal_price_composition_lines', { tenant_id: tenantId, company_id: B.companyId, composition_id: compositionId, line_index: 0, item_id: 'x', document_model: 'nfe', ...LINE }))))
      .toContain('PRICE_COMPOSITION_LINE_NOT_ALLOWED');
    expect(await refusal(inScope(B, (tx) => repository.correct(tx, B, { kind: 'venda', id }, record([line(0, 'a', V02)]), { supersedesId: compositionId, reason: 'x' })))).toContain('PRICE_COMPOSITION_SUPERSEDED');
  });

  it('relatório: soma líquido e tributo do período só com a versão vigente', async () => {
    const period = { from: '2027-03-01', to: '2027-03-31' };
    const march = (overrides: Partial<CompositionRecord> = {}) => record([line(0, 'a', V02)], { factDate: '2027-03-31', ...overrides });
    const { id, saved } = await saleWith(A, { totalCents: 100_000 }, march());
    await saleWith(A, { totalCents: 108_610, onTopCents: 8_610, mode: 'sem' }, record([line(0, 'a', V01)], { mode: 'sem', factDate: '2027-03-01' }));
    await saleWith(A, { totalCents: 100_000 }, march({ factDate: '2027-04-01' }));
    await saleWith(B, { totalCents: 100_000 }, march({ establishmentId: matriz[B.companyId]! }));
    await inScope(A, (tx) => repository.correct(tx, A, { kind: 'venda', id }, march({ lines: [line(0, 'a', [100_000, 92_073, 7_851, 38, 38])] }), { supersedesId: saved.split.compositionId, reason: 'Regra corrigida' }));
    const totals = await inScope(A, (tx) => repository.totalsByPeriod(tx, A, period));
    expect(totals).toEqual({ compositions: 2, netCents: 192_073, cbsCents: 16_379, ibsCents: 158, otherOnTopCents: 0, payableCents: 208_610 });
  });

  it('nota: total a pagar nulo vale o total da nota; preenchido, o líquido esperado parte dele', async () => {
    const note = (documentCents: number, payable: number | null, withheld: number, expected: number) => {
      const id = randomUUID();
      return asPreCutLegacy(admin, () => admin.query(`INSERT INTO public.fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status,
          provider_http_status, provider_response, created_by, created_at, updated_at, document_cents, payable_cents, withheld_cents, expected_net_cents)
        VALUES ($1::uuid, $2::uuid, $3::uuid, 'nfse', replace($1::text, '-', ''), md5($1::text) || md5('k'), md5($1::text) || md5('r'), 'processando', 200, '{}'::jsonb, 'dono', now(), now(), $4, $5, $6, $7)`,
      [id, tenantId, A.companyId, documentCents, payable, withheld, expected]));
    };
    await note(100_000, null, 1_000, 99_000);
    await note(100_000, 108_610, 1_000, 107_610);
    expect(await refusal(note(100_000, 108_610, 1_000, 99_000))).toContain('fiscal_documents_money_check');
    expect(await refusal(note(100_000, 99_999, 0, 99_999))).toContain('fiscal_documents_money_check');
  });

  /* ----------------------------------------------------------------------------------------------
   * Linhas antigas e ciclo
   * -------------------------------------------------------------------------------------------- */

  const read = (path: string) => readFileSync(new URL(path, scriptsDir), 'utf8');

  it('o down recusa com composição gravada e fora de transação', async () => {
    await admin.query('BEGIN');
    expect(await refusal(admin.query(read(`down/${MIGRATION}`)))).toContain('DZ23_R27_PRECO_TRIBUTOS_DOWN_COM_DADOS');
    await admin.query('ROLLBACK');
    const down = read(`down/${MIGRATION}`);
    const marker = "SELECT pg_catalog.set_config('dz23.r27_down_xid', pg_catalog.txid_current()::text, true);";
    const at = down.indexOf(marker) + marker.length;
    expect(at).toBeGreaterThan(marker.length);
    await admin.query(down.slice(0, at));
    expect(await refusal(admin.query(down.slice(at)))).toContain('DZ23_R27_PRECO_TRIBUTOS_DOWN_NOT_IN_TRANSACTION');
  });

  /** As escolhas que outro arquivo de teste tenha deixado neste banco (só na transação aberta, desfeita no fim). */
  async function clearChoices(): Promise<void> {
    await admin.query("UPDATE public.sales_settings SET price_tax_mode = 'inclui', commission_tax_base = 'combinado'");
    await admin.query('UPDATE public.price_lists SET price_tax_mode = NULL');
    await admin.query("UPDATE public.sales_contracts SET price_tax_mode = 'inclui'");
  }

  /** Esvazia, só na transação aberta (desfeita no fim), o que o down recusaria. */
  async function emptyInTransaction(): Promise<void> {
    await clearChoices();
    for (const table of [...TABLES, 'sales_documents', 'fiscal_documents']) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
    await admin.query('DELETE FROM public.fiscal_price_composition_lines');
    await admin.query('DELETE FROM public.fiscal_price_compositions WHERE version > 1');
    await admin.query('DELETE FROM public.fiscal_price_compositions');
    await admin.query('UPDATE public.sales_documents SET total = total - taxes_on_top_cents::numeric / 100, taxes_on_top_cents = 0, price_tax_mode = \'inclui\'');
    await admin.query('DELETE FROM public.fiscal_documents WHERE payable_cents IS NOT NULL');
    await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
    await admin.query('SET CONSTRAINTS ALL DEFERRED');
    for (const table of [...TABLES, 'sales_documents', 'fiscal_documents']) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
  }

  it('up → down → up: orçamento, contrato, venda e nota antigos recebem "inclui" (ou nulo) e nenhum valor muda', async () => {
    // Tudo numa transação desfeita no fim: o banco fica como estava.
    await admin.query('BEGIN');
    try {
      await emptyInTransaction();

      const structure = async () => (await admin.query(`SELECT c.relname, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod) AS tipo, a.attnotnull FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        UNION ALL SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid), convalidated FROM pg_constraint WHERE connamespace = 'public'::regnamespace
        UNION ALL SELECT 'função', proname, prosrc, prosecdef FROM pg_proc WHERE pronamespace = 'dz23_private'::regnamespace ORDER BY 1, 2, 3`)).rows;
      const after = await structure();

      await admin.query(read(`down/${MIGRATION}`));
      const before = await structure();
      expect(before.length).toBeLessThan(after.length);

      const [quote, order, sold, contract] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      for (const [id, kind, status, number] of [[quote, 'orcamento', 'convertido', 900_001], [order, 'pedido', 'aberto', 900_002], [sold, 'venda', 'confirmada', 900_003]] as const) {
        await admin.query(`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, discount, freight, total, owner_id, created_by)
          VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-12-10', 1000.10, 0.10, 33.33, 1033.33, 'dono', 'dono')`, [id, tenantId, A.companyId, kind, number, status, party[A.companyId]]);
        await admin.query(`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total, allocated_discount)
          VALUES ($1, $2, $3, 1, $4, 'Item SINTETICO', 1, 1000.10, 1000.10, 0.10)`, [tenantId, A.companyId, id, item[A.companyId]]);
      }
      await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, start_date, owner_id) VALUES ($1, $2, $3, 900001, $4, '2026-12-01', 'dono')`, [contract, tenantId, A.companyId, party[A.companyId]]);
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      const ids = [quote, order, sold, contract];
      const snapshot = async () => (await admin.query(`SELECT to_jsonb(d) AS linha FROM public.sales_documents d WHERE id = ANY ($1::uuid[]) UNION ALL SELECT to_jsonb(c) FROM public.sales_contracts c WHERE id = ANY ($1::uuid[])
        UNION ALL SELECT to_jsonb(f) FROM public.fiscal_documents f WHERE tenant_id = $2::uuid ORDER BY 1`, [ids, tenantId])).rows.map((row) => row.linha as Record<string, unknown>);
      const old = await snapshot();
      expect(old).toHaveLength(5);

      await admin.query(read(MIGRATION));
      // A 330 alarga a regra do total desta migração: a ida completa são as duas.
      await admin.query(read('20261228000330_r27_ajuste_de_centavo.sql'));
      const migrated = await snapshot();
      const strip = ({ price_tax_mode: _mode, taxes_on_top_cents: _onTop, payable_cents: _payable, ...rest }: Record<string, unknown>) => rest;
      const byId = (rows: Record<string, unknown>[]) => new Map(rows.map((row) => [row.id as string, row]));
      expect(byId(migrated.map(strip))).toEqual(byId(old));
      const now = byId(migrated);
      for (const id of ids) expect(now.get(id)).toMatchObject({ price_tax_mode: 'inclui' });
      for (const id of [quote, order, sold]) expect(now.get(id)).toMatchObject({ taxes_on_top_cents: 0, total: 1033.33 });
      expect(migrated.filter((row) => 'payable_cents' in row)).toEqual([expect.objectContaining({ payable_cents: null })]);
      expect((await admin.query('SELECT count(*)::int AS n FROM public.fiscal_price_compositions')).rows).toEqual([{ n: 0 }]);
      expect(await structure()).toEqual(after);

      await admin.query(read(`down/${MIGRATION}`));
      expect(await structure()).toEqual(before);
      await admin.query(read(MIGRATION));
      await admin.query(read('20261228000330_r27_ajuste_de_centavo.sql'));
      expect(await structure()).toEqual(after);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it.each<[string, string, string]>([
    ['RLS sem FORCE', 'ALTER TABLE public.fiscal_price_composition_lines FORCE ROW LEVEL SECURITY;', 'RLS ENABLE + FORCE em fiscal_price_composition_lines'],
    ['privilégio a mais para o app', 'REVOKE ALL ON TABLE public.fiscal_price_compositions FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;', 'privilégio UPDATE de dz23_app em fiscal_price_compositions'],
    ['função aberta para PUBLIC', 'REVOKE ALL ON FUNCTION dz23_private.price_composition_check() FROM PUBLIC;', 'função dz23_private.price_composition_check()'],
    ['só-inserção sem gatilho', 'CREATE TRIGGER trg_fiscal_price_compositions_append_only BEFORE UPDATE OR DELETE ON public.fiscal_price_compositions\n  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();', 'gatilho trg_fiscal_price_compositions_append_only'],
    ['coluna sem UPDATE para o app', 'GRANT UPDATE (price_tax_mode, taxes_on_top_cents) ON TABLE public.sales_documents TO dz23_app;', 'privilégio de dz23_app em sales_documents.price_tax_mode'],
  ])('a conferência final falha fechado: %s', async (_name, removed, expected) => {
    const up = read(MIGRATION).replace(/\r\n/gu, '\n');
    expect(up).toContain(removed);
    await admin.query('BEGIN');
    try {
      await emptyInTransaction();
      await admin.query(read(`down/${MIGRATION}`));
      expect(await refusal(admin.query(up.replace(removed, '')))).toContain(`DZ23_R27_PRECO_TRIBUTOS_CHECK:${expected}`);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
  it('o down recusa também quando há escolha gravada nas telas ou total a pagar na nota', async () => {
    const down = read(`down/${MIGRATION}`);
    const cases: Array<[string, string]> = [
      ['sales_settings', "INSERT INTO public.sales_settings (tenant_id, company_id, price_tax_mode) VALUES ('t-r27', 'c-r27', 'sem')"],
      ['sales_settings', "INSERT INTO public.sales_settings (tenant_id, company_id, commission_tax_base) VALUES ('t-r27', 'c-r27', 'sem_cbs_ibs')"],
      ['price_lists', "INSERT INTO public.price_lists (tenant_id, company_id, name, kind, price_tax_mode, created_by) VALUES ('t-r27', 'c-r27', 'Lista SINTETICO', 'fixa', 'inclui', 'dono')"],
      ['fiscal_documents', 'SELECT 1'],
    ];
    for (const [table, insert] of cases) {
      await admin.query('BEGIN');
      try {
        for (const name of [...TABLES, 'sales_documents']) await admin.query(`ALTER TABLE public.${name} DISABLE TRIGGER USER`);
        await admin.query('DELETE FROM public.fiscal_price_composition_lines');
        await admin.query('DELETE FROM public.fiscal_price_compositions WHERE version > 1');
        await admin.query('DELETE FROM public.fiscal_price_compositions');
        await admin.query("UPDATE public.sales_documents SET total = total - taxes_on_top_cents::numeric / 100, taxes_on_top_cents = 0, price_tax_mode = 'inclui'");
        await clearChoices();
        await admin.query(insert);
        expect(await refusal(admin.query(down))).toContain(`DZ23_R27_PRECO_TRIBUTOS_DOWN_COM_DADOS:${table}`);
      } finally {
        await admin.query('ROLLBACK');
      }
    }
  });
});
