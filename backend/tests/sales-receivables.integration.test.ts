import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createSalesReceivablesAdapter } from '../api/src/finance/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SalesReceivablesAdapter } from '../api/src/finance/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * F2-C5 no Postgres real (migração 20261202001100_f2_vinculos_venda_receber.sql), banco descartável
 * dz23_f2_c5, como dz23_app:
 *   - venda de R$ 100,00 em 3 parcelas → 3 títulos `finance` que somam 10000 centavos + 3 vínculos;
 *   - efeito repetido (inclusive 5 transações ao mesmo tempo) não cria segunda parcela;
 *   - empresa B não lê nem grava vínculo da A; a restrição única recusa a mesma parcela duas vezes;
 *   - o gatilho só liga título `finance` de origem venda da mesma venda e empresa, e só documento venda;
 *   - cancelar com 1 paga → { cancelled: 2, paid: 1 }; o valor em aberto ignora pagas e canceladas;
 *   - o app só lê e insere vínculo (sem UPDATE, DELETE nem TRUNCATE).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-c5-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const PARTY_A = randomUUID();
const PARTY_B = randomUUID();
const ITEM_A = randomUUID();
const ITEM_B = randomUUID();
const actor = 'user-c5-gerente';

type PgError = { code?: string; message?: string; constraint?: string; cause?: { code?: string; message?: string; constraint?: string } };

let nextNumber = 1000;
function saleDraft(overrides: Partial<SalesDocumentDraft> = {}): SalesDocumentDraft {
  nextNumber += 1;
  return {
    kind: 'venda',
    number: nextNumber,
    partyId: PARTY_A,
    issueDate: '2026-11-01',
    ownerId: 'user-vendedor',
    costCenterId: 'cc1',
    items: [{ itemId: ITEM_A, description: 'Consultoria', quantity: '1', unitPriceCents: 10000 }],
    installments: [
      { number: 1, dueDate: '2026-11-15', amountCents: 3334, method: 'boleto' },
      { number: 2, dueDate: '2027-01-15', amountCents: 3333, method: 'pix' },
      { number: 3, dueDate: '2027-02-15', amountCents: 3333, method: 'boleto' },
    ],
    ...overrides,
  };
}

