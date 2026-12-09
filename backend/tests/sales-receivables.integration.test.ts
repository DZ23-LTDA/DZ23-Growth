import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId } from '../api/src/finance/setup/default-chart.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { createLedgerTestCompanies, deleteLedgerDataOfTenant, deleteLedgerTestCompanies } from './helpers/ledger-test-company.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * F2-C5 no Postgres real (migração 20261202001100_f2_vinculos_venda_receber.sql), banco descartável
 * dz23_f2_c5, como dz23_app. F3-C5: o adaptador da F2 (títulos `finance` em JSON) saiu no corte; as mesmas
 * provas rodam contra o adaptador do razão (F3-C1) — o "título" é a parcela do razão:
 *   - venda de R$ 100,00 em 3 parcelas → 3 parcelas que somam 10000 centavos + 3 vínculos;
 *   - efeito repetido (inclusive 5 transações ao mesmo tempo) não cria segunda parcela;
 *   - empresa B não lê nem grava vínculo da A; a restrição única recusa a mesma parcela duas vezes
 *     (F3-FIX13: com o NOME de cada restrição — (venda, parcela) e a parcela do razão);
 *   - F3-FIX13 (reposto da F2): o gatilho só liga parcela a receber do razão de origem venda/contrato da
 *     mesma venda e empresa, e só documento venda — outra venda, outra empresa, outra origem, a pagar,
 *     parcela inexistente e orçamento → 23514 SALES_RECEIVABLE_LINK_INVALID;
 *   - vínculo novo sem parcela do razão é recusado (F3-C5) e o app não altera nem apaga vínculo;
 *   - cancelar com 1 paga → { cancelled: 2, paid: 1 }; o valor em aberto ignora pagas e canceladas;
 *   - o app só lê e insere vínculo (sem UPDATE, DELETE nem TRUNCATE).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

// F3-C5: o razão exige inquilino e empresas de verdade (uuid), com os padrões do financeiro.
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const PARTY_A = randomUUID();
const PARTY_B = randomUUID();
const ITEM_A = randomUUID();
const ITEM_B = randomUUID();
const actor = 'user-c5-gerente';

type PgError = { code?: string; message?: string; detail?: string; constraint?: string; cause?: { code?: string; message?: string; detail?: string; constraint?: string } };

