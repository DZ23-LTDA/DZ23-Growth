import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { reportsLibraryRouteAccess } from '../api/src/access-control/route-inventory/f6-relatorios-biblioteca.js';
import { registerReportsLibraryRoutes } from '../api/src/plugins/reports-library.js';
import { ReportEngineError, buildReportResult, metricLookupOf, reportFiltersSchema } from '../api/src/reports/engine/index.js';
import { REPORTS_LIBRARY } from '../api/src/reports/library/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import {
  ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, presetAllows, sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { AccessResource, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportsLibraryPluginDependencies } from '../api/src/plugins/reports-library.js';
import type { AnyLibraryReport, ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { LibraryReport, ReportRunContext } from '../api/src/reports/types.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F6-B2 (REQ-F6-012, REQ-F6-024, REQ-F6-028, REQ-F6-029, REQ-F6-045): rotas da biblioteca e do catálogo no app de teste,
 * com o relatório de teste `sintetico_teste` (só aqui; a lista real começa vazia) e um catálogo de teste. Pipeline:
 * sessão (401) → empresa da sessão (403) → RBAC → perfil (403 ANTES de ler a consulta) → chave/acesso/módulo (o mesmo
 * 404) → consulta (400/422) → uma transação de leitura (memória aqui; Postgres na integração). Dados SINTETICOS.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const AS_OF = new Date('2026-12-21T14:59:59.000Z');
const UNIT_1 = '11111111-1111-4111-8111-111111111111';
const LIB = '/api/reports/library';
const METRICS = '/api/reports/metrics';
const PALAVRAS_EM_INGLES = /\b(the|is|was|not|already|required|invalid)\b/iu;

const metric = (key: string, label: string, resource: AccessResource): MetricDefinition => ({
  key, label, unit: 'centavos', basis: 'emissao', origin: { tables: ['tabela_sintetica'], columns: ['valor_cents'] }, formula: `Σ ${label}`,
  refresh: 'tempo_real_na_consulta', limitations: ['Nenhuma conhecida.'], revealedBy: [{ resource, action: 'view' }], estimate: false, domain: 'teste',
});
const CATALOGO = [
  metric('sintetico_valor', 'Valor SINTETICO', 'reports'),
  metric('sintetico_vendas', 'Vendas SINTETICO', 'sales'),
  metric('sintetico_caixa', 'Caixa SINTETICO', 'pos'),
];
const lookup = metricLookupOf(CATALOGO);
const filtros = reportFiltersSchema({ cliente: z.string().max(40).optional() });

const contexts: Array<{ key: string; ctx: ReportRunContext }> = [];

function relatorio(key: string, module: string, resource: AccessResource, metricKey: string): LibraryReport<z.infer<typeof filtros>, { id: string }> {
  return {
    key, title: `Relatório ${key} SINTETICO`, module,
    access: (actorId, access) => decideAccess(actorId, access, { resource, action: 'view' }),
    filters: filtros,
    async run(ctx, f) {
      contexts.push({ key, ctx });
      const total = f.period.from >= '2026-12-01' ? 12_000 : 10_000;
      return buildReportResult(ctx, {
        reportKey: key, title: `Relatório ${key} SINTETICO`, period: f.period,
        columns: [{ key: 'valor', label: 'Valor', kind: 'centavos', metricKey }], rows: [{ id: 'linha-1' }], page: { page: f.page, pageSize: f.pageSize, total: 1 },
        totals: { valor: total }, reconciliation: [{ label: 'Total × fonte', reportCents: total, sourceCents: total, differenceCents: 0, source: 'tabela_sintetica' }],
        metrics: [metricKey], limitations: ['Dados SINTETICOS.'],
      }, lookup);
    },
  };
}

function companyWideReceivables(actorId: string, access: EffectiveAccess) {
  const decision = decideAccess(actorId, access, { resource: 'finance_receivables', action: 'view' });
  if (!decision.allowed || access.isOwner) return decision;
  const grants = access.grants.filter((grant) => grant.resource === 'finance_receivables' && grant.actions.includes('view'));
  return grants.every((grant) => grant.ownOnly) ? { allowed: false as const, code: 'ACCESS_OWN_ONLY' as const } : decision;
}

/** `sintetico_teste` (relatórios: ver), `sintetico_vendas` (vendas: ver, módulo do CRM) e `sintetico_caixa` (PDV, módulo DESLIGADO). */
const REPORTS: AnyLibraryReport[] = [
  relatorio('sintetico_teste', 'reports', 'reports', 'sintetico_valor'),
  relatorio('sintetico_vendas', 'crm', 'sales', 'sintetico_vendas'),
  relatorio('sintetico_caixa', 'pos', 'pos', 'sintetico_caixa'),
  // Como a DRE: soma a empresa inteira — contas a receber: ver SEM "só os seus" (com "só os seus" → 403 ACCESS_OWN_ONLY).
  { ...relatorio('sintetico_dre', 'finance', 'finance_receivables', 'sintetico_valor'), access: companyWideReceivables },
];

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return { profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

type BuildOptions = NonNullable<Parameters<typeof buildTestApp>[1]>;

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  contexts.length = 0;
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { empty?: boolean; executor?: ReportReadExecutor } = {}) {
  const executorCalls: unknown[] = [];
  const executor: ReportReadExecutor = options.executor ?? {
    async run(input, work) {
      executorCalls.push(input);
      return work({ tx: { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction, dataAsOf: AS_OF });
    },
  };
  const deps: ReportsLibraryPluginDependencies = {
    reports: REPORTS, executor, now: () => NOW, timeZoneOf: async () => 'America/Sao_Paulo', metricCatalog: CATALOGO,
  };
  const moduleAccess = new InMemoryWorkspaceModuleAccessService(new Set(['trace', 'fiscal']));
  moduleAccess.disable({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY }, 'pos');
  const members = accessTestMemberData();
  // Todos na unidade 1, menos o vendedor (sem unidade): o dono vê todas por ser dono.
  const businessUnitMemberships = ACCESS_TEST_MEMBER_IDS.filter((id) => id !== 'vendedor-1')
    .map((actorId) => ({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_1, actorId, status: 'ACTIVE' as const }));
  // Depois da junção, `buildTestApp` recebe `reportsLibrary` e registra as rotas com a biblioteca de teste; antes dela, o teste registra à mão.
  const buildOptions: BuildOptions & { reportsLibrary?: ReportsLibraryPluginDependencies } = {
    ...members, moduleAccess, reportsLibrary: deps,
    membershipFallbackData: {
      ...members.membershipFallbackData, businessUnitMemberships,
      tenantMemberships: members.membershipFallbackData.tenantMemberships.map((membership) => ({ ...membership, role: 'operator' as const })),
    },
  };
  const context = await buildTestApp({}, buildOptions);
  if (!context.app.hasRoute({ method: 'GET', url: LIB })) await registerReportsLibraryRoutes(context.app, deps);
  await context.app.ready();
  const forRequest = vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = (request.actor?.id ?? '') as AccessTestMember;
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id);
  });
  fixtures.push({ close: () => context.close() });
  const get = (actor: AccessTestMember, url: string) => sendAs(context.app, actor, { method: 'GET', url });
  return { app: context.app, get, executorCalls, forRequest };
}

