import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleSalesReceivablesStore, SalesReceivablesAdapter } from '../api/src/finance/index.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesApiError, SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';

/*
 * F2-FIX6 item 2 (ALTO, auditoria DeepSeek da onda 3): o limite de crédito é conferido DENTRO da
 * transação da venda, com a linha da pessoa travada (SELECT ... FOR UPDATE) e o valor em aberto lido
 * pela própria transação. No Postgres real, como dz23_app, com o adaptador de recebíveis REAL (títulos
 * em workspace_records): duas vendas simultâneas do mesmo cliente que, juntas, passam do limite →
 * só uma é confirmada; a outra recebe 409 CREDIT_LIMIT_EXCEEDED e nada dela fica gravado.
 * Antes da correção as duas liam "R$ 0 em aberto" fora da transação e as duas passavam.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-fix6-${randomUUID()}`;
const companyA = `empresa-fix6-${randomUUID()}`;
const scope = { tenantId, companyId: companyA };
const PARTY_LIMIT = randomUUID();
const PARTY_FREE = randomUUID();
const ITEM = randomUUID();

describeWithDatabase('F2-FIX6: limite de crédito sob concorrência (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;

  function context(actorId: string): SalesContext {
    return { scope, actorId, canApprove: false, audit: async () => undefined, authorize: () => undefined };
  }

  function service(): SalesService<DatabaseTransaction> {
    return new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database),
      lookups: postgresSalesLookups(database),
      receivables: new SalesReceivablesAdapter(new DrizzleSalesReceivablesStore(database)),
      commissions: new RecordingCommissionsPort<DatabaseTransaction>(),
      inventory: new NoopInventoryPort<DatabaseTransaction>(),
      today: () => '2026-12-02',
    });
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '6',
      DATABASE_CONNECTION_TIMEOUT: '15000',
      DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    await cleanup();
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, credit_limit, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente Limite FIX6', 150.00, 'dono', 'dono', 'dono')`, [PARTY_LIMIT, tenantId, companyA],
    );
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente Sem Limite FIX6', 'dono', 'dono', 'dono')`, [PARTY_FREE, tenantId, companyA],
    );
    await admin.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Consultoria', $4, 100.00, 'dono')`,
      [ITEM, tenantId, companyA, `SKU-FIX6-${randomUUID()}`],
    );
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]);
    await admin.query("DELETE FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance'", [tenantId]);
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    await admin.query('DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
  }

  async function count(sql: string, params: unknown[]): Promise<number> {
    const { rows } = await admin.query<{ n: string }>(sql, params);
    return Number(rows[0]?.n ?? 0);
  }

  it('duas vendas simultâneas de R$ 100 com limite de R$ 150 → uma confirmada, outra 409; só os títulos da confirmada', async () => {
    const sales = service();
    const results = await Promise.allSettled(['vendedor-a', 'vendedor-b'].map((actor) => sales.create(context(actor), {
      kind: 'venda', idempotencyKey: `venda-${actor}-${randomUUID()}`, partyId: PARTY_LIMIT, items: [{ itemId: ITEM, quantity: '1' }],
    })));
    const ok = results.filter((result) => result.status === 'fulfilled');
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.reason).toBeInstanceOf(SalesApiError);
    expect(failed[0]!.reason).toMatchObject({ statusCode: 409, code: 'CREDIT_LIMIT_EXCEEDED', details: { openCents: 10000, limitCents: 15000 } });
    expect(await count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND party_id = $2`, [tenantId, PARTY_LIMIT])).toBe(1);
    const { rows } = await admin.query<{ total: string }>(
      `SELECT COALESCE(sum((data ->> 'amountCents')::bigint), 0)::text AS total FROM public.workspace_records
       WHERE tenant_id = $1 AND resource = 'finance' AND deleted_at IS NULL AND data ->> 'partyId' = $2`, [tenantId, PARTY_LIMIT],
    );
    expect(Number(rows[0]!.total)).toBe(10000);
  });

  it('cliente sem limite não entra em fila: 5 vendas simultâneas passam', async () => {
    const sales = service();
    const results = await Promise.allSettled(Array.from({ length: 5 }, (_, index) => sales.create(context(`vendedor-${index}`), {
      kind: 'venda', idempotencyKey: `venda-livre-${index}-${randomUUID()}`, partyId: PARTY_FREE, items: [{ itemId: ITEM, quantity: '1' }],
    })));
    expect(results.filter((result) => result.status === 'rejected').map((result) => String((result as PromiseRejectedResult).reason))).toEqual([]);
    expect(await count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND party_id = $2`, [tenantId, PARTY_FREE])).toBe(5);
  });
});