let nextNumber = 1000;
function saleDraft(overrides: Partial<SalesDocumentDraft> = {}): SalesDocumentDraft {
  nextNumber += 1;
  return {
    kind: 'venda',
    number: nextNumber,
    partyId: PARTY_A,
    issueDate: '2026-11-01',
    ownerId: 'user-vendedor',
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
  let receivables: LedgerReceivablesAdapter<DatabaseTransaction>;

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
    receivables = createLedgerReceivablesAdapter(database, { now: () => new Date('2026-12-10T15:00:00.000Z') });
    await cleanup();
    await createLedgerTestCompanies(admin, tenantId, [companyA, companyB], 'c5f2');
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
    await deleteLedgerDataOfTenant(admin, tenantId);
    await admin.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [tenantId]);
    // F2-FIX3 (item 7): trava as tabelas de venda SEM ESPERAR e tenta de novo (padrão da C8), para não
    // entrar em impasse com as outras suítes de integração que rodam ao mesmo tempo no mesmo banco.
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await deleteLedgerTestCompanies(admin, tenantId);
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
  const constraintOf = (error: PgError) => error.constraint ?? error.cause?.constraint;
  const detailOf = (error: PgError) => error.detail ?? error.cause?.detail ?? '';

  /**
   * F3-FIX13: título do razão gravado pelo migrador (documento, rateio e parcelas que somam o total), com a
   * origem, a referência e a direção escolhidas — para provar a guarda do vínculo com parcelas que o
   * adaptador nunca criaria (outra venda, outra empresa, outra origem, a pagar). Devolve os ids das parcelas.
   */
  async function ledgerTitle(companyId: string, partyId: string, options: { origin: string; originRef: string; direction?: 'receber' | 'pagar'; installments?: number }): Promise<string[]> {
    const direction = options.direction ?? 'receber';
    const count = options.installments ?? 1;
    const category = randomUUID();
    const document = randomUUID();
    const ids = Array.from({ length: count }, () => randomUUID());
    await admin.query('BEGIN');
    try {
      await admin.query('INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [category, tenantId, companyId, `Categoria FIX13 ${category.slice(0, 8)}`, direction === 'pagar' ? 'despesa' : 'receita',
          direction === 'pagar' ? 'despesas_operacionais' : 'receita_bruta', actor]);
      await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, origin_ref, total_cents, installments_count, owner_id, created_by)
        VALUES ($1, $2, $3, $4, $5, 'Título FIX13', '2026-11-01', $6, $7, $8, $9, $10, $10)`,
      [document, tenantId, companyId, direction, partyId, options.origin, options.originRef, count * 1000, count, actor]);
      await admin.query('INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, 1, $4, $5, $6)',
        [tenantId, companyId, document, category, count * 1000, actor]);
      for (const [index, id] of ids.entries()) {
        await admin.query(`INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by)
          VALUES ($1, $2, $3, $4, $5, '2027-03-10', 1000, $6, $6)`, [id, tenantId, companyId, document, index + 1, actor]);
      }
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    return ids;
  }

  /** Vínculo gravado como dz23_app na empresa A (transação desfeita no fim). */
  const linkAsApp = (saleId: string, installment: number, finInstallmentId: string) => errorOf(asApp(companyA, () => app.query(
    `INSERT INTO public.sales_receivable_links (tenant_id, company_id, sale_id, installment, fin_installment_id, effect_key, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, 'teste')`, [tenantId, companyA, saleId, installment, finInstallmentId, `efeito-${randomUUID()}`],
  )));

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

  /** F3-C5: as parcelas do razão da venda (pelo vínculo), na ordem da parcela. */
  async function financeRows(saleId: string) {
    const { rows } = await admin.query(
      `SELECT i.id::text, i.amount_cents::int AS amount_cents, i.status, i.owner_id, i.created_by, d.description, d.direction, d.origin, d.origin_ref, d.party_id::text AS party_id
         FROM public.sales_receivable_links AS l
         JOIN public.fin_installments AS i ON i.tenant_id = l.tenant_id AND i.company_id = l.company_id AND i.id = l.fin_installment_id
         JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
        WHERE l.tenant_id = $1 AND l.sale_id = $2 ORDER BY l.installment`, [tenantId, saleId],
    );
    return rows as Array<{ id: string; amount_cents: number; status: string; owner_id: string; created_by: string; description: string; direction: string; origin: string; origin_ref: string; party_id: string }>;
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

  it('venda de R$ 100,00 em 3 parcelas → 3 parcelas do razão somando 10000 centavos, com vínculo, gravadas por quem confirmou', async () => {
    const sale = await confirmedSale();
    const { receivableIds } = await inA((tx) => receivables.createForSale(tx, { sale, party: partyA, effectKey: effectOf(sale) }));
    expect(receivableIds).toHaveLength(3);

    const rows = await financeRows(sale.id);
    expect(rows.map((row) => row.id)).toEqual(receivableIds);
    expect(rows.reduce((sum, row) => sum + row.amount_cents, 0)).toBe(10000);
    expect(new Set(rows.map((row) => row.description))).toEqual(new Set([`Venda nº ${sale.number}`]));
    expect(rows[1]).toMatchObject({ direction: 'receber', origin: 'venda', status: 'aberta', party_id: PARTY_A, origin_ref: sale.id, amount_cents: 3333, owner_id: 'user-vendedor' });
    expect(rows.every((row) => row.created_by === actor)).toBe(true);

    const links = await admin.query('SELECT installment, fin_installment_id::text AS record, effect_key FROM public.sales_receivable_links WHERE tenant_id = $1 AND sale_id = $2 ORDER BY installment', [tenantId, sale.id]);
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
      `INSERT INTO public.sales_receivable_links (tenant_id, company_id, sale_id, installment, fin_installment_id, effect_key, created_by)
       VALUES ($1, $2, $3, 9, $4, 'efeito-invasor', 'invasor')`, [tenantId, companyA, sale.id, receivableIds[0]],
    )));
    expect(codeOf(crossInsert)).toBe('42501');

    // F3-FIX13: parcela 1 de novo com uma parcela do razão VÁLIDA e ainda sem vínculo (título de contrato da
    // mesma venda) e outro efeito: só o único (venda, parcela) pode recusar — a parcela do razão não repete e o
    // efeito é novo, então o nome da restrição prova qual delas barrou.
    const [spare] = await ledgerTitle(companyA, PARTY_A, { origin: 'contrato', originRef: sale.id });
    const duplicate = await linkAsApp(sale.id, 1, spare!);
    expect(codeOf(duplicate)).toBe('23505');
    expect(constraintOf(duplicate)).toBe('sales_receivable_links_sale_installment_key');
    // A mesma parcela do razão numa parcela de venda livre (9): o índice único parcial recusa.
    const reused = await linkAsApp(sale.id, 9, receivableIds[0]!);
    expect(codeOf(reused)).toBe('23505');
    expect(constraintOf(reused)).toBe('sales_receivable_links_fin_installment_key');
    // Controle: a parcela sobrando numa parcela livre passa (a recusa acima foi só da unicidade).
    expect((await linkAsApp(sale.id, 9, spare!)).code).toBe('NO_ERROR');
  });

  it('F3-FIX13: o gatilho só liga parcela a receber do razão, de origem venda/contrato, da mesma venda e empresa, e só documento do tipo venda', async () => {
    const sale = await confirmedSale();
    const otherSale = await confirmedSale();
    const quote = await inA((tx) => sales.create(tx, scopeA, { ...saleDraft({ kind: 'orcamento' }), installments: [] }, actor));
    const installmentRule = 'parcela a receber do razão (origem venda ou contrato) da mesma venda e empresa';
    const cases: Array<[string, string, string, string]> = [
      ['parcela de OUTRA venda', sale.id, (await ledgerTitle(companyA, PARTY_A, { origin: 'venda', originRef: otherSale.id }))[0]!, installmentRule],
      // Mesma referência da venda, mas a parcela é da empresa B: o gatilho (que roda antes da FK composta) recusa.
      ['parcela de OUTRA empresa', sale.id, (await ledgerTitle(companyB, PARTY_B, { origin: 'venda', originRef: sale.id }))[0]!, installmentRule],
      ['origem que não é venda (manual)', sale.id, (await ledgerTitle(companyA, PARTY_A, { origin: 'manual', originRef: sale.id }))[0]!, installmentRule],
      ['título a pagar', sale.id, (await ledgerTitle(companyA, PARTY_A, { origin: 'contrato', originRef: sale.id, direction: 'pagar' }))[0]!, installmentRule],
      ['parcela que não existe', sale.id, randomUUID(), installmentRule],
      ['documento que não é venda (orçamento)', quote.id, (await ledgerTitle(companyA, PARTY_A, { origin: 'venda', originRef: quote.id }))[0]!,
        'título a receber da mesma venda e empresa'],
    ];
    for (const [label, saleId, finInstallmentId, detail] of cases) {
      const error = await linkAsApp(saleId, 1, finInstallmentId);
      expect(codeOf(error), label).toBe('23514');
      expect(messageOf(error), label).toContain('SALES_RECEIVABLE_LINK_INVALID');
      expect(detailOf(error), label).toContain(detail);
    }
    // Controle: a parcela a receber da própria venda, na mesma empresa, liga.
    const [own] = await ledgerTitle(companyA, PARTY_A, { origin: 'venda', originRef: sale.id });
    expect((await linkAsApp(sale.id, 1, own!)).code).toBe('NO_ERROR');
  });

  it('F3-C5: vínculo novo sem parcela do razão é recusado (o título JSON antigo não serve mais); o app não altera nem apaga vínculo', async () => {
    const sale = await confirmedSale();
    // F3-FIX13: título JSON antigo VÁLIDO para a guarda (gravado pelo migrador: finance, origem venda, desta
    // venda) — assim quem recusa é a restrição do corte, não o gatilho (com um id qualquer, o gatilho barrava
    // antes e a prova não chegava à restrição).
    const legacyRecord = randomUUID();
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      VALUES ($1, $2, $3, 'finance', $4::jsonb, 'migrador', 'migrador')`,
    [legacyRecord, tenantId, companyA, JSON.stringify({ direction: 'receber', origin: 'venda', saleId: sale.id, installment: 1, amountCents: 3334 })]);
    const onlyLegacy = await errorOf(asApp(companyA, () => app.query(
      `INSERT INTO public.sales_receivable_links (tenant_id, company_id, sale_id, installment, workspace_record_id, effect_key, created_by)
       VALUES ($1, $2, $3, 1, $4, $5, 'teste')`, [tenantId, companyA, sale.id, legacyRecord, `efeito-${randomUUID()}`],
    )));
    expect(codeOf(onlyLegacy)).toBe('23514');
    expect(constraintOf(onlyLegacy)).toBe('sales_receivable_links_fin_installment_required');
    // E o app não grava título antigo para tentar (o banco recusa o recurso movido).
    const legacyTitle = await errorOf(asApp(companyA, () => app.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
       VALUES ($1, $2, $3, 'finance', '{}'::jsonb, 'teste', 'teste')`, [randomUUID(), tenantId, companyA],
    )));
    expect(codeOf(legacyTitle)).toBe('42501');
    expect(messageOf(legacyTitle)).toContain('WORKSPACE_RESOURCE_MOVED');

    const update = await errorOf(asApp(companyA, () => app.query('UPDATE public.sales_receivable_links SET installment = 2 WHERE tenant_id = $1', [tenantId])));
    expect(codeOf(update)).toBe('42501');
    const remove = await errorOf(asApp(companyA, () => app.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId])));
    expect(codeOf(remove)).toBe('42501');
  });

  it('cancelar com 1 parcela paga → { cancelled: 2, paid: 1 }; o valor em aberto do cliente ignora pagas e canceladas', async () => {
    await deleteLedgerDataOfTenant(admin, tenantId);
    const sale = await confirmedSale();
    const other = await confirmedSale();
    const { receivableIds } = await inA((tx) => receivables.createForSale(tx, { sale, party: partyA, effectKey: effectOf(sale) }));
    await inA((tx) => receivables.createForSale(tx, { sale: other, party: partyA, effectKey: effectOf(other) }));
    expect(await receivables.openAmountForParty(scopeA, PARTY_A)).toBe(20000);

    // A 1ª parcela recebida no Financeiro (baixa no razão; a conta padrão abre hoje: baixa de hoje).
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    await inA((tx) => ledger.settle(tx, { actorId: actor, access: 'system', via: 'api' }, scopeA, {
      installmentId: receivableIds[0]!, paidOn: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date()),
      bankAccountId: defaultBankAccountId(scopeA), method: 'pix', source: 'manual', fineCents: 0, interestCents: 0, idempotencyKey: `c5f2-baixa-${receivableIds[0]}`,
    }));
    expect(await inA((tx) => receivables.cancelForSale(tx, { saleId: sale.id, reason: 'Cliente desistiu' }))).toEqual({ cancelled: 2, paid: 1 });

    const rows = await financeRows(sale.id);
    expect(rows.map((row) => row.status)).toEqual(['paga', 'cancelada', 'cancelada']);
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