describe('F6-B2: fragmento de acesso e lista da biblioteca', () => {
  it('o fragmento cobre as quatro rotas (lista filtrada; executar e métrica por registro; catálogo nega)', () => {
    expect(reportsLibraryRouteAccess.name).toBe('f6-relatorios-biblioteca');
    expect(Object.keys(reportsLibraryRouteAccess.routes).sort()).toEqual([
      `GET ${LIB}`, `GET ${LIB}/:key`, `GET ${METRICS}`, `GET ${METRICS}/:key`,
    ]);
    expect(reportsLibraryRouteAccess.routes[`GET ${LIB}`]).toMatchObject({ kind: 'profile', probe: 'filter', checks: [['reports', 'view']] });
    expect(reportsLibraryRouteAccess.routes[`GET ${LIB}/:key`]).toMatchObject({ kind: 'profile', probe: 'record', checks: [['reports', 'view']] });
    expect(reportsLibraryRouteAccess.routes[`GET ${METRICS}`]).toMatchObject({ kind: 'profile', probe: 'deny', checks: [['reports', 'view']] });
    expect(reportsLibraryRouteAccess.routes[`GET ${METRICS}/:key`]).toMatchObject({ kind: 'profile', probe: 'record', checks: [['reports', 'view']] });
  });

  it('a biblioteca real só tem os relatórios da Parte C que entraram pelas junções (W2: compras; W3: cmv, contratos, DRE, fluxo, vendas, estoque; W4: indicadores; W5: movimentações de estoque; FIX-L1: o resumo e as listas da página antiga) e a lista de teste passa na conferência', async () => {
    expect(REPORTS_LIBRARY.map((report) => report.key)).toEqual(['compras', 'cmv', 'contratos', 'dre_gerencial', 'fluxo_caixa', 'vendas', 'estoque', 'movimentacoes_estoque', 'indicadores',
      'resumo_operacional', 'contas_do_periodo', 'oportunidades', 'tarefas', 'catalogo_itens', 'atendimentos', 'vendas_do_caixa']);
    expect(Object.isFrozen(REPORTS_LIBRARY)).toBe(true);
    const { app } = await buildFixture();
    await expect(registerReportsLibraryRoutes(app, { reports: [REPORTS[0]!, REPORTS[0]!] })).rejects.toThrow('REPORT_LIBRARY_DUPLICATE');
  });

  it('a lista mostra só o que a pessoa pode abrir e cujo módulo está ligado (PDV desligado some até para o dono)', async () => {
    const { get } = await buildFixture();
    for (const member of ACCESS_TEST_MEMBER_IDS) {
      const response = await get(member, LIB);
      expect(response.statusCode, member).toBe(200);
      const keys = response.json().data.items.map((item: { key: string }) => item.key);
      const expected = [
        ...(presetAllows(member, 'reports', 'view') ? ['sintetico_teste'] : []),
        ...(presetAllows(member, 'sales', 'view') ? ['sintetico_vendas'] : []),
        ...(companyWideReceivables(member, preset(member)).allowed ? ['sintetico_dre'] : []),
      ];
      expect(keys, member).toEqual(expected);
      expect(keys, member).not.toContain('sintetico_caixa');
      expect(response.json().data.items[0] ?? {}, member).not.toHaveProperty('run');
    }
    const owner = await get('dono-1', LIB);
    expect(owner.json().data.items).toEqual([
      { key: 'sintetico_teste', title: 'Relatório sintetico_teste SINTETICO', module: 'reports' },
      { key: 'sintetico_vendas', title: 'Relatório sintetico_vendas SINTETICO', module: 'crm' },
      { key: 'sintetico_dre', title: 'Relatório sintetico_dre SINTETICO', module: 'finance' },
    ]);
  });

  it('perfil sem nenhuma concessão recebe a lista vazia (não 403) e nada é executado', async () => {
    const { get, executorCalls } = await buildFixture({ empty: true });
    const response = await get('admin-1', LIB);
    expect(response.statusCode).toBe(200);
    expect(response.json().data.items).toEqual([]);
    expect(executorCalls).toHaveLength(0);
  });
});

