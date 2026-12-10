import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { readPosQuoteMarker } from '../api/src/pos/pos-quote-marker.js';
import { createPostgresPosQuotesFacade } from '../api/src/pos/pos-quotes.facade.js';
import { posConsumerPartyId } from '../api/src/pos/pos-sales.bridge.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';

/*
 * F2-F2 no Postgres real (dz23_app, RLS forçado): os orçamentos do PDV são `sales_documents`
 * `orcamento` origem `pdv` (com linhas, número da sequência A3 e eventos de estado); nada em
 * `workspace_records` `pos-quotes`; idempotente pela chave; converter no caixa marca `convertido`
 * sem criar venda nem título; cancelar = recusado; empresa B não vê nem mexe nos da A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-f2f2-${randomUUID()}`;
const companyA = `empresa-f2f2-a-${randomUUID()}`;
const companyB = `empresa-f2f2-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const CORTE = randomUUID();
const CLIENTE = randomUUID();
const LUCAS = randomUUID();

describeWithDatabase('F2-F2: orçamentos do PDV no domínio de vendas (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let facade: ReturnType<typeof createPostgresPosQuotesFacade>;
  const events: AuditEvent[] = [];

  function context(scope = scopeA, actorId = 'user-lucas'): SalesContext {
    return { scope, actorId, canApprove: true, audit: async (event) => { events.push(event); }, authorize: () => undefined };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    facade = createPostgresPosQuotesFacade(database);
    await cleanup();
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Maria Cliente F2', 'dono', 'dono', 'dono')`, [CLIENTE, tenantId, companyA],
    );
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Corte masculino', $4, 60.00, 'dono')`, [CORTE, tenantId, companyA, `CORTE-${randomUUID()}`]);
    await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by) VALUES ($1, $2, $3, 'Lucas', 'user-lucas', 'teste:fixture')`, [LUCAS, tenantId, companyA]);
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await deleteSalesDocumentsOfTenant(admin, tenantId, {
      extraStatements: [['DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]]],
    });
    await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [tenantId]);
    for (const table of ['salespeople', 'catalog_items', 'party_addresses', 'party_contacts', 'parties']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
  }

  async function count(sql: string, params: unknown[]): Promise<number> {
    const { rows } = await admin.query<{ n: string }>(sql, params);
    return Number(rows[0]?.n ?? 0);
  }

  const input = (key: string, overrides: Record<string, unknown> = {}) => ({
    validUntil: '2099-12-31', items: [{ productId: CORTE, name: 'Corte', quantity: 2, unitPrice: 55, discount: 5 }], discount: 5, total: 100,
    idempotencyKey: key, ...overrides,
  });

  let quoteId: string;

  it('criar grava sales_documents orcamento/pdv enviado com linhas, número e dono; nada em pos-quotes; idempotente', async () => {
    const key = `f2f2-orcamento-${randomUUID()}`;
    const first = await facade.create(context(), input(key, { clientId: CLIENTE, vendor: 'lucas' }));
    const again = await facade.create(context(), input(key, { clientId: CLIENTE, vendor: 'lucas' }));
    quoteId = first.quote.id;
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.quote.id).toBe(quoteId);
    expect(first.quote).toMatchObject({ number: '0001', status: 'aberto', clientId: CLIENTE, clientName: 'Maria Cliente F2', vendor: 'lucas', total: 100, discount: 5 });

    const { rows } = await admin.query<{ kind: string; origin: string; status: string; owner_id: string; salesperson_id: string; total: string; party_id: string }>(
      'SELECT kind, origin, status, owner_id, salesperson_id, total::text AS total, party_id::text AS party_id FROM public.sales_documents WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA],
    );
    expect(rows).toEqual([{ kind: 'orcamento', origin: 'pdv', status: 'enviado', owner_id: 'user-lucas', salesperson_id: LUCAS, total: '100.00', party_id: CLIENTE }]);
    expect(await count('SELECT count(*) AS n FROM public.sales_document_items WHERE tenant_id = $1 AND document_id = $2', [tenantId, quoteId])).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'pos-quotes'`, [tenantId])).toBe(0);
    expect(events.filter((event) => event.recordId === quoteId).map((event) => event.action)).toEqual(['sales.quote.create', 'sales.quote.status']);
  });

  it('sem cliente: "Consumidor final" da empresa, com o nome digitado na marca', async () => {
    const { quote } = await facade.create(context(), input(`f2f2-balcao-${randomUUID()}`, { clientName: 'João do balcão' }));
    const { rows } = await admin.query<{ party_id: string; internal_notes: string }>('SELECT party_id::text AS party_id, internal_notes FROM public.sales_documents WHERE id = $1', [quote.id]);
    expect(rows[0]!.party_id).toBe(posConsumerPartyId(scopeA));
    expect(readPosQuoteMarker(rows[0]!.internal_notes)).toEqual({ clientName: 'João do balcão' });
    expect(quote.clientName).toBe('João do balcão');
  });

  it('a lista do PDV traz os orçamentos do domínio; empresa B não vê nem mexe', async () => {
    expect((await facade.list(scopeA, {})).map((quote) => quote.id)).toContain(quoteId);
    expect(await facade.list(scopeB, {})).toEqual([]);
    await expect(facade.setStatus(context(scopeB), quoteId, { status: 'cancelado' })).rejects.toMatchObject({ code: 'POS_ADVANCED_RECORD_NOT_FOUND', statusCode: 404 });
  });

  it('converter no caixa: convertido com o vínculo, sem venda nem título; cancelar outro = recusado', async () => {
    const posSaleId = randomUUID();
    const converted = await facade.setStatus(context(), quoteId, { status: 'convertido', convertedSaleId: posSaleId });
    expect(converted).toMatchObject({ changed: true, quote: { status: 'convertido', convertedSaleId: posSaleId } });
    const { rows } = await admin.query<{ status: string; internal_notes: string }>('SELECT status, internal_notes FROM public.sales_documents WHERE id = $1', [quoteId]);
    expect(rows[0]!.status).toBe('convertido');
    expect(readPosQuoteMarker(rows[0]!.internal_notes)).toMatchObject({ vendor: 'lucas', convertedSaleId: posSaleId });
    expect(await count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND kind = 'venda'`, [tenantId])).toBe(0);
    expect(await count('SELECT count(*) AS n FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId])).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance'`, [tenantId])).toBe(0);
    const statuses = await admin.query<{ to_status: string }>('SELECT to_status FROM public.sales_document_events WHERE document_id = $1 ORDER BY created_at, id', [quoteId]);
    expect(statuses.rows.map((row) => row.to_status)).toEqual(expect.arrayContaining(['enviado', 'aprovado', 'convertido']));

    const other = await facade.create(context(), input(`f2f2-cancelar-${randomUUID()}`));
    const cancelled = await facade.cancel(context(), other.quote.id);
    expect(cancelled.quote.status).toBe('cancelado');
    const after = await admin.query<{ status: string }>('SELECT status FROM public.sales_documents WHERE id = $1', [other.quote.id]);
    expect(after.rows[0]!.status).toBe('recusado');
  });
});
