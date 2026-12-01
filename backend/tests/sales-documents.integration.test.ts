import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { DEFAULT_SALES_SETTINGS } from '../shared/src/sales.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';

/*
 * F2-C2 no Postgres real (migração 20261202000700_f2_documentos_de_venda.sql), banco descartável
 * dz23_f2_c2, como dz23_app:
 *   - empresa B não lê nem grava linha da A (RLS e FKs compostas);
 *   - dois documentos com a mesma origem ativa e o mesmo tipo: o banco recusa (também em corrida);
 *   - transição fora da tabela, documento travado e totais que não fecham: o banco recusa;
 *   - o repositório Drizzle converte numeric ↔ centavos/quantidade sem perder centavo, grava o
 *     histórico de estado e mapeia as recusas do banco para SalesError com code.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-c2-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const PARTY_A = randomUUID();
const PARTY_B = randomUUID();
const ITEM_A = randomUUID();
const VARIANT_A = randomUUID();
const ITEM_B = randomUUID();
const actor = 'user-c2-dono';
const TABLES = ['sales_documents', 'sales_document_items', 'sales_document_installments', 'sales_document_events', 'sales_settings'] as const;

type PgError = { code?: string; message?: string; constraint?: string; cause?: { code?: string; message?: string; constraint?: string } };

function draft(overrides: Partial<SalesDocumentDraft> = {}): SalesDocumentDraft {
  return {
    kind: 'orcamento',
    number: 1,
    partyId: PARTY_A,
    issueDate: '2026-12-02',
    validUntil: '2026-12-31',
    ownerId: 'user-vendedor',
    items: [
      { itemId: ITEM_A, description: 'Camiseta', quantity: '3', unitPriceCents: 1000 },
      { itemId: ITEM_A, variantId: VARIANT_A, description: 'Brinde', quantity: '0.5', unitPriceCents: 99, costCents: 40 },
      { itemId: ITEM_A, description: 'Kit', quantity: '1', unitPriceCents: 10000, discountCents: 500 },
    ],
    discount: { type: 'percentual', value: 1000 },
    freightCents: 1500,
    installments: [
      { number: 1, dueDate: '2027-01-02', amountCents: 6398, method: 'boleto' },
      { number: 2, dueDate: '2027-02-02', amountCents: 6397, method: 'boleto' },
    ],
    ...overrides,
  };
}

describeWithDatabase('F2-C2: documentos de venda no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let repository: DrizzleSalesRepository;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '5',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    repository = new DrizzleSalesRepository(database);
    await cleanup();
    for (const [company, party, name] of [[companyA, PARTY_A, 'João da Silva Comércio'], [companyB, PARTY_B, 'Empresa Bê']] as const) {
      await admin.query(
        `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, 'dono', 'dono', 'dono')`, [party, tenantId, company, name],
      );
    }
    for (const [company, item, sku] of [[companyA, ITEM_A, `SKU-A-${randomUUID()}`], [companyB, ITEM_B, `SKU-B-${randomUUID()}`]] as const) {
      await admin.query(
        `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço', $4, 'dono')`,
        [item, tenantId, company, sku],
      );
    }
    await admin.query(
      `INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, $4, '{"cor":"azul"}', $5)`,
      [VARIANT_A, tenantId, companyA, ITEM_A, `SKU-V-${randomUUID()}`],
    );
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    // Os gatilhos de guarda também valem para o dono (dz23_migrator): a limpeza do teste os desliga
    // só dentro desta transação (o ALTER volta no mesmo COMMIT).
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.sales_document_items DISABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_document_installments DISABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_documents DISABLE TRIGGER USER');
    for (const nameOf of ['sales_document_events', 'sales_document_installments', 'sales_document_items']) {
      await admin.query(`DELETE FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]);
    }
    await admin.query('DELETE FROM public.sales_documents WHERE tenant_id = $1 AND source_document_id IS NOT NULL', [tenantId]);
    await admin.query('DELETE FROM public.sales_documents WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]);
    await admin.query('ALTER TABLE public.sales_document_items ENABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_document_installments ENABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_documents ENABLE TRIGGER USER');
    await admin.query('COMMIT');
    await admin.query('DELETE FROM public.catalog_item_variants WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  /** Abre transação como dz23_app no escopo da empresa e desfaz no fim (ou confirma, se pedido). */
  async function asApp<T>(companyId: string | null, work: () => Promise<T>, commit = false): Promise<T> {
    await app.query('BEGIN');
    try {
      if (companyId) {
        await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      }
      const result = await work();
      await app.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  const inA = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeA, work);
  const inB = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeB, work);
  const codeOf = async (promise: Promise<unknown>) => ((await errorOf(promise)) as { code?: string }).code;

  it('o app roda como dz23_app: sem TRUNCATE, sem DELETE no documento e no evento, sem mudar chave nem valor da linha', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    for (const nameOf of TABLES) {
      const { rows } = await admin.query(`
        SELECT has_table_privilege('dz23_app', $1, 'SELECT') AS can_select,
               has_table_privilege('dz23_app', $1, 'INSERT') AS can_insert,
               has_table_privilege('dz23_app', $1, 'DELETE') AS can_delete,
               has_table_privilege('dz23_app', $1, 'TRUNCATE,REFERENCES,TRIGGER') AS can_destroy,
               has_column_privilege('dz23_app', $1, 'company_id', 'UPDATE') AS can_move_company,
               has_any_column_privilege('dz23_app', $1, 'UPDATE') AS can_update_something,
               has_table_privilege('dz23_scheduler', $1, 'SELECT,INSERT,UPDATE,DELETE') AS scheduler_any,
               has_table_privilege('public', $1, 'SELECT,INSERT,UPDATE,DELETE') AS public_any,
               (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = $1::regclass) AS forced
      `, [`public.${nameOf}`]);
      expect(rows[0], nameOf).toEqual({
        can_select: true,
        can_insert: true,
        can_delete: nameOf === 'sales_document_items' || nameOf === 'sales_document_installments',
        can_destroy: false,
        can_move_company: false,
        can_update_something: nameOf !== 'sales_document_events',
        scheduler_any: false,
        public_any: false,
        forced: true,
      });
    }
    const fixed = await admin.query(`
      SELECT has_column_privilege('dz23_app', 'public.sales_documents', 'number', 'UPDATE') AS number,
             has_column_privilege('dz23_app', 'public.sales_documents', 'kind', 'UPDATE') AS kind,
             has_column_privilege('dz23_app', 'public.sales_documents', 'source_document_id', 'UPDATE') AS source,
             has_column_privilege('dz23_app', 'public.sales_document_items', 'line_total', 'UPDATE') AS line_total,
             has_column_privilege('dz23_app', 'public.sales_document_installments', 'amount', 'UPDATE') AS amount
    `);
    expect(fixed.rows[0]).toEqual({ number: false, kind: false, source: false, line_total: false, amount: false });
  });

  it('o repositório grava e lê pelo banco: centavos e quantidade exatos, rateio, parcelas, evento e texto de busca', async () => {
    const created = await inA((tx) => repository.create(tx, scopeA, draft(), actor));
    expect(created.totals).toEqual({ itemsCents: 12550, discountCents: 1255, freightCents: 1500, otherCostsCents: 0, totalCents: 12795 });
    expect(created.items.map((item) => [item.quantity, item.lineTotalCents, item.allocatedDiscountCents, item.variantId ?? null, item.costCents ?? null]))
      .toEqual([['3', 3000, 300, null, null], ['0.5', 50, 5, VARIANT_A, 40], ['1', 9500, 950, null, null]]);
    const read = await repository.get(scopeA, created.id);
    expect(read).toEqual(created);
    const stored = await admin.query<{ items_total: string; discount: string; total: string; discount_percent_bp: number; search_text: string; created_by: string }>(
      'SELECT items_total::text, discount::text, total::text, discount_percent_bp, search_text, created_by FROM public.sales_documents WHERE id = $1', [created.id],
    );
    expect(stored.rows[0]).toEqual(expect.objectContaining({ items_total: '125.50', discount: '12.55', total: '127.95', discount_percent_bp: 1000, created_by: actor }));
    expect(stored.rows[0]!.search_text).toContain('orcamento');
    expect(stored.rows[0]!.search_text).toContain('joao da silva comercio');
    const lines = await admin.query<{ quantity: string; unit_price: string; allocated_discount: string }>(
      'SELECT quantity::text, unit_price::text, allocated_discount::text FROM public.sales_document_items WHERE document_id = $1 ORDER BY "position"', [created.id],
    );
    expect(lines.rows).toEqual([
      { quantity: '3.0000', unit_price: '10.00', allocated_discount: '3.00' },
      { quantity: '0.5000', unit_price: '0.99', allocated_discount: '0.05' },
      { quantity: '1.0000', unit_price: '100.00', allocated_discount: '9.50' },
    ]);
    expect(await repository.listEvents(scopeA, created.id)).toEqual([
      expect.objectContaining({ documentId: created.id, toStatus: 'rascunho', actorId: actor }),
    ]);
    const found = await repository.list(scopeA, { search: 'joão silva' });
    expect(found.items.map((item) => item.id)).toEqual([created.id]);
    expect((await repository.list(scopeA, { search: '1' })).items.map((item) => item.id)).toEqual([created.id]);
  });

  it('empresa B não lê nem grava linha da A: RLS no SELECT/INSERT e FK composta para pessoa e item de outra empresa', async () => {
    const quote = await inA((tx) => repository.create(tx, scopeA, draft({ number: 2 }), actor));
    expect(await repository.get(scopeB, quote.id)).toBeNull();
    expect((await repository.list(scopeB, {})).total).toBe(0);
    expect(await asApp(companyB, async () => (await app.query('SELECT count(*)::int AS n FROM public.sales_document_items WHERE document_id = $1', [quote.id])).rows[0].n)).toBe(0);
    expect(await asApp(null, async () => (await app.query('SELECT count(*)::int AS n FROM public.sales_documents')).rows[0].n)).toBe(0);

    const rls = await errorOf(asApp(companyB, () => app.query(
      `INSERT INTO public.sales_documents (tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id)
       VALUES ($1, $2, 'venda', 77, 'confirmada', $3, '2026-12-02', 0, 0, 'x')`, [tenantId, companyA, PARTY_A],
    )));
    expect(rls.code).toBe('42501');
    expect(await codeOf(inB((tx) => repository.create(tx, scopeB, draft({ items: [{ itemId: ITEM_B, description: 'x', quantity: '1', unitPriceCents: 100 }], discount: { type: 'valor', value: 0 }, freightCents: 0, installments: [] }), actor))))
      .toBe('SALES_PARTY_NOT_FOUND');
    expect(await codeOf(inB((tx) => repository.create(tx, scopeB, draft({ partyId: PARTY_B, freightCents: 0, installments: [] }), actor))))
      .toBe('SALES_ITEM_NOT_FOUND');
    expect(await codeOf(inA((tx) => repository.transition(tx, scopeA, randomUUID(), 'enviado', actor)))).toBe('SALES_DOCUMENT_NOT_FOUND');
    expect(await codeOf(inB((tx) => repository.transition(tx, scopeB, quote.id, 'enviado', actor)))).toBe('SALES_DOCUMENT_NOT_FOUND');
  });

  it('dois documentos com a mesma origem ativa e o mesmo tipo: o banco recusa; cancelado libera; outro tipo pode', async () => {
    const quote = await inA((tx) => repository.create(tx, scopeA, draft({ number: 3 }), actor));
    const sale = await inA((tx) => repository.create(tx, scopeA, draft({ kind: 'venda', number: 3, sourceDocumentId: quote.id }), actor));
    const raw = await errorOf(asApp(companyA, () => app.query(
      `INSERT INTO public.sales_documents (tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, source_document_id)
       VALUES ($1, $2, 'venda', 999, 'confirmada', $3, '2026-12-02', 0, 0, 'x', $4)`, [tenantId, companyA, PARTY_A, quote.id],
    )));
    expect(raw.code).toBe('23505');
    expect(raw.constraint).toBe('uq_sales_documents_source');
    expect(await codeOf(inA((tx) => repository.create(tx, scopeA, draft({ kind: 'venda', number: 4, sourceDocumentId: quote.id }), actor))))
      .toBe('SALES_SOURCE_ALREADY_CONVERTED');
    await inA((tx) => repository.create(tx, scopeA, draft({ kind: 'pedido', number: 3, sourceDocumentId: quote.id }), actor));
    expect((await repository.findActiveBySource(scopeA, quote.id, 'venda'))?.id).toBe(sale.id);
    await inA((tx) => repository.transition(tx, scopeA, sale.id, 'cancelada', actor, 'Cliente desistiu'));
    expect(await repository.findActiveBySource(scopeA, quote.id, 'venda')).toBeNull();
    const again = await inA((tx) => repository.create(tx, scopeA, draft({ kind: 'venda', number: 4, sourceDocumentId: quote.id }), actor));
    expect(again.sourceDocumentId).toBe(quote.id);
    expect((await repository.listEvents(scopeA, sale.id)).map((event) => [event.fromStatus ?? null, event.toStatus, event.reason ?? null]))
      .toEqual([[null, 'confirmada', null], ['confirmada', 'cancelada', 'Cliente desistiu']]);
  });

  it('duas conversões simultâneas da mesma origem: uma vence, a outra recebe SALES_SOURCE_ALREADY_CONVERTED', async () => {
    const quote = await inA((tx) => repository.create(tx, scopeA, draft({ number: 5 }), actor));
    const results = await Promise.allSettled([10, 11, 12].map((number) => inA((tx) => repository.create(tx, scopeA, draft({ kind: 'venda', number, sourceDocumentId: quote.id }), actor))));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected').map((result) => ((result as PromiseRejectedResult).reason as { code?: string }).code))
      .toEqual(['SALES_SOURCE_ALREADY_CONVERTED', 'SALES_SOURCE_ALREADY_CONVERTED']);
  });

  it('número repetido no mesmo tipo → SALES_NUMBER_DUPLICATE; transição fora da tabela recusada pelo banco e pelo repositório', async () => {
    const quote = await inA((tx) => repository.create(tx, scopeA, draft({ number: 6 }), actor));
    expect(await codeOf(inA((tx) => repository.create(tx, scopeA, draft({ number: 6 }), actor)))).toBe('SALES_NUMBER_DUPLICATE');
    await inA((tx) => repository.transition(tx, scopeA, quote.id, 'convertido', actor));
    expect(await codeOf(inA((tx) => repository.transition(tx, scopeA, quote.id, 'aprovado', actor)))).toBe('SALES_TRANSITION_INVALID');
    const raw = await errorOf(asApp(companyA, () => app.query("UPDATE public.sales_documents SET status = 'aprovado' WHERE id = $1", [quote.id])));
    expect(raw.message).toBe('SALES_TRANSITION_INVALID');
  });

  it('documento travado: venda confirmada só muda observações e vendedor; linha e parcela não entram, não mudam e não saem', async () => {
    const sale = await inA((tx) => repository.create(tx, scopeA, draft({ kind: 'venda', number: 20 }), actor));
    const notes = await inA((tx) => repository.update(tx, scopeA, sale.id, { notes: 'Ligar antes', internalNotes: 'VIP' }, actor));
    expect(notes.after).toEqual(expect.objectContaining({ notes: 'Ligar antes', internalNotes: 'VIP', totals: sale.totals }));
    expect(await codeOf(inA((tx) => repository.update(tx, scopeA, sale.id, { freightCents: 0 }, actor)))).toBe('SALE_LOCKED');

    const total = await errorOf(asApp(companyA, () => app.query('UPDATE public.sales_documents SET freight = 0, total = total - freight WHERE id = $1', [sale.id])));
    expect(total.message).toBe('SALE_LOCKED');
    const party = await errorOf(asApp(companyA, () => app.query('UPDATE public.sales_documents SET deleted_at = now() WHERE id = $1', [sale.id])));
    expect(party.message).toBe('SALE_LOCKED');
    const removeLine = await errorOf(asApp(companyA, () => app.query('DELETE FROM public.sales_document_items WHERE document_id = $1', [sale.id])));
    expect(removeLine.message).toBe('SALE_LOCKED');
    const changeLine = await errorOf(asApp(companyA, () => app.query("UPDATE public.sales_document_items SET description = 'outro' WHERE document_id = $1", [sale.id])));
    expect(changeLine.message).toBe('SALE_LOCKED');
    const addLine = await errorOf(asApp(companyA, () => app.query(
      `INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total)
       VALUES ($1, $2, $3, 99, $4, 'grátis', 1, 0, 0)`, [tenantId, companyA, sale.id, ITEM_A],
    )));
    expect(addLine.message).toBe('SALE_LOCKED');
    const removeInstallment = await errorOf(asApp(companyA, () => app.query('DELETE FROM public.sales_document_installments WHERE document_id = $1', [sale.id])));
    expect(removeInstallment.message).toBe('SALE_LOCKED');
    const deleteDocument = await errorOf(asApp(companyA, () => app.query('DELETE FROM public.sales_documents WHERE id = $1', [sale.id])));
    expect(deleteDocument.code).toBe('42501');
    const changeEvent = await errorOf(asApp(companyA, () => app.query("UPDATE public.sales_document_events SET reason = 'x' WHERE document_id = $1", [sale.id])));
    expect(changeEvent.code).toBe('42501');
  });

  it('orçamento editável: troca linhas e parcelas e recalcula; totais que não fecham são recusados na confirmação', async () => {
    const quote = await inA((tx) => repository.create(tx, scopeA, draft({ number: 30 }), actor));
    const edited = await inA((tx) => repository.update(tx, scopeA, quote.id, {
      items: [{ itemId: ITEM_A, description: 'Camiseta', quantity: '2', unitPriceCents: 1999 }],
      discount: { type: 'valor', value: 98 },
      freightCents: 0,
      installments: [{ number: 1, dueDate: '2027-01-02', amountCents: 3900, method: 'pix' }],
      validUntil: null,
    }, 'user-editor'));
    expect(edited.after.totals).toEqual({ itemsCents: 3998, discountCents: 98, freightCents: 0, otherCostsCents: 0, totalCents: 3900 });
    expect(edited.after).not.toHaveProperty('validUntil');
    expect(await repository.get(scopeA, quote.id)).toEqual(edited.after);
    expect((await admin.query('SELECT count(*)::int AS n FROM public.sales_document_items WHERE document_id = $1', [quote.id])).rows[0].n).toBe(1);

    const mismatch = await errorOf(asApp(companyA, () => app.query('UPDATE public.sales_documents SET freight = freight + 1, total = total + 1 WHERE id = $1', [quote.id]), true));
    expect(mismatch.message).toBe('SALES_TOTALS_MISMATCH');
    const installments = await errorOf(asApp(companyA, () => app.query('UPDATE public.sales_document_installments SET due_date = due_date WHERE document_id = $1', [quote.id]).then(() => app.query(
      `INSERT INTO public.sales_document_installments (tenant_id, company_id, document_id, number, due_date, amount, method)
       VALUES ($1, $2, $3, 2, '2027-02-02', 1, 'pix')`, [tenantId, companyA, quote.id],
    )), true));
    expect(installments.message).toBe('SALES_TOTALS_MISMATCH');
    const noItems = await errorOf(asApp(companyA, () => app.query('DELETE FROM public.sales_document_items WHERE document_id = $1', [quote.id]), true));
    expect(noItems.message).toBe('SALES_TOTALS_MISMATCH');
    expect(await repository.get(scopeA, quote.id)).toEqual(edited.after);
  });

  it('CHECKs recusam o que as regras puras recusam (linha negativa, desconto acima dos itens, estado de outro tipo)', async () => {
    const quote = await inA((tx) => repository.create(tx, scopeA, draft({ number: 40 }), actor));
    const negative = await errorOf(asApp(companyA, () => app.query(
      `INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total)
       VALUES ($1, $2, $3, 50, $4, 'x', 1, 1, -1)`, [tenantId, companyA, quote.id, ITEM_A],
    )));
    expect(negative.code).toBe('23514');
    const status = await errorOf(asApp(companyA, () => app.query(
      `INSERT INTO public.sales_documents (tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id)
       VALUES ($1, $2, 'pedido', 900, 'confirmada', $3, '2026-12-02', 0, 0, 'x')`, [tenantId, companyA, PARTY_A],
    )));
    expect(status.constraint).toBe('sales_documents_status_check');
    const discount = await errorOf(asApp(companyA, () => app.query(
      `INSERT INTO public.sales_documents (tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, discount, total, owner_id)
       VALUES ($1, $2, 'pedido', 901, 'aberto', $3, '2026-12-02', 10, 11, -1, 'x')`, [tenantId, companyA, PARTY_A],
    )));
    expect(discount.constraint).toBe('sales_documents_amounts_check');
  });

  it('configurações de venda: padrão sem linha; gravar e limpar; isoladas por empresa', async () => {
    expect(await repository.getSettings(scopeA)).toEqual(DEFAULT_SALES_SETTINGS);
    const saved = await inA((tx) => repository.saveSettings(tx, scopeA, { maxDiscountBp: 1500, defaultInstallments: 3, quoteFooter: 'Validade de 10 dias' }, actor));
    expect(saved.after).toEqual({ ...DEFAULT_SALES_SETTINGS, maxDiscountBp: 1500, defaultInstallments: 3, quoteFooter: 'Validade de 10 dias' });
    const cleared = await inA((tx) => repository.saveSettings(tx, scopeA, { quoteFooter: null }, actor));
    expect(cleared.after).toEqual({ ...DEFAULT_SALES_SETTINGS, maxDiscountBp: 1500, defaultInstallments: 3 });
    expect(await repository.getSettings(scopeA)).toEqual(cleared.after);
    expect(await repository.getSettings(scopeB)).toEqual(DEFAULT_SALES_SETTINGS);
    const raw = await errorOf(asApp(companyA, () => app.query('UPDATE public.sales_settings SET max_discount_bp = 10001 WHERE tenant_id = $1', [tenantId])));
    expect(raw.code).toBe('23514');
  });
});
