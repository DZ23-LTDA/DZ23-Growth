import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { CONTRACTS_METRICS } from '../api/src/reports/catalog/metrics/contratos.metrics.js';
import { metricLookupOf, postgresCompanyTimeZone, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { createContractsReport } from '../api/src/reports/library/contracts.report.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { ContractsReportRow } from '../api/src/reports/library/contracts.report.js';
import type { ReportResult } from '../api/src/reports/types.js';

/*
 * F6-C3 no Postgres real (banco descartável dz23_f6_c3, todas as migrações), lendo como dz23_app com RLS forçado, PELO
 * MOTOR da B2 (`runReport` + executor do Postgres: UMA transação READ ONLY REPEATABLE READ com tempo-limite) e, no último
 * caso, pela ROTA HTTP do motor (`GET /api/reports/library/contratos`, app de teste com a biblioteca contendo o relatório
 * de contratos e o catálogo com as métricas da C3 — antes da junção elas ainda não estão nos arquivos de junção).
 *
 * Cenário SINTETICO gravado pelo migrador (colunas da migração 20261202000800: sales_contracts.billing_frequency,
 * status, start_date, activated_at, suspended_at, ended_on, owner_id, deleted_at; itens em sales_contract_items;
 * reajustes em sales_contract_adjustments; cobranças em sales_contract_billings; venda e título a receber de origem
 * contrato como o gerador de cobranças grava):
 *   Empresa A (fuso America/Sao_Paulo):
 *     - A mensal, R$ 330,00 depois do reajuste de 10 % APLICADO na competência 2026-12 (antes R$ 300,00), dono u-vendedor;
 *       cobranças 2026-11 (300,00) e 2026-12 (330,00), e 2027-01 CANCELADA (não conta);
 *     - B trimestral R$ 900,00 (30000 mensalizado), dono u-outro; cobrança 2026-10;
 *     - C mensal R$ 200,00 ENCERRADO em 30/11/2026, dono u-vendedor; cobrança 2026-11;
 *     - D anual R$ 1.000,00 (8333 mensalizado), dono u-outro; cobrança 2026-03;
 *     - E rascunho (999,99), F excluído (555,55) e G suspenso em 15/11 (123,45): nunca contam.
 *   Empresa B: contrato mensal de R$ 777,77 com cobrança 2026-12 — nunca aparece na A.
 *   Empresa C (fuso): contrato ativado em 2026-12-01T02:30Z (= 30/11 23:30 em São Paulo) conta em 30/11; outro ativado em
 *     2026-12-01T03:00Z (= 01/12 00:00) não conta.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type Scope = { tenantId: string; companyId: string };
const TIME_ZONE = 'America/Sao_Paulo';
/** "Agora" fixo: 05/01/2027 12:00 no fuso da empresa → `mes_anterior` = dezembro de 2026 inteiro. */
const NOW = new Date('2027-01-05T15:00:00.000Z');
const DEZ = { preset: 'mes_anterior' };
const NOV = { preset: 'personalizado', from: '2026-11-01', to: '2026-11-30' };

const access = (grants: EffectiveAccess['grants'], isOwner = false): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER = access([], true);
const FINANCE = access([{ resource: 'contracts', actions: ['view'], ownOnly: false }, { resource: 'finance_receivables', actions: ['view'], ownOnly: false }]);
const CONTRACTS_ONLY = access([{ resource: 'contracts', actions: ['view'], ownOnly: false }]);
const OWN_CONTRACTS = access([{ resource: 'contracts', actions: ['view'], ownOnly: true }, { resource: 'finance_receivables', actions: ['view'], ownOnly: false }]);

/** Catálogo com as métricas da C3 (antes da junção elas ainda não estão no `METRIC_CATALOG`; depois, já estão). */
const CATALOG = METRIC_CATALOG.some((metric) => metric.key === 'contratos_faturado') ? METRIC_CATALOG : [...METRIC_CATALOG, ...CONTRACTS_METRICS];
const LOOKUP = metricLookupOf(CATALOG);
const report = createContractsReport(undefined, LOOKUP);

describeWithDatabase('F6-C3: relatório de contratos no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let A: Scope;
  let B: Scope;
  let C: Scope;
  const ids = {} as Record<'partyA' | 'partyB' | 'partyBB' | 'partyC' | 'item' | 'itemB' | 'itemC' | 'catA' | 'catB' | 'contractA' | 'contractB' | 'contractC'
    | 'contractD' | 'contractE' | 'contractF' | 'contractG', string>;
  const numbers = new Map<string, number>();
  const nextNumber = (scope: Scope, kind: string): number => {
    const key = `${scope.companyId}:${kind}`;
    const value = (numbers.get(key) ?? 0) + 1;
    numbers.set(key, value);
    return value;
  };

  async function party(scope: Scope, name: string): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer']::text[], $4, 'dono', 'teste:f6c3', 'teste:f6c3')`, [id, scope.tenantId, scope.companyId, name]);
    return id;
  }

  async function category(scope: Scope): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by)
      VALUES ($1, $2, $3, 'Contratos SINTETICO', 'receita', 'receita_bruta', 'teste:f6c3')`, [id, scope.tenantId, scope.companyId]);
    return id;
  }

  async function contract(scope: Scope, input: {
    partyId: string; itemId: string; frequency: string; status: string; startDate: string; activatedAt: string | null; ownerId: string; price: string;
    endedOn?: string; suspendedAt?: string; deletedAt?: string;
  }): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_frequency, billing_day, start_date, end_mode,
        payment_method, activated_at, suspended_at, ended_on, owner_id, deleted_at, created_by, updated_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 10, $8::date, 'sem_fim', 'pix', $9::timestamptz, $10::timestamptz, $11::date, $12, $13::timestamptz, 'teste:f6c3', 'teste:f6c3')`,
    [id, scope.tenantId, scope.companyId, nextNumber(scope, 'contrato'), input.partyId, input.status, input.frequency, input.startDate, input.activatedAt,
      input.suspendedAt ?? null, input.endedOn ?? null, input.ownerId, input.deletedAt ?? null]);
    await admin.query(`INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price)
      VALUES ($1, $2, $3, 1, $4, 'Mensalidade SINTETICO', 1, $5::numeric)`, [scope.tenantId, scope.companyId, id, input.itemId, input.price]);
    return id;
  }

  /** Cobrança gerada com a venda de origem contrato e o título a receber (como o gerador grava); `cancelada` sem venda. */
  async function billing(scope: Scope, input: { contractId: string; partyId: string; itemId: string; categoryId: string; ownerId: string; competence: string;
    amount: string; status?: 'gerada' | 'cancelada' }): Promise<void> {
    const dueDate = `${input.competence}-10`;
    // Centavos a partir do texto decimal (sem ponto flutuante): '330.00' → 33000.
    const cents = Number(input.amount.replace('.', ''));
    await adminCompanyScope(admin, scope);
    let saleId: string | null = null;
    if ((input.status ?? 'gerada') === 'gerada') {
      saleId = randomUUID();
      const documentId = randomUUID();
      // Venda (com a linha: a conferência adiada da venda exige linhas = total) e título a receber (parcela e rateio = total)
      // numa transação só, como o gerador grava.
      await admin.query('BEGIN');
      try {
        await adminCompanyScope(admin, scope, true);
        await admin.query(`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, origin,
            contract_id, owner_id, created_by, updated_by)
          VALUES ($1, $2, $3, 'venda', $4, 'confirmada', $5, $6::date, $7::numeric, $7::numeric, 'contrato', $8, $9, $9, $9)`,
        [saleId, scope.tenantId, scope.companyId, nextNumber(scope, 'venda'), input.partyId, `${input.competence}-01`, input.amount, input.contractId, input.ownerId]);
        await admin.query(`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price,
            line_total, created_by)
          VALUES ($1, $2, $3, 1, $4, 'Mensalidade SINTETICO', 1, $5::numeric, $5::numeric, $6)`,
        [scope.tenantId, scope.companyId, saleId, input.itemId, input.amount, input.ownerId]);
        await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, origin_ref,
            total_cents, installments_count, owner_id, created_by)
          VALUES ($1, $2, $3, 'receber', $4, 'Venda SINTETICO de contrato', $5::date, 'contrato', $6, $7, 1, $8, $8)`,
        [documentId, scope.tenantId, scope.companyId, input.partyId, `${input.competence}-01`, saleId, cents, input.ownerId]);
        await admin.query(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by)
          VALUES ($1, $2, $3, 1, $4, $5, $6)`, [scope.tenantId, scope.companyId, documentId, input.categoryId, cents, input.ownerId]);
        await admin.query(`INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by)
          VALUES ($1, $2, $3, $4, 1, $5::date, $6, $7, $7)`, [randomUUID(), scope.tenantId, scope.companyId, documentId, dueDate, cents, input.ownerId]);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
      await adminCompanyScope(admin, scope);
    }
    await admin.query(`INSERT INTO public.sales_contract_billings (tenant_id, company_id, contract_id, competence, due_date, amount, sales_document_id, status,
        created_by, updated_by)
      VALUES ($1, $2, $3, $4, $5::date, $6::numeric, $7, $8, 'teste:f6c3', 'teste:f6c3')`,
    [scope.tenantId, scope.companyId, input.contractId, input.competence, dueDate, input.amount, saleId, input.status ?? 'gerada']);
  }

  /** Executa PELO MOTOR com o executor do Postgres (dz23_app, RLS forçado) e o "hoje" de NOW. */
  async function run(scope: Scope, options: { actorId?: string; access?: EffectiveAccess; filters?: Record<string, unknown> } = {}) {
    const reportScope = reportScopeOf({
      ...scope, actorId: options.actorId ?? 'u-dono', access: options.access ?? OWNER, memberBusinessUnitIds: [], timeZone: TIME_ZONE, now: NOW,
    });
    return runReport(report, reportScope, options.filters ?? DEZ, { executor: postgresReportReadExecutor(database), now: () => NOW, metricLookup: LOOKUP });
  }
  const totals = (result: ReportResult<ContractsReportRow>) => result.totals;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    const tenant = await createTenantWithCompanies(admin, 'f6c3', 3);
    [A, B, C] = tenant.scopes as [Scope, Scope, Scope];
    ids.partyA = await party(A, 'Cliente SINTETICO A');
    ids.partyB = await party(A, 'Cliente SINTETICO B');
    ids.partyBB = await party(B, 'Cliente SINTETICO da empresa B');
    ids.partyC = await party(C, 'Cliente SINTETICO do fuso');
    ids.item = await createCatalogProduct(admin, A, { name: 'Mensalidade', type: 'servico' });
    ids.itemB = await createCatalogProduct(admin, B, { name: 'Mensalidade', type: 'servico' });
    ids.itemC = await createCatalogProduct(admin, C, { name: 'Mensalidade', type: 'servico' });
    ids.catA = await category(A);
    ids.catB = await category(B);

    ids.contractA = await contract(A, { partyId: ids.partyA, itemId: ids.item, frequency: 'mensal', status: 'ativo', startDate: '2026-01-01',
      activatedAt: '2026-01-01T12:00:00Z', ownerId: 'u-vendedor', price: '330.00' });
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.sales_contract_adjustments (tenant_id, company_id, contract_id, competence, mode, accumulated_percent, before_amount,
        after_amount, status, decided_by, decided_at, created_by, updated_by)
      VALUES ($1, $2, $3, '2026-12', 'percentual_fixo', 10, 300.00, 330.00, 'aplicado', 'u-vendedor', '2026-11-25T12:00:00Z', 'teste:f6c3', 'teste:f6c3')`,
    [A.tenantId, A.companyId, ids.contractA]);
    ids.contractB = await contract(A, { partyId: ids.partyB, itemId: ids.item, frequency: 'trimestral', status: 'ativo', startDate: '2026-10-01',
      activatedAt: '2026-10-01T12:00:00Z', ownerId: 'u-outro', price: '900.00' });
    ids.contractC = await contract(A, { partyId: ids.partyA, itemId: ids.item, frequency: 'mensal', status: 'encerrado', startDate: '2026-01-01',
      activatedAt: '2026-01-01T12:00:00Z', ownerId: 'u-vendedor', price: '200.00', endedOn: '2026-11-30' });
    ids.contractD = await contract(A, { partyId: ids.partyB, itemId: ids.item, frequency: 'anual', status: 'ativo', startDate: '2026-03-01',
      activatedAt: '2026-03-01T12:00:00Z', ownerId: 'u-outro', price: '1000.00' });
    // Nunca contam: rascunho, excluído e suspenso antes do fim de novembro.
    ids.contractE = await contract(A, { partyId: ids.partyA, itemId: ids.item, frequency: 'mensal', status: 'rascunho', startDate: '2026-01-01', activatedAt: null,
      ownerId: 'u-vendedor', price: '999.99' });
    ids.contractF = await contract(A, { partyId: ids.partyA, itemId: ids.item, frequency: 'mensal', status: 'ativo', startDate: '2026-01-01',
      activatedAt: '2026-01-01T12:00:00Z', ownerId: 'u-vendedor', price: '555.55', deletedAt: '2026-06-01T12:00:00Z' });
    ids.contractG = await contract(A, { partyId: ids.partyB, itemId: ids.item, frequency: 'mensal', status: 'suspenso', startDate: '2026-01-01',
      activatedAt: '2026-01-01T12:00:00Z', ownerId: 'u-outro', price: '123.45', suspendedAt: '2026-11-15T12:00:00Z' });

    const billingA = { contractId: ids.contractA, partyId: ids.partyA, itemId: ids.item, categoryId: ids.catA, ownerId: 'u-vendedor' };
    await billing(A, { ...billingA, competence: '2026-11', amount: '300.00' });
    await billing(A, { ...billingA, competence: '2026-12', amount: '330.00' });
    await billing(A, { ...billingA, competence: '2027-01', amount: '330.00', status: 'cancelada' });
    await billing(A, { contractId: ids.contractB, partyId: ids.partyB, itemId: ids.item, categoryId: ids.catA, ownerId: 'u-outro', competence: '2026-10', amount: '900.00' });
    await billing(A, { contractId: ids.contractC, partyId: ids.partyA, itemId: ids.item, categoryId: ids.catA, ownerId: 'u-vendedor', competence: '2026-11', amount: '200.00' });
    await billing(A, { contractId: ids.contractD, partyId: ids.partyB, itemId: ids.item, categoryId: ids.catA, ownerId: 'u-outro', competence: '2026-03', amount: '1000.00' });

    // Empresa B (mesmo inquilino).
    const contractBB = await contract(B, { partyId: ids.partyBB, itemId: ids.itemB, frequency: 'mensal', status: 'ativo', startDate: '2026-01-01',
      activatedAt: '2026-01-01T12:00:00Z', ownerId: 'u-vendedor', price: '777.77' });
    await billing(B, { contractId: contractBB, partyId: ids.partyBB, itemId: ids.itemB, categoryId: ids.catB, ownerId: 'u-vendedor', competence: '2026-12', amount: '777.77' });

    // Empresa C: a virada do dia no fuso da empresa.
    await contract(C, { partyId: ids.partyC, itemId: ids.itemC, frequency: 'mensal', status: 'ativo', startDate: '2026-11-30', activatedAt: '2026-12-01T02:30:00Z',
      ownerId: 'u-vendedor', price: '100.00' });
    await contract(C, { partyId: ids.partyC, itemId: ids.itemC, frequency: 'mensal', status: 'ativo', startDate: '2026-11-30', activatedAt: '2026-12-01T03:00:00Z',
      ownerId: 'u-vendedor', price: '50.00' });
    await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false)");
  }, 120_000);

  // Sem limpeza linha a linha: o inquilino é aleatório e o banco descartável dz23_f6_c3 é apagado no fim da tarefa (limpar.ps1).
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('receita recorrente mensal em dez/2026 (rascunho, excluído e suspenso não contam)', async () => {
    const result = await run(A);
    expect(result.period).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(totals(result)).toEqual({ contratosAtivos: 3, receitaRecorrenteMensalCents: 71333, contratosCancelados: 0, receitaRecorrentePerdidaCents: 0,
      faturadoCents: 33000 });
    expect(result.rows.map((row) => row.chave)).toEqual([ids.contractA, ids.contractB, ids.contractD]);
    expect(result.rows.find((row) => row.chave === ids.contractD)?.receitaRecorrenteMensalCents).toBe(8333);
    expect(result.partial).toBe(false);
  });

  it('em nov/2026: C encerrado em 30/11 não está ativo no último dia; A ainda valia 30000 (antes do reajuste)', async () => {
    const result = await run(A, { filters: NOV });
    expect(totals(result)).toEqual({ contratosAtivos: 3, receitaRecorrenteMensalCents: 68333, contratosCancelados: 1, receitaRecorrentePerdidaCents: 20000,
      faturadoCents: 50000 });
    expect(result.rows.find((row) => row.chave === ids.contractA)?.receitaRecorrenteMensalCents).toBe(30000);
    expect(result.rows.find((row) => row.chave === ids.contractC)).toMatchObject({ contratosAtivos: 0, contratosCancelados: 1, receitaRecorrentePerdidaCents: 20000 });
  });

  it('comparação dez × nov', async () => {
    const result = await run(A, { filters: { ...DEZ, comparison: 'periodo_anterior' } });
    expect(result.comparison).toEqual({ mode: 'periodo_anterior', period: { from: '2026-11-01', to: '2026-11-30' } });
    expect(result.totalsComparison?.receitaRecorrenteMensalCents).toEqual({ currentCents: 71333, previousCents: 68333, deltaCents: 3000, percentBp: 439 });
  });

  it('cancelamentos em nov', async () => {
    const result = await run(A, { filters: { ...NOV, agruparPor: 'periodicidade' } });
    expect(totals(result).contratosCancelados).toBe(1);
    expect(totals(result).receitaRecorrentePerdidaCents).toBe(20000);
    expect(result.rows.find((row) => row.chave === 'mensal')).toMatchObject({ contratosCancelados: 1, receitaRecorrentePerdidaCents: 20000 });
  });

  it('faturado na competência dez e conferência com os títulos de origem contrato (cobrança cancelada não conta)', async () => {
    const result = await run(A, { access: FINANCE, actorId: 'u-financeiro' });
    expect(totals(result).faturadoCents).toBe(33000);
    expect(result.reconciliation).toHaveLength(1);
    expect(result.reconciliation[0]).toMatchObject({ reportCents: 33000, sourceCents: 33000, differenceCents: 0 });
    const november = await run(A, { access: FINANCE, actorId: 'u-financeiro', filters: NOV });
    expect(november.reconciliation[0]).toMatchObject({ reportCents: 50000, sourceCents: 50000, differenceCents: 0 });
    // Janeiro/2027: a única cobrança é a cancelada → 0 × 0.
    const january = await run(A, { access: FINANCE, actorId: 'u-financeiro', filters: { preset: 'personalizado', from: '2027-01-01', to: '2027-01-31' } });
    expect(totals(january).faturadoCents).toBe(0);
    expect(january.reconciliation[0]).toMatchObject({ reportCents: 0, sourceCents: 0, differenceCents: 0 });
  });

  it('anual mensalizado = 8333 com a limitação escrita', async () => {
    const result = await run(A, { filters: { ...DEZ, periodicidades: 'anual' } });
    expect(totals(result).receitaRecorrenteMensalCents).toBe(8333);
    expect(result.limitations.some((text) => /anual/iu.test(text) && text.includes('83,33'))).toBe(true);
  });

  it('sem finance_receivables o faturado vem null e restricted', async () => {
    const result = await run(A, { access: CONTRACTS_ONLY, actorId: 'u-comercial' });
    expect(totals(result).faturadoCents).toBeNull();
    expect(result.restricted).toEqual(['finance_receivables']);
    expect(result.reconciliation).toEqual([]);
    expect(totals(result).receitaRecorrenteMensalCents).toBe(71333);
  });

  it('"só os seus": o vendedor vê só os contratos dele (A e C), com faturado e conferência no mesmo recorte', async () => {
    const result = await run(A, { access: OWN_CONTRACTS, actorId: 'u-vendedor' });
    expect(totals(result)).toEqual({ contratosAtivos: 1, receitaRecorrenteMensalCents: 33000, contratosCancelados: 0, receitaRecorrentePerdidaCents: 0,
      faturadoCents: 33000 });
    expect(result.reconciliation[0]).toMatchObject({ reportCents: 33000, sourceCents: 33000, differenceCents: 0 });
    expect(result.partial).toBe(true);
    const nobody = await run(A, { access: OWN_CONTRACTS, actorId: 'u-ninguem' });
    expect(totals(nobody)).toEqual({ contratosAtivos: 0, receitaRecorrenteMensalCents: 0, contratosCancelados: 0, receitaRecorrentePerdidaCents: 0, faturadoCents: 0 });
  });

  it('filtro por cliente', async () => {
    const result = await run(A, { filters: { ...DEZ, clienteIds: ids.partyB, agruparPor: 'cliente' } });
    expect(result.rows).toEqual([{ chave: ids.partyB, rotulo: 'Cliente SINTETICO B', contratosAtivos: 2, receitaRecorrenteMensalCents: 38333, contratosCancelados: 0,
      receitaRecorrentePerdidaCents: 0, faturadoCents: 0 }]);
  });

  it('fuso da empresa: ativado às 02:30 UTC de 01/12 conta em 30/11; às 03:00 UTC (meia-noite em São Paulo) não', async () => {
    const result = await run(C, { filters: NOV });
    expect(totals(result)).toMatchObject({ contratosAtivos: 1, receitaRecorrenteMensalCents: 10000 });
    const december = await run(C);
    expect(totals(december)).toMatchObject({ contratosAtivos: 2, receitaRecorrenteMensalCents: 15000 });
  });

  it('isolamento: a empresa B não vê a A e a A não vê a B (nem pelo id do cliente da outra)', async () => {
    const companyB = await run(B);
    expect(totals(companyB)).toEqual({ contratosAtivos: 1, receitaRecorrenteMensalCents: 77777, contratosCancelados: 0, receitaRecorrentePerdidaCents: 0,
      faturadoCents: 77777 });
    expect(companyB.reconciliation[0]).toMatchObject({ reportCents: 77777, sourceCents: 77777, differenceCents: 0 });
    const crossed = await run(A, { filters: { ...DEZ, clienteIds: ids.partyBB } });
    expect(totals(crossed)).toEqual({ contratosAtivos: 0, receitaRecorrenteMensalCents: 0, contratosCancelados: 0, receitaRecorrentePerdidaCents: 0, faturadoCents: 0 });
  });

  it('roda numa transação só de leitura (o leitor nunca grava), também com comparação com o ano anterior', async () => {
    await expect(run(A, { filters: { ...DEZ, comparison: 'ano_anterior', agruparPor: 'cliente' } })).resolves.toMatchObject({ reportKey: 'contratos' });
  });

  /*
   * A ROTA HTTP do motor: app de teste com a biblioteca contendo o relatório de contratos e o catálogo com as métricas da
   * C3 (pelas dependências do plugin; a junção põe os dois nos arquivos de junção), executor do Postgres (dz23_app, RLS
   * forçado) e fuso lido no banco; sessão JWT na empresa A; perfil do financeiro (contratos: ver + contas a receber: ver).
   */
  it('rota HTTP do motor: GET /api/reports/library/contratos abre e devolve os números do plano; sem contratos: ver → 403', async () => {
    const userId = 'u-financeiro';
    const stamp = '2026-12-01T00:00:00.000Z';
    const context = await buildTestApp({}, {
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      usersFallbackData: { users: [{ id: userId, email: 'financeiro-f6c3@exemplo.test', status: 'active', profile: { displayName: 'Financeiro SINTETICO' }, createdAt: stamp,
        updatedAt: stamp }] },
      companiesFallbackData: { companies: [{ id: A.companyId, tenantId: A.tenantId, slug: `f6c3-${A.companyId.slice(0, 8)}`, name: 'Empresa A SINTETICO', status: 'active',
        type: 'services_and_commerce', createdAt: stamp, updatedAt: stamp }] },
      membershipFallbackData: {
        tenantMemberships: [{ actorId: userId, tenantId: A.tenantId, role: 'operator', status: 'active' }],
        companyMemberships: [{ actorId: userId, tenantId: A.tenantId, companyId: A.companyId, role: 'manager', status: 'active' }],
      },
      reportsLibrary: { reports: [report], metricCatalog: CATALOG, executor: postgresReportReadExecutor(database), timeZoneOf: postgresCompanyTimeZone(database), now: () => NOW },
    });
    try {
      await context.app.ready();
      const forRequest = vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(FINANCE);
      const issued = Math.floor(Date.now() / 1_000);
      const token = await new SignJWT({ tenantId: A.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId: A.tenantId, companyId: A.companyId }] } satisfies Partial<JwtClaimsPayload>)
        .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(userId).setIssuedAt(issued).setExpirationTime(issued + 3_600)
        .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
      const get = (url: string) => context.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

      const list = await get('/api/reports/library');
      expect(list.statusCode, list.body).toBe(200);
      expect(list.json().data.items).toEqual([{ key: 'contratos', title: 'Contratos recorrentes', module: 'contracts' }]);

      const response = await get('/api/reports/library/contratos?preset=mes_anterior&comparison=periodo_anterior');
      expect(response.statusCode, response.body).toBe(200);
      const result = response.json().data.report as ReportResult<ContractsReportRow>;
      expect(result).toMatchObject({
        reportKey: 'contratos', title: 'Contratos recorrentes', period: { from: '2026-12-01', to: '2026-12-31' }, timeZone: TIME_ZONE, generatedAt: NOW.toISOString(),
        comparison: { mode: 'periodo_anterior', period: { from: '2026-11-01', to: '2026-11-30' } }, partial: false, restricted: [], page: { page: 1, pageSize: 50, total: 3 },
      });
      expect(result.totals).toEqual({ contratosAtivos: 3, receitaRecorrenteMensalCents: 71333, contratosCancelados: 0, receitaRecorrentePerdidaCents: 0, faturadoCents: 33000 });
      expect(result.totalsComparison?.receitaRecorrenteMensalCents).toEqual({ currentCents: 71333, previousCents: 68333, deltaCents: 3000, percentBp: 439 });
      expect(result.reconciliation[0]).toMatchObject({ reportCents: 33000, sourceCents: 33000, differenceCents: 0 });
      expect(result.metricBases).toEqual({
        contratos_ativos: 'posicao', contratos_receita_recorrente_mensal: 'posicao', contratos_cancelados: 'competencia',
        contratos_receita_recorrente_perdida: 'competencia', contratos_faturado: 'competencia',
      });

      const invalid = await get('/api/reports/library/contratos?agruparPor=produto');
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.code).toBe('REPORT_QUERY_INVALID');

      // Só contratos: ver → abre, sem faturado (restrito).
      forRequest.mockResolvedValue(CONTRACTS_ONLY);
      const restricted = await get('/api/reports/library/contratos?preset=mes_anterior');
      expect(restricted.statusCode, restricted.body).toBe(200);
      expect(restricted.json().data.report.totals.faturadoCents).toBeNull();
      expect(restricted.json().data.report.restricted).toEqual(['finance_receivables']);

      // Sem contratos: ver → 403 antes de qualquer leitura.
      forRequest.mockResolvedValue(access([{ resource: 'finance_receivables', actions: ['view'], ownOnly: false }]));
      const denied = await get('/api/reports/library/contratos?preset=mes_anterior');
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.code).toBe('ACCESS_ACTION_DENIED');
    } finally {
      vi.restoreAllMocks();
      await context.close();
    }
  }, 60_000);
});