describe('F6-B2: executar um relatório da biblioteca', () => {
  it('sem sessão → 401 em todas as rotas', async () => {
    const { app } = await buildFixture();
    for (const url of [LIB, `${LIB}/sintetico_teste`, METRICS, `${METRICS}/sintetico_valor`]) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(401);
    }
  });

  it('perfil sem acesso a nenhum relatório, com consulta inválida (from=lixo) → 403 (não 400), antes de qualquer leitura', async () => {
    const { get, executorCalls } = await buildFixture({ empty: true });
    for (const url of [`${LIB}/sintetico_teste?preset=personalizado&from=lixo`, `${LIB}/nao_existe?pageSize=999`, `${LIB}/sintetico_teste?lixo=1`]) {
      const response = await get('admin-1', url);
      expect(response.statusCode, url).toBe(403);
      expect(errorCode(response.body), url).toBe('ACCESS_ACTION_DENIED');
      expect(response.json().error.message).not.toMatch(PALAVRAS_EM_INGLES);
    }
    expect(executorCalls).toHaveLength(0);
  });

  it('companyId de outra empresa → 403 WORKSPACE_RECORD_COMPANY_DENIED antes da consulta, em todas as rotas', async () => {
    const { get, executorCalls } = await buildFixture();
    for (const url of [`${LIB}?companyId=company-2`, `${LIB}/sintetico_teste?companyId=company-2&from=lixo`, `${METRICS}?companyId=company-2`, `${METRICS}/sintetico_valor?companyId=company-2`]) {
      const response = await get('dono-1', url);
      expect(response.statusCode, url).toBe(403);
      expect(errorCode(response.body), url).toBe('WORKSPACE_RECORD_COMPANY_DENIED');
      expect(response.json().error.message).not.toMatch(PALAVRAS_EM_INGLES);
    }
    expect(executorCalls).toHaveLength(0);
    expect((await get('dono-1', `${LIB}/sintetico_teste?companyId=${ACCESS_TEST_COMPANY}`)).statusCode).toBe(200);
  });

  it(':key inexistente, :key sem acesso e :key de módulo desligado → o MESMO 404 REPORT_NOT_FOUND (não revela que existe)', async () => {
    const { get, executorCalls } = await buildFixture();
    // O vendedor abre `sintetico_vendas`, mas não `sintetico_teste` (sem relatórios: ver).
    const unknown = await get('vendedor-1', `${LIB}/nao_existe?from=lixo`);
    const denied = await get('vendedor-1', `${LIB}/sintetico_teste?from=lixo`);
    const disabled = await get('dono-1', `${LIB}/sintetico_caixa`);
    for (const response of [unknown, denied, disabled]) {
      expect(response.statusCode).toBe(404);
      expect(response.json().error).toMatchObject({ code: 'REPORT_NOT_FOUND', message: unknown.json().error.message });
      expect(response.json().error.message).not.toMatch(PALAVRAS_EM_INGLES);
    }
    expect(Object.keys(denied.json().error.details ?? {})).toEqual(Object.keys(unknown.json().error.details ?? {}));
    expect(executorCalls).toHaveLength(0);
  });

  it('fonte restrita ("só os seus" numa fonte da empresa inteira, como a DRE) → 403 ACCESS_OWN_ONLY antes da consulta; sem a ação → 404', async () => {
    const { get, executorCalls } = await buildFixture();
    const ownOnly = await get('vendedor-1', `${LIB}/sintetico_dre?preset=personalizado&from=lixo`);
    expect(ownOnly.statusCode).toBe(403);
    expect(ownOnly.json().error.code).toBe('ACCESS_OWN_ONLY');
    expect(ownOnly.json().error.message).not.toMatch(PALAVRAS_EM_INGLES);
    const withoutAction = await get('atendente-1', `${LIB}/sintetico_dre?from=lixo`);
    expect(withoutAction.statusCode).toBe(404);
    expect(errorCode(withoutAction.body)).toBe('REPORT_NOT_FOUND');
    expect((await get('contador-1', `${LIB}/sintetico_dre`)).statusCode).toBe(200);
    expect(executorCalls).toHaveLength(1);
  });

  it('dono executa: envelope com período, fuso, retrato, métricas, conferência e comparação; unidades: dono = todas, sem unidade = lista vazia', async () => {
    const { get, executorCalls } = await buildFixture();
    const response = await get('dono-1', `${LIB}/sintetico_teste?preset=mes_atual&comparison=periodo_anterior&cliente=Ana`);
    expect(response.statusCode).toBe(200);
    expect(response.json().data.report).toMatchObject({
      reportKey: 'sintetico_teste', period: { from: '2026-12-01', to: '2026-12-21' }, timeZone: 'America/Sao_Paulo',
      generatedAt: NOW.toISOString(), dataAsOf: AS_OF.toISOString(), metrics: ['sintetico_valor'], metricBases: { sintetico_valor: 'emissao' },
      totals: { valor: 12_000 }, comparison: { mode: 'periodo_anterior', period: { from: '2026-11-10', to: '2026-11-30' } },
      totalsComparison: { valor: { currentCents: 12_000, previousCents: 10_000, deltaCents: 2_000, percentBp: 2_000 } },
      reconciliation: [{ differenceCents: 0 }], page: { page: 1, pageSize: 50, total: 1 },
    });
    expect(executorCalls).toEqual([{ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitIds: 'all', statementTimeoutMs: 15_000 }]);
    expect(contexts.map((item) => item.ctx.businessUnitIds)).toEqual([null, null]);
    contexts.length = 0;
    expect((await get('vendedor-1', `${LIB}/sintetico_vendas`)).statusCode).toBe(200);
    expect((await get('leitura-1', `${LIB}/sintetico_teste`)).statusCode).toBe(200);
    expect(contexts.map((item) => [item.key, item.ctx.businessUnitIds])).toEqual([['sintetico_vendas', []], ['sintetico_teste', [UNIT_1]]]);
    expect(executorCalls.slice(1)).toEqual([
      expect.objectContaining({ businessUnitIds: [] }), expect.objectContaining({ businessUnitIds: [UNIT_1] }),
    ]);
  });

  it('consulta de quem tem acesso: página 501 → 400 REPORT_PAGE_INVALID; período lixo → 422; campo desconhecido → 400 REPORT_QUERY_INVALID (tudo em português)', async () => {
    const { get, executorCalls } = await buildFixture();
    const cases: Array<[string, number, string]> = [
      [`${LIB}/sintetico_teste?pageSize=501`, 400, 'REPORT_PAGE_INVALID'],
      [`${LIB}/sintetico_teste?preset=personalizado&from=lixo&to=2026-12-01`, 422, 'REPORT_PERIOD_INVALID'],
      [`${LIB}/sintetico_teste?preset=personalizado&from=2025-01-01&to=2026-01-02`, 422, 'REPORT_PERIOD_TOO_LONG'],
      [`${LIB}/sintetico_teste?lixo=1`, 400, 'REPORT_QUERY_INVALID'],
      [`${LIB}/sintetico_teste?comparison=semestre`, 400, 'REPORT_QUERY_INVALID'],
    ];
    for (const [url, status, code] of cases) {
      const response = await get('dono-1', url);
      expect(response.statusCode, url).toBe(status);
      expect(errorCode(response.body), url).toBe(code);
      expect(response.json().error.message, url).not.toMatch(PALAVRAS_EM_INGLES);
    }
    expect(executorCalls).toHaveLength(0);
  });

  it('tempo-limite estourado → 503 REPORT_TIMEOUT com a mensagem em português', async () => {
    const executor: ReportReadExecutor = { run: async () => { throw new ReportEngineError('REPORT_TIMEOUT', { statementTimeoutMs: 15_000 }); } };
    const { get } = await buildFixture({ executor });
    const response = await get('dono-1', `${LIB}/sintetico_teste`);
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toMatchObject({ code: 'REPORT_TIMEOUT', message: 'O relatório demorou demais. Escolha um período menor ou menos filtros.' });
  });
});

