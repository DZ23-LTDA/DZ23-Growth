import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { createLedgerTestCompanies, deleteLedgerDataOfTenant, deleteLedgerTestCompanies } from './helpers/ledger-test-company.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { CommissionWriteContext } from '../api/src/commissions/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SaleReceivableStatus, SalesDocumentDraft } from '../api/src/sales/index.js';

/*
 * F2-C6 no Postgres real (migração 20261202001200_f2_comissoes.sql), banco descartável dz23_f2_c6,
 * como dz23_app:
 *   - privilégio mínimo (lê e insere; UPDATE só de estado/pago; sem DELETE/TRUNCATE);
 *   - empresa B não lê nem grava comissão da A (RLS e FK composta com a venda da A);
 *   - a restrição única impede duas comissões (ou dois estornos) da mesma linha da venda;
 *   - CHECKs de sinal e de pago;
 *   - a porta de vendas na transação da venda (Drizzle): gera, repete sem duplicar, estorna;
 *   - pagamento: um título a pagar no razão (F3-C2; F3-C5: o título em workspace_records/finance saiu no corte),
 *     pagamentos simultâneos do mesmo vendedor pagam uma vez só; mesma chave simultânea devolve o mesmo pagamento.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

// F3-C5: o título a pagar da comissão vai para o razão, que exige inquilino e empresas uuid com os padrões do financeiro.
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const PARTY_A = randomUUID();
const PARTY_B = randomUUID();
const ITEM_A = randomUUID();
const CATEGORY_A = randomUUID();
const LUCAS = randomUUID();
const SELLER_B = randomUUID();
const actor = 'user-c6-dono';
const TABLES = ['commission_entries', 'commission_payouts', 'commission_payout_lines'] as const;

type PgError = { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };

let saleNumber = 0;
function draft(overrides: Partial<SalesDocumentDraft> = {}): SalesDocumentDraft {
  saleNumber += 1;
  return {
    kind: 'venda',
    number: saleNumber,
    partyId: PARTY_A,
    salespersonId: LUCAS,
    issueDate: '2026-12-02',
    ownerId: 'user-dono',
    items: [
      { itemId: ITEM_A, description: 'Corte', quantity: '1', unitPriceCents: 60000 },
      { itemId: ITEM_A, description: 'Pomada', quantity: '1', unitPriceCents: 40000 },
    ],
    discount: { type: 'percentual', value: 1000 },
    freightCents: 5000,
    installments: [{ number: 1, dueDate: '2026-12-02', amountCents: 95000, method: 'pix' }],
    ...overrides,
  };
}

describeWithDatabase('F2-C6: comissões no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let sales: DrizzleSalesRepository;
  let service: CommissionsService<DatabaseTransaction>;
  const receivables = new Map<string, SaleReceivableStatus[]>();
  const audited: string[] = [];

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '12',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    sales = new DrizzleSalesRepository(database);
    service = new CommissionsService(drizzleCommissionStore(database), { receivables: { statusForSale: async (_scope, saleId) => receivables.get(saleId) ?? [] } });
    await cleanup();
    await createLedgerTestCompanies(admin, tenantId, [companyA, companyB], 'c6');
    for (const [company, party] of [[companyA, PARTY_A], [companyB, PARTY_B]] as const) {
      await admin.query(
        `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente', 'dono', 'dono', 'dono')`, [party, tenantId, company],
      );
    }
    await admin.query('INSERT INTO public.catalog_categories (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', [CATEGORY_A, tenantId, companyA, 'Cabelo']);
    await admin.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, category_id, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço', $4, $5, 'dono')`,
      [ITEM_A, tenantId, companyA, `SKU-C6-${randomUUID()}`, CATEGORY_A],
    );
    await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by) VALUES ($1, $2, $3, 'Lucas', 'user-lucas', 'teste:fixture')`, [LUCAS, tenantId, companyA]);
    await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, created_by) VALUES ($1, $2, $3, 'Bia', 'teste:fixture')`, [SELLER_B, tenantId, companyB]);
    await admin.query(`INSERT INTO public.commission_rules (tenant_id, company_id, salesperson_id, scope, percent_bp, base, created_by) VALUES ($1, $2, NULL, 'geral', 500, 'faturamento', 'teste:fixture')`, [tenantId, companyA]);
    await admin.query(`INSERT INTO public.commission_rules (tenant_id, company_id, salesperson_id, scope, category_id, percent_bp, base, created_by) VALUES ($1, $2, $3, 'categoria', $4, 1000, 'faturamento', 'teste:fixture')`, [tenantId, companyA, LUCAS, CATEGORY_A]);
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    for (const nameOf of ['commission_payout_lines', 'commission_payouts']) {
      await admin.query(`DELETE FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]);
    }
    await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1 AND reversed_entry_id IS NOT NULL', [tenantId]);
    await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1', [tenantId]);
    await deleteLedgerDataOfTenant(admin, tenantId);
    // F2-FIX3 (item 7): trava as tabelas de venda SEM ESPERAR e tenta de novo (padrão da C8), para não
    // entrar em impasse com as outras suítes de integração que rodam ao mesmo tempo no mesmo banco.
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    for (const nameOf of ['commission_rules', 'salespeople', 'catalog_items', 'catalog_categories', 'parties']) {
      await admin.query(`DELETE FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]);
    }
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await deleteLedgerTestCompanies(admin, tenantId);
  }

  /** F3-C5: os títulos a pagar de comissão da empresa no razão (parcela + documento). */
  async function commissionTitles(companyId: string, payoutId?: string) {
    const { rows } = await admin.query(
      `SELECT i.id::text AS id, d.direction, d.origin, d.origin_ref, d.description, i.amount_cents::int AS amount, i.status
         FROM public.fin_installments AS i
         JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
        WHERE i.tenant_id = $1 AND i.company_id = $2 AND d.origin = 'comissao' AND ($3::text IS NULL OR d.origin_ref = $3)`,
      [tenantId, companyId, payoutId ?? null],
    );
    return rows as Array<{ id: string; direction: string; origin: string; origin_ref: string; description: string; amount: number; status: string }>;
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }
  const pgCode = (error: PgError) => error.code ?? error.cause?.code;

  async function asApp<T>(companyId: string | null, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      if (companyId) {
        await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      }
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  const inA = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeA, work);
  const context = (): CommissionWriteContext => ({
    scope: scopeA,
    actorId: actor,
    audit: async (event) => { audited.push(event.action); },
    authorize: () => undefined,
  });

  /** Tira do caminho as entradas pendentes dos testes anteriores (cada teste paga só as suas). */
  async function isolate(): Promise<void> {
    await admin.query("UPDATE public.commission_entries SET status = 'paga', paid = amount WHERE tenant_id = $1 AND kind = 'estorno' AND status = 'prevista'", [tenantId]);
    await admin.query("UPDATE public.commission_entries SET status = 'estornada' WHERE tenant_id = $1 AND kind = 'comissao' AND status = 'prevista'", [tenantId]);
  }

  /** Venda confirmada + porta de comissões na MESMA transação (como a C4 fará). */
  async function confirmSale(overrides: Partial<SalesDocumentDraft> = {}) {
    return inA(async (tx) => {
      const created = await sales.create(tx, scopeA, draft(overrides), actor);
      await service.onSaleConfirmed(tx, created);
      return created;
    });
  }

  async function entriesOf(saleId: string) {
    const { rows } = await admin.query(
      `SELECT kind, status, amount::text, paid::text, base::text, percent_bp, owner_id, rule_id IS NOT NULL AS has_rule
       FROM public.commission_entries WHERE tenant_id = $1 AND sale_id = $2 ORDER BY kind, commission_entries.amount DESC`, [tenantId, saleId],
    );
    return rows;
  }

  it('o app roda como dz23_app: lê e insere, UPDATE só de estado/pago, sem DELETE nem TRUNCATE; RLS forçado', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    for (const nameOf of TABLES) {
      const { rows } = await admin.query(`
        SELECT has_table_privilege('dz23_app', $1, 'SELECT') AS can_select,
               has_table_privilege('dz23_app', $1, 'INSERT') AS can_insert,
               has_table_privilege('dz23_app', $1, 'DELETE') AS can_delete,
               has_table_privilege('dz23_app', $1, 'TRUNCATE,REFERENCES,TRIGGER') AS can_destroy,
               has_column_privilege('dz23_app', $1, 'company_id', 'UPDATE') AS can_move_company,
               has_column_privilege('dz23_app', $1, 'created_at', 'UPDATE') AS can_change_created,
               has_table_privilege('dz23_scheduler', $1, 'SELECT,INSERT,UPDATE,DELETE') AS scheduler_any,
               (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = $1::regclass) AS forced
      `, [`public.${nameOf}`]);
      expect(rows[0], nameOf).toEqual({ can_select: true, can_insert: true, can_delete: false, can_destroy: false, can_move_company: false, can_change_created: false, scheduler_any: false, forced: true });
    }
    const columns = await admin.query(`
      SELECT has_column_privilege('dz23_app', 'public.commission_entries', 'paid', 'UPDATE') AS entry_paid,
             has_column_privilege('dz23_app', 'public.commission_entries', 'amount', 'UPDATE') AS entry_amount,
             has_column_privilege('dz23_app', 'public.commission_payouts', 'status', 'UPDATE') AS payout_status,
             has_column_privilege('dz23_app', 'public.commission_payouts', 'total', 'UPDATE') AS payout_total,
             has_any_column_privilege('dz23_app', 'public.commission_payout_lines', 'UPDATE') AS line_update
    `);
    expect(columns.rows[0]).toEqual({ entry_paid: true, entry_amount: false, payout_status: true, payout_total: false, line_update: false });
  });

  it('a venda confirmada gera a comissão na transação dela (regra de categoria vence a geral); repetir não duplica', async () => {
    const sale = await confirmSale();
    await inA((tx) => service.onSaleConfirmed(tx, sale));
    expect(await entriesOf(sale.id)).toEqual([
      { kind: 'comissao', status: 'prevista', amount: '54.00', paid: '0.00', base: '540.00', percent_bp: 1000, owner_id: 'user-lucas', has_rule: true },
      { kind: 'comissao', status: 'prevista', amount: '36.00', paid: '0.00', base: '360.00', percent_bp: 1000, owner_id: 'user-lucas', has_rule: true },
    ]);
  });

  it('falha depois da porta desfaz venda e comissão juntas', async () => {
    let saleId = '';
    await expect(inA(async (tx) => {
      const created = await sales.create(tx, scopeA, draft(), actor);
      saleId = created.id;
      await service.onSaleConfirmed(tx, created);
      throw new Error('recebíveis falharam');
    })).rejects.toThrow('recebíveis falharam');
    expect(await entriesOf(saleId)).toEqual([]);
  });

  it('restrição única: a mesma linha da venda não recebe duas comissões (nem dois estornos)', async () => {
    const sale = await confirmSale();
    const line = sale.items[0]!.id;
    const insert = (kind: string, amount: string, reversed: string | null) => app.query(
      `INSERT INTO public.commission_entries (tenant_id, company_id, sale_id, sale_number, sale_issue_date, sale_item_id, item_id, salesperson_id, kind, base_mode, base, percent_bp, amount, status, owner_id, reversed_entry_id)
       VALUES ($1, $2, $3, 1, '2026-12-02', $4, $5, $6, $7, 'faturamento', 0, 0, $8, 'prevista', 'x', $9)`,
      [tenantId, companyA, sale.id, line, ITEM_A, LUCAS, kind, amount, reversed],
    );
    const duplicate = await errorOf(asApp(companyA, () => insert('comissao', '1.00', null)));
    expect(pgCode(duplicate)).toBe('23505');
    expect(duplicate.constraint).toBe('commission_entries_sale_item_kind_key');
    const negative = await errorOf(asApp(companyA, () => insert('comissao', '-1.00', null)));
    expect(pgCode(negative)).toBe('23514');
    const positiveReversal = await errorOf(asApp(companyA, () => insert('estorno', '1.00', randomUUID())));
    expect(pgCode(positiveReversal)).toBe('23514');
  });

  it('empresa B não lê nem grava comissão da A (RLS e FK composta com a venda da A)', async () => {
    const sale = await confirmSale();
    const seen = await asApp(companyB, () => app.query('SELECT count(*)::int AS n FROM public.commission_entries WHERE tenant_id = $1', [tenantId]));
    expect(seen.rows[0]).toEqual({ n: 0 });
    const noScope = await asApp(null, () => app.query('SELECT count(*)::int AS n FROM public.commission_entries'));
    expect(noScope.rows[0]).toEqual({ n: 0 });
    const crossSale = await errorOf(asApp(companyB, () => app.query(
      `INSERT INTO public.commission_entries (tenant_id, company_id, sale_id, sale_number, sale_issue_date, sale_item_id, item_id, salesperson_id, kind, base_mode, base, percent_bp, amount, status, owner_id)
       VALUES ($1, $2, $3, 1, '2026-12-02', $4, $5, $6, 'comissao', 'faturamento', 0, 0, 0, 'prevista', 'x')`,
      [tenantId, companyB, sale.id, randomUUID(), ITEM_A, SELLER_B],
    )));
    expect(pgCode(crossSale)).toBe('23503');
    const intoA = await errorOf(asApp(companyB, () => app.query(
      `INSERT INTO public.commission_entries (tenant_id, company_id, sale_id, sale_number, sale_issue_date, sale_item_id, item_id, salesperson_id, kind, base_mode, base, percent_bp, amount, status, owner_id)
       VALUES ($1, $2, $3, 1, '2026-12-02', $4, $5, $6, 'comissao', 'faturamento', 0, 0, 0, 'prevista', 'x')`,
      [tenantId, companyA, sale.id, randomUUID(), ITEM_A, LUCAS],
    )));
    expect(pgCode(intoA)).toBe('42501');
    const deleted = await errorOf(asApp(companyA, () => app.query('DELETE FROM public.commission_entries WHERE sale_id = $1', [sale.id])));
    expect(pgCode(deleted)).toBe('42501');
  });

  it('pagamento: um título a pagar no financeiro; mesma chave devolve o mesmo; nada liberado 422', async () => {
    await isolate();
    const sale = await confirmSale({ issueDate: '2026-11-10' });
    const input = { salespersonId: LUCAS, from: '2026-11-01', to: '2026-11-30', dueDate: '2026-12-10', idempotencyKey: `c6-pay-${randomUUID()}` };
    const first = await service.createPayout(context(), input);
    const again = await service.createPayout(context(), input);
    expect(again.payout.id).toBe(first.payout.id);
    expect(again.replayed).toBe(true);
    expect(first.payout).toMatchObject({ totalCents: 9000, status: 'aberto', entryCount: 2 });
    const records = await commissionTitles(companyA);
    expect(records).toHaveLength(1);
    expect(records[0]!.id).toBe(first.payout.payableRecordId);
    expect(records[0]).toMatchObject({ direction: 'pagar', origin: 'comissao', amount: 9000, status: 'aberta', origin_ref: first.payout.id });
    expect(records[0]!.description).toContain('Lucas');
    expect((await entriesOf(sale.id)).map((row) => [row.status, row.paid])).toEqual([['paga', '54.00'], ['paga', '36.00']]);
    await expect(service.createPayout(context(), { ...input, idempotencyKey: `c6-pay-${randomUUID()}` })).rejects.toMatchObject({ code: 'COMMISSION_NOTHING_TO_PAY' });
    expect(audited).toContain('commission.payout.create');
  });

  it('pagamentos simultâneos do mesmo vendedor: um paga, os outros não pagam de novo; mesma chave simultânea → o mesmo', async () => {
    await isolate();
    await confirmSale({ issueDate: '2026-10-10' });
    const base = { salespersonId: LUCAS, from: '2026-10-01', to: '2026-10-31', dueDate: '2026-11-10' };
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => service.createPayout(context(), { ...base, idempotencyKey: `c6-race-${randomUUID()}` })));
    const paid = results.filter((result) => result.status === 'fulfilled');
    expect(paid).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected').every((result) => (result as PromiseRejectedResult).reason?.code === 'COMMISSION_NOTHING_TO_PAY')).toBe(true);

    await confirmSale({ issueDate: '2026-09-10' });
    const sameKey = { salespersonId: LUCAS, from: '2026-09-01', to: '2026-09-30', dueDate: '2026-10-10', idempotencyKey: `c6-same-${randomUUID()}` };
    const same = await Promise.all(Array.from({ length: 5 }, () => service.createPayout(context(), sameKey)));
    expect(new Set(same.map((result) => result.payout.id)).size).toBe(1);
    expect(await commissionTitles(companyA, same[0]!.payout.id)).toHaveLength(1);
  });

  it('venda cancelada depois de paga: estorno negativo; cancelar de novo não duplica; cancelar o pagamento do estorno é recusado', async () => {
    await isolate();
    const sale = await confirmSale({ issueDate: '2026-08-10' });
    const payout = await service.createPayout(context(), { salespersonId: LUCAS, from: '2026-08-01', to: '2026-08-31', dueDate: '2026-09-10', idempotencyKey: `c6-cancel-${randomUUID()}` });
    await inA((tx) => service.onSaleCancelled(tx, sale.id));
    await inA((tx) => service.onSaleCancelled(tx, sale.id));
    expect((await entriesOf(sale.id)).map((row) => [row.kind, row.status, row.amount, row.paid])).toEqual([
      ['comissao', 'estornada', '54.00', '54.00'],
      ['comissao', 'estornada', '36.00', '36.00'],
      ['estorno', 'prevista', '-36.00', '0.00'],
      ['estorno', 'prevista', '-54.00', '0.00'],
    ]);
    await expect(service.cancelPayout(context(), payout.payout.id, {})).rejects.toMatchObject({ code: 'COMMISSION_PAYOUT_HAS_REVERSED_SALE' });
  });

  it('cancelar pagamento com título aberto: título cancelado, entradas voltam a prevista', async () => {
    await isolate();
    const sale = await confirmSale({ issueDate: '2026-07-10' });
    const payout = await service.createPayout(context(), { salespersonId: LUCAS, from: '2026-07-01', to: '2026-07-31', dueDate: '2026-08-10', idempotencyKey: `c6-undo-${randomUUID()}` });
    const cancelled = await service.cancelPayout(context(), payout.payout.id, { reason: 'valor errado' });
    expect(cancelled.status).toBe('cancelado');
    expect((await entriesOf(sale.id)).map((row) => [row.status, row.paid])).toEqual([['prevista', '0.00'], ['prevista', '0.00']]);
    const title = await admin.query('SELECT status FROM public.fin_installments WHERE id = $1', [payout.payout.payableRecordId]);
    expect(title.rows[0]).toEqual({ status: 'cancelada' });
  });
});