describeWithDatabase('F2-C5: vínculos venda ↔ conta a receber no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let sales: DrizzleSalesRepository;
  let receivables: SalesReceivablesAdapter<DatabaseTransaction>;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '6',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    sales = new DrizzleSalesRepository(database);
    receivables = createSalesReceivablesAdapter(database, { now: () => new Date('2026-12-10T15:00:00.000Z') });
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
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]);
    await admin.query("DELETE FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance'", [tenantId]);
    // Os gatilhos de guarda das vendas também valem para o dono (dz23_migrator): a limpeza os desliga
    // só dentro desta transação (o ALTER volta no mesmo COMMIT).
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.sales_document_items DISABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_document_installments DISABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_documents DISABLE TRIGGER USER');
    for (const nameOf of ['sales_document_events', 'sales_document_installments', 'sales_document_items']) {
      await admin.query(`DELETE FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]);
    }
    await admin.query('DELETE FROM public.sales_documents WHERE tenant_id = $1', [tenantId]);
    await admin.query('ALTER TABLE public.sales_document_items ENABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_document_installments ENABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_documents ENABLE TRIGGER USER');
    await admin.query('COMMIT');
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
  const codeOf = (error: PgError) => error.code ?? error.cause?.code;
  const messageOf = (error: PgError) => `${error.message ?? ''} ${error.cause?.message ?? ''}`;

  /** Abre transação como dz23_app no escopo da empresa e desfaz no fim. */
  async function asApp<T>(companyId: string, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
    }
  }

  const inA = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeA, work);
  const inB = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeB, work);

  async function confirmedSale(overrides: Partial<SalesDocumentDraft> = {}): Promise<SalesDocument> {
    return inA((tx) => sales.create(tx, scopeA, saleDraft(overrides), actor));
  }

  const effectOf = (sale: SalesDocument) => `sale:${sale.id}:receivables`;
  const partyA = { id: PARTY_A, name: 'João da Silva Comércio' };

  async function financeRows(saleId: string) {
    const { rows } = await admin.query(
      `SELECT id::text, data, created_by FROM public.workspace_records
        WHERE tenant_id = $1 AND resource = 'finance' AND data ->> 'saleId' = $2 ORDER BY (data ->> 'installment')::int`, [tenantId, saleId],
    );
    return rows as Array<{ id: string; data: Record<string, unknown>; created_by: string }>;
  }

  it('o app roda como dz23_app e só lê e insere vínculo (sem UPDATE, DELETE nem TRUNCATE); RLS forçado', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    const { rows } = await admin.query(`
      SELECT has_table_privilege('dz23_app', 'public.sales_receivable_links', 'SELECT') AS can_select,
             has_table_privilege('dz23_app', 'public.sales_receivable_links', 'INSERT') AS can_insert,
             has_any_column_privilege('dz23_app', 'public.sales_receivable_links', 'UPDATE') AS can_update,
             has_table_privilege('dz23_app', 'public.sales_receivable_links', 'DELETE') AS can_delete,
             has_table_privilege('dz23_app', 'public.sales_receivable_links', 'TRUNCATE,REFERENCES,TRIGGER') AS can_destroy,
             has_table_privilege('dz23_scheduler', 'public.sales_receivable_links', 'SELECT,INSERT,UPDATE,DELETE') AS scheduler_any,
             has_table_privilege('public', 'public.sales_receivable_links', 'SELECT,INSERT,UPDATE,DELETE') AS public_any,
             (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.sales_receivable_links'::regclass) AS forced
    `);
    expect(rows[0]).toEqual({ can_select: true, can_insert: true, can_update: false, can_delete: false, can_destroy: false, scheduler_any: false, public_any: false, forced: true });
  });

  it('venda de R$ 100,00 em 3 parcelas → 3 títulos `finance` somando 10000 centavos, com vínculo, gravados por quem confirmou', async () => {
    const sale = await confirmedSale();
    const { receivableIds } = await inA((tx) => receivables.createForSale(tx, { sale, party: partyA, effectKey: effectOf(sale) }));
    expect(receivableIds).toHaveLength(3);

    const rows = await financeRows(sale.id);
    expect(rows.map((row) => row.id)).toEqual(receivableIds);
    expect(rows.reduce((sum, row) => sum + Number(row.data.amountCents), 0)).toBe(10000);
    expect(rows.map((row) => row.data.description)).toEqual([1, 2, 3].map((n) => `Venda nº ${sale.number} · parcela ${n}/3`));
    expect(rows[1]!.data).toMatchObject({ direction: 'receber', origin: 'venda', status: 'aberta', partyId: PARTY_A, saleId: sale.id, installment: 2, amount: 33.33, costCenterId: 'cc1', ownerId: 'user-vendedor' });
    expect(rows.every((row) => row.created_by === actor)).toBe(true);

    const links = await admin.query('SELECT installment, workspace_record_id::text AS record, effect_key FROM public.sales_receivable_links WHERE tenant_id = $1 AND sale_id = $2 ORDER BY installment', [tenantId, sale.id]);
    expect(links.rows).toEqual(receivableIds.map((record, index) => ({ installment: index + 1, record, effect_key: effectOf(sale) })));

    const status = await receivables.statusForSale(scopeA, sale.id);
    expect(status.map((item) => [item.installment, item.status, item.amountCents, item.dueDate])).toEqual([
      [1, 'vencida', 3334, '2026-11-15'], [2, 'aberta', 3333, '2027-01-15'], [3, 'aberta', 3333, '2027-02-15'],
    ]);
  });

  it('efeito repetido não cria segunda parcela: de novo e em 5 transações simultâneas, os mesmos 3 títulos', async () => {
    const sale = await confirmedSale();
    const results = await Promise.all(Array.from({ length: 5 }, () => inA((tx) => receivables.createForSale(tx, { sale, party: partyA, effectKey: effectOf(sale) }))));
    const again = await inA((tx) => receivables.createForSale(tx, { sale, party: partyA, effectKey: effectOf(sale) }));
    for (const result of [...results, again]) expect(result.receivableIds).toEqual(results[0]!.receivableIds);
    expect(await financeRows(sale.id)).toHaveLength(3);
    expect((await admin.query('SELECT count(*)::int AS n FROM public.sales_receivable_links WHERE sale_id = $1', [sale.id])).rows[0]).toEqual({ n: 3 });
  });

  it('empresa B não lê nem grava vínculo da A (RLS); a restrição única recusa a mesma parcela duas vezes', async () => {
    const sale = await confirmedSale();
    const { receivableIds } = await inA((tx) => receivables.createForSale(tx, { sale, party: partyA, effectKey: effectOf(sale) }));

    expect(await receivables.statusForSale(scopeB, sale.id)).toEqual([]);
    expect(await inB((tx) => receivables.cancelForSale(tx, { saleId: sale.id, reason: 'invasão' }))).toEqual({ cancelled: 0, paid: 0 });
    expect(await asApp(companyB, async () => (await app.query('SELECT count(*)::int AS n FROM public.sales_receivable_links WHERE sale_id = $1', [sale.id])).rows[0])).toEqual({ n: 0 });
    const crossInsert = await errorOf(asApp(companyB, () => app.query(
      `INSERT INTO public.sales_receivable_links (tenant_id, company_id, sale_id, installment, workspace_record_id, effect_key, created_by)
       VALUES ($1, $2, $3, 9, $4, 'efeito-invasor', 'invasor')`, [tenantId, companyA, sale.id, receivableIds[0]],
    )));
    expect(codeOf(crossInsert)).toBe('42501');

    // Mesma parcela 1 de novo, com outro título válido da mesma venda: o único (venda, parcela) recusa.
    const extra = randomUUID();
    const duplicate = await errorOf(asApp(companyA, async () => {
      await app.query(
        `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
         VALUES ($1, $2, $3, 'finance', $4::jsonb, 'teste', 'teste')`,
        [extra, tenantId, companyA, JSON.stringify({ direction: 'receber', origin: 'venda', saleId: sale.id, amountCents: 1 })],
      );
      return app.query(
        `INSERT INTO public.sales_receivable_links (tenant_id, company_id, sale_id, installment, workspace_record_id, effect_key, created_by)
         VALUES ($1, $2, $3, 1, $4, 'outro-efeito-qualquer', 'teste')`, [tenantId, companyA, sale.id, extra],
      );
    }));
    expect(codeOf(duplicate)).toBe('23505');
    expect(duplicate.constraint ?? duplicate.cause?.constraint).toBe('sales_receivable_links_sale_installment_key');
  });

  it('o gatilho só liga título `finance` de origem venda da mesma venda e empresa, e só documento do tipo venda', async () => {
    const sale = await confirmedSale();
    const quote = await inA((tx) => sales.create(tx, scopeA, { ...saleDraft({ kind: 'orcamento' }), installments: [] }, actor));
    const attempt = (saleId: string, data: Record<string, unknown>, resource = 'finance') => errorOf(asApp(companyA, async () => {
      const record = randomUUID();
      await app.query(
        `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, 'teste', 'teste')`, [record, tenantId, companyA, resource, JSON.stringify(data)],
      );
      return app.query(
        `INSERT INTO public.sales_receivable_links (tenant_id, company_id, sale_id, installment, workspace_record_id, effect_key, created_by)
         VALUES ($1, $2, $3, 1, $4, $5, 'teste')`, [tenantId, companyA, saleId, record, `efeito-${randomUUID()}`],
      );
    }));
    for (const [saleId, data, resource] of [
      [sale.id, { origin: 'manual', saleId: sale.id }, 'finance'],
      [sale.id, { origin: 'venda', saleId: randomUUID() }, 'finance'],
      [sale.id, { origin: 'venda', saleId: sale.id }, 'contacts'],
      [quote.id, { origin: 'venda', saleId: quote.id }, 'finance'],
    ] as const) {
      const error = await attempt(saleId, data, resource);
      expect(codeOf(error), JSON.stringify(data)).toBe('23514');
      expect(messageOf(error)).toContain('SALES_RECEIVABLE_LINK_INVALID');
    }
    const ok = await attempt(sale.id, { origin: 'venda', saleId: sale.id });
    expect(ok.code).toBe('NO_ERROR');

    const update = await errorOf(asApp(companyA, () => app.query('UPDATE public.sales_receivable_links SET installment = 2 WHERE tenant_id = $1', [tenantId])));
    expect(codeOf(update)).toBe('42501');
    const remove = await errorOf(asApp(companyA, () => app.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId])));
    expect(codeOf(remove)).toBe('42501');
  });

  it('cancelar com 1 parcela paga → { cancelled: 2, paid: 1 }; o valor em aberto do cliente ignora pagas e canceladas', async () => {
    await admin.query("DELETE FROM public.sales_receivable_links WHERE tenant_id = $1", [tenantId]);
    await admin.query("DELETE FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance'", [tenantId]);
    const sale = await confirmedSale();
    const other = await confirmedSale();
    const { receivableIds } = await inA((tx) => receivables.createForSale(tx, { sale, party: partyA, effectKey: effectOf(sale) }));
    await inA((tx) => receivables.createForSale(tx, { sale: other, party: partyA, effectKey: effectOf(other) }));
    expect(await receivables.openAmountForParty(scopeA, PARTY_A)).toBe(20000);

    await admin.query(`UPDATE public.workspace_records SET data = data || '{"status":"paga","paidAt":"2026-12-01T12:00:00.000Z"}'::jsonb WHERE id = $1`, [receivableIds[0]]);
    expect(await inA((tx) => receivables.cancelForSale(tx, { saleId: sale.id, reason: 'Cliente desistiu' }))).toEqual({ cancelled: 2, paid: 1 });

    const rows = await financeRows(sale.id);
    expect(rows.map((row) => row.data.status)).toEqual(['paga', 'cancelada', 'cancelada']);
    expect(await receivables.openAmountForParty(scopeA, PARTY_A)).toBe(10000);
    expect(await receivables.openAmountForParty(scopeB, PARTY_A)).toBe(0);
    expect((await receivables.statusForSale(scopeA, sale.id)).map((item) => [item.status, item.paidCents])).toEqual([['paga', 3334], ['cancelada', 0], ['cancelada', 0]]);
    // Repetir o cancelamento não muda nada.
    expect(await inA((tx) => receivables.cancelForSale(tx, { saleId: sale.id, reason: 'de novo' }))).toEqual({ cancelled: 0, paid: 1 });
  });

  it('falha no meio da transação da venda desfaz títulos e vínculos juntos', async () => {
    const sale = await confirmedSale();
    const failure = await errorOf(inA(async (tx) => {
      await receivables.createForSale(tx, { sale, party: partyA, effectKey: effectOf(sale) });
      throw new Error('falha depois do efeito');
    }));
    expect(failure.message).toBe('falha depois do efeito');
    expect(await financeRows(sale.id)).toHaveLength(0);
    expect((await admin.query('SELECT count(*)::int AS n FROM public.sales_receivable_links WHERE sale_id = $1', [sale.id])).rows[0]).toEqual({ n: 0 });
  });
});