describe('F6-B2: catálogo de métricas', () => {
  it('relatórios: ver → todas; sem relatórios: ver → só as métricas que o perfil revela; sem nada → 403', async () => {
    const { get } = await buildFixture();
    const keysOf = async (member: AccessTestMember) => (await get(member, METRICS)).json().data.items.map((item: { key: string }) => item.key);
    expect(await keysOf('dono-1')).toEqual(['sintetico_valor', 'sintetico_vendas', 'sintetico_caixa']);
    expect(await keysOf('financeiro-1')).toEqual(['sintetico_valor', 'sintetico_vendas', 'sintetico_caixa']);
    expect(await keysOf('vendedor-1')).toEqual(['sintetico_vendas', 'sintetico_caixa']);
    expect(await keysOf('atendente-1')).toEqual(['sintetico_vendas']);
    const one = await get('vendedor-1', `${METRICS}/sintetico_vendas`);
    expect(one.statusCode).toBe(200);
    expect(one.json().data.metric).toMatchObject({ key: 'sintetico_vendas', basis: 'emissao', formula: 'Σ Vendas SINTETICO', limitations: ['Nenhuma conhecida.'] });
    const hidden = await get('vendedor-1', `${METRICS}/sintetico_valor`);
    const unknown = await get('vendedor-1', `${METRICS}/nao_existe`);
    for (const response of [hidden, unknown]) {
      expect(response.statusCode).toBe(404);
      expect(response.json().error).toMatchObject({ code: 'REPORT_METRIC_NOT_FOUND', message: unknown.json().error.message });
    }
    const empty = await buildFixture({ empty: true });
    for (const url of [METRICS, `${METRICS}/sintetico_valor`]) {
      const response = await empty.get('admin-1', url);
      expect(response.statusCode, url).toBe(403);
      expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
    }
  });
});
