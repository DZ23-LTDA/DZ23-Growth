import { randomInt, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { createDashboardFinanceSource } from '../api/src/dashboard/dashboard-finance.source.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresFinanceReadBackend } from '../api/src/finance/finance-read-backend.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { titleVisibilities } from '../api/src/finance/ledger/title-visibility.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { postgresCompanyTimeZone, postgresReportReadExecutor, reportRunContextOf, reportScopeOf } from '../api/src/reports/engine/index.js';
import { postgresOperationalSummaryReader } from '../api/src/reports/indicators/operational-summary.reader.js';
import { OPERATIONAL_BLOCKS, summarizeOperational } from '../api/src/reports/indicators/operational-summary.service.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { OperationalBlockKey, OperationalSummary } from '../api/src/reports/indicators/operational-summary.service.js';

/*
 * F6-I1 no Postgres real (banco descartável dz23_f6_i1, todas as migrações), como dz23_app com RLS forçado, numa transação
 * READ ONLY REPEATABLE READ do motor (a mesma da rota). Dados SINTETICOS; "hoje" = 2026-12-21 em Brasília; período
 * 2026-12-01..2026-12-21. Empresa A:
 *   - clientes: c1 (05/12, da Ana), c2 (10/10), c5 (22/12 02:30 UTC = 21/12 23:30 em Brasília → novo), c6 (01/12 02:30 UTC =
 *     30/11 em Brasília → não é novo) e o cliente dos títulos (05/01, da Ana); só fornecedor e demonstração não contam →
 *     total 5, novos 2;
 *   - funil: 2 ganhas (10/12 e 15/12), 1 perdida (12/12), 2 abertas (R$ 1.000,00 da Ana e R$ 500,00 de outro) e 1 ganha
 *     em novembro (fora) → conversão 6667 bp (2 ÷ 3), NÃO 4000 (2 ÷ 5); funil aberto 150000;
 *   - tarefas: prazo 2026-12-20 (atrasada), prazo 2026-12-21 (não), concluída, demonstração → abertas 2, atrasadas 1;
 *   - produtos: 2 ativos, 1 inativo, 1 apagado → 2; conversas: aberta, pendente, resolvida → 2;
 *   - financeiro (razão da F3): recebido 30000 em 05/12; em aberto 15000 vencido (20/11) + 55000 a vencer (28/12) → em
 *     aberto 70000, vencido 15000 — iguais ao Início (`createDashboardFinanceSource`) para o mesmo período e perfil;
 *   - caixa: 12000 concluída sem unidade, 5000 cancelada, 8000 concluída na unidade U1 → dono 20000; membro sem unidade 12000.
 * Empresa B (mesmo inquilino): cliente, oportunidade ganha, título 777700 e venda 99900 — nunca aparecem na A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type Scope = { tenantId: string; companyId: string };
const NOW = new Date('2026-12-21T15:00:00.000Z');
const PERIOD = { from: '2026-12-01', to: '2026-12-21' };
const ACTOR = 'u-ana';
const ALL_BLOCKS = new Set<OperationalBlockKey>(OPERATIONAL_BLOCKS);
const SOURCES = ['customers', 'sales', 'tasks', 'products', 'inbox', 'finance_receivables', 'pos'];

const profile = (grants: Array<[string, boolean]>, isOwner = false): EffectiveAccess => ({
  profileId: 'perfil-SINTETICO', profileName: 'Perfil SINTETICO', isOwner,
  grants: grants.map(([resource, ownOnly]) => ({ resource, actions: ['view'], ownOnly })) as EffectiveAccess['grants'],
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER = profile([], true);
const MEMBER = profile(SOURCES.map((resource) => [resource, false]));
const ANA_OWN = profile(SOURCES.map((resource) => [resource, true]));
const NO_INBOX = profile(SOURCES.filter((resource) => resource !== 'inbox').map((resource) => [resource, false]));
const ledgerActor: FinanceActor = { actorId: ACTOR, access: 'system', via: 'api' };

describeWithDatabase('F6-I1: resumo operacional no PostgreSQL (RLS, fuso, unidade e a regra do Início)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let A: Scope;
  let B: Scope;
  let unit = '';

  async function party(scope: Scope, roles: string[], createdAt: string, ownerId = 'u-outro', isDemo = false): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, is_demo, created_at, updated_at, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', $4, 'Pessoa SINTETICO Ltda', 'cnpj', $5, $6, $7, $8, $8, 'teste:f6i1', 'teste:f6i1')`,
      [id, scope.tenantId, scope.companyId, roles, `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`, ownerId, isDemo, createdAt],
    );
    return id;
  }

  async function funnel(scope: Scope): Promise<{ pipeline: string; stages: Record<'aberta' | 'ganha' | 'perdida', string> }> {
    const pipeline = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name, created_by) VALUES ($1, $2, $3, 'Funil SINTETICO', 'teste:f6i1')`, [pipeline, scope.tenantId, scope.companyId]);
    const stages = {} as Record<'aberta' | 'ganha' | 'perdida', string>;
    for (const [position, kind] of (['aberta', 'ganha', 'perdida'] as const).entries()) {
      stages[kind] = randomUUID();
      await admin.query(`INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, position, kind, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, 'teste:f6i1')`,
        [stages[kind], scope.tenantId, scope.companyId, pipeline, `Etapa ${kind} SINTETICO`, position, kind]);
    }
    return { pipeline, stages };
  }

  async function opportunity(scope: Scope, board: Awaited<ReturnType<typeof funnel>>, input: { status: 'aberta' | 'ganha' | 'perdida'; value: string; ownerId?: string; wonAt?: string; lostAt?: string; isDemo?: boolean }) {
    await adminCompanyScope(admin, scope);
    await admin.query(
      `INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, title, value, owner_id, status, lost_reason, won_at, lost_at, is_demo, created_at, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Oportunidade SINTETICO', $6, $7, $8, $9, $10, $11, $12, '2026-11-01T12:00:00Z', 'teste:f6i1')`,
      [randomUUID(), scope.tenantId, scope.companyId, board.pipeline, board.stages[input.status], input.value, input.ownerId ?? ACTOR, input.status,
        input.status === 'perdida' ? 'Preço SINTETICO' : null, input.wonAt ?? null, input.lostAt ?? null, input.isDemo ?? false],
    );
  }

  async function taskRecord(scope: Scope, data: Record<string, unknown>): Promise<void> {
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'tasks', $4, 'teste:f6i1', 'teste:f6i1')`,
      [randomUUID(), scope.tenantId, scope.companyId, JSON.stringify({ title: 'Tarefa SINTETICO', ownerId: ACTOR, ...data })]);
  }

  async function conversation(scope: Scope, queue: string, status: string): Promise<void> {
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.inbox_conversations (id, tenant_id, company_id, queue_id, channel, status, customer_name) VALUES ($1, $2, $3, $4, 'web_chat', $5, 'Cliente SINTETICO')`,
      [randomUUID(), scope.tenantId, scope.companyId, queue, status]);
  }

  async function posShift(scope: Scope, businessUnitId: string | null): Promise<string> {
    const terminal = randomUUID();
    const shift = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [businessUnitId ?? '']);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, $4, 'Caixa SINTETICO', $5, 'teste:f6i1', 'teste:f6i1')`,
      [terminal, scope.tenantId, scope.companyId, businessUnitId, `I1-${terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, $4, $5, 'Ana SINTETICO', 'fechado', 0, 0, '2026-12-06T11:00:00Z', $6)`, [shift, scope.tenantId, scope.companyId, businessUnitId, terminal, ACTOR]);
    return `${terminal}|${shift}`;
  }

  async function posSale(scope: Scope, shiftKey: string, businessUnitId: string | null, totalCents: number, at: string, status: 'concluida' | 'cancelada' = 'concluida'): Promise<void> {
    const [terminal, shift] = shiftKey.split('|');
    await adminCompanyScope(admin, scope);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [businessUnitId ?? '']);
    await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, vendor, discount, subtotal, total, status,
        discount_cents, subtotal_cents, total_cents, change_cents, created_at, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, NULL, 0, $7, $7, $8, 0, $9, $9, 0, $10, 'teste:f6i1')`,
    [randomUUID(), scope.tenantId, scope.companyId, businessUnitId, shift, terminal, (totalCents / 100).toFixed(2), status, totalCents, at]);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    const tenant = await createTenantWithCompanies(admin, 'f6i1', 2);
    [A, B] = tenant.scopes as [Scope, Scope];
    unit = await createBusinessUnit(admin, A, 'U1');

    // Clientes.
    await party(A, ['customer'], '2026-12-05T12:00:00Z', ACTOR);
    await party(A, ['customer'], '2026-10-10T12:00:00Z');
    await party(A, ['customer'], '2026-12-22T02:30:00Z');
    await party(A, ['customer'], '2026-12-01T02:30:00Z');
    await party(A, ['supplier'], '2026-12-05T12:00:00Z');
    await party(A, ['customer'], '2026-12-05T12:00:00Z', 'u-outro', true);
    await party(B, ['customer'], '2026-12-05T12:00:00Z');

    // Funil.
    const boardA = await funnel(A);
    await opportunity(A, boardA, { status: 'ganha', value: '300.00', wonAt: '2026-12-10T15:00:00Z' });
    await opportunity(A, boardA, { status: 'ganha', value: '200.00', wonAt: '2026-12-15T15:00:00Z' });
    await opportunity(A, boardA, { status: 'perdida', value: '100.00', lostAt: '2026-12-12T15:00:00Z' });
    await opportunity(A, boardA, { status: 'aberta', value: '1000.00' });
    await opportunity(A, boardA, { status: 'aberta', value: '500.00', ownerId: 'u-outro' });
    await opportunity(A, boardA, { status: 'ganha', value: '900.00', wonAt: '2026-11-15T15:00:00Z' });
    await opportunity(A, boardA, { status: 'aberta', value: '9999.00', isDemo: true });
    const boardB = await funnel(B);
    await opportunity(B, boardB, { status: 'ganha', value: '777.00', wonAt: '2026-12-10T15:00:00Z' });

    // Tarefas.
    await taskRecord(A, { status: 'Aberta', dueAt: '2026-12-20' });
    await taskRecord(A, { status: 'Aberta', dueAt: '2026-12-21' });
    await taskRecord(A, { status: 'Concluída', dueAt: '2026-12-01' });
    await taskRecord(A, { status: 'Aberta', dueAt: '2026-12-01', __demo: true });
    await taskRecord(B, { status: 'Aberta', dueAt: '2026-12-01' });

    // Produtos.
    await createCatalogProduct(admin, A, { name: 'Ativo 1' });
    await createCatalogProduct(admin, A, { name: 'Ativo 2' });
    const inactive = await createCatalogProduct(admin, A, { name: 'Inativo' });
    const removed = await createCatalogProduct(admin, A, { name: 'Apagado' });
    await adminCompanyScope(admin, A);
    await admin.query('UPDATE public.catalog_items SET active = false WHERE id = $1', [inactive]);
    await admin.query('UPDATE public.catalog_items SET deleted_at = now() WHERE id = $1', [removed]);
    await createCatalogProduct(admin, B, { name: 'Ativo da B' });

    // Conversas.
    const queueA = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila SINTETICO')`, [queueA, A.tenantId, A.companyId]);
    await conversation(A, queueA, 'open');
    await conversation(A, queueA, 'pending');
    await conversation(A, queueA, 'resolved');
    const queueB = randomUUID();
    await adminCompanyScope(admin, B);
    await admin.query(`INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila SINTETICO B')`, [queueB, B.tenantId, B.companyId]);
    await conversation(B, queueB, 'open');

    // Financeiro: razão da F3, pelo serviço (como em produção).
    for (const scope of [A, B]) await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    const setup = new DrizzleFinanceSetupRepository();
    const service = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    const run = <T>(scope: Scope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
    const account = (await run(A, (tx) => setup.saveBankAccount(tx, A, { name: 'Conta SINTETICO', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 0 }, ACTOR))).id;
    const client = await party(A, ['customer'], '2026-01-05T12:00:00Z', ACTOR);
    const servicos = defaultCategoryId(A, 'servicos');
    const paid = await run(A, (tx) => service.createDocument(tx, ledgerActor, A, {
      direction: 'receber', partyId: client, description: 'Serviço SINTETICO pago', competenceDate: '2026-12-01', origin: 'manual', ownerId: ACTOR,
      allocations: [{ categoryId: servicos, amountCents: 30_000 }], installments: [{ dueDate: '2026-12-05', amountCents: 30_000 }], idempotencyKey: `i1-pago-${randomUUID()}`,
    }));
    await run(A, (tx) => service.settle(tx, ledgerActor, A, { installmentId: paid.installments[0]!.id, paidOn: '2026-12-05', bankAccountId: account, method: 'pix',
      source: 'manual', idempotencyKey: `i1-baixa-${randomUUID()}` }));
    await run(A, (tx) => service.createDocument(tx, ledgerActor, A, {
      direction: 'receber', partyId: client, description: 'Serviço SINTETICO vencido', competenceDate: '2026-11-01', origin: 'manual', ownerId: 'u-outro',
      allocations: [{ categoryId: servicos, amountCents: 15_000 }], installments: [{ dueDate: '2026-11-20', amountCents: 15_000 }], idempotencyKey: `i1-vencido-${randomUUID()}`,
    }));
    await run(A, (tx) => service.createDocument(tx, ledgerActor, A, {
      direction: 'receber', partyId: client, description: 'Serviço SINTETICO a vencer', competenceDate: '2026-12-01', origin: 'manual', ownerId: 'u-outro',
      allocations: [{ categoryId: servicos, amountCents: 55_000 }], installments: [{ dueDate: '2026-12-28', amountCents: 55_000 }], idempotencyKey: `i1-avencer-${randomUUID()}`,
    }));
    await run(A, (tx) => service.createDocument(tx, ledgerActor, A, {
      direction: 'pagar', partyId: client, description: 'Aluguel SINTETICO', competenceDate: '2026-12-01', origin: 'manual', ownerId: ACTOR,
      allocations: [{ categoryId: defaultCategoryId(A, 'aluguel'), amountCents: 40_000 }], installments: [{ dueDate: '2026-12-10', amountCents: 40_000 }], idempotencyKey: `i1-pagar-${randomUUID()}`,
    }));
    const clientB = await party(B, ['customer'], '2026-01-05T12:00:00Z');
    await run(B, (tx) => service.createDocument(tx, ledgerActor, B, {
      direction: 'receber', partyId: clientB, description: 'Serviço SINTETICO da B', competenceDate: '2026-12-01', origin: 'manual', ownerId: ACTOR,
      allocations: [{ categoryId: defaultCategoryId(B, 'servicos'), amountCents: 777_700 }], installments: [{ dueDate: '2026-12-15', amountCents: 777_700 }], idempotencyKey: `i1-b-${randomUUID()}`,
    }));

    // Caixa.
    const shiftA = await posShift(A, null);
    await posSale(A, shiftA, null, 12_000, '2026-12-06T15:00:00Z');
    await posSale(A, shiftA, null, 5_000, '2026-12-07T15:00:00Z', 'cancelada');
    const shiftU1 = await posShift(A, unit);
    await posSale(A, shiftU1, unit, 8_000, '2026-12-08T15:00:00Z');
    const shiftB = await posShift(B, null);
    await posSale(B, shiftB, null, 99_900, '2026-12-06T15:00:00Z');
  }, 180_000);

  // Sem limpeza linha a linha: o razão é só-inserção; o inquilino é aleatório e o banco descartável dz23_f6_i1 é apagado no
  // fim da tarefa (limpar.ps1).
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /** O resumo pela transação do motor (READ ONLY REPEATABLE READ, RLS da empresa, unidades do perfil). */
  async function summaryOf(scope: Scope, access: EffectiveAccess, memberUnits: string[] = [], period = PERIOD): Promise<OperationalSummary> {
    const timeZone = await postgresCompanyTimeZone(database)(scope);
    const reportScope = reportScopeOf({ ...scope, actorId: ACTOR, access, memberBusinessUnitIds: memberUnits, timeZone, now: NOW });
    return postgresReportReadExecutor(database).run({ ...scope, businessUnitIds: reportScope.businessUnitIds, statementTimeoutMs: 15_000 },
      (snapshot) => summarizeOperational({ ctx: reportRunContextOf(reportScope, snapshot, NOW), period, enabledBlocks: ALL_BLOCKS, reader: postgresOperationalSummaryReader }));
  }

  it('dono: os números do cenário (conversão 6667, não 4000), no fuso da empresa, sem nada da empresa B', async () => {
    const summary = await summaryOf(A, OWNER);
    expect(summary.timeZone).toBe('America/Sao_Paulo');
    expect(summary.today).toBe('2026-12-21');
    expect(summary.blocks).toEqual({
      clientes: { totalCount: 5, newCount: 2 },
      crm: { openCount: 2, wonCount: 2, lostCount: 1, conversionBp: 6667, openValueCents: 150_000 },
      tarefas: { totalCount: 3, openCount: 2, doneCount: 1, overdueCount: 1, highPriorityCount: 0 },
      produtos: { totalCount: 3, activeCount: 2, productsCount: 3, servicesCount: 0 },
      conversas: { totalCount: 3, pendingCount: 2, overdueCount: 0, resolvedCount: 1 },
      // Faturas: só a paga (05/12). As abertas entram pelo dia em que foram criadas, que é o do relógio do banco (depois do período).
      financeiro: { receivedCents: 30_000, openCents: 70_000, overdueCents: 15_000, periodTitlesCount: 1 },
      caixa: { salesCents: 20_000, salesCount: 2 },
    });
    expect(summary.blocks.crm?.conversionBp).not.toBe(4000);
    expect(summary.restricted).toEqual([]);
    expect(summary.partial).toBe(false);
  });

  it('financeiro = o do Início (/api/dashboard/summary, mesma fonte do razão) para o mesmo período e perfil', async () => {
    const dashboard = createDashboardFinanceSource({ backend: postgresFinanceReadBackend(database), now: () => NOW });
    for (const access of [OWNER, MEMBER, ANA_OWN]) {
      const visibility = titleVisibilities(ACTOR, access);
      const start = new Date('2026-12-01T03:00:00.000Z');
      const end = new Date('2026-12-22T02:59:59.999Z');
      const home = await dashboard.load({ tenantId: A.tenantId, companyId: A.companyId, from: start, to: end, previousFrom: new Date('2026-11-01T03:00:00.000Z'),
        previousTo: new Date('2026-11-22T02:59:59.999Z'), timezone: 'America/Sao_Paulo', visibility });
      const summary = await summaryOf(A, access);
      expect(summary.blocks.financeiro, access.profileId).toEqual({ receivedCents: home.receivedCents, openCents: home.receivablesOpenCents, overdueCents: home.receivableOverdueCents,
        periodTitlesCount: 1 }); // o Início não tem este número: vale o do caso acima (só a parcela paga)
    }
    const own = await summaryOf(A, ANA_OWN);
    // "Só os seus" no financeiro: só o título da Ana (pago) → recebido 30000, nada em aberto.
    expect(own.blocks.financeiro).toEqual({ receivedCents: 30_000, openCents: 0, overdueCents: 0, periodTitlesCount: 1 });
  });

  it('caixa: membro sem unidade vê só a venda sem unidade (12000); com a U1, as duas (20000); cancelada nunca entra', async () => {
    const withoutUnit = await summaryOf(A, MEMBER, []);
    expect(withoutUnit.blocks.caixa).toEqual({ salesCents: 12_000, salesCount: 1 });
    expect(withoutUnit.partial).toBe(true);
    const withUnit = await summaryOf(A, MEMBER, [unit]);
    expect(withUnit.blocks.caixa).toEqual({ salesCents: 20_000, salesCount: 2 });
  });

  it('"só os seus" (Ana): clientes, funil, tarefas, conversas e caixa só dela; parcial', async () => {
    const summary = await summaryOf(A, ANA_OWN, [unit]);
    expect(summary.blocks.clientes).toEqual({ totalCount: 2, newCount: 1 });
    expect(summary.blocks.crm).toEqual({ openCount: 1, wonCount: 2, lostCount: 1, conversionBp: 6667, openValueCents: 100_000 });
    expect(summary.blocks.tarefas).toEqual({ totalCount: 3, openCount: 2, doneCount: 1, overdueCount: 1, highPriorityCount: 0 });
    expect(summary.blocks.conversas).toEqual({ totalCount: 0, pendingCount: 0, overdueCount: 0, resolvedCount: 0 });
    expect(summary.blocks.produtos).toEqual({ totalCount: 0, activeCount: 0, productsCount: 0, servicesCount: 0 });
    expect(summary.blocks.caixa).toEqual({ salesCents: 20_000, salesCount: 2 });
    expect(summary.partial).toBe(true);
  });

  it('perfil sem conversas → bloco null e restricted; o resto continua', async () => {
    const summary = await summaryOf(A, NO_INBOX, [unit]);
    expect(summary.blocks.conversas).toBeNull();
    expect(summary.restricted).toEqual(['conversas']);
    expect(summary.blocks.crm?.conversionBp).toBe(6667);
  });

  it('fuso: o cliente cadastrado em 22/12 02:30 UTC é de 21/12 em Brasília (novo no período até 21/12); o de 01/12 02:30 UTC é de 30/11 (não)', async () => {
    const lastDay = await summaryOf(A, OWNER, [], { from: '2026-12-21', to: '2026-12-21' });
    expect(lastDay.blocks.clientes).toEqual({ totalCount: 5, newCount: 1 });
    const november = await summaryOf(A, OWNER, [], { from: '2026-11-30', to: '2026-11-30' });
    expect(november.blocks.clientes).toEqual({ totalCount: 5, newCount: 1 });
  });

  it('empresa B lê só os dela (RLS e filtro explícito): nenhum número da A aparece', async () => {
    const summary = await summaryOf(B, OWNER);
    expect(summary.blocks.clientes).toEqual({ totalCount: 2, newCount: 1 });
    expect(summary.blocks.crm).toEqual({ openCount: 0, wonCount: 1, lostCount: 0, conversionBp: 10_000, openValueCents: 0 });
    expect(summary.blocks.tarefas).toEqual({ totalCount: 1, openCount: 1, doneCount: 0, overdueCount: 1, highPriorityCount: 0 });
    expect(summary.blocks.produtos).toEqual({ totalCount: 1, activeCount: 1, productsCount: 1, servicesCount: 0 });
    expect(summary.blocks.conversas).toEqual({ totalCount: 1, pendingCount: 1, overdueCount: 0, resolvedCount: 0 });
    expect(summary.blocks.financeiro).toEqual({ receivedCents: 0, openCents: 777_700, overdueCents: 777_700, periodTitlesCount: 0 });
    expect(summary.blocks.caixa).toEqual({ salesCents: 99_900, salesCount: 1 });
  });
});
