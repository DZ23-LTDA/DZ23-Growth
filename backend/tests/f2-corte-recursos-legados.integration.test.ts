import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryStockService } from '../api/src/inventory/index.js';
import { PosRepository } from '../api/src/pos/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F2-I3 no Postgres real — migração 20261202002600_f2_corte_recursos_legados.sql, banco descartável
 * dz23_f2_i3 (dz23_app com RLS forçado; dz23_migrator para preparar e conferir).
 *
 * Prova:
 *   - o banco recusa INSERT/UPDATE dos 7 recursos movidos como dz23_app (WORKSPACE_RESOURCE_MOVED),
 *     inclusive trocar o recurso de um registro para um movido; recurso que ficou (tasks) segue livre;
 *     o migrador ainda grava (manutenção) e a remoção lógica de demonstração antiga passa;
 *   - a sincronização da E3 rodada de novo depois do corte é idempotente (nada inserido nem alterado);
 *   - o PDV vende item criado SÓ no catálogo novo: serviço sem saldo; produto com o saldo das entradas
 *     (inventory_item_stock + movimento); sem entrada, 409 POS_INSUFFICIENT_STOCK e nada gravado;
 *     cancelar devolve o saldo; kit baixa os componentes; nada é lido nem gravado em
 *     workspace_records.products;
 *   - saldo sem movimento na mesma transação é recusado (PRODUCT_STOCK_LEDGER_REQUIRED);
 *   - empresa B não lê nem grava o saldo da A; dz23_app não apaga saldo.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

// F3-C2: a venda do PDV lança no razão, que precisa dos padrões do financeiro da empresa (criados na
// primeira venda) — então a empresa existe de verdade (tenants/companies, ids uuid).
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const SERVICO = randomUUID();
const CANETA = randomUUID();
const CAMISETA = randomUUID();
const CAMISETA_AZUL = randomUUID();
const KIT = randomUUID();
const SEM_ENTRADA = randomUUID();
const LEGACY_CONTACT = randomUUID();
const TASK = randomUUID();
const DEMO_CONTACT = randomUUID();
const MOVED = ['contacts', 'products', 'deals', 'contracts', 'pos-quotes', 'pos-commission-rules', 'pos-commissions'] as const;

