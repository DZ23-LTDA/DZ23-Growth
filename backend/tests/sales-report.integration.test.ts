import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { drizzleCreditChecksStore } from '../api/src/credit/index.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId } from '../api/src/finance/setup/default-chart.js';
import { DrizzlePartiesRepository } from '../api/src/parties/index.js';
import { DrizzlePricingRepository } from '../api/src/pricing/index.js';
import { PartySummaryService, SalesReportService } from '../api/src/sales-reports/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { createLedgerTestCompanies, deleteLedgerDataOfTenant, deleteLedgerTestCompanies } from './helpers/ledger-test-company.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * F2-C8 no Postgres real (banco descartável dz23_f2_c8, como dz23_app, RLS por empresa), com os
 * leitores de produção: DrizzleSalesRepository, LedgerReceivablesAdapter (F3-C1; o adaptador da F2, com títulos
 * `finance` em JSON, saiu no corte F3-C5),
 * DrizzlePartiesRepository, DrizzlePricingRepository e consultas de crédito.
 *   - só venda confirmada entra (cancelada sai) e o relatório reconcilia com os títulos `finance`
 *     vinculados (differenceCents 0), com recebido e em aberto lidos do Financeiro;
 *   - F3-C5: título do razão não se apaga (o app não tem DELETE; o de origem venda só sai pela venda), então a
 *     reconciliação não ganha diferença escondida — o caso "título apagado" virou a prova dessa trava;
 *   - empresa B não soma venda nem título da A (e vice-versa); "só os seus" filtra no banco;
 *   - agrupamento por cliente e por item com os nomes gravados;
 *   - resumo do cliente: vendas, em aberto, vencido (pelo vencimento), orçamentos abertos e crédito;
 *     pessoa da A não existe para a B;
 *   - LGPD: pessoa anonimizada (anonymized_at) não traz situação nem data de consulta de crédito.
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
const PARTY_ANON = randomUUID();
const ITEM_A1 = randomUUID();
const ITEM_A2 = randomUUID();
const ITEM_B = randomUUID();
const actor = 'user-c8-gerente';
const NOW = new Date('2026-12-20T15:00:00.000Z');
const DECEMBER = { from: '2026-12-01', to: '2026-12-31', kind: 'venda' as const };

let nextNumber = 5000;

