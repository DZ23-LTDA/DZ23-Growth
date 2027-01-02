import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { dispatchFiscalOriginReaders } from '../api/src/fiscal/dce/index.js';
import { FiscalIssuanceService, manualFiscalOriginReader, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  OriginFiscalService, PostgresFiscalOriginLinkRepository, postgresFiscalOriginSources, postgresOriginDraftDependencies, salesFiscalOriginReaders, withOriginDrafts,
} from '../api/src/fiscal/origins/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { InventoryStockService } from '../api/src/inventory/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { PosRepository } from '../api/src/pos/index.js';
import { createPostgresPosSalesBridge } from '../api/src/pos/pos-sales.bridge.js';
import { SaleV2Service, legacyPosSaleOf, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { PosSettingsService, postgresPosSettingsBackend } from '../api/src/pos/settings/pos-settings.service.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { TefService, TefSimulatorAdapter, postgresTefBackend } from '../api/src/pos/tef/index.js';
import { startTefSimulator, type TefSimulator } from '../scripts/simuladores/tef-simulador.js';
import { validEnv } from './helpers/env.js';
import { undoLooseCardCharges } from './helpers/f5-cartao-avulso.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createKitComponent, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { runDownAutocommitEachStatement, runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { operationFor } from './helpers/fiscal-cenarios.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { gatesBeforeReform } from './helpers/trava-antes-da-reforma.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FiscalActorContext, FiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import type { FiscalOriginLinkRepository } from '../api/src/fiscal/origins/index.js';
import type { PosSaleV2Input, SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { PosActorContext } from '../api/src/pos/shifts/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-D3 no Postgres REAL (banco descartável dz23_f5_d3, todas as migrações + a 20261213000750; dz23_app com RLS forçado):
 *   - migração 000750: colunas e restrições; ciclo up → down → up numa transação desfeita, inclusive sobre venda no formato da F4
 *     (backfill do terminal pelo turno); o down recusa com venda v2 gravada, comando a comando e em autocommit (nada muda);
 *   - venda v2: chave DERIVADA pos-v2:<deviceId>:<clientSaleId> + impressão (repetição → a mesma venda; outro corpo → 409; duas
 *     conexões com a mesma chave → uma venda), totais/troco em centavos, baixa pelo razão no depósito padrão da unidade do terminal
 *     pelo custo médio, kit e FEFO, sem saldo → recusa inteira, financeiro da F3, turno travado por último (fechado/fechando → 409);
 *   - cancelamento: estorno de estoque pelo valor EXATO, financeiro estornado, dinheiro e evento estorno_venda no turno ATUAL;
 *   - TEF: cobrança aprovada ligada à venda uma vez; não aprovada não conclui; cancelar desfaz na maquininha (simulador local);
 *   - espelho em Vendas sem segundo movimento (a porta da B8 ignora a origem pdv); NFC-e pela F4 depois da venda; falha na emissão
 *     não desfaz a venda;
 *   - "só os seus", unidade (membro sem unidade não vê venda de unidade), empresa B não vê a A, lista em ordem estável;
 *   - corrida mista venda × fechamento × cancelamento × cartão × estoque (F5_PDV_VENDA_ROUNDS, padrão 12): sem impasse;
 *   - caminho antigo (/api/pos/sales/*) pelo MESMO núcleo: impressão digital, troco não gravado, estorno exato.
 * Dados SINTETICOS; limpeza no fim; nenhuma transação fica aberta.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

function rounds(raw: string | undefined, fallback = 12): number {
  if (raw === undefined) return fallback;
  const value = Number(raw.trim());
  if (!/^\d+$/u.test(raw.trim()) || !Number.isSafeInteger(value) || value < 3) throw new Error(`F5_PDV_VENDA_ROUNDS inválido ("${raw}"): use um inteiro ≥ 3.`);
  return value;
}
const ROUNDS = rounds(process.env.F5_PDV_VENDA_ROUNDS);
const DEADLOCK = new Set(['40P01', '40001', '55P03', 'POS_SALE_CONCURRENT_UPDATE', 'POS_SHIFT_CONCURRENT_UPDATE', 'INVENTORY_CONCURRENT_UPDATE', 'POS_TEF_CONCURRENT_UPDATE']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const UP = readSql(new URL('20261213000750_f5_pdv_fingerprint.sql', scriptsDir));
const DOWN = readSql(new URL('down/20261213000750_f5_pdv_fingerprint.sql', scriptsDir));

type Outcome = { op: string; ok: boolean; code?: string; status?: number; message?: string };
async function settle(op: string, work: () => Promise<unknown>): Promise<Outcome> {
  try {
    await work();
    return { op, ok: true };
  } catch (error) {
    const failure = error as { code?: unknown; statusCode?: number; message?: string; cause?: { code?: string } };
    const code = typeof failure.code === 'string' ? failure.code : typeof failure.cause?.code === 'string' ? failure.cause.code : undefined;
    return { op, ok: false, ...(code ? { code } : {}), ...(failure.statusCode !== undefined ? { status: failure.statusCode } : {}), ...(failure.message ? { message: failure.message.slice(0, 200) } : {}) };
  }
}
async function failure(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; message?: string; details?: Record<string, unknown> }> {
  return promise.then(() => { throw new Error('esperava erro'); }, (error: { code?: string; statusCode?: number; message?: string }) => error);
}

describeWithDatabase('F5-D3: venda do PDV v2 no Postgres real', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let simulator: TefSimulator;
  let tef: TefService<DatabaseTransaction>;
  let sales: SaleV2Service<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;
  let ledger: StockLedgerService<DatabaseTransaction>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let unitId = '';
  const products = { caneta: '', corte: '', kit: '', parte: '', lote: '', unidade: '' };
  const terminals = { a: '', loja: '', b: '' };
  const lots = { cedo: '', tarde: '' };

  const scopeOf = (scope: EstoqueScope, units: string[] = []) => ({ ...scope, businessUnitIds: units });
  const ctx = (scope: EstoqueScope, actorId = 'caixa-1', extra: Partial<SaleV2ActorContext> = {}): SaleV2ActorContext => ({
    scope: scopeOf(scope, scope === A ? [unitId] : []), actorId, ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined, ...extra,
  });
  const shiftCtx = (scope: EstoqueScope, actorId = 'caixa-1'): PosActorContext => ({ scope: scopeOf(scope, scope === A ? [unitId] : []), actorId, ownerOnly: false, foreignShift: 'not_found' });
  const tefCtx = (scope: EstoqueScope, actorId = 'caixa-1') => ({ scope: scopeOf(scope, scope === A ? [unitId] : []), actorId, ownOnly: false, audit: async () => undefined });
  const key = (label: string) => `d3-${label}-${randomUUID()}`;

  async function adminScope(scope: EstoqueScope): Promise<void> {
    await adminCompanyScope(admin, scope);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [scope === A ? unitId : '']);
  }
  async function rows<T = Record<string, unknown>>(scope: EstoqueScope, text: string, params: unknown[] = []): Promise<T[]> {
    await adminScope(scope);
    return (await admin.query(text, params)).rows as T[];
  }

  async function entry(scope: EstoqueScope, unit: string | null, productId: string, qtyMilli: number, valueCents: number, newLot?: { code: string; expiresOn: string }): Promise<void> {
    await database.withTenantScope(scopeOf(scope, unit ? [unit] : []), async (tx) => {
      const location = await ledger.resolveDefaultSalesLocation(tx, scopeOf(scope, unit ? [unit] : []), 'estoquista-1', unit);
      await ledger.post(tx, scopeOf(scope, unit ? [unit] : []), 'estoquista-1', [{
        kind: 'entry', productId, locationId: location.id, lotId: null, ...(newLot ? { newLot } : {}), qtyMilli, valueCents,
        origin: { kind: 'teste_d3', id: randomUUID(), lineId: productId }, effectKey: `d3-entrada:${randomUUID()}`, reason: 'Entrada SINTETICO',
      }]);
    });
  }

  async function newTerminal(scope: EstoqueScope, code: string, unit: string | null = null): Promise<string> {
    const id = randomUUID();
    await adminScope(scope);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'teste:f5d3', 'teste:f5d3')`, [id, scope.tenantId, scope.companyId, unit, `Terminal ${code} SINTETICO`, `${code}-${id.slice(0, 6).toUpperCase()}`]);
    return id;
  }

  async function openShift(scope: EstoqueScope, terminalId: string, actorId = 'caixa-1', initialAmountCents = 10000): Promise<string> {
    // Caso anterior que falhou no meio não deixa o terminal preso: turno aberto do terminal sai como fechado (só nos dados deste teste).
    await adminScope(scope);
    await admin.query("UPDATE public.pos_cash_registers SET status = 'fechado', closed_at = now() WHERE terminal_id = $1 AND status IN ('aberto', 'fechando')", [terminalId]);
    return (await shifts.open(shiftCtx(scope, actorId), { terminalId, initialAmountCents, operator: `Operador ${actorId}` }, key('abrir'))).shift.id;
  }

  /**
   * FIX-O10B (1B-B-02) na junção O10: o turno não fecha com cobrança de cartão aprovada sem venda (nem pendente/incerta). A
   * corrida cria cobranças AVULSAS de propósito (sem venda): antes de fechar, desfaz cada uma na maquininha (simulador), como a
   * pessoa do caixa faria. Devolve quantas desfez.
   */
  // FIX-O12F: o ajudante compartilhado também reconsulta a INCERTA e espera a cobrança ainda na maquininha (desfazer em voo é
  // recusado com 409 POS_TEF_UNCERTAIN) — antes, uma incerta ou pendente em voo deixava o fechamento seguinte recusado.
  async function undoLooseCharges(scope: EstoqueScope, shiftId: string): Promise<number> {
    return (await undoLooseCardCharges(tef, tefCtx(scope), shiftId, { keyPrefix: key('desfazer') })).undone;
  }

  async function closeShift(scope: EstoqueScope, shiftId: string, actorId = 'caixa-1'): Promise<void> {
    const preview = await shifts.closingPreview(shiftCtx(scope, actorId), shiftId);
    await shifts.close(shiftCtx(scope, actorId), shiftId, {
      informed: preview.lines.map((line) => ({ method: line.method, informedCents: line.expectedCents ?? 0 })), previewHash: preview.previewHash, idempotencyKey: key('fechar'),
    });
  }

  const input = (terminalId: string, shiftId: string, extra: Partial<PosSaleV2Input> = {}): PosSaleV2Input => ({
    deviceId: randomUUID(), clientSaleId: randomUUID(), terminalId, shiftId,
    items: [{ productId: products.caneta, qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0 }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: 6000 }], changeCents: 1000, ...extra,
  });

  async function companyStock(scope: EstoqueScope, productId: string) {
    const [row] = await rows<{ stock: string; value: string }>(scope, 'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE product_id = $1', [productId]);
    return row ?? { stock: '0.000', value: '0' };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    simulator = await startTefSimulator();
    tef = new TefService({ backend: postgresTefBackend(database), provider: new TefSimulatorAdapter({ baseUrl: simulator.url, timeoutMs: 5_000 }) });
    sales = new SaleV2Service(postgresSaleV2Backend(database), {
      tefRequired: true,
      tef: { confirm: (c, id) => tef.confirm(c.scope, id, c.actorId, c.audit), completeSaleCancellation: (c, id) => tef.completeSaleCancellation(c, id) },
    });
    shifts = new ShiftService(postgresShiftBackend(database));
    ledger = new StockLedgerService(new PostgresStockLedgerRepository());
    const created = await createTenantWithCompanies(admin, 'f5d3', 2);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    B = created.scopes[1]!;
    unitId = await createBusinessUnit(admin, A, `D3LOJA${randomUUID().slice(0, 4).toUpperCase()}`);
    products.caneta = await createCatalogProduct(admin, A, { name: 'Caneta', salePrice: '33.33', costPrice: '10.00' });
    products.corte = await createCatalogProduct(admin, A, { name: 'Corte', salePrice: '25.50', type: 'servico' });
    products.kit = randomUUID();
    await adminScope(A);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id, kit_pricing)
      VALUES ($1, $2, $3, 'kit', 'Kit presente SINTETICO', $4, 100.00, 'dono', 'fixo')`, [products.kit, A.tenantId, A.companyId, `KIT-${products.kit}`]);
    products.parte = await createCatalogProduct(admin, A, { name: 'Parte do kit', salePrice: '10.00' });
    await createKitComponent(admin, A, products.kit, products.parte, '2.0000');
    products.lote = await createCatalogProduct(admin, A, { name: 'Iogurte com lote', salePrice: '5.00', tracksLots: true, tracksExpiry: true });
    products.unidade = await createCatalogProduct(admin, A, { name: 'Caderno da loja', salePrice: '20.00' });
    await entry(A, null, products.caneta, 100_000, 1_000_000);
    await entry(A, null, products.parte, 50_000, 250_000);
    await entry(A, null, products.lote, 2_000, 600, { code: 'L-CEDO', expiresOn: '2099-01-31' });
    await entry(A, null, products.lote, 5_000, 2_000, { code: 'L-TARDE', expiresOn: '2099-06-30' });
    await entry(A, unitId, products.unidade, 10_000, 100_000);
    const lotRows = await rows<{ id: string; code: string }>(A, 'SELECT id::text AS id, code FROM public.inventory_lots WHERE product_id = $1', [products.lote]);
    lots.cedo = lotRows.find((row) => row.code === 'L-CEDO')!.id;
    lots.tarde = lotRows.find((row) => row.code === 'L-TARDE')!.id;
    terminals.a = await newTerminal(A, 'D3A');
    terminals.loja = await newTerminal(A, 'D3LOJA', unitId);
    terminals.b = await newTerminal(B, 'D3B');
  }, 120_000);

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        const tables = ['fiscal_document_origins', 'fiscal_document_events', 'fiscal_audit_events', 'fiscal_documents', 'fiscal_tax_calculations'];
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await admin.query('COMMIT');
      } catch {
        await admin.query('ROLLBACK').catch(() => undefined);
      }
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
      for (const table of ['commission_entries', 'party_addresses', 'parties', 'company_establishments', 'companies']) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
      }
      await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
    }
    await simulator?.close();
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  /* ------------------------------------------------------------------------------------------------
   * Migração 20261213000750
   * ---------------------------------------------------------------------------------------------- */

  const columns = async () => (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public'
    AND ((table_name = 'pos_finalize_idempotency' AND column_name = 'fingerprint') OR (table_name = 'pos_sales' AND column_name = 'terminal_id')
      OR (table_name = 'pos_sale_items' AND column_name IN ('price_divergence_cents', 'stock_pending', 'lot_id')))`)).rows[0]!.n;

  it('migração: ciclo up → down → up numa transação desfeita, com venda no formato da F4 ganhando o terminal do turno no backfill', async () => {
    expect(await columns()).toBe(5);
    const legacyTerminal = await newTerminal(A, 'D3F4');
    const shiftId = await openShift(A, legacyTerminal, 'caixa-f4');
    await admin.query('BEGIN');
    try {
      // Venda v2 de outras rodadas no mesmo banco: dentro desta transação (desfeita) as marcas v2 saem para o down poder rodar.
      for (const table of ['pos_finalize_idempotency', 'pos_sale_items']) await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      await admin.query('UPDATE public.pos_finalize_idempotency SET fingerprint = NULL WHERE fingerprint IS NOT NULL');
      await admin.query('UPDATE public.pos_sale_items SET price_divergence_cents = NULL, stock_pending = false, lot_id = NULL WHERE price_divergence_cents IS NOT NULL OR stock_pending OR lot_id IS NOT NULL');
      await admin.query(DOWN);
      expect(await columns()).toBe(0);
      // Venda gravada como a F4 gravava (reais; sem terminal na venda).
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', $3, true)", [A.tenantId, A.companyId, unitId]);
      const saleId = randomUUID();
      await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, discount, subtotal, total, status, created_by)
        VALUES ($1, $2, $3, $4, 0, 12.34, 12.34, 'concluida', 'caixa-f4')`, [saleId, A.tenantId, A.companyId, shiftId]);
      await admin.query(UP);
      expect(await columns()).toBe(5);
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', $3, true)", [A.tenantId, A.companyId, unitId]);
      const [sale] = (await admin.query('SELECT terminal_id::text AS terminal, total_cents::int AS cents FROM public.pos_sales WHERE id = $1', [saleId])).rows;
      expect(sale).toEqual({ terminal: legacyTerminal, cents: 1234 });
      const force = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_catalog.pg_class WHERE oid IN ('public.pos_sales'::regclass, 'public.pos_cash_registers'::regclass)
        AND relrowsecurity AND relforcerowsecurity`);
      expect(force.rows[0]).toEqual({ n: 2 });
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await columns()).toBe(5);
    await closeShift(A, shiftId, 'caixa-f4');
  });

  /* ------------------------------------------------------------------------------------------------
   * Venda v2
   * ---------------------------------------------------------------------------------------------- */

  it('venda v2: 1,500 × R$ 33,33 = 5000 com troco 1000; baixa pos_sale pelo custo médio no depósito padrão; financeiro líquido; colunas em centavos', async () => {
    const shiftId = await openShift(A, terminals.a);
    const before = await companyStock(A, products.caneta);
    const sale = await sales.finalize(ctx(A), input(terminals.a, shiftId));
    expect(sale).toMatchObject({ totalCents: 5000, subtotalCents: 5000, changeCents: 1000, terminalId: terminals.a, shiftId, ownerId: 'caixa-1', replayed: false, fiscal: { canIssue: true } });
    expect(sale.items).toEqual([expect.objectContaining({ productId: products.caneta, qtyMilli: 1500, unitPriceCents: 3333, totalCents: 5000, lotId: null, priceDivergenceCents: null, stockPending: false })]);
    const [row] = await rows(A, `SELECT total_cents::int AS t, total::text AS reais, change_cents::int AS troco, terminal_id::text AS terminal, register_id::text AS turno
      FROM public.pos_sales WHERE id = $1`, [sale.id]);
    expect(row).toEqual({ t: 5000, reais: '50.00', troco: 1000, terminal: terminals.a, turno: shiftId });
    const [claim] = await rows<{ fingerprint: string; sale: string; key: string }>(A, 'SELECT fingerprint, sale_id::text AS sale, idempotency_key AS key FROM public.pos_finalize_idempotency WHERE sale_id = $1', [sale.id]);
    expect(claim!.fingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(claim!.key).toMatch(/^pos-v2:[0-9a-f-]{36}:[0-9a-f-]{36}$/u);
    // Razão: um pos_sale de 1,500 pelo custo médio (1.000.000 / 100,000 → 10,00 × 1,5 = 15000), no depósito padrão da empresa.
    const movements = await rows<{ kind: string; qty: string; value: string; location: string | null }>(A, `SELECT movement_type AS kind, quantity::text AS qty, value_cents::text AS value,
      location_id::text AS location FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_venda' AND origin_id = $1 ORDER BY effect_key, id`, [sale.id]);
    // Junção O4 (revisão dos testes da D3): o depósito EXATO — o padrão de venda da empresa, sem unidade (antes: qualquer texto).
    // O `admin` (migrador) enxerga todos os inquilinos do banco: o filtro de empresa é obrigatório (sem ele a linha
    // dependia da ordem das suítes no banco compartilhado — falhou na cópia limpa da onda 4).
    const defaults = await rows<{ id: string }>(A, `SELECT id::text AS id FROM public.inventory_locations
      WHERE tenant_id::text = $1 AND company_id::text = $2 AND is_default_for_sales AND business_unit_id IS NULL AND active`,
    [A.tenantId, A.companyId]);
    expect(defaults).toHaveLength(1);
    const [defaultLocation] = defaults;
    expect(movements).toEqual([{ kind: 'pos_sale', qty: '-1.500', value: '-15000', location: defaultLocation!.id }]);
    expect(await companyStock(A, products.caneta)).toEqual({ stock: (Number(before.stock) - 1.5).toFixed(3), value: String(Number(before.value) - 15000) });
    // Financeiro da F3: o troco sai do dinheiro (60,00 entregues → 50,00), parcela paga no dia; caixa: venda de 5000 no turno.
    const finance = await rows<{ method: string; cents: number; status: string }>(A, `SELECT e.payment_method AS method, e.amount_cents::int AS cents, i.status
      FROM public.pos_finance_ledger_entries e JOIN public.fin_installments i ON i.id = e.fin_installment_id WHERE e.sale_id = $1 ORDER BY e.payment_index`, [sale.id]);
    expect(finance).toEqual([{ method: 'dinheiro', cents: 5000, status: 'paga' }]);
    expect(await rows(A, "SELECT type, amount_cents::int AS cents FROM public.pos_cash_movements WHERE sale_id = $1", [sale.id])).toEqual([{ type: 'venda', cents: 5000 }]);
    const preview = await shifts.closingPreview(shiftCtx(A), shiftId);
    expect(preview.lines[0]).toEqual({ method: 'dinheiro', expectedCents: 15000 });
    await closeShift(A, shiftId);
  });

  it('mesma chave e mesmo corpo → a mesma venda, sem segundo movimento; outro corpo → 409 POS_IDEMPOTENCY_CONFLICT; duas conexões → uma venda', async () => {
    const shiftId = await openShift(A, terminals.a);
    const body = input(terminals.a, shiftId);
    const first = await sales.finalize(ctx(A), body);
    const again = await sales.finalize(ctx(A), body);
    expect(again).toMatchObject({ id: first.id, replayed: true });
    expect(await failure(sales.finalize(ctx(A), { ...body, payments: [{ method: 'pix', amountCents: 5000 }], changeCents: 0 }))).toMatchObject({ code: 'POS_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    const raced = input(terminals.a, shiftId);
    const outcomes = await Promise.all([sales.finalize(ctx(A), raced), sales.finalize(ctx(A), raced), sales.finalize(ctx(A), raced)]);
    expect(new Set(outcomes.map((sale) => sale.id)).size).toBe(1);
    expect(outcomes.filter((sale) => !sale.replayed)).toHaveLength(1);
    for (const sale of [first, outcomes[0]!]) {
      expect(await rows(A, "SELECT id FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_venda' AND origin_id = $1", [sale.id])).toHaveLength(1);
      expect(await rows(A, 'SELECT id FROM public.pos_finance_ledger_entries WHERE sale_id = $1', [sale.id])).toHaveLength(1);
    }
    await closeShift(A, shiftId);
  });

  it('sem saldo: venda recusada inteira (409 INVENTORY_INSUFFICIENT_STOCK com o disponível) e nada gravado, nem a reivindicação da chave', async () => {
    const shiftId = await openShift(A, terminals.a);
    const body = input(terminals.a, shiftId, {
      items: [{ productId: products.caneta, qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0 }, { productId: products.parte, qtyMilli: 9_999_000, unitPriceCents: 1000, discountCents: 0 }],
      payments: [{ method: 'pix', amountCents: 9_999_000 + 3333 }], changeCents: 0,
    });
    const stockBefore = await companyStock(A, products.caneta);
    const error = await failure(sales.finalize(ctx(A), body));
    expect(error).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409 });
    expect(error.message).not.toMatch(/\b(the|is|was|not|already|required|invalid)\b/iu);
    expect(await companyStock(A, products.caneta)).toEqual(stockBefore);
    expect(await rows(A, 'SELECT id FROM public.pos_sales WHERE register_id = $1', [shiftId])).toEqual([]);
    expect(await rows(A, "SELECT id FROM public.pos_finalize_idempotency WHERE idempotency_key = $1", [`pos-v2:${body.deviceId}:${body.clientSaleId}`])).toEqual([]);
    await closeShift(A, shiftId);
  });

  it('caixa de UNIDADE: baixa no depósito padrão da unidade (empresa e unidade descem juntas); membro sem unidade não vê a venda', async () => {
    const shiftId = await openShift(A, terminals.loja);
    const unitBefore = await rows<{ stock: string }>(A, 'SELECT stock::text AS stock FROM public.inventory_stock_balances WHERE business_unit_id = $1 AND product_id = $2', [unitId, products.unidade]);
    const sale = await sales.finalize(ctx(A), input(terminals.loja, shiftId, {
      items: [{ productId: products.unidade, qtyMilli: 2000, unitPriceCents: 2000, discountCents: 0 }], payments: [{ method: 'pix', amountCents: 4000 }], changeCents: 0,
    }));
    expect(sale.businessUnitId).toBe(unitId);
    const unitAfter = await rows<{ stock: string }>(A, 'SELECT stock::text AS stock FROM public.inventory_stock_balances WHERE business_unit_id = $1 AND product_id = $2', [unitId, products.unidade]);
    expect(Number(unitAfter[0]!.stock)).toBe(Number(unitBefore[0]!.stock) - 2);
    const [movement] = await rows<{ unit: string; location_unit: string }>(A, `SELECT m.business_unit_id::text AS unit, l.business_unit_id::text AS location_unit FROM public.inventory_stock_movements m
      JOIN public.inventory_locations l ON l.id = m.location_id WHERE m.origin_id = $1 AND m.origin_kind = 'pdv_venda'`, [sale.id]);
    expect(movement).toEqual({ unit: unitId, location_unit: unitId });
    // Membro sem unidade: a lista vai como lista VAZIA (só registros sem unidade) — a venda da loja não aparece e o detalhe dá 404.
    const noUnit = ctx(A, 'dono-1', { scope: scopeOf(A, []) });
    expect((await sales.list(noUnit, { limit: 200 })).items.map((item) => item.id)).not.toContain(sale.id);
    expect(await failure(sales.get(noUnit, sale.id))).toMatchObject({ code: 'POS_SALE_NOT_FOUND', statusCode: 404 });
    expect((await sales.list(ctx(A, 'dono-1'), { limit: 200 })).items.map((item) => item.id)).toContain(sale.id);
    await closeShift(A, shiftId);
  });

  it('kit baixa os componentes; FEFO reparte entre dois lotes (#1 e #2) e o lote escolhido grava lot_id na linha', async () => {
    const shiftId = await openShift(A, terminals.a);
    const kit = await sales.finalize(ctx(A), input(terminals.a, shiftId, {
      items: [{ productId: products.kit, qtyMilli: 1000, unitPriceCents: 10000, discountCents: 0 }], payments: [{ method: 'pix', amountCents: 10000 }], changeCents: 0,
    }));
    expect(await rows(A, `SELECT product_id::text AS product, quantity::text AS qty FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_venda' AND origin_id = $1`, [kit.id]))
      .toEqual([{ product: products.parte, qty: '-2.000' }]);
    // PEND-330: a composição do kit fica gravada na venda, e mudar o cadastro depois não a muda.
    const composition = (id: string) => rows(A, 'SELECT kit_components AS kit FROM public.pos_sale_items WHERE sale_id = $1', [id]);
    expect(await composition(kit.id)).toEqual([{ kit: [{ productId: products.parte, factor4: 20_000 }] }]);
    const fefo = await sales.finalize(ctx(A), input(terminals.a, shiftId, {
      items: [{ productId: products.lote, qtyMilli: 3000, unitPriceCents: 500, discountCents: 0 }], payments: [{ method: 'pix', amountCents: 1500 }], changeCents: 0,
    }));
    const split = await rows<{ lot: string; qty: string; key: string }>(A, `SELECT lot_id::text AS lot, quantity::text AS qty, effect_key AS key FROM public.inventory_stock_movements
      WHERE origin_kind = 'pdv_venda' AND origin_id = $1 ORDER BY effect_key`, [fefo.id]);
    expect(split.map((movement) => [movement.lot, movement.qty, movement.key.slice(-2)])).toEqual([[lots.cedo, '-2.000', '#1'], [lots.tarde, '-1.000', '#2']]);
    expect(fefo.items[0]!.lotId).toBeNull();
    expect(await composition(fefo.id)).toEqual([{ kit: null }]);
    const chosen = await sales.finalize(ctx(A), input(terminals.a, shiftId, {
      items: [{ productId: products.lote, qtyMilli: 1000, unitPriceCents: 500, discountCents: 0, lotId: lots.tarde }], payments: [{ method: 'pix', amountCents: 500 }], changeCents: 0,
    }));
    expect(chosen.items[0]!.lotId).toBe(lots.tarde);
    expect(await rows(A, 'SELECT lot_id::text AS lot FROM public.pos_sale_items WHERE sale_id = $1', [chosen.id])).toEqual([{ lot: lots.tarde }]);
    await closeShift(A, shiftId);
  });

  it('turno fechado → 409 POS_SHIFT_CLOSED; em fechamento → 409 POS_SHIFT_CLOSING; nada gravado', async () => {
    const shiftId = await openShift(A, terminals.a);
    await shifts.startClosing(shiftCtx(A), shiftId, key('iniciar'));
    expect(await failure(sales.finalize(ctx(A), input(terminals.a, shiftId)))).toMatchObject({ code: 'POS_SHIFT_CLOSING', statusCode: 409 });
    await shifts.cancelClosing(shiftCtx(A), shiftId, key('cancelar'));
    await closeShift(A, shiftId);
    expect(await failure(sales.finalize(ctx(A), input(terminals.a, shiftId)))).toMatchObject({ code: 'POS_SHIFT_CLOSED', statusCode: 409 });
    expect(await rows(A, 'SELECT id FROM public.pos_sales WHERE register_id = $1', [shiftId])).toEqual([]);
  });

  it('cancelar: estoque volta pelo valor EXATO da saída, financeiro estornado e o dinheiro sai do turno ATUAL (evento estorno_venda); cancelar de novo = um estorno', async () => {
    const original = await openShift(A, terminals.a);
    const sale = await sales.finalize(ctx(A), input(terminals.a, original));
    const stockAfterSale = await companyStock(A, products.caneta);
    await closeShift(A, original);
    const current = await openShift(A, terminals.a, 'caixa-2');
    const preview = await sales.cancelPreview(ctx(A, 'dono-1'), sale.id);
    expect(preview.refundCashCents).toBe(5000);
    const result = await sales.cancel(ctx(A, 'dono-1'), sale.id, { reason: 'Cliente desistiu da compra', previewHash: preview.previewHash, idempotencyKey: key('cancelar') });
    expect(result.sale).toMatchObject({ status: 'cancelada', fiscal: { canIssue: false } });
    const [reversal] = await rows<{ value: string; qty: string; reverses: string }>(A, `SELECT value_cents::text AS value, quantity::text AS qty, reverses_movement_id::text AS reverses
      FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_cancelamento' AND origin_id = $1`, [sale.id]);
    const [out] = await rows<{ id: string; value: string }>(A, "SELECT id::text AS id, value_cents::text AS value FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_venda' AND origin_id = $1", [sale.id]);
    expect(reversal).toEqual({ value: String(-Number(out!.value)), qty: '1.500', reverses: out!.id });
    const back = await companyStock(A, products.caneta);
    expect(Number(back.value)).toBe(Number(stockAfterSale.value) + Number(reversal!.value));
    expect(await rows(A, `SELECT i.status FROM public.pos_finance_ledger_entries e JOIN public.fin_installments i ON i.id = e.fin_installment_id
      WHERE e.sale_id = $1 AND e.movement_type = 'pos_sale'`, [sale.id])).toEqual([{ status: 'cancelada' }]);
    expect(await rows(A, "SELECT register_id::text AS turno, amount_cents::int AS cents FROM public.pos_shift_events WHERE event_type = 'estorno_venda' AND payload ->> 'saleId' = $1", [sale.id]))
      .toEqual([{ turno: current, cents: 5000 }]);
    expect(await rows(A, "SELECT id FROM public.pos_cash_movements WHERE register_id = $1 AND type = 'cancelamento'", [original])).toEqual([]);
    const again = await sales.cancel(ctx(A, 'dono-1'), sale.id, { reason: 'Cliente desistiu da compra', previewHash: preview.previewHash, idempotencyKey: key('cancelar2') });
    expect(again.replayed).toBe(true);
    expect(await rows(A, "SELECT id FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_cancelamento' AND origin_id = $1", [sale.id])).toHaveLength(1);
    expect(await rows(A, "SELECT id FROM public.pos_shift_events WHERE event_type = 'estorno_venda' AND payload ->> 'saleId' = $1", [sale.id])).toHaveLength(1);
    await closeShift(A, current, 'caixa-2');
  });

  it('correção O8 (P-D7-e, P-D7-a): turno em fechamento recusa cancelar (prévia e cancelamento 409, nada muda); resumo do turno em centavos do banco', async () => {
    const shiftId = await openShift(A, terminals.a);
    const first = await sales.finalize(ctx(A), input(terminals.a, shiftId));
    const second = await sales.finalize(ctx(A), input(terminals.a, shiftId, { payments: [{ method: 'pix', amountCents: 5000 }], changeCents: 0 }));
    const preview = await sales.cancelPreview(ctx(A, 'dono-1'), second.id);
    // Resumo do turno lido no Postgres: 2 vendas de 5000, ticket médio 5000; nada cancelado ainda.
    expect((await shifts.get(shiftCtx(A), shiftId)).shift.summary).toEqual({ salesCount: 2, canceledCount: 0, totalSoldCents: 10000, averageTicketCents: 5000 });
    await shifts.startClosing(shiftCtx(A), shiftId, key('iniciar'));
    expect(await failure(sales.cancelPreview(ctx(A, 'dono-1'), second.id))).toMatchObject({ code: 'POS_SHIFT_CLOSING', statusCode: 409 });
    expect(await failure(sales.cancel(ctx(A, 'dono-1'), second.id, { reason: 'Cliente desistiu da compra', previewHash: preview.previewHash, idempotencyKey: key('cancelar') })))
      .toMatchObject({ code: 'POS_SHIFT_CLOSING', statusCode: 409 });
    expect(await rows(A, 'SELECT status FROM public.pos_sales WHERE id = $1', [second.id])).toEqual([{ status: 'concluida' }]);
    expect(await rows(A, "SELECT id FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_cancelamento' AND origin_id = $1", [second.id])).toEqual([]);
    await shifts.cancelClosing(shiftCtx(A), shiftId, key('cancelar-fechamento'));
    // Aberto de novo: cancela como antes; o resumo tira a cancelada do total e do ticket médio.
    await sales.cancel(ctx(A, 'dono-1'), first.id, { reason: 'Cliente desistiu da compra', previewHash: (await sales.cancelPreview(ctx(A, 'dono-1'), first.id)).previewHash, idempotencyKey: key('cancelar-aberto') });
    expect((await shifts.current(shiftCtx(A), terminals.a))?.summary).toEqual({ salesCount: 1, canceledCount: 1, totalSoldCents: 5000, averageTicketCents: 5000 });
    await closeShift(A, shiftId);
  });

  it('correção O8 (P-D7-c): Configurações › Caixa no Postgres — cria a linha da empresa, versão por updated_at com microssegundos, versão velha → 409, A não vê B', async () => {
    const settingsService = new PosSettingsService(postgresPosSettingsBackend(database));
    const audits: string[] = [];
    const actor = (scope: EstoqueScope) => ({ scope: scopeOf(scope), actorId: 'dono-1', audit: async (event: { action: string }) => { audits.push(event.action); } });
    const before = await settingsService.get(scopeOf(B));
    const created = await settingsService.update(actor(B), { offlineSalesEnabled: true, blindClosing: false, scaleLabelFormat: { kind: 'peso', codeStart: 1, codeLength: 5, valueStart: 7, valueLength: 5 }, expectedUpdatedAt: before.updatedAt }, key('caixa-config'));
    expect(created.settings).toMatchObject({ offlineSalesEnabled: true, blindClosing: false, scaleLabelFormat: { kind: 'peso', codeStart: 1, codeLength: 5, valueStart: 7, valueLength: 5 } });
    expect(created.settings.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u);
    expect(await rows(B, 'SELECT scale_label_format FROM public.pos_settings WHERE company_id = $1', [B.companyId])).toEqual([{ scale_label_format: 'kind=peso;codigo=1,5;valor=7,5' }]);
    const stale = await failure(settingsService.update(actor(B), { offlineSalesEnabled: false, blindClosing: false, scaleLabelFormat: null, expectedUpdatedAt: before.updatedAt }, key('caixa-config-velha')));
    expect(stale).toMatchObject({ code: 'POS_SETTINGS_STALE', statusCode: 409 });
    const updated = await settingsService.update(actor(B), { offlineSalesEnabled: false, blindClosing: false, scaleLabelFormat: null, expectedUpdatedAt: created.settings.updatedAt }, key('caixa-config-2'));
    expect(updated).toMatchObject({ replayed: false, settings: { offlineSalesEnabled: false, scaleLabelFormat: null } });
    expect(updated.settings.updatedAt).not.toBe(created.settings.updatedAt);
    expect(audits).toEqual(['pos.settings.updated', 'pos.settings.updated']);
    // A empresa A não enxerga a linha de B (RLS da empresa).
    expect((await settingsService.get(scopeOf(A))).offlineSalesEnabled).toBe(false);
  });

  it('TEF: cobrança aprovada ligada à venda uma vez; outra venda com a mesma cobrança → 422; negada → 422; cancelar a venda desfaz na maquininha', async () => {
    const shiftId = await openShift(A, terminals.a);
    const charge = (amountCents: number) => tef.start(tefCtx(A), { terminalId: terminals.a, shiftId, cartRef: `carrinho-${randomUUID()}`, method: 'credito', installments: 1, amountCents }, key('cobrar'));
    const approved = (await charge(5000)).transaction;
    expect(approved.status).toBe('aprovada');
    const card = (tefTransactionId?: string) => input(terminals.a, shiftId, { payments: [{ method: 'credito', amountCents: 5000, ...(tefTransactionId ? { tefTransactionId } : {}) }], changeCents: 0 });
    expect(await failure(sales.finalize(ctx(A), card()))).toMatchObject({ code: 'POS_TEF_TRANSACTION_REQUIRED', statusCode: 422 });
    const sale = await sales.finalize(ctx(A), card(approved.id));
    expect(await rows(A, 'SELECT sale_id::text AS sale FROM public.pos_card_transactions WHERE id = $1', [approved.id])).toEqual([{ sale: sale.id }]);
    expect(await failure(sales.finalize(ctx(A), card(approved.id)))).toMatchObject({ code: 'POS_TEF_TRANSACTION_REQUIRED', statusCode: 422 });
    // Valor final 01 → o simulador nega: a venda não conclui.
    const denied = (await charge(5001)).transaction;
    expect(denied.status).toBe('negada');
    expect(await failure(sales.finalize(ctx(A), input(terminals.a, shiftId, { items: [{ productId: products.corte, qtyMilli: 1000, unitPriceCents: 2550, discountCents: 0 }],
      payments: [{ method: 'credito', amountCents: 2550, tefTransactionId: denied.id }], changeCents: 0 })))).toMatchObject({ code: 'POS_TEF_TRANSACTION_REQUIRED', statusCode: 422 });
    const salesOfShift = await rows(A, 'SELECT id FROM public.pos_sales WHERE register_id = $1', [shiftId]);
    expect(salesOfShift).toHaveLength(1);
    const preview = await sales.cancelPreview(ctx(A, 'dono-1'), sale.id);
    expect(preview.cardTransactionIds).toEqual([approved.id]);
    expect(preview.refundCashCents).toBe(0);
    const result = await sales.cancel(ctx(A, 'dono-1'), sale.id, { reason: 'Cartão cobrado por engano', previewHash: preview.previewHash, idempotencyKey: key('cancelar-cartao') });
    expect(result.cards.map((cardTransaction) => cardTransaction.status)).toEqual(['cancelada']);
    expect(await rows(A, 'SELECT status, pending_operation FROM public.pos_card_transactions WHERE id = $1', [approved.id])).toEqual([{ status: 'cancelada', pending_operation: null }]);
    await closeShift(A, shiftId);
  });

  it('espelho em Vendas NÃO baixa de novo (a porta da B8 ignora a origem pdv) e a NFC-e sai pela F4 depois da venda; falha na emissão não desfaz a venda', async () => {
    const shiftId = await openShift(A, terminals.a);
    const sale = await sales.finalize(ctx(A), input(terminals.a, shiftId, { items: [{ productId: products.caneta, qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0 }], payments: [{ method: 'pix', amountCents: 3333 }], changeCents: 0 }));
    const movementsBefore = await rows(A, 'SELECT id FROM public.inventory_stock_movements WHERE product_id = $1', [products.caneta]);
    const bridge = createPostgresPosSalesBridge(database);
    const mirror = await bridge.recordSale({ scope: scopeOf(A, []), sale: legacyPosSaleOf(sale), actorId: 'caixa-1', audit: async () => undefined });
    expect(mirror).toMatchObject({ created: true });
    expect(await rows(A, "SELECT origin, status FROM public.sales_documents WHERE id = $1", [mirror.salesDocumentId])).toEqual([{ origin: 'pdv', status: 'confirmada' }]);
    expect(await rows(A, 'SELECT id FROM public.inventory_stock_movements WHERE product_id = $1', [products.caneta])).toEqual(movementsBefore);

    await adminScope(A);
    // Dados fiscais do produto (o leitor da origem pdv da F4 exige o NCM).
    await admin.query("UPDATE public.catalog_items SET ncm = '96081000', origin = 0, unit = 'UN' WHERE id = $1", [products.caneta]);
    const [establishment] = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street,
      address_number, district, postal_code) VALUES ($1, $2, true, 'Loja SINTETICA LTDA', '12345678000195', 'America/Sao_Paulo', 'teste:f5d3', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')
      RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows;
    expect(establishment!.id).toMatch(/^[0-9a-f-]{36}$/u);
    const backend = postgresFiscalIssuanceBackend(database) as FiscalIssuanceBackend<unknown>;
    const origins = dispatchFiscalOriginReaders(salesFiscalOriginReaders(postgresFiscalOriginSources(database)), manualFiscalOriginReader());
    const clock = { now: () => new Date() };
    const drafts = { ...postgresOriginDraftDependencies(database, clock), operationRules: async () => [operationFor({ id: '0c5a0000-0000-4000-8000-00000000d301', documentType: 'nfce', name: 'Venda PDV SINTETICO' })] };
    const composer = fakeComposer();
    const provider = new FakeFiscalProvider();
    const issuance = new FiscalIssuanceService({ releaseGates: gatesBeforeReform, backend, origins, composer: withOriginDrafts(composer, drafts), calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider), quota: fakeQuota(), clock });
    const fiscal = new OriginFiscalService({ backend, origins, drafts, preview: { preview: async () => { throw new Error('prévia fora deste teste'); } }, issuance, clock,
      links: new PostgresFiscalOriginLinkRepository() as unknown as FiscalOriginLinkRepository<unknown> });
    const fiscalCtx: FiscalActorContext = { tenantId: A.tenantId, companyId: A.companyId, actorId: 'caixa-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    // Emissor fora do ar: a emissão falha e a venda continua concluída, com o estoque baixado uma vez (a nota não desfaz a venda).
    provider.issueScript = () => new Error('conexão recusada pelo emissor SINTETICO');
    const failed = await settle('nfce', () => fiscal.issue(fiscalCtx, { kind: 'pdv', id: sale.id }, { type: 'nfce', previewHash: composer.previewHash(), idempotencyKey: key('nfce-falha') }));
    const docsAfterFailure = await rows<{ id: string; status: string; type: string }>(A, "SELECT id::text AS id, canonical_status AS status, type FROM public.fiscal_documents WHERE origin_kind = 'pdv' AND origin_id = $1", [sale.id]);
    // Falha depois de enviar = "pode ter saído": a nota fica em situação incerta (a F4 consulta antes de qualquer nova tentativa).
    expect(failed).toMatchObject({ ok: true });
    expect(docsAfterFailure.map((doc) => [doc.type, doc.status])).toEqual([['nfce', 'situacao_incerta']]);
    expect(await rows(A, 'SELECT status FROM public.pos_sales WHERE id = $1', [sale.id])).toEqual([{ status: 'concluida' }]);
    expect(await rows(A, "SELECT id FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_venda' AND origin_id = $1", [sale.id])).toHaveLength(1);
    expect(await rows(A, 'SELECT id FROM public.pos_finance_ledger_entries WHERE sale_id = $1', [sale.id])).toHaveLength(1);
    // Uma segunda emissão não duplica a nota; a consulta ao emissor (simulação da F4) resolve a incerta como autorizada.
    expect(await settle('nfce', () => fiscal.issue(fiscalCtx, { kind: 'pdv', id: sale.id }, { type: 'nfce', previewHash: composer.previewHash(), idempotencyKey: key('nfce') })))
      .toMatchObject({ ok: false, code: 'FISCAL_DOCUMENT_ALREADY_ISSUED', status: 409 });
    provider.consultScript = (_reference, type) => authorizedOutcome(type);
    await issuance.refresh(fiscalCtx, docsAfterFailure[0]!.id);
    const docs = await rows<{ status: string; type: string }>(A, "SELECT canonical_status AS status, type FROM public.fiscal_documents WHERE origin_kind = 'pdv' AND origin_id = $1", [sale.id]);
    expect(docs).toEqual([{ status: 'autorizada', type: 'nfce' }]);
    expect(await rows(A, 'SELECT status FROM public.pos_sales WHERE id = $1', [sale.id])).toEqual([{ status: 'concluida' }]);
    await closeShift(A, shiftId);
  });

  it('"só os seus", empresa B e ordem estável: operador vê só os turnos que abriu; B não vê a venda da A (404); mesmo instante → id DESC', async () => {
    const shiftId = await openShift(A, terminals.a);
    const one = await sales.finalize(ctx(A), input(terminals.a, shiftId, { payments: [{ method: 'pix', amountCents: 5000 }], changeCents: 0 }));
    const two = await sales.finalize(ctx(A), input(terminals.a, shiftId, { payments: [{ method: 'pix', amountCents: 5000 }], changeCents: 0 }));
    await adminScope(A);
    await admin.query("UPDATE public.pos_sales SET created_at = '2099-01-01T12:00:00Z' WHERE id = ANY($1::uuid[])", [[one.id, two.id]]);
    const first = (await sales.list(ctx(A, 'dono-1'), { shiftId, limit: 10 })).items.map((sale) => sale.id);
    const second = (await sales.list(ctx(A, 'dono-1'), { shiftId, limit: 10 })).items.map((sale) => sale.id);
    expect(first).toEqual(second);
    expect(first).toEqual([one.id, two.id].sort().reverse());
    const page = await sales.list(ctx(A, 'dono-1'), { shiftId, limit: 1 });
    expect(page.nextCursor).not.toBeNull();
    expect((await sales.list(ctx(A, 'dono-1'), { shiftId, limit: 1, cursor: page.nextCursor! })).items.map((sale) => sale.id)).toEqual([first[1]]);
    expect((await sales.list(ctx(A, 'caixa-2', { ownerOnly: true }), { shiftId, limit: 10 })).items).toEqual([]);
    expect((await sales.list(ctx(A, 'caixa-1', { ownerOnly: true }), { shiftId, limit: 10 })).items).toHaveLength(2);
    expect(await failure(sales.get(ctx(A, 'caixa-2', { ownerOnly: true }), one.id))).toMatchObject({ code: 'POS_SALE_NOT_FOUND', statusCode: 404 });
    expect(await failure(sales.get(ctx(B, 'dono-b'), one.id))).toMatchObject({ code: 'POS_SALE_NOT_FOUND', statusCode: 404 });
    expect(await failure(sales.finalize(ctx(B, 'dono-b'), input(terminals.a, shiftId)))).toMatchObject({ code: 'POS_TERMINAL_NOT_FOUND', statusCode: 404 });
    // Venda no turno de OUTRO operador ("só os seus") → 404 igual ao inexistente, conferido sob a trava.
    expect(await failure(sales.finalize(ctx(A, 'caixa-2', { ownerOnly: true }), input(terminals.a, shiftId)))).toMatchObject({ code: 'POS_SHIFT_NOT_FOUND', statusCode: 404 });
    await closeShift(A, shiftId);
  });

  it('caminho antigo pelo MESMO núcleo: impressão digital (outro corpo → 409), troco não gravado, sem saldo → POS_INSUFFICIENT_STOCK, cancelamento pelo valor exato', async () => {
    const pos = new PosRepository(database);
    const legacyScope = scopeOf(A, []);
    // Turnos abertos de outros casos no Caixa 1 da empresa saem antes.
    await adminScope(A);
    await admin.query(`UPDATE public.pos_cash_registers SET status = 'fechado', closed_at = now() WHERE company_id = $1 AND status IN ('aberto', 'fechando')
      AND terminal_id IN (SELECT id FROM public.pos_terminals WHERE company_id = $1 AND is_legacy_default AND business_unit_id IS NULL)`, [A.companyId]);
    const register = await pos.openRegister(legacyScope, { operator: 'Caixa antigo', initialAmount: 100, actorId: 'caixa-1' });
    const legacyKey = key('venda-antiga');
    const body = { idempotencyKey: legacyKey, actorId: 'caixa-1', discount: 0, subtotal: 33.33, total: 33.33,
      items: [{ productId: products.caneta, name: 'Caneta', unitPrice: 33.33, quantity: 1 }], payments: [{ method: 'dinheiro' as const, amount: 33.33 }] };
    const sale = await pos.finalizeSale(legacyScope, body);
    expect(sale).toMatchObject({ total: 33.33, registerId: register.id, status: 'concluida' });
    expect((await pos.finalizeSale(legacyScope, body)).id).toBe(sale.id);
    expect(await failure(pos.finalizeSale(legacyScope, { ...body, payments: [{ method: 'pix', amount: 33.33 }] }))).toMatchObject({ code: 'POS_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect(await rows(A, 'SELECT change_cents::int AS troco, terminal_id IS NOT NULL AS terminal FROM public.pos_sales WHERE id = $1', [sale.id])).toEqual([{ troco: 0, terminal: true }]);
    expect(await failure(pos.finalizeSale(legacyScope, { ...body, idempotencyKey: key('venda-antiga-sem-saldo'), subtotal: 99_990, total: 99_990,
      items: [{ productId: products.parte, name: 'Parte', unitPrice: 10, quantity: 9999 }], payments: [{ method: 'pix', amount: 99_990 }] }))).toMatchObject({ code: 'POS_INSUFFICIENT_STOCK', statusCode: 409 });
    const canceled = await pos.cancelSale(legacyScope, { id: sale.id, reason: 'Erro', operator: 'Gerente', actorId: 'dono-1' });
    expect(canceled.status).toBe('cancelada');
    const values = await rows<{ kind: string; value: string }>(A, `SELECT movement_type AS kind, value_cents::text AS value FROM public.inventory_stock_movements
      WHERE origin_id = $1 ORDER BY movement_type`, [sale.id]);
    expect(values.map((value) => value.kind)).toEqual(['pos_reversal', 'pos_sale']);
    expect(Number(values[0]!.value)).toBe(-Number(values[1]!.value));
    await pos.closeRegister(legacyScope, { registerId: register.id, informedAmount: 100, actorId: 'caixa-1' });
  });

  it('FIX-F5-O4 M4: caminho antigo com empate de meio centavo em 2 e 5 linhas — a soma da tela é aceita e venda, pagamentos, caixa e título gravam o total do servidor', async () => {
    const pos = new PosRepository(database);
    const legacyScope = scopeOf(A, []);
    await adminScope(A);
    await admin.query(`UPDATE public.pos_cash_registers SET status = 'fechado', closed_at = now() WHERE company_id = $1 AND status IN ('aberto', 'fechando')
      AND terminal_id IN (SELECT id FROM public.pos_terminals WHERE company_id = $1 AND is_legacy_default AND business_unit_id IS NULL)`, [A.companyId]);
    const register = await pos.openRegister(legacyScope, { operator: 'Caixa antigo', initialAmount: 0, actorId: 'caixa-1' });
    // 0,5 × R$ 5,25 = 262,5 centavos por linha: a tela soma 263 por linha; o servidor grava 262 (meio-par).
    const line = { productId: products.caneta, name: 'Caneta', unitPrice: 5.25, quantity: 0.5 };
    let cash = 0;
    for (const [lines, screen, server] of [[2, 5.26, 524], [5, 13.15, 1310]] as const) {
      const sale = await pos.finalizeSale(legacyScope, { idempotencyKey: key(`empate-${lines}`), actorId: 'caixa-1', discount: 0, subtotal: screen, total: screen,
        items: Array.from({ length: lines }, () => line), payments: [{ method: 'dinheiro' as const, amount: screen }] });
      cash += server;
      expect(await rows(A, 'SELECT subtotal_cents::int AS subtotal, total_cents::int AS total FROM public.pos_sales WHERE id = $1', [sale.id])).toEqual([{ subtotal: server, total: server }]);
      expect(await rows(A, 'SELECT method, amount_cents::int AS cents FROM public.pos_sale_payments WHERE sale_id = $1', [sale.id])).toEqual([{ method: 'dinheiro', cents: server }]);
      expect(await rows(A, "SELECT amount_cents::int AS cents FROM public.pos_cash_movements WHERE sale_id = $1 AND type = 'venda'", [sale.id])).toEqual([{ cents: server }]);
      const ledger = await rows<{ cents: number }>(A, "SELECT amount_cents::int AS cents FROM public.pos_finance_ledger_entries WHERE sale_id = $1 AND movement_type = 'pos_sale'", [sale.id]);
      expect(ledger.length).toBeGreaterThan(0);
      expect(ledger.reduce((sum, entry) => sum + entry.cents, 0)).toBe(server);
    }
    await pos.closeRegister(legacyScope, { registerId: register.id, informedAmount: cash / 100, actorId: 'caixa-1' });
  });

  it('FIX-F5-O4b M2: caminho antigo — pagamentos contra o total do SERVIDOR: empate só em Pix grava o Pix do servidor; 2 centavos abaixo e 2 de sobra sem dinheiro recusam; a sobra sai do dinheiro', async () => {
    const pos = new PosRepository(database);
    const legacyScope = scopeOf(A, []);
    await adminScope(A);
    await admin.query(`UPDATE public.pos_cash_registers SET status = 'fechado', closed_at = now() WHERE company_id = $1 AND status IN ('aberto', 'fechando')
      AND terminal_id IN (SELECT id FROM public.pos_terminals WHERE company_id = $1 AND is_legacy_default AND business_unit_id IS NULL)`, [A.companyId]);
    const register = await pos.openRegister(legacyScope, { operator: 'Caixa antigo', initialAmount: 0, actorId: 'caixa-1' });
    const tie = { productId: products.caneta, name: 'Caneta', unitPrice: 5.25, quantity: 0.5 };
    const even = { productId: products.caneta, name: 'Caneta', unitPrice: 5.27, quantity: 0.5 };
    const payments = async (saleId: string) => rows(A, 'SELECT method, amount_cents::int AS cents FROM public.pos_sale_payments WHERE sale_id = $1 ORDER BY method', [saleId]);
    const ledgerOf = async (saleId: string) => (await rows<{ cents: number }>(A, "SELECT amount_cents::int AS cents FROM public.pos_finance_ledger_entries WHERE sale_id = $1 AND movement_type = 'pos_sale'", [saleId]))
      .reduce((sum, entry) => sum + entry.cents, 0);
    // Tela 5,27, servidor 5,26, só Pix: o Pix gravado é 526 (o ajuste de 1 centavo), igual ao total e ao título.
    const pixOnly = await pos.finalizeSale(legacyScope, { idempotencyKey: key('o4b-empate-pix'), actorId: 'caixa-1', discount: 0, subtotal: 5.27, total: 5.27,
      items: [tie, even], payments: [{ method: 'pix' as const, amount: 5.27 }] });
    expect(await rows(A, 'SELECT total_cents::int AS total FROM public.pos_sales WHERE id = $1', [pixOnly.id])).toEqual([{ total: 526 }]);
    expect(await payments(pixOnly.id)).toEqual([{ method: 'pix', cents: 526 }]);
    expect(await ledgerOf(pixOnly.id)).toBe(526);
    // Duas linhas empatadas só em Pix (2 centavos sem dinheiro) e 2 centavos abaixo do servidor: recusa, nada gravado.
    const before = await rows(A, 'SELECT count(*)::int AS vendas FROM public.pos_sales WHERE register_id = $1', [register.id]);
    expect(await failure(pos.finalizeSale(legacyScope, { idempotencyKey: key('o4b-empate-pix-2'), actorId: 'caixa-1', discount: 0, subtotal: 5.26, total: 5.26,
      items: [tie, tie], payments: [{ method: 'pix', amount: 5.26 }] }))).toMatchObject({ code: 'POS_FINANCE_ALLOCATION_MISMATCH', statusCode: 409 });
    expect(await failure(pos.finalizeSale(legacyScope, { idempotencyKey: key('o4b-dois-abaixo'), actorId: 'caixa-1', discount: 0, subtotal: 5.25, total: 5.25,
      items: [tie, even], payments: [{ method: 'dinheiro', amount: 5.24 }] }))).toMatchObject({ code: 'POS_FINANCE_ALLOCATION_MISMATCH', statusCode: 409 });
    expect(await rows(A, 'SELECT count(*)::int AS vendas FROM public.pos_sales WHERE register_id = $1', [register.id])).toEqual(before);
    // Dinheiro + Pix com 2 centavos de sobra: saem do dinheiro (o caixa recebe 124; o Pix fica 400).
    const mixed = await pos.finalizeSale(legacyScope, { idempotencyKey: key('o4b-empate-misto'), actorId: 'caixa-1', discount: 0, subtotal: 5.26, total: 5.26,
      items: [tie, tie], payments: [{ method: 'dinheiro' as const, amount: 1.26 }, { method: 'pix' as const, amount: 4 }] });
    expect(await payments(mixed.id)).toEqual([{ method: 'dinheiro', cents: 124 }, { method: 'pix', cents: 400 }]);
    expect(await rows(A, "SELECT amount_cents::int AS cents FROM public.pos_cash_movements WHERE sale_id = $1 AND type = 'venda'", [mixed.id])).toEqual([{ cents: 124 }]);
    expect(await ledgerOf(mixed.id)).toBe(524);
    await pos.closeRegister(legacyScope, { registerId: register.id, informedAmount: 1.24, actorId: 'caixa-1' });
  });

  it('FIX-F5-O4c M1: findSale busca UMA venda pelo id com o MESMO alcance da lista antiga (empresa, unidade, membro sem unidade), mesmo com a lista acima do teto', async () => {
    const limited = new PosRepository(database, undefined, shifts, new SaleV2Service(postgresSaleV2Backend(database), { listAllMax: 1 }));
    const full = new PosRepository(database);
    const shiftA = await openShift(A, terminals.a);
    const pix = (amountCents: number) => ({ payments: [{ method: 'pix' as const, amountCents }], changeCents: 0 });
    const companyOne = await sales.finalize(ctx(A), input(terminals.a, shiftA, pix(5000)));
    const companyTwo = await sales.finalize(ctx(A), input(terminals.a, shiftA, pix(5000)));
    const shiftLoja = await openShift(A, terminals.loja);
    const unitSale = await sales.finalize(ctx(A), input(terminals.loja, shiftLoja, {
      items: [{ productId: products.unidade, qtyMilli: 1000, unitPriceCents: 2000, discountCents: 0 }], ...pix(2000),
    }));
    expect(unitSale.businessUnitId).toBe(unitId);
    const withUnit = scopeOf(A, [unitId]);
    const noUnit = scopeOf(A, []);
    const otherCompany = scopeOf(B, []);
    // A leitura completa passou do teto (1): a lista antiga recusa; a busca pelo id não depende dela.
    expect(await failure(limited.listSales(withUnit))).toMatchObject({ code: 'POS_SALE_LIST_TOO_LARGE', statusCode: 422 });
    // Nem mais, nem menos: para cada alcance, a busca devolve exatamente o que a lista antiga (sem teto) devolvia para o id.
    for (const scope of [withUnit, noUnit, otherCompany]) {
      const listed = await full.listSales(scope);
      for (const id of [companyOne.id, companyTwo.id, unitSale.id, randomUUID()]) {
        expect(await limited.findSale(scope, id), `${scope.companyId}/${scope.businessUnitIds.join(',')}/${id}`).toEqual(listed.find((sale) => sale.id === id));
      }
    }
    expect(await limited.findSale(withUnit, unitSale.id)).toMatchObject({ id: unitSale.id, businessUnitId: unitId, status: 'concluida', total: 20 });
    expect(await limited.findSale(withUnit, companyOne.id)).toMatchObject({ id: companyOne.id, status: 'concluida', total: 50 });
    expect(await limited.findSale(noUnit, unitSale.id)).toBeUndefined();
    expect(await limited.findSale(noUnit, companyOne.id)).toMatchObject({ id: companyOne.id });
    expect(await limited.findSale(otherCompany, companyOne.id)).toBeUndefined();
    expect(await limited.findSale(withUnit, 'nao-e-uuid')).toBeUndefined();
    await closeShift(A, shiftA);
    await closeShift(A, shiftLoja);
  });

  /* ------------------------------------------------------------------------------------------------
   * Corrida mista
   * ---------------------------------------------------------------------------------------------- */

  it(`${ROUNDS} rodadas de venda × fechamento × cancelamento × cartão × estoque no mesmo terminal e produto: sem impasse e sem venda em turno fechado`, async () => {
    const inventory = new InventoryStockService(database);
    const problems: string[] = [];
    let soldInRace = 0;
    let refused = 0;
    let heldByCard = 0;
    for (let round = 0; round < ROUNDS; round += 1) {
      const shiftId = await openShift(A, terminals.a);
      const toCancel = await sales.finalize(ctx(A), input(terminals.a, shiftId, { items: [{ productId: products.caneta, qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0 }],
        payments: [{ method: 'dinheiro', amountCents: 3333 }], changeCents: 0 }));
      const cancelPreview = await sales.cancelPreview(ctx(A, 'dono-1'), toCancel.id);
      const mode = (['venda-antes', 'fechamento-antes', 'simultaneo'] as const)[round % 3]!;
      const close = async () => {
        if (mode === 'simultaneo') await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 40)));
        const closing = await shifts.closingPreview(shiftCtx(A), shiftId);
        return settle('fechamento', () => shifts.close(shiftCtx(A), shiftId, { informed: closing.lines.map((line) => ({ method: line.method, informedCents: line.expectedCents ?? 0 })),
          previewHash: closing.previewHash, idempotencyKey: key(`fechar-${round}`) }));
      };
      const sale = () => settle('venda', () => sales.finalize(ctx(A), input(terminals.a, shiftId, { items: [{ productId: products.caneta, qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0 }],
        payments: [{ method: 'dinheiro', amountCents: 5000 }], changeCents: 1667 })));
      const others = () => [
        sale(), sale(), sale(),
        settle('cancelamento', () => sales.cancel(ctx(A, 'dono-1'), toCancel.id, { reason: 'Cancelamento da corrida SINTETICO', previewHash: cancelPreview.previewHash, idempotencyKey: key(`cancelar-${round}`) })),
        settle('cartao', () => tef.start(tefCtx(A), { terminalId: terminals.a, shiftId, cartRef: `corrida-${round}`, method: 'debito', installments: 1, amountCents: 1000 }, key(`cartao-${round}`))),
        settle('estoque', () => inventory.recordManualMovement({ ...A, productId: products.caneta, type: 'entrada', quantity: 1, actorId: 'estoquista-1', idempotencyKey: key(`estoque-${round}`) })),
        settle('estoque', () => inventory.recordManualMovement({ ...A, productId: products.caneta, type: 'saida', quantity: 1, actorId: 'estoquista-1', idempotencyKey: key(`estoque-s-${round}`) })),
      ];
      let ops: Array<Promise<Outcome>>;
      if (mode === 'venda-antes') {
        const before = await Promise.all(others());
        ops = [...before.map((outcome) => Promise.resolve(outcome)), close()];
      } else if (mode === 'fechamento-antes') {
        const closed = await close();
        ops = [Promise.resolve(closed), ...others()];
      } else {
        ops = [...others(), close()];
      }      const outcomes = await Promise.all(ops);
      // FIX-O10B (1B-B-02): a cobrança avulsa gravada ANTES do fechamento segura o fechamento (409 POS_SHIFT_HAS_OPEN_CARD_CHARGES).
      // Só vale como recusa esperada se a cobrança desta rodada foi mesmo gravada; o turno é fechado depois de desfazê-la (abaixo).
      const cardRecorded = outcomes.some((outcome) => outcome.op === 'cartao' && outcome.ok);
      if (outcomes.some((outcome) => outcome.op === 'fechamento' && outcome.code === 'POS_SHIFT_HAS_OPEN_CARD_CHARGES')) {
        if (cardRecorded) heldByCard += 1;
        else problems.push(`rodada ${round}: fechamento segurado por cartão sem cobrança gravada na rodada`);
      }
      for (const outcome of outcomes) {
        if (!outcome.ok && DEADLOCK.has(outcome.code ?? '')) problems.push(`rodada ${round}: ${outcome.op} ${outcome.code} ${outcome.message ?? ''}`);
        if (outcome.op === 'venda') {
          if (outcome.ok) soldInRace += 1;
          else if (['POS_SHIFT_CLOSED', 'POS_SHIFT_CLOSING'].includes(outcome.code ?? '')) refused += 1;
          else problems.push(`rodada ${round}: venda recusada com ${outcome.code} ${outcome.message ?? ''}`);
        }
        if (outcome.op === 'fechamento' && !outcome.ok && !['POS_SHIFT_PREVIEW_STALE', 'POS_SHIFT_HAS_OPEN_CARD_CHARGES'].includes(outcome.code ?? '')) {
          problems.push(`rodada ${round}: fechamento ${outcome.code}`);
        }
        if (outcome.op === 'cancelamento' && !outcome.ok && !['POS_SHIFT_REQUIRED', 'POS_SHIFT_CLOSING', 'POS_SALE_PREVIEW_STALE'].includes(outcome.code ?? '')) problems.push(`rodada ${round}: cancelamento ${outcome.code}`);
      }
      // O fechamento confirmado é a fotografia do turno: nenhuma venda depois dele (o esperado do dinheiro bate com o que entrou).
      const [state] = await rows<{ status: string }>(A, 'SELECT status FROM public.pos_cash_registers WHERE id = $1', [shiftId]);
      if (state!.status === 'aberto') {
        await undoLooseCharges(A, shiftId);
        await closeShift(A, shiftId);
      }
      const [closingRow] = await rows<{ expected: number }>(A, `SELECT expected_cents::int AS expected FROM public.pos_shift_closing_lines WHERE register_id = $1 AND method = 'dinheiro'
        ORDER BY closing_seq DESC LIMIT 1`, [shiftId]);
      const [cash] = await rows<{ net: number }>(A, `SELECT (10000 + COALESCE(SUM(CASE WHEN type = 'venda' THEN amount_cents WHEN type = 'cancelamento' THEN -amount_cents ELSE 0 END), 0))::int AS net
        FROM public.pos_cash_movements WHERE register_id = $1`, [shiftId]);
      if (closingRow!.expected !== cash!.net) problems.push(`rodada ${round}: dinheiro esperado ${closingRow!.expected} ≠ dinheiro do turno ${cash!.net}`);
    }
    expect(problems).toEqual([]);
    expect(soldInRace).toBeGreaterThan(0);
    expect(soldInRace + refused).toBe(ROUNDS * 3);
    // As rodadas "venda antes" gravam a cobrança avulsa antes de fechar: a guarda do cartão (1B-B-02) tem de ter segurado alguma.
    expect(heldByCard).toBeGreaterThan(0);
    // Os três saldos batem com o razão (empresa = Σ depósitos × lotes = Σ movimentos do caminho novo).
    const [check] = await rows<{ company: string; locations: string; ledger: string }>(A, `SELECT
        (SELECT stock::text FROM public.inventory_item_stock WHERE product_id = $1) AS company,
        (SELECT COALESCE(SUM(on_hand), 0)::text FROM public.inventory_location_balances WHERE product_id = $1) AS locations,
        (SELECT COALESCE(SUM(quantity), 0)::text FROM public.inventory_stock_movements WHERE product_id = $1 AND location_id IS NOT NULL) AS ledger`, [products.caneta]);
    expect(Number(check!.company)).toBe(Number(check!.locations));
    expect(Number(check!.company)).toBe(Number(check!.ledger));
  }, 300_000);

  /* ------------------------------------------------------------------------------------------------
   * Down com venda v2 gravada e nenhuma transação aberta
   * ---------------------------------------------------------------------------------------------- */

  it('down recusa com venda v2 gravada (em transação, comando a comando e em autocommit) e nada muda', async () => {
    await admin.query('BEGIN');
    try {
      await expect(admin.query(DOWN)).rejects.toMatchObject({ message: expect.stringContaining('DZ23_F5_PDV_FINGERPRINT_DOWN_COM_VENDAS_V2') });
    } finally {
      await admin.query('ROLLBACK');
    }
    const outside = await runDownStatementByStatement(admin, DOWN);
    expect(outside).toMatchObject({ code: 'P0001', message: 'DZ23_F5_PDV_FINGERPRINT_DOWN_NOT_IN_TRANSACTION' });
    // Junção O4 (revisão dos testes da D3): em autocommit, só a guarda recusa (antes: "algum erro").
    const errors = await runDownAutocommitEachStatement(admin, DOWN);
    expect(errors.map((error) => error.message)).toEqual(['DZ23_F5_PDV_FINGERPRINT_DOWN_NOT_IN_TRANSACTION']);
    expect(await columns()).toBe(5);
  });

  it('nenhuma transação deste arquivo ficou aberta no servidor', async () => {
    const result = await admin.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity
      WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND pid <> pg_catalog.pg_backend_pid()`);
    expect(result.rows[0]).toEqual({ n: 0 });
  });
});