describeWithDatabase('F2-I3: corte dos recursos antigos (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let inventory: InventoryStockService;
  let pos: PosRepository;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    inventory = new InventoryStockService(database);
    pos = new PosRepository(database);
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F2-I3', 'active')", [tenantId, `tenant-i3-${tenantId}`]);
    for (const company of [companyA, companyB]) {
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F2-I3', 'active')", [company, tenantId, `empresa-i3-${company}`]);
    }
    const item = (id: string, type: string, name: string, price: string, extra = '') => admin.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id${extra ? ', format' : ''}${type === 'kit' ? ', kit_pricing' : ''})
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'dono'${extra ? `, '${extra}'` : ''}${type === 'kit' ? ", 'fixo'" : ''})`,
      [id, tenantId, companyA, type, name, `I3-${randomUUID()}`, price],
    );
    await item(SERVICO, 'servico', 'Corte', '60.00');
    await item(CANETA, 'produto', 'Caneta', '5.00');
    await item(CAMISETA, 'produto', 'Camiseta', '50.00', 'com_variacao');
    await admin.query(`INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku, sale_price) VALUES ($1, $2, $3, $4, '{"cor":"azul"}'::jsonb, $5, 55.00)`,
      [CAMISETA_AZUL, tenantId, companyA, CAMISETA, `I3-AZ-${randomUUID()}`]);
    await item(KIT, 'kit', 'Kit escolar', '12.00');
    await admin.query(`INSERT INTO public.catalog_kit_components (tenant_id, company_id, kit_item_id, component_item_id, quantity) VALUES ($1, $2, $3, $4, 2)`, [tenantId, companyA, KIT, CANETA]);
    await item(SEM_ENTRADA, 'produto', 'Produto sem entrada', '9.90');
    // Legado gravado pelo migrador (o app não grava mais).
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'contacts', '{"name":"Contato antigo"}'::jsonb, 'dono', 'dono')`, [LEGACY_CONTACT, tenantId, companyA]);
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'contacts', '{"name":"Exemplo","__demo":true,"__demoBatchId":"lote-f1"}'::jsonb, 'dono', 'dono')`, [DEMO_CONTACT, tenantId, companyA]);
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'tasks', '{"title":"Tarefa"}'::jsonb, 'dono', 'dono')`, [TASK, tenantId, companyA]);
    await pos.openRegister(scopeA, { operator: 'Caixa I3', initialAmount: 0, actorId: 'user-operadora' });
  });

  afterAll(async () => {
    // Movimentos e saldos por unidade têm RLS por empresa para todo papel: a limpeza roda no escopo da A.
    await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [tenantId, companyA]).catch(() => undefined);
    for (const statement of [
      'DELETE FROM public.pos_sale_integration_outbox WHERE tenant_id = $1',
      'DELETE FROM public.pos_finance_ledger_entries WHERE tenant_id = $1',
      'DELETE FROM public.pos_cash_movements WHERE tenant_id = $1',
      'DELETE FROM public.pos_sale_payments WHERE tenant_id = $1',
      'DELETE FROM public.pos_sale_items WHERE tenant_id = $1',
    ]) await admin.query(statement, [tenantId]).catch(() => undefined);
    // F5-B1: o razão é só-inserção (gatilho recusa DELETE até do dono); os gatilhos saem só nesta transação (como na F3).
    await admin.query('BEGIN').catch(() => undefined);
    try {
      await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.inventory_stock_movements WHERE tenant_id = $1', [tenantId]);
      await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER USER');
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    for (const statement of [
      'DELETE FROM public.pos_sales WHERE tenant_id = $1',
      'DELETE FROM public.pos_finalize_idempotency WHERE tenant_id = $1',
      'DELETE FROM public.pos_cash_registers WHERE tenant_id = $1',
      'DELETE FROM public.inventory_item_stock WHERE tenant_id = $1',
      'DELETE FROM public.catalog_kit_components WHERE tenant_id = $1',
      'DELETE FROM public.catalog_item_variants WHERE tenant_id = $1',
      'DELETE FROM public.catalog_items WHERE tenant_id = $1',
      'DELETE FROM public.workspace_records WHERE tenant_id = $1',
    ]) await admin.query(statement, [tenantId]).catch(() => undefined);
    // Razão (F3-C2): só-inserção recusa DELETE até do dono; os gatilhos saem só nesta transação.
    await admin.query('BEGIN').catch(() => undefined);
    try {
      const ledgerTables = ['fin_ledger_entries', 'fin_settlements', 'fin_installments', 'fin_allocations', 'fin_documents'];
      for (const table of ledgerTables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of ledgerTables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of ledgerTables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    for (const table of ['audit_trail', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers', 'fin_categories', 'companies']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  /** Uma transação do dz23_app no escopo da empresa (RLS). */
  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query('COMMIT');
      return result;
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  async function stockOf(productId: string): Promise<string | null> {
    const { rows } = await admin.query<{ stock: string }>('SELECT stock::text AS stock FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3', [tenantId, companyA, productId]);
    return rows[0]?.stock ?? null;
  }

  it.each(MOVED)('dz23_app não insere %s em workspace_records (WORKSPACE_RESOURCE_MOVED)', async (resource) => {
    const error = await asApp(scopeA, () => app.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, $4, '{"name":"x"}'::jsonb, 'dono', 'dono')`,
      [randomUUID(), tenantId, companyA, resource],
    )).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ message: 'WORKSPACE_RESOURCE_MOVED', code: '42501' });
  });

  it('dz23_app não altera nem exclui (logicamente) o legado, nem traz registro de outro recurso para um movido', async () => {
    await expect(asApp(scopeA, () => app.query(`UPDATE public.workspace_records SET data = data || '{"name":"Novo"}'::jsonb WHERE id = $1`, [LEGACY_CONTACT])))
      .rejects.toMatchObject({ message: 'WORKSPACE_RESOURCE_MOVED' });
    await expect(asApp(scopeA, () => app.query('UPDATE public.workspace_records SET deleted_at = now() WHERE id = $1', [LEGACY_CONTACT])))
      .rejects.toMatchObject({ message: 'WORKSPACE_RESOURCE_MOVED' });
    await expect(asApp(scopeA, () => app.query(`UPDATE public.workspace_records SET resource = 'contacts' WHERE id = $1`, [TASK])))
      .rejects.toMatchObject({ message: 'WORKSPACE_RESOURCE_MOVED' });
    // Recurso que ficou segue livre.
    await asApp(scopeA, () => app.query(`UPDATE public.workspace_records SET data = data || '{"title":"Tarefa editada"}'::jsonb WHERE id = $1`, [TASK]));
    const { rows } = await admin.query<{ data: Record<string, unknown>; deleted_at: Date | null }>('SELECT data, deleted_at FROM public.workspace_records WHERE id = $1', [LEGACY_CONTACT]);
    expect(rows[0]).toMatchObject({ data: { name: 'Contato antigo' }, deleted_at: null });
  });

  it('remoção lógica de demonstração antiga ainda passa (só deleted_at); mudar o conteúdo junto, não', async () => {
    await expect(asApp(scopeA, () => app.query(`UPDATE public.workspace_records SET deleted_at = now(), data = data || '{"name":"y"}'::jsonb WHERE id = $1`, [DEMO_CONTACT])))
      .rejects.toMatchObject({ message: 'WORKSPACE_RESOURCE_MOVED' });
    await asApp(scopeA, () => app.query('UPDATE public.workspace_records SET deleted_at = now() WHERE id = $1', [DEMO_CONTACT]));
    const { rows } = await admin.query<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM public.workspace_records WHERE id = $1', [DEMO_CONTACT]);
    expect(rows[0]?.deleted).toBe(true);
  });

  it('o migrador ainda grava no legado (manutenção) e a sincronização da E3 de novo não muda nada', async () => {
    await admin.query(`UPDATE public.workspace_records SET data = data || '{"phone":"11999990000"}'::jsonb WHERE id = $1`, [LEGACY_CONTACT]);
    const first = await admin.query<{ report: { counts: Record<string, Record<string, number>> } }>('SELECT dz23_private.f2_sync_legacy_records($1, $2) AS report', [tenantId, companyA]);
    expect(first.rows[0]?.report.counts.contacts).toMatchObject({ source: 1 });
    const again = await admin.query<{ report: { counts: Record<string, Record<string, number>> } }>('SELECT dz23_private.f2_sync_legacy_records($1, $2) AS report', [tenantId, companyA]);
    for (const [resource, counts] of Object.entries(again.rows[0]!.report.counts)) {
      expect({ resource, inserted: counts.inserted ?? 0, updated: counts.updated ?? 0 }).toEqual({ resource, inserted: 0, updated: 0 });
    }
    await expect(app.query('SELECT dz23_private.f2_sync_legacy_records($1, $2)', [tenantId, companyA])).rejects.toMatchObject({ code: '42501' });
  });

  it('PDV vende serviço criado só no catálogo, sem saldo', async () => {
    const sale = await pos.finalizeSale(scopeA, {
      idempotencyKey: `i3-servico-${randomUUID()}`, actorId: 'user-operadora',
      items: [{ productId: SERVICO, name: 'Corte', unitPrice: 60, quantity: 1 }],
      payments: [{ method: 'dinheiro', amount: 60 }], discount: 0, subtotal: 60, total: 60,
    });
    expect(sale).toMatchObject({ status: 'concluida', items: [expect.objectContaining({ productId: SERVICO, name: 'Corte' })] });
    expect(await stockOf(SERVICO)).toBeNull();
  });

  it('produto só do catálogo: sem entrada, 409 e nada gravado; com entrada, vende e baixa o saldo novo', async () => {
    const salesBefore = await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM public.pos_sales WHERE tenant_id = $1', [tenantId]);
    const key = `i3-sem-saldo-${randomUUID()}`;
    await expect(pos.finalizeSale(scopeA, {
      idempotencyKey: key, actorId: 'user-operadora',
      items: [{ productId: SEM_ENTRADA, name: 'Produto sem entrada', unitPrice: 9.9, quantity: 1 }],
      payments: [{ method: 'dinheiro', amount: 9.9 }], discount: 0, subtotal: 9.9, total: 9.9,
    })).rejects.toMatchObject({ code: 'POS_INSUFFICIENT_STOCK', statusCode: 409 });
    expect((await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM public.pos_sales WHERE tenant_id = $1', [tenantId])).rows[0]?.n).toBe(salesBefore.rows[0]?.n);
    expect(await stockOf(SEM_ENTRADA)).toBeNull();

    await inventory.recordManualMovement({ ...scopeA, productId: CANETA, type: 'entrada', quantity: 20, actorId: 'user-estoque', idempotencyKey: `i3-entrada-${randomUUID()}` });
    await inventory.recordManualMovement({ ...scopeA, productId: CAMISETA_AZUL, type: 'entrada', quantity: 3, actorId: 'user-estoque', idempotencyKey: `i3-entrada-az-${randomUUID()}` });
    expect(await stockOf(CANETA)).toBe('20.000');
    expect(await stockOf(CAMISETA_AZUL)).toBe('3.000');

    const sale = await pos.finalizeSale(scopeA, {
      idempotencyKey: `i3-venda-${randomUUID()}`, actorId: 'user-operadora',
      items: [
        { productId: CANETA, name: 'Caneta', unitPrice: 5, quantity: 3 },
        { productId: CAMISETA_AZUL, name: 'Camiseta', unitPrice: 55, quantity: 1 },
        // F5-D3: o total tem de bater com os itens (5×3 + 55 + 11×2 = 92); antes o kit a R$ 12 somava 94 com total 92 e a rota não conferia.
        { productId: KIT, name: 'Kit escolar', unitPrice: 11, quantity: 2 },
      ],
      payments: [{ method: 'pix', amount: 92 }], discount: 0, subtotal: 92, total: 92,
    });
    expect(sale.status).toBe('concluida');
    // Caneta: 3 avulsas + 2 kits × 2 = 7; camiseta azul: 1.
    expect(await stockOf(CANETA)).toBe('13.000');
    expect(await stockOf(CAMISETA_AZUL)).toBe('2.000');
    // inventory_stock_movements tem RLS por empresa para todo papel (inclusive o migrador): lê no escopo da A.
    // F5-D3: a venda do PDV (v2 e rota antiga) liga o movimento pela origem (pdv_venda + id da venda); sale_id fica nulo, porque a FK não deferível para pos_sales travaria o turno antes do estoque.
    const { rows: movements } = await asApp(scopeA, () => app.query<{ product_id: string; quantity: string; previous_stock: string; resulting_stock: string }>(
      `SELECT product_id::text AS product_id, quantity::text, previous_stock::text, resulting_stock::text FROM public.inventory_stock_movements
        WHERE tenant_id = $1 AND origin_kind = 'pdv_venda' AND origin_id = $2 AND movement_type = 'pos_sale' ORDER BY product_id`, [tenantId, sale.id]));
    expect(movements).toHaveLength(2);
    expect(movements.find((row) => row.product_id === CANETA)).toMatchObject({ quantity: '-7.000', previous_stock: '20.000', resulting_stock: '13.000' });

    await pos.cancelSale(scopeA, { id: sale.id, reason: 'Teste I3', operator: 'Caixa I3', actorId: 'user-operadora' });
    expect(await stockOf(CANETA)).toBe('20.000');
    expect(await stockOf(CAMISETA_AZUL)).toBe('3.000');
    // Nada do produto antigo foi lido nem criado.
    expect((await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'products'`, [tenantId])).rows[0]?.n).toBe(0);
  });

  it('saldo sem movimento na mesma transação é recusado; dz23_app não apaga saldo', async () => {
    await expect(asApp(scopeA, () => app.query('UPDATE public.inventory_item_stock SET stock = stock + 100 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3', [tenantId, companyA, CANETA])))
      .rejects.toMatchObject({ message: 'PRODUCT_STOCK_LEDGER_REQUIRED' });
    await expect(asApp(scopeA, () => app.query('DELETE FROM public.inventory_item_stock WHERE product_id = $1', [CANETA]))).rejects.toMatchObject({ code: '42501' });
    expect(await stockOf(CANETA)).toBe('20.000');
  });

  it('empresa B não lê nem grava o saldo da A', async () => {
    const read = await asApp(scopeB, () => app.query('SELECT count(*)::int AS n FROM public.inventory_item_stock WHERE tenant_id = $1', [tenantId]));
    expect(read.rows[0]?.n).toBe(0);
    const updated = await asApp(scopeB, () => app.query('UPDATE public.inventory_item_stock SET min_stock = 1 WHERE tenant_id = $1 RETURNING id', [tenantId]));
    expect(updated.rowCount).toBe(0);
    await expect(asApp(scopeB, () => app.query(
      'INSERT INTO public.inventory_item_stock (tenant_id, company_id, product_id, item_id, stock) VALUES ($1, $2, $3, $3, 0)', [tenantId, companyA, CANETA],
    ))).rejects.toMatchObject({ code: '42501' });
    // O serviço da B não acha o produto da A (catálogo e saldo por empresa).
    await expect(inventory.recordManualMovement({ ...scopeB, productId: CANETA, type: 'entrada', quantity: 1, actorId: 'user-b', idempotencyKey: `i3-b-${randomUUID()}` }))
      .rejects.toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND' });
  });
});