describeWithDatabase('F2-C8: relatório de vendas e resumo do cliente no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let sales: DrizzleSalesRepository;
  let receivables: LedgerReceivablesAdapter<DatabaseTransaction>;
  let reports: SalesReportService;
  let summaries: PartySummaryService;
  const ids: Record<string, SalesDocument> = {};

  const inScope = <T>(scope: typeof scopeA, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);

  async function confirmedSale(scope: typeof scopeA, party: { id: string; name: string }, draft: Partial<SalesDocumentDraft>): Promise<SalesDocument> {
    nextNumber += 1;
    return inScope(scope, async (tx) => {
      const sale = await sales.create(tx, scope, {
        kind: 'venda', number: nextNumber, partyId: party.id, issueDate: '2026-12-01', ownerId: 'user-a',
        items: [{ itemId: ITEM_A1, description: 'Consultoria', quantity: '1', unitPriceCents: 1000 }],
        ...draft,
      } as SalesDocumentDraft, actor);
      if (sale.kind === 'venda') await receivables.createForSale(tx, { sale, party, effectKey: `sale:${sale.id}:receivables` });
      return sale;
    });
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '6',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    sales = new DrizzleSalesRepository(database);
    receivables = createLedgerReceivablesAdapter(database, { now: () => NOW });
    reports = new SalesReportService({
      sales, receivables, parties: new DrizzlePartiesRepository(database), salespeople: new DrizzlePricingRepository(database), now: () => NOW,
    });
    summaries = new PartySummaryService({ sales, receivables, creditChecks: drizzleCreditChecksStore(database), today: () => '2026-12-20' });
    // Inquilino novo (UUID) a cada rodada: nada a limpar antes; a limpeza fica no afterAll.
    await createLedgerTestCompanies(admin, tenantId, [companyA, companyB], 'c8');
    for (const [company, party, name] of [[companyA, PARTY_A, 'Xis Comércio'], [companyB, PARTY_B, 'Empresa Bê']] as const) {
      await admin.query(
        `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, credit_status, created_by, updated_by)
         VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, 'dono', 'ok', 'dono', 'dono')`, [party, tenantId, company, name],
      );
    }
    for (const [company, item, name] of [[companyA, ITEM_A1, 'Consultoria'], [companyA, ITEM_A2, 'Instalação'], [companyB, ITEM_B, 'Serviço B']] as const) {
      await admin.query(
        `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', $4, $5, 'dono')`,
        [item, tenantId, company, name, `SKU-${randomUUID()}`],
      );
    }

    const xis = { id: PARTY_A, name: 'Xis Comércio' };
    // Venda 1: 2 × R$ 50,00 − R$ 10,00 + frete R$ 5,00 = R$ 95,00 em 2 parcelas; a 1ª é paga no Financeiro.
    ids.first = await confirmedSale(scopeA, xis, {
      items: [{ itemId: ITEM_A1, description: 'Consultoria', quantity: '2', unitPriceCents: 5000 }],
      discount: { type: 'valor', value: 1000 },
      freightCents: 500,
      installments: [
        { number: 1, dueDate: '2026-12-10', amountCents: 4750, method: 'pix' },
        { number: 2, dueDate: '2027-01-10', amountCents: 4750, method: 'boleto' },
      ],
    });
    // Venda 2 (outro dono): R$ 50,01, vencida em 16/12.
    ids.second = await confirmedSale(scopeA, xis, {
      issueDate: '2026-12-15', ownerId: 'user-b',
      items: [{ itemId: ITEM_A2, description: 'Instalação', quantity: '1', unitPriceCents: 5001 }],
      installments: [{ number: 1, dueDate: '2026-12-16', amountCents: 5001, method: 'boleto' }],
    });
    // Venda 3: cancelada (sai do relatório).
    ids.cancelled = await confirmedSale(scopeA, xis, {
      issueDate: '2026-12-10',
      items: [{ itemId: ITEM_A1, description: 'Consultoria', quantity: '7', unitPriceCents: 1000 }],
      installments: [{ number: 1, dueDate: '2027-01-10', amountCents: 7000, method: 'pix' }],
    });
    await inScope(scopeA, async (tx) => {
      await sales.transition(tx, scopeA, ids.cancelled!.id, 'cancelada', actor, 'Cliente desistiu');
      await receivables.cancelForSale(tx, { saleId: ids.cancelled!.id, reason: 'Cliente desistiu' });
    });
    // Orçamento aberto da Xis (não é venda; conta no resumo).
    nextNumber += 1;
    await inScope(scopeA, (tx) => sales.create(tx, scopeA, {
      kind: 'orcamento', number: nextNumber, partyId: PARTY_A, issueDate: '2026-12-02', ownerId: 'user-a',
      items: [{ itemId: ITEM_A1, description: 'Consultoria', quantity: '30', unitPriceCents: 1000 }],
    }, actor));
    // Empresa B: uma venda grande no mesmo período.
    ids.other = await confirmedSale(scopeB, { id: PARTY_B, name: 'Empresa Bê' }, {
      partyId: PARTY_B, issueDate: '2026-12-05',
      items: [{ itemId: ITEM_B, description: 'Serviço B', quantity: '1', unitPriceCents: 999_99 }],
      installments: [{ number: 1, dueDate: '2027-01-05', amountCents: 999_99, method: 'pix' }],
    });

    const paid = await admin.query(
      `SELECT fin_installment_id::text AS id FROM public.sales_receivable_links WHERE tenant_id = $1 AND sale_id = $2 AND installment = 1`, [tenantId, ids.first!.id],
    );
    // A 1ª parcela recebida no Financeiro: baixa no razão (a conta padrão abre hoje; a baixa é de hoje).
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    await inScope(scopeA, (tx) => ledger.settle(tx, { actorId: actor, access: 'system', via: 'api' }, scopeA, {
      installmentId: paid.rows[0].id, paidOn: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date()),
      bankAccountId: defaultBankAccountId(scopeA), method: 'pix', source: 'manual', fineCents: 0, interestCents: 0, idempotencyKey: `baixa-c8-${paid.rows[0].id}`,
    }));
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.credit_checks WHERE tenant_id = $1', [tenantId]);
    await deleteLedgerDataOfTenant(admin, tenantId);
    // Os gatilhos de guarda das vendas também valem para o dono (dz23_migrator): a limpeza os desliga
    // só dentro desta transação (o ALTER volta no mesmo COMMIT). Outras suítes de integração rodam ao
    // mesmo tempo no mesmo banco: trava as 3 tabelas SEM ESPERAR (NOWAIT) e, se alguma estiver em uso,
    // desfaz e tenta de novo. Sem nunca ficar na fila de travas, esta limpeza não entra em impasse
    // com a gravação nem com a limpeza das outras suítes (nem derruba nenhuma delas).
    for (let attempt = 1; ; attempt += 1) {
      try {
        await admin.query('BEGIN');
        await admin.query('LOCK TABLE public.sales_documents, public.sales_document_items, public.sales_document_installments IN ACCESS EXCLUSIVE MODE NOWAIT');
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
        break;
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        const code = (error as { code?: string }).code;
        if ((code !== '55P03' && code !== '40P01') || attempt >= 200) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 + Math.floor(Math.random() * 100)));
      }
    }
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await deleteLedgerTestCompanies(admin, tenantId);
  }

  it('o app roda como dz23_app (RLS valendo) e os títulos vieram do adaptador do razão (F3-C1)', async () => {
    const appClient = new Client({ connectionString: appUrl });
    await appClient.connect();
    try {
      expect((await appClient.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    } finally {
      await appClient.end();
    }
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM public.sales_receivable_links AS l
         JOIN public.fin_installments AS i ON i.tenant_id = l.tenant_id AND i.company_id = l.company_id AND i.id = l.fin_installment_id
         JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
        WHERE l.tenant_id = $1 AND d.origin = 'venda'`, [tenantId],
    );
    expect(rows[0]).toEqual({ n: 5 }); // 2 + 1 + 1 (cancelada) na A; 1 na B
    const legacy = await admin.query("SELECT count(*)::int AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance'", [tenantId]);
    expect(legacy.rows[0]).toEqual({ n: 0 });
  });

  it('só venda confirmada entra e o relatório reconcilia com as contas a receber vinculadas (differenceCents 0)', async () => {
    const report = await reports.summary(scopeA, { ...DECEMBER, groupBy: 'dia' }, { canSeeReceivables: true });
    // F3-FIX9 (L-11): ticket médio pela NBR 5891 — 14501 / 2 = 7250,5 → empate vai ao par: 7250 (antes 7251).
    expect(report.totals).toEqual({
      count: 2, grossCents: 15501, discountCents: 1000, netCents: 14501, averageTicketCents: 7250, receivableOpenCents: 9751, receivedCents: 4750,
    });
    expect(report.reconciliation).toEqual({ salesNetCents: 14501, receivablesCents: 14501, differenceCents: 0 });
    expect(report.groups).toEqual([
      { key: '2026-12-01', label: '01/12/2026', count: 1, netCents: 9500 },
      { key: '2026-12-15', label: '15/12/2026', count: 1, netCents: 5001 },
    ]);
  });

  it('empresa B não soma venda nem título da A (RLS); "só os seus" filtra no banco', async () => {
    const other = await reports.summary(scopeB, { ...DECEMBER, groupBy: 'cliente' }, { canSeeReceivables: true });
    expect(other.totals).toMatchObject({ count: 1, netCents: 99999, receivableOpenCents: 99999 });
    expect(other.groups).toEqual([{ key: PARTY_B, label: 'Empresa Bê', count: 1, netCents: 99999 }]);
    expect(other.reconciliation.differenceCents).toBe(0);

    const own = await reports.summary(scopeA, { ...DECEMBER, groupBy: 'cliente' }, { ownerIds: ['user-a'], canSeeReceivables: false });
    expect(own.totals).toMatchObject({ count: 1, netCents: 9500, receivableOpenCents: null });
    expect(own.groups).toEqual([{ key: PARTY_A, label: 'Xis Comércio', count: 1, netCents: 9500 }]);
  });

  it('agrupa por item com o desconto rateado (sem frete), lendo os itens gravados', async () => {
    const report = await reports.summary(scopeA, { ...DECEMBER, groupBy: 'item' }, { canSeeReceivables: false });
    expect(report.groups).toEqual([
      { key: ITEM_A1, label: 'Consultoria', count: 1, netCents: 9000 },
      { key: ITEM_A2, label: 'Instalação', count: 1, netCents: 5001 },
    ]);
  });

  it('resumo do cliente: vendas, em aberto, vencido, orçamentos abertos e crédito; pessoa da A não existe para a B', async () => {
    const summary = await summaries.summary(scopeA, { id: PARTY_A, creditStatus: 'ok' }, { sales: { mode: 'all' }, receivables: true, creditChecks: true });
    expect(summary).toEqual({
      partyId: PARTY_A,
      salesCount: 2,
      lastSaleAt: '2026-12-15',
      totalSoldCents: 14501,
      openReceivablesCents: 4750 + 5001,
      overdueReceivablesCents: 5001,
      quotesOpen: 1,
      creditStatus: 'ok',
      lastCreditCheckAt: null,
      anonymized: false,
      restricted: [],
    });
    expect(await new DrizzlePartiesRepository(database).get(scopeB, PARTY_A)).toBeNull();
    const fromB = await summaries.summary(scopeB, { id: PARTY_A, creditStatus: 'ok' }, { sales: { mode: 'all' }, receivables: true, creditChecks: true });
    expect(fromB).toMatchObject({ salesCount: 0, totalSoldCents: 0, openReceivablesCents: 0, overdueReceivablesCents: 0, quotesOpen: 0 });
  });

  it('LGPD: pessoa anonimizada no banco não traz situação nem data da consulta de crédito; antes de anonimizar, trazia', async () => {
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, credit_status, created_by, updated_by)
       VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Titular Que Pediu Exclusão', 'dono', 'bloqueado', 'dono', 'dono')`, [PARTY_ANON, tenantId, companyA],
    );
    await admin.query(
      `INSERT INTO public.credit_checks (id, tenant_id, company_id, party_id, provider, protocol, checked_at, score, risk_band, negative_count, negative_total,
         protest_count, protest_total, recommendation, legal_basis, requested_by, idempotency_key, created_by, updated_by, created_at)
       VALUES ($1, $2, $3, $4, 'simulador', 'PROT-C8-1', '2026-12-05T10:00:00Z', 300, 'alto', 2, 150.00, 0, 0, 'recusar',
         'protecao_credito_lgpd_art7_x', 'dono', 'chave-c8-credito-1', 'dono', 'dono', '2026-12-05T10:00:00Z')`,
      [randomUUID(), tenantId, companyA, PARTY_ANON],
    );
    const parties = new DrizzlePartiesRepository(database);
    const viewer = { sales: { mode: 'all' as const }, receivables: true, creditChecks: true };
    const before = await parties.get(scopeA, PARTY_ANON);
    expect(await summaries.summary(scopeA, before!, viewer)).toMatchObject({ anonymized: false, creditStatus: 'bloqueado', lastCreditCheckAt: '2026-12-05T10:00:00.000Z' });

    await admin.query('UPDATE public.parties SET anonymized_at = now() WHERE id = $1', [PARTY_ANON]);
    const after = await parties.get(scopeA, PARTY_ANON);
    expect(after?.anonymizedAt).toEqual(expect.any(String));
    const summary = await summaries.summary(scopeA, after!, viewer);
    expect(summary).toMatchObject({ anonymized: true, creditStatus: null, lastCreditCheckAt: null, salesCount: 0 });
    expect(summary.restricted).toEqual([]);
  });

  it('F3-C5: título do razão não se apaga pelo app (sem DELETE) — a reconciliação continua sem diferença escondida', async () => {
    const link = await admin.query(
      `SELECT fin_installment_id::text AS id FROM public.sales_receivable_links WHERE tenant_id = $1 AND sale_id = $2 AND installment = 2`, [tenantId, ids.first!.id],
    );
    const appClient = new Client({ connectionString: appUrl });
    await appClient.connect();
    try {
      await appClient.query('BEGIN');
      await appClient.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyA]);
      const removed = await appClient.query('DELETE FROM public.fin_installments WHERE id = $1', [link.rows[0].id]).then(() => 'NO_ERROR', (error: { code?: string }) => error.code);
      expect(removed).toBe('42501');
    } finally {
      await appClient.query('ROLLBACK').catch(() => undefined);
      await appClient.end();
    }
    const report = await reports.summary(scopeA, { ...DECEMBER, groupBy: 'mes' }, { canSeeReceivables: true });
    expect(report.reconciliation).toEqual({ salesNetCents: 14501, receivablesCents: 14501, differenceCents: 0 });
    expect(report.groups).toEqual([{ key: '2026-12', label: 'dezembro de 2026', count: 2, netCents: 14501 }]);
  });
});
