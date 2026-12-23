import { randomInt, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/ledger.repository.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { titleVisibilityFor } from '../api/src/finance/ledger/title-visibility.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { metricLookupOf, postgresReportReadExecutor, reportRunContextOf, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';
import { postgresOperationalSummaryReader } from '../api/src/reports/indicators/operational-summary.reader.js';
import { OPERATIONAL_BLOCKS, summarizeOperational } from '../api/src/reports/indicators/operational-summary.service.js';
import { operationalLists } from '../api/src/reports/library/operational-lists.report.js';
import { operationalSummaryReport } from '../api/src/reports/library/operational-summary.report.js';
import { businessDateIn } from '../shared/src/report-period.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { AnyLibraryReport } from '../api/src/reports/engine/index.js';
import type { SummarizeOperationalInput } from '../api/src/reports/indicators/operational-summary.service.js';

/*
 * FIX-L1 (R-F6-33) no Postgres real, como dz23_app com RLS forçado: as listas da antiga página de Relatórios e "todo o período".
 * Relógio = o do banco (a conta não paga entra pelo dia em que foi criada, e o banco grava esse dia). Dados SINTETICOS.
 *
 * Empresa A: pago 30000 (há 10 dias) e 9900 (há 400 dias), os dois no vencimento (sem multa nem juros), aberto 15000 e a pagar 40000 (criados hoje); baixa estornada
 * de 7000 (volta a aberto). Caixa: 12000 com 3 itens (sem unidade), 8000 com 1 item (U1) e uma cancelada. Empresa B: nunca aparece.
 * Empresa C (outro inquilino): volume.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type Scope = { tenantId: string; companyId: string };
const TZ = 'America/Sao_Paulo';
const NOW = new Date();
const TODAY = businessDateIn(NOW, TZ);
const back = (days: number): string => new Date(Date.parse(`${TODAY}T12:00:00.000Z`) - days * 86_400_000).toISOString().slice(0, 10);
const LAST_30 = { preset: 'personalizado', from: back(29), to: TODAY };
const ACTOR = 'u-ana';
const VOLUME = 60_000;
const ledgerActor: FinanceActor = { actorId: ACTOR, access: 'system', via: 'api' };

const profile = (grants: Array<[string, boolean]>, isOwner = false, scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }): EffectiveAccess => ({
  profileId: 'perfil-SINTETICO', profileName: 'Perfil SINTETICO', isOwner, scopes,
  grants: grants.map(([resource, ownOnly]) => ({ resource, actions: ['view'], ownOnly })) as EffectiveAccess['grants'],
});
const OWNER = profile([], true);
const SOURCES = ['customers', 'sales', 'tasks', 'products', 'inbox', 'finance_receivables', 'finance_payables', 'pos'];
const MEMBER = profile(SOURCES.map((resource) => [resource, false]));
const OWN = profile(SOURCES.map((resource) => [resource, true]));

const lookup = metricLookupOf(METRIC_CATALOG);
const ALL = [operationalSummaryReport, ...operationalLists] as unknown as AnyLibraryReport[];
const reportOf = (key: string) => ALL.find((report) => report.key === key)!;

describeWithDatabase('FIX-L1: listas operacionais e "todo o período" no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let A: Scope;
  let B: Scope;
  let C: Scope;
  let unit = '';

  async function insert(scope: Scope, table: string, values: Record<string, unknown>, unitId: unknown = values.business_unit_id): Promise<string> {
    const id = randomUUID();
    const row = { id, tenant_id: scope.tenantId, company_id: scope.companyId, ...values };
    await adminCompanyScope(admin, scope);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [typeof unitId === 'string' ? unitId : '']);
    const columns = Object.keys(row);
    await admin.query(`INSERT INTO public.${table} (${columns.map((name) => `"${name}"`).join(', ')}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`, Object.values(row));
    return id;
  }
  const party = (scope: Scope) => insert(scope, 'parties', { kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO Ltda', document_kind: 'cnpj',
    document_value: `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`, owner_id: ACTOR, created_by: 'teste:fixl1', updated_by: 'teste:fixl1' });
  const task = (scope: Scope, data: Record<string, unknown>) => insert(scope, 'workspace_records', { resource: 'tasks', data: JSON.stringify({ title: 'Tarefa SINTETICO', ownerId: ACTOR, ...data }) });

  async function board(scope: Scope) {
    const pipeline = await insert(scope, 'crm_pipelines', { name: 'Funil SINTETICO', created_by: 'teste:fixl1' });
    const stage = (kind: string, position: number) => insert(scope, 'crm_stages', { pipeline_id: pipeline, name: `Etapa ${kind} SINTETICO`, position, kind, created_by: 'teste:fixl1' });
    const stages = { aberta: await stage('aberta', 0), ganha: await stage('ganha', 1), perdida: await stage('perdida', 2) };
    return (status: keyof typeof stages, value: string, extra: Record<string, unknown> = {}) => insert(scope, 'crm_opportunities', {
      pipeline_id: pipeline, stage_id: stages[status], title: `Oportunidade ${status} SINTETICO`, contact_name: 'Bia SINTETICO', value, owner_id: ACTOR, status,
      lost_reason: status === 'perdida' ? 'Preço SINTETICO' : null, won_at: status === 'ganha' ? NOW : null, lost_at: status === 'perdida' ? NOW : null, ...extra,
    });
  }

  async function sale(scope: Scope, businessUnitId: string | null, totalCents: number, items: number, status = 'concluida'): Promise<{ shift: string; terminal: string }> {
    const terminal = await insert(scope, 'pos_terminals', { business_unit_id: businessUnitId, name: 'Caixa SINTETICO', code: `L1-${randomUUID().slice(0, 6).toUpperCase()}`, created_by: 'teste:fixl1', updated_by: 'teste:fixl1' });
    const shift = await insert(scope, 'pos_cash_registers', { business_unit_id: businessUnitId, terminal_id: terminal, operator: 'Operador SINTETICO', status: 'fechado', initial_amount: 0, initial_amount_cents: 0, opened_at: NOW, created_by: ACTOR });
    const reais = (totalCents / 100).toFixed(2);
    const id = await insert(scope, 'pos_sales', { business_unit_id: businessUnitId, register_id: shift, terminal_id: terminal, vendor: null, discount: 0, subtotal: reais, total: reais, status,
      discount_cents: 0, subtotal_cents: totalCents, total_cents: totalCents, change_cents: 0, created_at: NOW });
    for (let index = 0; index < items; index += 1) {
      await insert(scope, 'pos_sale_items', { sale_id: id, product_id: `p-${index}`, name: `Item ${index} SINTETICO`, unit_price: 1, quantity: 2, discount: 0, unit_price_cents: 100, discount_cents: 0 }, businessUnitId);
    }
    return { shift, terminal };
  }

  let shiftA: { shift: string; terminal: string };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '30000' })));
    [A, B] = (await createTenantWithCompanies(admin, 'fixl1', 2)).scopes as [Scope, Scope];
    [C] = (await createTenantWithCompanies(admin, 'fixl1v', 1)).scopes as [Scope];
    unit = await createBusinessUnit(admin, A, 'U1');

    // Financeiro pelo serviço da F3, como em produção.
    for (const scope of [A, B]) await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    const setup = new DrizzleFinanceSetupRepository();
    const service = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    const run = <T>(scope: Scope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
    const title = async (scope: Scope, client: string, input: { direction?: 'receber' | 'pagar'; cents: number; due: string; owner?: string; description: string }) => (await run(scope, (tx) => service.createDocument(tx, ledgerActor, scope, {
      direction: input.direction ?? 'receber', partyId: client, description: input.description, competenceDate: input.due, origin: 'manual', ownerId: input.owner ?? ACTOR,
      allocations: [{ categoryId: defaultCategoryId(scope, input.direction === 'pagar' ? 'aluguel' : 'servicos'), amountCents: input.cents }],
      installments: [{ dueDate: input.due, amountCents: input.cents }], idempotencyKey: `l1-${randomUUID()}`,
    }))).installments[0]!.id;
    const account = (await run(A, (tx) => setup.saveBankAccount(tx, A, { name: 'Conta SINTETICO', kind: 'corrente', openingDate: '2020-01-01', openingBalanceCents: 0 }, ACTOR))).id;
    const settle = (installmentId: string, paidOn: string) => run(A, (tx) => service.settle(tx, ledgerActor, A, { installmentId, paidOn, bankAccountId: account, method: 'pix', source: 'manual', idempotencyKey: `l1-${randomUUID()}` }));
    const client = await party(A);
    await settle(await title(A, client, { cents: 30_000, due: back(10), description: 'Pago há 10 dias SINTETICO' }), back(10));
    await settle(await title(A, client, { cents: 9_900, due: back(400), description: 'Pago há 400 dias SINTETICO' }), back(400));
    await title(A, client, { cents: 15_000, due: back(20), owner: 'u-outro', description: 'Vencido SINTETICO' });
    await title(A, client, { cents: 40_000, due: TODAY, direction: 'pagar', owner: 'u-outro', description: 'Aluguel SINTETICO' });
    const reversed = await title(A, client, { cents: 7_000, due: back(5), owner: 'u-outro', description: 'Estornado SINTETICO' });
    const paid = await settle(reversed, back(3));
    await run(A, (tx) => service.reverseSettlement(tx, ledgerActor, A, { settlementId: paid.settlement.id, reason: 'Estorno SINTETICO', idempotencyKey: `l1-${randomUUID()}` }));
    await title(B, await party(B), { cents: 777_700, due: TODAY, description: 'Título da B SINTETICO' });

    const opportunityA = await board(A);
    await opportunityA('aberta', '1000.00');
    await opportunityA('aberta', '500.50', { owner_id: 'u-outro' });
    await opportunityA('ganha', '300.00');
    await opportunityA('perdida', '100.00', { lost_at: `${back(300)}T12:00:00Z` });
    await opportunityA('aberta', '9999.00', { is_demo: true });
    await (await board(B))('aberta', '777.00');

    await task(A, { title: 'Antiga SINTETICO', status: 'Pendente', priority: 'high', owner: 'Ana SINTETICO', dueAt: back(1) });
    await task(A, { title: 'Feita SINTETICO', status: 'Concluída', priority: 'Baixa', dueAt: TODAY, ownerId: 'u-outro' });
    await task(A, { title: 'Demonstração SINTETICO', status: 'Pendente', __demo: true });
    await task(B, { title: 'Tarefa da B SINTETICO', status: 'Pendente' });

    await createCatalogProduct(admin, A, { name: 'Pão SINTETICO' });
    await createCatalogProduct(admin, B, { name: 'Item da B SINTETICO' });

    for (const scope of [A, B]) {
      const queue = await insert(scope, 'inbox_queues', { name: 'Fila SINTETICO' });
      const conversation = (values: Record<string, unknown>) => insert(scope, 'inbox_conversations', { queue_id: queue, channel: 'web_chat', customer_name: `Contato ${scope === A ? 'A' : 'B'} SINTETICO`, ...values });
      const past = new Date(NOW.getTime() - 3_600_000);
      const future = new Date(NOW.getTime() + 3_600_000);
      await conversation({ status: 'open', first_response_due_at: past, assignee_actor_id: ACTOR });
      if (scope === B) continue;
      await conversation({ status: 'assigned', first_response_due_at: past, first_responded_at: past, resolution_due_at: future });
      await conversation({ status: 'pending' });
      await conversation({ status: 'resolved', resolution_due_at: past });
    }

    shiftA = await sale(A, null, 12_000, 3);
    await sale(A, unit, 8_000, 1);
    await sale(A, null, 5_000, 2, 'cancelada');
    await sale(B, null, 99_900, 1);
    await insert(B, 'workspace_records', { resource: 'modules', data: JSON.stringify({ recordType: 'module_state', moduleId: 'pos', enabled: false }) });

    // Volume (empresa C): datas espalhadas por 10 anos.
    await adminCompanyScope(admin, C);
    const scopeSql = [C.tenantId, C.companyId, VOLUME];
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_at, updated_at, created_by, updated_by)
      SELECT gen_random_uuid(), $1, $2, 'pj', ARRAY['customer'], 'Cliente ' || n || ' SINTETICO', 'u-ana', now() - (n % 3650) * interval '1 day', now(), 'teste:fixl1', 'teste:fixl1' FROM generate_series(1, $3::int) AS n`, scopeSql);
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data)
      SELECT gen_random_uuid(), $1, $2, 'tasks', jsonb_build_object('title', 'Tarefa ' || n || ' SINTETICO', 'status', CASE WHEN n % 2 = 0 THEN 'done' ELSE 'Pendente' END, 'priority', 'Alta', 'dueAt', '2020-01-01', 'ownerId', 'u-ana')
        FROM generate_series(1, $3::int) AS n`, scopeSql);
    const opportunityC = await board(C);
    const first = await opportunityC('ganha', '1.00', { won_at: `${back(3_700)}T12:00:00Z` });
    await admin.query(`INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, title, value, owner_id, status, won_at)
      SELECT gen_random_uuid(), o.tenant_id, o.company_id, o.pipeline_id, o.stage_id, 'Ganha ' || n || ' SINTETICO', 1, 'u-ana', 'ganha', now() - (n % 3650) * interval '1 day'
        FROM public.crm_opportunities AS o, generate_series(1, $2::int) AS n WHERE o.id = $1`, [first, VOLUME]);
    for (const table of ['parties', 'workspace_records', 'crm_opportunities']) await admin.query(`ANALYZE public.${table}`);
  }, 300_000);

  // O razão é só-inserção e o inquilino é aleatório: o banco descartável é apagado no fim da tarefa (limpar.ps1).
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  const scopeOf = (scope: Scope, access: EffectiveAccess, units: string[] = []) =>
    reportScopeOf({ ...scope, actorId: ACTOR, access, memberBusinessUnitIds: units, timeZone: TZ, now: NOW });
  const run = (scope: Scope, key: string, access = OWNER, options: { units?: string[]; query?: Record<string, unknown> } = {}) =>
    runReport(reportOf(key), scopeOf(scope, access, options.units), { ...LAST_30, ...options.query }, { executor: postgresReportReadExecutor(database), now: () => NOW, metricLookup: lookup });
  const summary = (scope: Scope, access: EffectiveAccess, period: SummarizeOperationalInput['period'], extra: Partial<SummarizeOperationalInput> = {}, units: string[] = []) => {
    const reportScope = scopeOf(scope, access, units);
    return postgresReportReadExecutor(database).run({ ...scope, businessUnitIds: reportScope.businessUnitIds, statementTimeoutMs: 15_000 },
      (snapshot) => summarizeOperational({ ctx: reportRunContextOf(reportScope, snapshot, NOW), period, enabledBlocks: new Set(OPERATIONAL_BLOCKS), reader: postgresOperationalSummaryReader, ...extra }));
  };
  const rowsOf = async (...args: Parameters<typeof run>) => (await run(...args)).rows as Array<Record<string, unknown>>;

  it('contas do período: a paga pelo dia da baixa, as demais pela criação; a estornada volta a aberta; conferência zerada', async () => {
    const result = await run(A, 'contas_do_periodo');
    expect((result.rows as Array<Record<string, unknown>>).map((row) => [row.descricao, row.situacao, row.valorCents, row.emAbertoCents, row.pagoEm, row.tipo])).toEqual([
      ['Vencido SINTETICO', 'Vencida', 15_000, 15_000, null, 'A receber'],
      ['Pago há 10 dias SINTETICO', 'Paga', 30_000, 0, back(10), 'A receber'],
      ['Estornado SINTETICO', expect.stringMatching(/^(Vencida|Aberta)$/u), 7_000, 7_000, null, 'A receber'],
      ['Aluguel SINTETICO', 'Aberta', 40_000, 40_000, null, 'A pagar'],
    ]);
    expect(result.totals.operacional_faturas_periodo).toBe(4);
    expect(result.reconciliation).toEqual([expect.objectContaining({ reportCents: 92_000, sourceCents: 92_000, differenceCents: 0 })]);
  });

  it('cada lista tem os mesmos totais e a mesma quantidade de linhas que o resumo operacional, para dono, membro e "só os seus"', async () => {
    for (const [access, units] of [[OWNER, []], [MEMBER, []], [MEMBER, [unit]], [OWN, [unit]]] as Array<[EffectiveAccess, string[]]>) {
      const expected = await summary(A, access, { from: LAST_30.from, to: LAST_30.to }, {}, units);
      const blocks = expected.blocks;
      const total = async (key: string) => (await run(A, key, access, { units })).page?.total;
      expect(await total('contas_do_periodo')).toBe(blocks.financeiro!.periodTitlesCount);
      expect(await total('tarefas')).toBe(blocks.tarefas!.totalCount);
      expect(await total('catalogo_itens')).toBe(blocks.produtos!.totalCount);
      expect(await total('atendimentos')).toBe(blocks.conversas!.totalCount);
      expect(await total('vendas_do_caixa')).toBe(blocks.caixa!.salesCount);
      expect((await run(A, 'vendas_do_caixa', access, { units })).totals.totalCents).toBe(blocks.caixa!.salesCents);
      expect((await run(A, 'oportunidades', access, { units })).totals).toMatchObject({ operacional_funil_aberto: blocks.crm!.openValueCents, operacional_conversao_crm_bp: blocks.crm!.conversionBp });
      for (const key of ['contas_do_periodo', 'oportunidades', 'vendas_do_caixa']) {
        for (const line of (await run(A, key, access, { units })).reconciliation) expect(line.differenceCents, key).toBe(0);
      }
    }
  });

  it('contas: a visibilidade é a da lista de títulos (centro de custo restrito sem rateio visível → nada; "só os seus" → só as da Ana)', async () => {
    const restricted = profile([['finance_receivables', false], ['finance_payables', false]], false, { bankAccountIds: 'all', costCenterIds: [randomUUID()] });
    expect((await run(A, 'contas_do_periodo', restricted)).page?.total).toBe(0);
    const everything = { from: '2000-01-01', to: TODAY };
    for (const access of [MEMBER, OWN, restricted, profile([['finance_receivables', false]])]) {
      let expected = 0;
      for (const direction of ['receber', 'pagar'] as const) {
        const view = titleVisibilityFor(ACTOR, access, direction);
        if (view) expected += (await database.withTenantScope(A, (tx) => new DrizzleFinanceLedgerRepository().listTitles(tx, A, { direction, today: TODAY, page: 1, pageSize: 1 }, view))).total;
      }
      expect((await summary(A, access, everything)).blocks.financeiro?.periodTitlesCount, JSON.stringify(access.grants)).toBe(expected);
    }
  });

  it('caixa: "Itens" por venda, cancelada fora, unidade e filtros de turno e terminal', async () => {
    expect((await rowsOf(A, 'vendas_do_caixa')).map((row) => [row.data, row.itens, row.totalCents, row.vendedor]).sort((a, b) => Number(b[2]) - Number(a[2])))
      .toEqual([[TODAY, 3, 12_000, 'Operador SINTETICO'], [TODAY, 1, 8_000, 'Operador SINTETICO']]);
    expect((await rowsOf(A, 'vendas_do_caixa', MEMBER)).map((row) => row.itens)).toEqual([3]);
    for (const query of [{ turnoId: shiftA.shift }, { terminalId: shiftA.terminal }]) {
      const filtered = await run(A, 'vendas_do_caixa', OWNER, { query });
      expect(filtered.totals).toEqual({ totalCents: 12_000, itens: 3, operacional_caixa_vendas_quantidade: 1 });
      expect(filtered.reconciliation).toEqual([]);
    }
    expect((await run(A, 'vendas_do_caixa', OWNER, { query: { vendedorId: 'u-outro' } })).page?.total).toBe(0);
  });

  it('oportunidades na ordem do quadro, tarefas da mais nova, atendimentos com o prazo certo', async () => {
    expect((await rowsOf(A, 'oportunidades')).map((row) => [row.situacao, row.valorCents, row.contato])).toEqual(expect.arrayContaining([
      ['Aberta', 100_000, 'Bia SINTETICO'], ['Aberta', 50_050, 'Bia SINTETICO'], ['Ganha', 30_000, 'Bia SINTETICO'], ['Perdida', 10_000, 'Bia SINTETICO'],
    ]));
    expect((await rowsOf(A, 'oportunidades')).map((row) => row.situacao)).toEqual(['Aberta', 'Aberta', 'Ganha', 'Perdida']);
    expect((await rowsOf(A, 'tarefas')).map((row) => [row.titulo, row.prioridade, row.situacao, row.atrasada])).toEqual([
      ['Feita SINTETICO', 'Baixa', 'Concluída', 'Não'], ['Antiga SINTETICO', 'Alta', 'Pendente', 'Sim'],
    ]);
    // Respondida antes do prazo vencer vale o prazo da solução; sem prazo e resolvida nunca estouram.
    expect((await run(A, 'atendimentos')).totals).toEqual({ operacional_conversas_total: 4, operacional_conversas_pendentes: 3, operacional_conversas_atrasadas: 1, operacional_conversas_resolvidas: 1 });
  });

  it('empresa B: nada da A em nenhuma lista; o caixa desligado some do resumo', async () => {
    for (const key of ['contas_do_periodo', 'oportunidades', 'tarefas', 'catalogo_itens', 'atendimentos', 'vendas_do_caixa']) {
      expect((await run(B, key)).page?.total, key).toBe(1);
    }
    const areas = (await rowsOf(B, 'resumo_operacional')).map((row) => row.area);
    expect(areas).toContain('Financeiro');
    expect(areas).not.toContain('Caixa (PDV)');
    expect((await rowsOf(A, 'resumo_operacional')).map((row) => row.area)).toContain('Caixa (PDV)');
  });

  it('"todo o período": começa na baixa mais antiga que a pessoa vê e inclui o que os 366 dias deixavam de fora', async () => {
    const all = await summary(A, OWNER, 'todo_o_periodo');
    expect(all).toMatchObject({ allTime: true, period: { from: back(400), to: TODAY } });
    expect(all.blocks.financeiro).toMatchObject({ receivedCents: 39_900, periodTitlesCount: 5 });
    expect(all.blocks.crm).toMatchObject({ wonCount: 1, lostCount: 1, conversionBp: 5_000 });
    // Sem o financeiro, o começo é o da oportunidade perdida: a data do que a pessoa não vê não vaza.
    expect((await summary(A, profile([['sales', false]]), 'todo_o_periodo')).period.from).toBe(back(300));
  });

  it('FIX-F6-W6: "todo o período" começa no primeiro registro que a PESSOA vê: a data do que é de outro, de outro centro ou de outra unidade não aparece', async () => {
    const since = async (access: EffectiveAccess, units: string[] = []) => (await summary(A, access, 'todo_o_periodo', {}, units)).period.from;
    const at = (days: number) => `${back(days)}T12:00:00Z`;
    // De outra pessoa e mais antigos que tudo o que a Ana vê.
    await insert(A, 'parties', { kind: 'pj', roles: ['customer'], name: 'Cliente de outro SINTETICO', owner_id: 'u-outro', created_at: at(900), created_by: 'teste:fixf6w6', updated_by: 'teste:fixf6w6' });
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, title, value, owner_id, status, won_at)
      SELECT gen_random_uuid(), o.tenant_id, o.company_id, o.pipeline_id, o.stage_id, 'Ganha de outro SINTETICO', 1, 'u-outro', 'ganha', $2::timestamptz
        FROM public.crm_opportunities AS o WHERE o.company_id = $1 AND o.status = 'ganha' LIMIT 1`, [A.companyId, at(800)]);
    await admin.query("UPDATE public.pos_sales SET created_at = $2::timestamptz WHERE company_id = $1 AND status = 'cancelada'", [A.companyId, at(700)]);
    expect(await since(OWNER)).toBe(back(900));
    expect(await since(MEMBER)).toBe(back(900));
    // "Só os seus": o cliente e a oportunidade da Ana são de hoje e de 300 dias; a venda cancelada não entra no número, então não puxa a data.
    expect(await since(profile([['customers', true]]))).toBe(TODAY);
    expect(await since(profile([['sales', true]]))).toBe(back(300));
    expect(await since(profile([['pos', false]]))).toBe(TODAY);
    // Financeiro: só o que o perfil vê. As baixas de 400 e 10 dias são da Ana; num centro de custo que não tem nada, não há data nenhuma.
    expect(await since(profile([['finance_receivables', true]]))).toBe(back(400));
    expect(await since(profile([['finance_receivables', false]], false, { bankAccountIds: 'all', costCenterIds: [randomUUID()] }))).toBe(TODAY);
  });

  it(`volume: ${VOLUME} clientes, ${VOLUME} tarefas e ${VOLUME} oportunidades em 10 anos respondem dentro do limite, com resposta de tamanho fixo`, async () => {
    const startedAt = performance.now();
    const all = await summary(C, OWNER, 'todo_o_periodo', { timeBudgetMs: 15_000 });
    const elapsed = Math.round(performance.now() - startedAt);
    console.info(`FIX-L1 volume: resumo de todo o período em ${elapsed} ms, ${JSON.stringify(all).length} caracteres`);
    expect(all.period.from).toBe(back(3_700));
    expect(all.blocks.clientes).toEqual({ totalCount: VOLUME, newCount: VOLUME });
    expect(all.blocks.tarefas).toEqual({ totalCount: VOLUME, openCount: VOLUME / 2, doneCount: VOLUME / 2, overdueCount: VOLUME / 2, highPriorityCount: VOLUME });
    expect(all.blocks.crm?.wonCount).toBe(VOLUME + 1);
    expect(elapsed).toBeLessThan(15_000);
    expect(JSON.stringify(all).length).toBeLessThan(10_000);
  }, 60_000);

  it('volume com tempo curto: o resumo inteiro para no limite com 503 REPORT_TIMEOUT, e a conexão volta boa', async () => {
    const startedAt = performance.now();
    await expect(summary(C, OWNER, 'todo_o_periodo', { timeBudgetMs: 25 })).rejects.toMatchObject({ code: 'REPORT_TIMEOUT', statusCode: 503 });
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    expect((await summary(A, OWNER, 'todo_o_periodo')).allTime).toBe(true);
  }, 60_000);

  it('volume: baixar na hora mais de 5.000 linhas → 422 com a próxima ação, sem gerar arquivo; a página 100 continua respondendo', async () => {
    const stored: string[] = [];
    const service = new ReportExportService({
      backend: new InMemoryReportExportBackend(), clock: () => NOW, metricLookup: lookup, reports: ALL, executor: postgresReportReadExecutor(database),
      storage: { putObject: async ({ key }) => { stored.push(key); }, deleteObject: async () => undefined, createSignedDownloadUrl: async () => 'https://armazenamento.sintetico.test/' },
    });
    const sink: AuditSink = { record: async () => undefined, recordInTransaction: async () => undefined };
    const context = { scope: scopeOf(C, OWNER), audit: { sink, request: { id: 'req-SINTETICO' } } };
    await expect(service.exportNow(context, { kind: 'biblioteca', reportKey: 'tarefas' }, LAST_30, 'csv')).rejects.toMatchObject({ code: 'REPORT_EXPORT_TOO_LARGE_SYNC', statusCode: 422 });
    expect(stored).toEqual([]);
    const page = await run(C, 'tarefas', OWNER, { query: { page: '100', pageSize: '500' } });
    expect(page.rows).toHaveLength(500);
    expect(new Set((page.rows as Array<{ id: string }>).map((row) => row.id)).size).toBe(500);
  }, 60_000);
});
