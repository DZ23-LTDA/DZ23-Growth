import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesApiError, SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { RecordingCommissionsPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';

/*
 * F2-C4 no Postgres real (migrações até 20261202000700, banco descartável dz23_f2_c4), como dz23_app:
 *   - 10 conversões concorrentes do mesmo orçamento (chaves diferentes) → 1 venda, 1 número de venda,
 *     1 chamada de recebíveis (um conjunto de parcelas), orçamento `convertido` com o histórico
 *     rascunho → aprovado → convertido; o pool não trava (leituras de outros domínios fora da transação);
 *   - 10 criações concorrentes com a MESMA idempotencyKey → 1 documento;
 *   - a falha da porta de recebíveis desfaz tudo no banco: venda não existe, orçamento segue rascunho,
 *     a numeração da venda não anda; a auditoria recebe a transação da venda;
 *   - limite de crédito gravado na pessoa (numeric) estourado → 409 e nada no banco.
 * A porta de recebíveis aqui é a de teste (registra chamadas): o vínculo real em sales_receivable_links
 * é da C5 e é conferido no teste de integração dela.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-c4-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const scope = { tenantId, companyId: companyA };
const PARTY = randomUUID();
const PARTY_LIMIT = randomUUID();
const ITEM = randomUUID();

describeWithDatabase('F2-C4: vendas no PostgreSQL (concorrência e transação única)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const events: Array<{ event: AuditEvent; inTransaction: boolean }> = [];

  function context(actorId = 'user-vendedor'): SalesContext {
    return {
      scope,
      actorId,
      canApprove: false,
      audit: async (event, transaction) => { events.push({ event, inTransaction: transaction !== undefined }); },
      authorize: () => undefined,
    };
  }

  function service(receivables = new RecordingReceivablesPort<DatabaseTransaction>(scope)) {
    const commissions = new RecordingCommissionsPort<DatabaseTransaction>();
    return {
      receivables,
      commissions,
      sales: new SalesService<DatabaseTransaction>({
        store: postgresSalesStore(database),
        lookups: postgresSalesLookups(database),
        receivables,
        commissions,
        inventory: new NoopInventoryPort<DatabaseTransaction>(),
        today: () => '2026-12-02',
      }),
    };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      // Menor que o número de pedidos simultâneos: prova que a venda não segura uma conexão esperando outra.
      DATABASE_POOL_MAX: '6',
      DATABASE_CONNECTION_TIMEOUT: '15000',
      DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    await cleanup();
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente Concorrido Ltda', 'dono', 'dono', 'dono')`, [PARTY, tenantId, companyA],
    );
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, credit_limit, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente Com Limite', 150.00, 'dono', 'dono', 'dono')`, [PARTY_LIMIT, tenantId, companyA],
    );
    await admin.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Consultoria', $4, 100.00, 'dono')`,
      [ITEM, tenantId, companyA, `SKU-C4-${randomUUID()}`],
    );
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.sales_document_items DISABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_document_installments DISABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_documents DISABLE TRIGGER USER');
    for (const table of ['sales_document_events', 'sales_document_installments', 'sales_document_items']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
    await admin.query('DELETE FROM public.sales_documents WHERE tenant_id = $1 AND source_document_id IS NOT NULL', [tenantId]);
    await admin.query('DELETE FROM public.sales_documents WHERE tenant_id = $1', [tenantId]);
    await admin.query('ALTER TABLE public.sales_document_items ENABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_document_installments ENABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_documents ENABLE TRIGGER USER');
    await admin.query('COMMIT');
    await admin.query('DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
  }

  async function count(sql: string, params: unknown[]): Promise<number> {
    const { rows } = await admin.query<{ n: string }>(sql, params);
    return Number(rows[0]?.n ?? 0);
  }

  async function nextSaleNumber(): Promise<number | null> {
    const { rows } = await admin.query<{ next_value: string }>(
      `SELECT next_value::text FROM public.document_sequences WHERE tenant_id = $1 AND company_id = $2 AND kind = 'venda'`, [tenantId, companyA],
    );
    return rows[0] ? Number(rows[0].next_value) : null;
  }

  it('10 conversões concorrentes do mesmo orçamento → 1 venda e 1 conjunto de recebíveis', async () => {
    const { sales, receivables, commissions } = service();
    const quote = await sales.create(context(), {
      kind: 'orcamento', idempotencyKey: `orc-${randomUUID()}`, partyId: PARTY,
      items: [{ itemId: ITEM, quantity: '3' }],
      installments: [
        { number: 1, dueDate: '2027-01-02', amountCents: 15000, method: 'boleto' },
        { number: 2, dueDate: '2027-02-02', amountCents: 15000, method: 'boleto' },
      ],
    });
    expect(quote.totals.totalCents).toBe(30000);

    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, index) => sales.convert(context(), quote.id, {
      to: 'venda', idempotencyKey: `conversao-${index}-${randomUUID()}`,
    })));
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => String(result.reason));
    expect(failures).toEqual([]);
    const ids = new Set(results.map((result) => (result as PromiseFulfilledResult<{ id: string }>).value.id));
    expect(ids.size).toBe(1);
    const [saleId] = [...ids];

    expect(await count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND kind = 'venda' AND source_document_id = $2`, [tenantId, quote.id])).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM public.sales_document_installments WHERE tenant_id = $1 AND document_id = $2`, [tenantId, saleId])).toBe(2);
    expect(receivables.creates()).toBe(1);
    expect(receivables.countForSale(saleId!)).toBe(2);
    expect(commissions.confirmed).toEqual([saleId]);
    expect(await nextSaleNumber()).toBe(2);
    const { rows: history } = await admin.query<{ to_status: string }>(
      `SELECT to_status FROM public.sales_document_events WHERE tenant_id = $1 AND document_id = $2 ORDER BY created_at, id`, [tenantId, quote.id],
    );
    expect(history.map((row) => row.to_status).sort()).toEqual(['aprovado', 'convertido', 'rascunho'].sort());
    const { rows: [state] } = await admin.query<{ status: string }>(`SELECT status FROM public.sales_documents WHERE id = $1`, [quote.id]);
    expect(state?.status).toBe('convertido');
    expect(events.every((entry) => entry.inTransaction)).toBe(true);
  }, 60_000);

  it('10 criações concorrentes com a mesma idempotencyKey → 1 documento', async () => {
    const { sales } = service();
    const key = `mesma-chave-${randomUUID()}`;
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => sales.create(context(), {
      kind: 'orcamento', idempotencyKey: key, partyId: PARTY, items: [{ itemId: ITEM, quantity: '1' }],
    })));
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => String(result.reason));
    expect(failures).toEqual([]);
    const ids = new Set(results.map((result) => (result as PromiseFulfilledResult<{ id: string }>).value.id));
    expect(ids.size).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND id = $2`, [tenantId, [...ids][0]])).toBe(1);
  }, 60_000);

  it('falha da porta de recebíveis desfaz a venda no banco (orçamento rascunho, numeração parada)', async () => {
    const receivables = new RecordingReceivablesPort<DatabaseTransaction>(scope);
    const { sales } = service(receivables);
    const quote = await sales.create(context(), { kind: 'orcamento', idempotencyKey: `orc-${randomUUID()}`, partyId: PARTY, items: [{ itemId: ITEM, quantity: '1' }] });
    const before = await nextSaleNumber();
    receivables.failNextCreate = new Error('financeiro fora do ar');
    await expect(sales.convert(context(), quote.id, { to: 'venda', idempotencyKey: `conv-${randomUUID()}` })).rejects.toThrow('financeiro fora do ar');
    expect(await count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND source_document_id = $2`, [tenantId, quote.id])).toBe(0);
    const { rows: [state] } = await admin.query<{ status: string }>(`SELECT status FROM public.sales_documents WHERE id = $1`, [quote.id]);
    expect(state?.status).toBe('rascunho');
    expect(await nextSaleNumber()).toBe(before);
  }, 30_000);

  it('limite de crédito da pessoa estourado → 409 CREDIT_LIMIT_EXCEEDED e nada gravado', async () => {
    const { sales } = service();
    const error = await sales.create(context(), {
      kind: 'venda', idempotencyKey: `venda-${randomUUID()}`, partyId: PARTY_LIMIT, items: [{ itemId: ITEM, quantity: '2' }],
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SalesApiError);
    expect(error).toMatchObject({ statusCode: 409, code: 'CREDIT_LIMIT_EXCEEDED', details: { openCents: 0, limitCents: 15000 } });
    expect(await count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND party_id = $2`, [tenantId, PARTY_LIMIT])).toBe(0);
  }, 30_000);
});
