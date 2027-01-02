import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { InventoryStockService } from '../api/src/inventory/index.js';
import { PosRepository } from '../api/src/pos/index.js';
import { withPosLedgerReceivables } from '../api/src/pos/pos-ledger-receivables.js';
import { postgresSalesStore } from '../api/src/sales/sales.service.js';
import { posConsumerPartyId } from '../api/src/pos/pos-consumer.js';
import { createPostgresPosSalesBridge, posMirrorSaleId } from '../api/src/pos/pos-sales.bridge.js';
import { posSalesSyncTaskId, reprocessPendingSalesSync, syncSaleToSalesDomain } from '../api/src/pos/pos-sales-sync.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { PosSale } from '../api/src/pos/index.js';

/*
 * F2-F1 no Postgres real (dz23_app, RLS forçado):
 *   - o PDV confere cada item no catálogo novo (catalog_items/catalog_item_variants) na transação da
 *     venda: nome gravado é o do catálogo; produto fora do catálogo → 422 POS_PRODUCT_NOT_FOUND e nada
 *     gravado (nem venda, nem chave de idempotência, nem título);
 *   - o título do PDV leva o nome e o id da pessoa de `parties`;
 *   - a venda vai para o domínio de vendas (sales_documents origem pdv, confirmada) e a comissão sai da
 *     C6 (commission_entries) com o mesmo valor do motor antigo; NENHUM título a mais (sem
 *     sales_receivable_links, os títulos são só os do PDV) e nenhum movimento de estoque a mais;
 *   - repetir não duplica; parcelas do PDV liberam a comissão por recebimento (pago no caixa = paga);
 *   - cancelar no PDV cancela o espelho e estorna a comissão; empresa B não vê nada da A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

// F3-C2: o título do PDV nasce no razão, que precisa dos padrões do financeiro da empresa (criados na
// primeira venda) — então a empresa existe de verdade (tenants/companies, ids uuid).
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const CORTE = randomUUID();
const POMADA = randomUUID();
const POMADA_AZUL = randomUUID();
const CLIENTE = randomUUID();
const LUCAS = randomUUID();

describeWithDatabase('F2-F1: PDV com catálogo, pessoas e comissão do domínio novo (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let pos: PosRepository;
  const events: AuditEvent[] = [];
  const audit = async (event: AuditEvent) => { events.push(event); };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    pos = new PosRepository(database);
    await cleanup();
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F2-F1', 'active')", [tenantId, `tenant-f2f1-${tenantId}`]);
    for (const company of [companyA, companyB]) {
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F2-F1', 'active')", [company, tenantId, `empresa-f2f1-${company}`]);
    }
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Maria Cliente F1', 'dono', 'dono', 'dono')`, [CLIENTE, tenantId, companyA],
    );
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Corte masculino', $4, 60.00, 'dono')`, [CORTE, tenantId, companyA, `CORTE-${randomUUID()}`]);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, format, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'produto', 'com_variacao', 'Pomada', $4, 40.00, 'dono')`, [POMADA, tenantId, companyA, `POM-${randomUUID()}`]);
    await admin.query(`INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, $4, '{"cor":"azul"}'::jsonb, $5)`, [POMADA_AZUL, tenantId, companyA, POMADA, `POM-AZ-${randomUUID()}`]);
    // F2-I3: o saldo do PDV é o do catálogo novo (inventory_item_stock); o produto antigo não existe mais
    // para o estoque. A pomada (variação de produto) recebe uma entrada; o corte é serviço (sem saldo).
    await new InventoryStockService(database).recordManualMovement({
      ...scopeA, productId: POMADA_AZUL, type: 'entrada', quantity: 50, actorId: 'user-estoque', idempotencyKey: `f1-entrada-${randomUUID()}`,
    });
    await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by) VALUES ($1, $2, $3, 'Lucas', 'user-lucas', 'teste:fixture')`, [LUCAS, tenantId, companyA]);
    await admin.query(`INSERT INTO public.commission_rules (tenant_id, company_id, salesperson_id, scope, percent_bp, base, created_by) VALUES ($1, $2, $3, 'geral', 1000, 'recebimento', 'teste:fixture')`, [tenantId, companyA, LUCAS]);
    await admin.query(`INSERT INTO public.commission_rules (tenant_id, company_id, salesperson_id, scope, item_id, percent_bp, base, created_by) VALUES ($1, $2, $3, 'item', $4, 5000, 'recebimento', 'teste:fixture')`, [tenantId, companyA, LUCAS, CORTE]);
    await pos.openRegister(scopeA, { operator: 'Caixa F1', initialAmount: 0, actorId: 'user-operadora' });
  });

  afterAll(async () => {
    // F2-I3: movimentos de estoque têm RLS por empresa para todo papel; a limpeza final roda no escopo da A.
    await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [tenantId, companyA]).catch(() => undefined);
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1 AND reversed_entry_id IS NOT NULL', [tenantId]);
    await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]);
    await deleteSalesDocumentsOfTenant(admin, tenantId, {
      extraStatements: [
        ['DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]],
      ],
    });
    await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const table of ['pos_sale_sales_sync', 'pos_sale_integration_outbox', 'pos_finance_ledger_entries', 'pos_cash_movements', 'pos_sale_payments', 'pos_sale_items', 'inventory_stock_movements', 'pos_sales', 'pos_finalize_idempotency', 'pos_cash_registers', 'inventory_stock_balances', 'inventory_item_stock']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [tenantId]);
    for (const table of ['commission_rules', 'salespeople', 'catalog_item_variants', 'catalog_items', 'party_addresses', 'party_contacts', 'parties']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    // Razão (F3-C2): só-inserção recusa DELETE até do dono; os gatilhos saem só nesta transação.
    await admin.query('BEGIN');
    try {
      const ledgerTables = ['fin_ledger_entries', 'fin_settlements', 'fin_installments', 'fin_allocations', 'fin_documents'];
      for (const table of ledgerTables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of ledgerTables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of ledgerTables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers', 'fin_categories', 'companies']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
  }

  async function count(sql: string, params: unknown[]): Promise<number> {
    const { rows } = await admin.query<{ n: string }>(sql, params);
    return Number(rows[0]?.n ?? 0);
  }

  function finalize(key: string, overrides: Partial<Parameters<PosRepository['finalizeSale']>[1]> = {}): Promise<PosSale> {
    return pos.finalizeSale(scopeA, {
      idempotencyKey: key,
      actorId: 'user-operadora',
      items: [
        { productId: CORTE, name: 'nome do carrinho', unitPrice: 60, quantity: 1 },
        { productId: POMADA_AZUL, name: 'Pomada', unitPrice: 40, quantity: 1 },
      ],
      payments: [{ method: 'pix', amount: 50 }, { method: 'fiado', amount: 40 }],
      discount: 10,
      subtotal: 100,
      total: 90,
      clientId: CLIENTE,
      vendor: 'lucas',
      ...overrides,
    });
  }

  let sale: PosSale;

  it('venda com produto do catálogo grava o nome do catálogo; título com nome e id da pessoa', async () => {
    sale = await finalize(`f1-venda-${randomUUID()}`);
    expect(sale.items.map((item) => item.name)).toEqual(['Corte masculino', 'Pomada (cor: azul)']);
    // F3-C2: os títulos do PDV estão no razão (fin_documents), um por forma de pagamento.
    const { rows } = await admin.query<{ party_id: string | null; description: string }>(
      `SELECT d.party_id::text AS party_id, d.description FROM public.fin_documents AS d
        WHERE d.tenant_id = $1 AND d.company_id = $2 AND d.origin = 'pdv' AND d.origin_ref LIKE $3 ORDER BY d.origin_ref`,
      [tenantId, companyA, `${sale.id}:%`],
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.description.includes('Maria Cliente F1') && row.party_id === CLIENTE)).toBe(true);
  });

  it('produto fora do catálogo → 422 POS_PRODUCT_NOT_FOUND e nada gravado', async () => {
    const before = await count('SELECT count(*) AS n FROM public.pos_sales WHERE tenant_id = $1', [tenantId]);
    const key = `f1-sem-catalogo-${randomUUID()}`;
    const error = await finalize(key, {
      items: [{ productId: randomUUID(), name: 'Sumiu', unitPrice: 90, quantity: 1 }], discount: 0, subtotal: 90, total: 90,
      payments: [{ method: 'dinheiro', amount: 90 }],
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND', statusCode: 422 });
    expect(await count('SELECT count(*) AS n FROM public.pos_sales WHERE tenant_id = $1', [tenantId])).toBe(before);
    expect(await count('SELECT count(*) AS n FROM public.pos_finalize_idempotency WHERE tenant_id = $1 AND idempotency_key = $2', [tenantId, key])).toBe(0);
  });

  it('item inativo no catálogo também é recusado', async () => {
    await admin.query('UPDATE public.catalog_items SET active = false WHERE id = $1', [CORTE]);
    try {
      await expect(finalize(`f1-inativo-${randomUUID()}`)).rejects.toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND', statusCode: 422 });
    } finally {
      await admin.query('UPDATE public.catalog_items SET active = true WHERE id = $1', [CORTE]);
    }
  });

  it('venda no domínio de vendas + comissão da C6, sem título nem estoque em dobro', async () => {
    const bridge = createPostgresPosSalesBridge(database);
    const financeBefore = await count(`SELECT count(*) AS n FROM public.fin_documents WHERE tenant_id = $1`, [tenantId]);
    const movementsBefore = await count('SELECT count(*) AS n FROM public.inventory_stock_movements WHERE tenant_id = $1', [tenantId]);
    const result = await bridge.recordSale({ scope: scopeA, sale, actorId: 'user-operadora', audit });
    expect(result).toMatchObject({ created: true, salespersonId: LUCAS, warning: null, salesDocumentId: posMirrorSaleId(scopeA, sale.id) });
    const { rows: docs } = await admin.query(
      `SELECT kind, status, origin, party_id::text AS party_id, salesperson_id::text AS salesperson_id, owner_id FROM public.sales_documents WHERE tenant_id = $1 AND id = $2`,
      [tenantId, result.salesDocumentId],
    );
    expect(docs[0]).toMatchObject({ kind: 'venda', status: 'confirmada', origin: 'pdv', party_id: CLIENTE, salesperson_id: LUCAS, owner_id: 'user-lucas' });
    const { rows: entries } = await admin.query<{ item_id: string; amount_cents: string }>(
      `SELECT item_id::text AS item_id, (amount * 100)::bigint::text AS amount_cents FROM public.commission_entries WHERE tenant_id = $1 AND sale_id = $2 ORDER BY amount DESC`,
      [tenantId, result.salesDocumentId],
    );
    expect(entries.map((row) => [row.item_id, Number(row.amount_cents)])).toEqual([[CORTE, 2700], [POMADA, 360]]);
    expect(await count(`SELECT count(*) AS n FROM public.fin_documents WHERE tenant_id = $1`, [tenantId])).toBe(financeBefore);
    expect(await count('SELECT count(*) AS n FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId])).toBe(0);
    expect(await count('SELECT count(*) AS n FROM public.inventory_stock_movements WHERE tenant_id = $1', [tenantId])).toBe(movementsBefore);
    expect(events.map((event) => event.action)).toContain('sales.sale.confirm');

    const again = await bridge.recordSale({ scope: scopeA, sale, actorId: 'user-outro', audit });
    expect(again).toMatchObject({ created: false, salesDocumentId: result.salesDocumentId });
    expect(await count('SELECT count(*) AS n FROM public.commission_entries WHERE tenant_id = $1', [tenantId])).toBe(2);
    expect(await count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND origin = 'pdv'`, [tenantId])).toBe(1);
  });

  it('parcelas do PDV para a comissão por recebimento: Pix pago, fiado em aberto', async () => {
    const reader = withPosLedgerReceivables(createLedgerReceivablesAdapter(database), database);
    const statuses = await reader.statusForSale(scopeA, posMirrorSaleId(scopeA, sale.id));
    expect(statuses.map(({ installment, status, amountCents, paidCents }) => ({ installment, status, amountCents, paidCents }))).toEqual([
      { installment: 1, status: 'paga', amountCents: 5000, paidCents: 5000 },
      { installment: 2, status: 'aberta', amountCents: 4000, paidCents: 0 },
    ]);
  });

  it('empresa B não vê o espelho nem a comissão da A (dz23_app, RLS)', async () => {
    const reader = withPosLedgerReceivables(createLedgerReceivablesAdapter(database), database);
    expect(await reader.statusForSale(scopeB, posMirrorSaleId(scopeA, sale.id))).toEqual([]);
    const store = postgresSalesStore(database);
    expect(await store.repository.get(scopeB, posMirrorSaleId(scopeA, sale.id))).toBeNull();
    const { rows } = await admin.query<{ n: string }>('SELECT count(*) AS n FROM public.commission_entries WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyB]);
    expect(Number(rows[0]!.n)).toBe(0);
  });

  it('sem cliente: consumidor final da empresa, criado uma vez', async () => {
    const bridge = createPostgresPosSalesBridge(database);
    const one = await finalize(`f1-consumidor-1-${randomUUID()}`, { clientId: undefined, vendor: undefined, payments: [{ method: 'dinheiro', amount: 90 }] });
    const two = await finalize(`f1-consumidor-2-${randomUUID()}`, { clientId: undefined, vendor: undefined, payments: [{ method: 'dinheiro', amount: 90 }] });
    await bridge.recordSale({ scope: scopeA, sale: one, actorId: 'user-operadora', audit });
    await bridge.recordSale({ scope: scopeA, sale: two, actorId: 'user-operadora', audit });
    const consumer = posConsumerPartyId(scopeA);
    expect(await count('SELECT count(*) AS n FROM public.parties WHERE tenant_id = $1 AND id = $2 AND name = $3', [tenantId, consumer, 'Consumidor final'])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND party_id = $2', [tenantId, consumer])).toBe(2);
    expect(events.filter((event) => event.action === 'party.create')).toHaveLength(1);
  });

  it('venda cancelada no PDV: espelho cancelado e comissão estornada', async () => {
    const bridge = createPostgresPosSalesBridge(database);
    const cancelled = await pos.cancelSale(scopeA, { id: sale.id, reason: 'Cliente desistiu', operator: 'Caixa F1', actorId: 'user-operadora' });
    const result = await bridge.cancelSale({ scope: scopeA, saleId: cancelled.id, reason: cancelled.cancelReason ?? 'x', actorId: 'user-operadora', audit });
    expect(result).toEqual({ cancelled: true, salesDocumentId: posMirrorSaleId(scopeA, sale.id) });
    expect(await count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND id = $2 AND status = 'cancelada'`, [tenantId, result.salesDocumentId])).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM public.commission_entries WHERE tenant_id = $1 AND sale_id = $2 AND status <> 'estornada'`, [tenantId, result.salesDocumentId])).toBe(0);
  });

  it('F2-FIX13: a pendência para Vendas nasce com a venda e com o cancelamento; falha abre UMA tarefa sem dado pessoal; o reprocesso faz, fecha a pendência e a tarefa; B não vê; o app não apaga', async () => {
    const bridge = createPostgresPosSalesBridge(database);
    const fresh = await finalize(`fix13-${randomUUID()}`);
    const syncRows = async (saleId: string) => (await admin.query<{ action: string; status: string; attempts: number; last_error_code: string | null; processed: boolean }>(
      'SELECT action, status, attempts, last_error_code, processed_at IS NOT NULL AS processed FROM public.pos_sale_sales_sync WHERE tenant_id = $1 AND sale_id = $2 ORDER BY action',
      [tenantId, saleId])).rows;
    expect(await syncRows(fresh.id)).toEqual([{ action: 'espelhar', status: 'pendente', attempts: 0, last_error_code: null, processed: false }]);

    // Falha (a mensagem tem nome e CPF: nada disso vai para a pendência nem para a tarefa).
    const failing = {
      store: pos,
      run: async () => { throw Object.assign(new Error('Maria Cliente F1 529.982.247-25'), { code: 'SALES_FINANCE_REF_UNKNOWN' }); },
      log: { error: () => undefined },
    };
    expect(await syncSaleToSalesDomain(failing, scopeA, fresh, 'espelhar', 'user-operadora')).toBe(false);
    expect(await syncSaleToSalesDomain(failing, scopeA, fresh, 'espelhar', 'user-operadora')).toBe(false);
    expect(await syncRows(fresh.id)).toEqual([{ action: 'espelhar', status: 'pendente', attempts: 2, last_error_code: 'SALES_FINANCE_REF_UNKNOWN', processed: false }]);
    const taskId = posSalesSyncTaskId(scopeA, fresh.id, 'espelhar');
    const tasks = (await admin.query<{ id: string; data: Record<string, unknown> }>(
      "SELECT id::text AS id, data FROM public.workspace_records WHERE tenant_id = $1 AND company_id = $2 AND resource = 'tasks' AND data ->> 'saleId' = $3", [tenantId, companyA, fresh.id])).rows;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: taskId, data: { status: 'open', priority: 'alta', type: 'pdv_vendas_pendente', ownerId: 'user-operadora', code: 'SALES_FINANCE_REF_UNKNOWN' } });
    // CPF inteiro, com ou sem pontuação: "529" sozinho aparece por acaso no identificador sorteado da venda.
    expect(JSON.stringify(tasks[0]!.data)).not.toMatch(/Maria|529[.\s]?982|247[-\s]?25/u);
    expect(await pos.listPendingSalesSync(scopeA, 100)).toEqual(expect.arrayContaining([{ saleId: fresh.id, action: 'espelhar' }]));
    // Empresa B não vê a pendência da A (dz23_app, RLS).
    expect(await pos.listPendingSalesSync(scopeB, 100)).toEqual([]);

    // Reprocesso com o caminho real: a venda vai para Vendas, a pendência fecha e a tarefa vira concluída.
    const real = {
      store: pos,
      run: async (item: PosSale, action: 'espelhar' | 'cancelar') => (action === 'espelhar'
        ? bridge.recordSale({ scope: scopeA, sale: item, actorId: 'user-operadora', audit })
        : bridge.cancelSale({ scope: scopeA, saleId: item.id, reason: item.cancelReason ?? 'x', actorId: 'user-operadora', audit })),
      log: { error: () => undefined },
    };
    const done = await reprocessPendingSalesSync(real, scopeA, 'user-operadora', 100);
    expect(done.failed).toBe(0);
    expect((await syncRows(fresh.id))[0]).toMatchObject({ status: 'feito', processed: true });
    expect(await count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND id = $2 AND status = 'confirmada'`, [tenantId, posMirrorSaleId(scopeA, fresh.id)])).toBe(1);
    expect((await admin.query<{ status: string }>("SELECT data ->> 'status' AS status FROM public.workspace_records WHERE id = $1", [taskId])).rows[0]).toEqual({ status: 'done' });
    expect(await pos.listPendingSalesSync(scopeA, 100)).toEqual([]);

    // Cancelamento no caixa: nova pendência ('cancelar') na transação do cancelamento.
    await pos.cancelSale(scopeA, { id: fresh.id, reason: 'Erro de digitação', operator: 'Caixa F1', actorId: 'user-operadora' });
    expect((await syncRows(fresh.id)).map((row) => [row.action, row.status])).toEqual([['cancelar', 'pendente'], ['espelhar', 'feito']]);
    await reprocessPendingSalesSync(real, scopeA, 'user-operadora', 100);
    expect(await count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND id = $2 AND status = 'cancelada'`, [tenantId, posMirrorSaleId(scopeA, fresh.id)])).toBe(1);
    expect((await syncRows(fresh.id)).map((row) => [row.action, row.status])).toEqual([['cancelar', 'feito'], ['espelhar', 'feito']]);

    // O app não apaga a pendência (privilégio mínimo).
    const appDelete = await database.withTenantScope(scopeA, (tx) => tx.execute(sql`DELETE FROM public.pos_sale_sales_sync WHERE sale_id = ${fresh.id}::uuid`)).then(() => 'apagou', (error: unknown) => {
      const cause = (error as { cause?: { code?: string } }).cause;
      return (error as { code?: string }).code ?? cause?.code ?? String(error);
    });
    expect(appDelete).toBe('42501');
  });
});
