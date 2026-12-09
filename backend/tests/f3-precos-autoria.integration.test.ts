import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerFinanceRefs } from '../api/src/finance/ledger-finance-refs.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId } from '../api/src/finance/setup/default-chart.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesApiError, SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { createLedgerTestCompanies, deleteLedgerDataOfTenant, deleteLedgerTestCompanies } from './helpers/ledger-test-company.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';

/*
 * F3-H3 no Postgres real (banco descartável dz23_f3_h3; migração 20261203000150), como dz23_app com RLS:
 *   item 34 da F2  inserir tabela de preço, item de preço, vendedor ou regra de comissão SEM created_by
 *                  falha (23502); autor só com espaços falha (23514 <tabela>_created_by_check); com autor
 *                  passa. UPDATE muda updated_at para now() mesmo quando quem grava manda o valor antigo.
 *                  Nenhuma linha sem autor sobrou no banco.
 *   lockedPatch    venda confirmada: o guarda do banco deixa o dono (owner_id) mudar; venda cancelada e
 *                  troca de dono junto com mudança de situação continuam SALE_LOCKED. Pelo serviço real
 *                  (repositório e adaptador de recebíveis do Postgres): sem sales.approve → 403 e nada
 *                  muda; com sales.approve → dono novo, título em aberto com o dono novo (gravado por quem
 *                  aprovou), título pago com o dono antigo, trilha sales.owner_transfer na transação.
 * F3-C5: o adaptador de recebíveis real é o do razão (o de títulos em JSON saiu no corte); o "título" é a
 * parcela do razão e a 1ª é recebida por uma baixa de verdade. O razão exige inquilino e empresa uuid.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const scope = { tenantId, companyId: companyA };
const PARTY = randomUUID();
const ITEM = randomUUID();
const LIST = randomUUID();
const SELLER_NEW = randomUUID();

type PgError = { code?: string; constraint?: string; message?: string; cause?: PgError };

describeWithDatabase('F3-H3: autoria nos preços e dono da venda confirmada (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '6',
      DATABASE_CONNECTION_TIMEOUT: '15000',
      DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    await cleanup();
    await createLedgerTestCompanies(admin, tenantId, [companyA], 'h3');
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente H3', 'dono', 'dono', 'dono')`, [PARTY, tenantId, companyA],
    );
    await admin.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Consultoria', $4, 100.00, 'dono')`,
      [ITEM, tenantId, companyA, `SKU-H3-${randomUUID()}`],
    );
    await admin.query(
      `INSERT INTO public.price_lists (id, tenant_id, company_id, name, kind, created_by, updated_by, created_at, updated_at)
       VALUES ($1, $2, $3, 'Lista H3', 'fixa', 'dono', 'dono', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')`, [LIST, tenantId, companyA],
    );
    await admin.query(
      `INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, active, created_by, updated_by)
       VALUES ($1, $2, $3, 'Caio', 'user-h3-caio', true, 'dono', 'dono')`, [SELLER_NEW, tenantId, companyA],
    );
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await deleteLedgerDataOfTenant(admin, tenantId);
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    await admin.query('DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.commission_rules WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.price_list_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.price_lists WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.salespeople WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await deleteLedgerTestCompanies(admin, tenantId);
  }

  /** Transação como dz23_app na empresa A; desfeita no fim (nada fica gravado). */
  async function asApp<T>(work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyA]);
      return await work();
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
    }
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      let current = error as PgError | undefined;
      for (let depth = 0; current && depth < 5; depth += 1) {
        if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
        current = current.cause;
      }
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  describe('item 34: autoria obrigatória e updated_at pelo gatilho', () => {
    const inserts = (author: string | null) => [
      ['price_lists', `INSERT INTO public.price_lists (tenant_id, company_id, name, kind${author === null ? '' : ', created_by'}) VALUES ($1, $2, 'Nova', 'fixa'${author === null ? '' : ', $3'})`, [tenantId, companyA]],
      ['price_list_items', `INSERT INTO public.price_list_items (tenant_id, company_id, price_list_id, item_id, price${author === null ? '' : ', created_by'}) VALUES ($1, $2, '${LIST}', '${ITEM}', 9.90${author === null ? '' : ', $3'})`, [tenantId, companyA]],
      ['salespeople', `INSERT INTO public.salespeople (tenant_id, company_id, name${author === null ? '' : ', created_by'}) VALUES ($1, $2, 'Nova'${author === null ? '' : ', $3'})`, [tenantId, companyA]],
      ['commission_rules', `INSERT INTO public.commission_rules (tenant_id, company_id, scope, percent_bp${author === null ? '' : ', created_by'}) VALUES ($1, $2, 'geral', 100${author === null ? '' : ', $3'})`, [tenantId, companyA]],
    ] as const;

    it('sem created_by como dz23_app: 23502 nas 4 tabelas (nada gravado)', async () => {
      for (const [table, statement, params] of inserts(null)) {
        const failure = await asApp(() => errorOf(app.query(statement, [...params])));
        expect(failure.code, table).toBe('23502');
        expect(failure.message, table).toContain('created_by');
      }
    });

    it('autor só com espaços: 23514 <tabela>_created_by_check; com autor: grava', async () => {
      for (const [table, statement, params] of inserts('   ')) {
        const failure = await asApp(() => errorOf(app.query(statement, [...params, '   '])));
        expect(failure.code, table).toBe('23514');
        expect(failure.constraint, table).toBe(`${table}_created_by_check`);
      }
      for (const [table, statement, params] of inserts('user-h3')) {
        const result = await asApp(() => app.query(`${statement} RETURNING created_by`, [...params, 'user-h3']));
        expect(result.rows[0]?.created_by, table).toBe('user-h3');
      }
    });

    it('UPDATE como dz23_app muda updated_at para now(), mesmo mandando o valor antigo; created_by não muda pelo app', async () => {
      const result = await asApp(async () => {
        await app.query("UPDATE public.price_lists SET name = 'Lista H3 nova', updated_at = '2020-01-01T00:00:00Z' WHERE id = $1", [LIST]);
        const { rows } = await app.query<{ updated_at: Date; now: Date }>('SELECT updated_at, pg_catalog.now() AS now FROM public.price_lists WHERE id = $1', [LIST]);
        const forbidden = await errorOf(app.query("UPDATE public.price_lists SET created_by = 'outro' WHERE id = $1", [LIST]));
        return { row: rows[0]!, forbidden };
      });
      expect(result.row.updated_at.toISOString()).toBe(result.row.now.toISOString());
      expect(result.row.updated_at.getUTCFullYear()).toBeGreaterThan(2020);
      expect(result.forbidden.code).toBe('42501');
    });

    it('as 4 tabelas têm o gatilho ligado e nenhuma linha sem autor sobrou no banco', async () => {
      for (const table of ['price_lists', 'price_list_items', 'salespeople', 'commission_rules']) {
        const { rows: [trigger] } = await admin.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_catalog.pg_trigger WHERE tgrelid = $1::regclass AND tgname = $2 AND tgenabled = 'O'`,
          [`public.${table}`, `trg_${table}_touch_updated_at`],
        );
        expect(Number(trigger!.n), table).toBe(1);
        const { rows: [missing] } = await admin.query<{ n: string }>(
          `SELECT count(*) AS n FROM public.${table} WHERE created_by IS NULL OR pg_catalog.btrim(created_by) = ''`,
        );
        expect(Number(missing!.n), table).toBe(0);
      }
    });
  });

  describe('dono da venda confirmada', () => {
    const events: AuditEvent[] = [];
    function context(actorId: string, canApprove: boolean): SalesContext {
      return { scope, actorId, canApprove, audit: async (event) => { events.push(event); }, authorize: () => undefined };
    }
    function service(): SalesService<DatabaseTransaction> {
      return new SalesService<DatabaseTransaction>({
        store: postgresSalesStore(database),
        lookups: { ...postgresSalesLookups(database), finance: createLedgerFinanceRefs(database) },
        receivables: createLedgerReceivablesAdapter(database, { now: () => new Date('2026-12-02T15:00:00.000Z') }),
        commissions: new RecordingCommissionsPort<DatabaseTransaction>(),
        inventory: new NoopInventoryPort<DatabaseTransaction>(),
        today: () => '2026-12-02',
      });
    }
    async function confirmedSale(sales: SalesService<DatabaseTransaction>) {
      return sales.create(context('user-h3-vera', false), {
        kind: 'venda', idempotencyKey: `venda-h3-${randomUUID()}`, partyId: PARTY, items: [{ itemId: ITEM, quantity: '2' }],
        installments: [
          { number: 1, dueDate: '2026-12-10', amountCents: 10000, method: 'pix' },
          { number: 2, dueDate: '2027-01-10', amountCents: 10000, method: 'pix' },
        ],
      });
    }
    async function titles(saleId: string) {
      const { rows } = await admin.query<{ id: string; installment: number; owner: string; updated_by: string }>(
        `SELECT i.id::text AS id, l.installment, i.owner_id AS owner, i.updated_by
           FROM public.sales_receivable_links l JOIN public.fin_installments i ON i.tenant_id = l.tenant_id AND i.company_id = l.company_id AND i.id = l.fin_installment_id
          WHERE l.tenant_id = $1 AND l.sale_id = $2::uuid ORDER BY l.installment`, [tenantId, saleId],
      );
      return rows;
    }

    /** A 1ª parcela recebida no Financeiro: baixa no razão. */
    async function receive(installmentId: string): Promise<void> {
      const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
      await database.withTenantScope(scope, (tx) => ledger.settle(tx, { actorId: 'user-h3-financeiro', access: 'system', via: 'api' }, scope, {
        // A conta padrão abre no dia em que os padrões foram criados (hoje): a baixa é de hoje.
        installmentId, paidOn: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date()), bankAccountId: defaultBankAccountId(scope), method: 'pix', source: 'manual',
        fineCents: 0, interestCents: 0, idempotencyKey: `baixa-h3-${installmentId}`,
      }));
    }

    it('o guarda do banco: dono muda em venda confirmada; com mudança de situação ou em venda cancelada, SALE_LOCKED', async () => {
      const sales = service();
      const sale = await confirmedSale(sales);
      const moved = await asApp(() => app.query("UPDATE public.sales_documents SET owner_id = 'user-h3-caio' WHERE id = $1 RETURNING owner_id", [sale.id]));
      expect(moved.rows[0]?.owner_id).toBe('user-h3-caio');
      const together = await asApp(() => errorOf(app.query(
        "UPDATE public.sales_documents SET owner_id = 'user-h3-caio', status = 'cancelada' WHERE id = $1", [sale.id],
      )));
      expect(together.code).toBe('42501');
      expect(together.message).toBe('SALE_LOCKED');
      // Outro campo travado junto com o dono: continua recusado.
      const other = await asApp(() => errorOf(app.query(
        "UPDATE public.sales_documents SET owner_id = 'user-h3-caio', delivery_date = '2027-01-01' WHERE id = $1", [sale.id],
      )));
      expect(other.code).toBe('42501');
      await sales.cancel(context('user-h3-gerente', true), sale.id, { reason: 'teste H3' });
      const cancelled = await asApp(() => errorOf(app.query("UPDATE public.sales_documents SET owner_id = 'user-h3-caio' WHERE id = $1", [sale.id])));
      expect(cancelled.code).toBe('42501');
      expect(cancelled.message).toBe('SALE_LOCKED');
    });

    it('pelo serviço: sem sales.approve → 403 e nada muda; com sales.approve → dono novo, só o título em aberto vai junto', async () => {
      const sales = service();
      const sale = await confirmedSale(sales);
      const [first] = await titles(sale.id);
      await receive(first!.id);

      const denied = await sales.update(context('user-h3-vera', false), sale.id, { ownerId: 'user-h3-caio' }).catch((error: unknown) => error);
      expect(denied).toBeInstanceOf(SalesApiError);
      expect(denied).toMatchObject({ statusCode: 403, code: 'SALE_OWNER_CHANGE_FORBIDDEN' });
      expect((await sales.get(scope, sale.id))?.ownerId).toBe('user-h3-vera');

      events.length = 0;
      const updated = await sales.update(context('user-h3-gerente', true), sale.id, { ownerId: 'user-h3-caio' });
      expect(updated).toMatchObject({ ownerId: 'user-h3-caio', status: 'confirmada' });
      const after = await titles(sale.id);
      expect(after.map((row) => [row.installment, row.owner])).toEqual([[1, 'user-h3-vera'], [2, 'user-h3-caio']]);
      expect(after[1]!.updated_by).toBe('user-h3-gerente');
      expect(events.map((event) => event.action)).toEqual(['sales.document.update', 'sales.owner_transfer']);
      expect(events[1]).toMatchObject({ before: { ownerId: 'user-h3-vera' }, after: { ownerId: 'user-h3-caio', receivablesMoved: 1 } });

      const notSeller = await sales.update(context('user-h3-gerente', true), sale.id, { ownerId: 'user-h3-ninguem' }).catch((error: unknown) => error);
      expect(notSeller).toMatchObject({ statusCode: 422, code: 'SALES_SALESPERSON_NOT_FOUND' });
    });
  });
});
