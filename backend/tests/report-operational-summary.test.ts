import { afterEach, describe, expect, it, vi } from 'vitest';

import { operationalSummaryRouteAccess } from '../api/src/access-control/route-inventory/f6-indicadores.js';
import { registerOperationalSummaryRoutes } from '../api/src/plugins/reports-operational-summary.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { OPERATIONAL_METRICS } from '../api/src/reports/catalog/metrics/operacional.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import {
  OPERATIONAL_BLOCKS, OPERATIONAL_SOURCE_TARGETS, isTaskOverdue, summarizeOperational,
} from '../api/src/reports/indicators/operational-summary.service.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { OperationalSummaryPluginDependencies } from '../api/src/plugins/reports-operational-summary.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { OperationalReadScope, OperationalSummaryReader, OperationalTaskRecord } from '../api/src/reports/indicators/operational-summary.reader.js';
import type { OperationalBlockKey } from '../api/src/reports/indicators/operational-summary.service.js';
import type { ReportRunContext } from '../api/src/reports/types.js';

/*
 * F6-I1 (REQ-F6-009, REQ-F6-038, REQ-F6-041): resumo operacional calculado no SERVIDOR (substitui os cartões que a página
 * Relatórios soma no navegador). Dados SINTETICOS; "hoje" da empresa = 2026-12-21 (America/Sao_Paulo).
 *
 * Correção com ruling (README da I1): a conversão do CRM é ganhas ÷ (ganhas + perdidas) do período. O navegador dividia
 * as ganhas por TODAS as oportunidades, inclusive as abertas: 2 ganhas, 1 perdida e 2 abertas davam 40 % (4000 bp); o
 * certo é 66,67 % (6667 bp).
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const AS_OF = new Date('2026-12-21T14:59:59.000Z');
const PERIOD = { from: '2026-11-22', to: '2026-12-21' };
const URL = '/api/reports/indicators/operational-summary';
const PALAVRAS_EM_INGLES = /\b(the|is|was|not|already|required|invalid)\b/iu;

const grant = (resource: string, ownOnly = false) => ({ resource, actions: ['view'], ownOnly }) as EffectiveAccess['grants'][number];
const profile = (grants: EffectiveAccess['grants'], isOwner = false, scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }): EffectiveAccess =>
  ({ profileId: 'perfil-SINTETICO', profileName: 'Perfil SINTETICO', isOwner, grants, scopes });
const OWNER = profile([], true);
const EVERY_SOURCE = profile(['customers', 'sales', 'tasks', 'products', 'inbox', 'finance_receivables', 'pos'].map((resource) => grant(resource)));
const NO_INBOX = profile(['customers', 'sales', 'tasks', 'products', 'finance_receivables', 'pos'].map((resource) => grant(resource)));

function context(access: EffectiveAccess, businessUnitIds: string[] | null = null): ReportRunContext {
  return {
    tx: { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction,
    tenantId: 'tenant-SINTETICO', companyId: 'empresa-a-SINTETICO', actorId: 'pessoa-SINTETICO', access, businessUnitIds,
    timeZone: 'America/Sao_Paulo', today: '2026-12-21', generatedAt: NOW.toISOString(), dataAsOf: AS_OF.toISOString(),
  };
}

const task = (id: string, status: string, dueAt: unknown, ownerId = 'pessoa-SINTETICO', priority: unknown = 'Média'): OperationalTaskRecord => ({ id, status, priority, dueAt, ownerId });

/** Leitor de memória: o cenário do plano (5 oportunidades no período: 2 ganhas, 1 perdida, 2 abertas). */
function fakeReader(overrides: Partial<OperationalSummaryReader> = {}) {
  const calls: Array<{ method: string; owner: string | null | undefined; scope: OperationalReadScope }> = [];
  const reader: OperationalSummaryReader = {
    async customers(_tx, scope, ownerId) { calls.push({ method: 'customers', owner: ownerId, scope }); return { totalCount: 12, newCount: 3 }; },
    async opportunities(_tx, scope, ownerId) {
      calls.push({ method: 'opportunities', owner: ownerId, scope });
      return { openCount: 2, openValueCents: 150_000, wonCount: 2, lostCount: 1 };
    },
    async tasks(_tx, scope) {
      calls.push({ method: 'tasks', owner: undefined, scope });
      return [
        task('t1', 'Aberta', '2026-12-20'),
        task('t2', 'Aberta', '2026-12-21', 'pessoa-SINTETICO', 'Alta'),
        task('t3', 'Concluída', '2026-12-01', 'pessoa-SINTETICO', 'high'),
        task('t4', 'em andamento', '2026-12-21T14:00:00.000Z'),
        task('t5', 'aberta', '2026-12-21T16:00:00.000Z'),
        task('t6', 'aberta', ''),
      ];
    },
    async catalogItems(_tx, scope, ownerId) { calls.push({ method: 'catalogItems', owner: ownerId, scope }); return { totalCount: 10, activeCount: 7, productsCount: 6, servicesCount: 3 }; },
    async conversations(_tx, scope, assigneeId) { calls.push({ method: 'conversations', owner: assigneeId, scope }); return { totalCount: 9, pendingCount: 4, overdueCount: 1, resolvedCount: 5 }; },
    async receivables(_tx, scope) { calls.push({ method: 'receivables', owner: undefined, scope }); return { receivedCents: 30_000, openCents: 70_000, overdueCents: 15_000 }; },
    async periodTitlesCount(_tx, scope) { calls.push({ method: 'periodTitlesCount', owner: undefined, scope }); return 6; },
    async firstActivityDate(_tx, scope) { calls.push({ method: 'firstActivityDate', owner: undefined, scope }); return '2021-03-05'; },
    async limitTime() { calls.push({ method: 'limitTime', owner: undefined, scope: undefined as never }); },
    async posSales(_tx, scope, ownerId) { calls.push({ method: 'posSales', owner: ownerId, scope }); return { totalCents: 12_000, count: 2 }; },
    ...overrides,
  };
  return { reader, calls };
}

const ALL_BLOCKS = new Set<OperationalBlockKey>(OPERATIONAL_BLOCKS);

describe('F6-I1: regras do resumo operacional (serviço)', () => {
  it('conversão do CRM = ganhas ÷ (ganhas + perdidas) do período: 2 ganhas, 1 perdida, 2 abertas → 6667 bp, NÃO 4000', async () => {
    const { reader } = fakeReader();
    const summary = await summarizeOperational({ ctx: context(EVERY_SOURCE), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader });
    expect(summary.blocks.crm).toEqual({ openCount: 2, wonCount: 2, lostCount: 1, conversionBp: 6667, openValueCents: 150_000 });
    expect(summary.blocks.crm?.conversionBp).not.toBe(4000);
  });

  it('sem nenhuma oportunidade fechada no período a conversão é "sem base" (null), nunca 0 % nem infinito', async () => {
    const { reader } = fakeReader({ opportunities: async () => ({ openCount: 3, openValueCents: 0, wonCount: 0, lostCount: 0 }) });
    const summary = await summarizeOperational({ ctx: context(EVERY_SOURCE), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader });
    expect(summary.blocks.crm?.conversionBp).toBeNull();
  });

  it('tarefa atrasada pelo dia da empresa: prazo 2026-12-20 (data pura) e hoje 2026-12-21 → atrasada; prazo 2026-12-21 → não', () => {
    const clock = { today: '2026-12-21', nowMs: NOW.getTime() };
    expect(isTaskOverdue('2026-12-20', clock)).toBe(true);
    expect(isTaskOverdue('2026-12-21', clock)).toBe(false);
    expect(isTaskOverdue('2026-12-22', clock)).toBe(false);
    // Prazo com horário compara pelo instante; vazio, inválido ou dia que não existe nunca atrasa.
    expect(isTaskOverdue('2026-12-21T14:00:00.000Z', clock)).toBe(true);
    expect(isTaskOverdue('2026-12-21T16:00:00.000Z', clock)).toBe(false);
    for (const value of ['', '   ', 'amanhã', '2026-02-30', null, undefined, 42]) expect(isTaskOverdue(value, clock), String(value)).toBe(false);
  });

  it('tarefas: abertas = status não concluído (regra do Início); atrasadas pela regra acima', async () => {
    const { reader } = fakeReader();
    const summary = await summarizeOperational({ ctx: context(EVERY_SOURCE), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader });
    // t1 (data pura de ontem) e t4 (instante passado) atrasadas; t3 concluída não conta.
    expect(summary.blocks.tarefas).toEqual({ totalCount: 6, openCount: 5, doneCount: 1, overdueCount: 2, highPriorityCount: 2 });
  });

  it('tarefas com "só os seus": só as do próprio dono entram (mesmo filtro da lista de tarefas) e o resumo sai parcial', async () => {
    const { reader } = fakeReader({ tasks: async () => [task('t1', 'aberta', '2026-12-20', 'pessoa-SINTETICO'), task('t2', 'aberta', '2026-12-20', 'outra-pessoa-SINTETICO')] });
    const ownTasks = profile([grant('tasks', true)]);
    const summary = await summarizeOperational({ ctx: context(ownTasks), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader });
    expect(summary.blocks.tarefas).toEqual({ totalCount: 1, openCount: 1, doneCount: 0, overdueCount: 1, highPriorityCount: 0 });
    expect(summary.partial).toBe(true);
  });

  it('financeiro: recebido, em aberto e vencido do razão (os números do leitor, sem recálculo)', async () => {
    const { reader } = fakeReader();
    const summary = await summarizeOperational({ ctx: context(EVERY_SOURCE), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader });
    expect(summary.blocks.financeiro).toEqual({ receivedCents: 30_000, openCents: 70_000, overdueCents: 15_000, periodTitlesCount: 6 });
  });

  it('perfil sem conversas (inbox) → bloco de conversas null e "conversas" em restricted; o leitor nem é chamado', async () => {
    const { reader, calls } = fakeReader();
    const summary = await summarizeOperational({ ctx: context(NO_INBOX), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader });
    expect(summary.blocks.conversas).toBeNull();
    expect(summary.restricted).toEqual(['conversas']);
    expect(calls.map((call) => call.method)).not.toContain('conversations');
    expect(summary.metrics).not.toContain('operacional_conversas_pendentes');
  });

  it('módulo do CRM desligado → bloco ausente (não é "sem permissão") e o leitor não é chamado', async () => {
    const { reader, calls } = fakeReader();
    const enabled = new Set<OperationalBlockKey>(OPERATIONAL_BLOCKS.filter((block) => block !== 'crm'));
    const summary = await summarizeOperational({ ctx: context(OWNER), period: PERIOD, enabledBlocks: enabled, reader });
    expect(summary.blocks).not.toHaveProperty('crm');
    expect(summary.restricted).not.toContain('crm');
    expect(calls.map((call) => call.method)).not.toContain('opportunities');
  });

  it('"só os seus" em clientes, vendas, produtos, conversas e caixa vai ao leitor como dono (nunca "todos"); o dono da empresa vê tudo', async () => {
    const own = profile(['customers', 'sales', 'products', 'inbox', 'pos'].map((resource) => grant(resource, true)));
    const first = fakeReader();
    const ownSummary = await summarizeOperational({ ctx: context(own, ['11111111-1111-4111-8111-111111111111']), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader: first.reader });
    for (const method of ['customers', 'opportunities', 'catalogItems', 'conversations', 'posSales']) {
      expect(first.calls.find((call) => call.method === method)?.owner, method).toBe('pessoa-SINTETICO');
    }
    expect(ownSummary.partial).toBe(true);
    const second = fakeReader();
    const ownerSummary = await summarizeOperational({ ctx: context(OWNER), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader: second.reader });
    for (const call of second.calls.filter((item) => item.method !== 'tasks' && item.method !== 'receivables' && item.method !== 'periodTitlesCount')) expect(call.owner, call.method).toBeNull();
    expect(ownerSummary.partial).toBe(false);
    expect(ownerSummary.restricted).toEqual([]);
  });

  it('caixa: membro sem unidade lê com a lista VAZIA (só vendas sem unidade), nunca "todas"', async () => {
    const { reader, calls } = fakeReader();
    await summarizeOperational({ ctx: context(EVERY_SOURCE, []), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader });
    expect(calls.find((call) => call.method === 'posSales')?.scope.businessUnitIds).toEqual([]);
  });

  it('o resumo traz período, fuso, "gerado em", "dados até", métricas do catálogo com a base de cada uma e limitações', async () => {
    const { reader } = fakeReader();
    const summary = await summarizeOperational({ ctx: context(OWNER), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader });
    expect(summary).toMatchObject({ period: PERIOD, timeZone: 'America/Sao_Paulo', today: '2026-12-21', generatedAt: NOW.toISOString(), dataAsOf: AS_OF.toISOString() });
    expect(summary.blocks.clientes).toEqual({ totalCount: 12, newCount: 3 });
    expect(summary.blocks.produtos).toEqual({ totalCount: 10, activeCount: 7, productsCount: 6, servicesCount: 3 });
    expect(summary.blocks.conversas).toEqual({ totalCount: 9, pendingCount: 4, overdueCount: 1, resolvedCount: 5 });
    expect(summary.blocks.caixa).toEqual({ salesCents: 12_000, salesCount: 2 });
    const keys = OPERATIONAL_METRICS.map((metric) => metric.key).sort();
    expect([...summary.metrics].sort()).toEqual(keys);
    for (const key of summary.metrics) expect(summary.metricBases[key], key).toBe(OPERATIONAL_METRICS.find((metric) => metric.key === key)!.basis);
    expect(summary.metricBases.operacional_recebido).toBe('caixa');
    expect(summary.metricBases.operacional_contas_a_receber_em_aberto).toBe('posicao');
    expect(summary.limitations.length).toBeGreaterThan(0);
  });
});

describe('FIX-L1 (R-F6-33): indicadores e períodos que a tela antiga tinha', () => {
  it('tarefas: Total, Concluídas e Alta prioridade ("Alta", "high" e "urgent"), sem mudar abertas e atrasadas', async () => {
    const { reader } = fakeReader({ tasks: async () => [
      task('a', 'Pendente', '', 'x', 'Alta'), task('b', 'done', '', 'x', 'urgent'), task('c', 'Concluída', '', 'x', 'Baixa'), task('d', 'Em andamento', '', 'x', undefined),
    ] });
    const summary = await summarizeOperational({ ctx: context(OWNER), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader });
    expect(summary.blocks.tarefas).toEqual({ totalCount: 4, openCount: 2, doneCount: 2, overdueCount: 0, highPriorityCount: 2 });
  });

  it('financeiro: a contagem de faturas lê só as direções que a pessoa vê (a pagar negado não entra)', async () => {
    const seen: unknown[] = [];
    const { reader } = fakeReader({ periodTitlesCount: async (_tx, _scope, views) => { seen.push(views); return 3; } });
    await summarizeOperational({ ctx: context(EVERY_SOURCE), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader });
    expect(seen).toEqual([{ receber: { costCenterIds: 'all', bankAccountIds: 'all' }, pagar: null }]);
  });

  it('"todo o período": começa no primeiro registro das fontes que a pessoa vê e termina hoje', async () => {
    const asked: string[][] = [];
    const { reader, calls } = fakeReader({ firstActivityDate: async (_tx, _scope, blocks) => { asked.push([...blocks]); return '2021-03-05'; } });
    const summary = await summarizeOperational({ ctx: context(NO_INBOX), period: 'todo_o_periodo', enabledBlocks: ALL_BLOCKS, reader });
    expect(summary).toMatchObject({ allTime: true, period: { from: '2021-03-05', to: '2026-12-21' } });
    expect(asked).toEqual([['clientes', 'crm', 'financeiro', 'caixa']]);
    expect(calls.find((call) => call.method === 'opportunities')?.scope.period).toEqual({ from: '2021-03-05', to: '2026-12-21' });
  });

  it('"todo o período" sem nenhum registro, ou com o primeiro no futuro, vira só hoje', async () => {
    for (const first of [null, '2027-01-10']) {
      const { reader } = fakeReader({ firstActivityDate: async () => first });
      const summary = await summarizeOperational({ ctx: context(OWNER), period: 'todo_o_periodo', enabledBlocks: ALL_BLOCKS, reader });
      expect(summary.period).toEqual({ from: '2026-12-21', to: '2026-12-21' });
    }
  });

  it('tempo-limite TOTAL: cada fonte recebe só o tempo que sobrou; acabou → REPORT_TIMEOUT, sem ler o resto', async () => {
    const limits: number[] = [];
    let elapsed = 0;
    const { reader, calls } = fakeReader({
      limitTime: async (_tx, ms) => { limits.push(ms); },
      customers: async () => { elapsed = 600; return { totalCount: 0, newCount: 0 }; },
      opportunities: async () => { elapsed = 1_000; return { openCount: 0, openValueCents: 0, wonCount: 0, lostCount: 0 }; },
    });
    await expect(summarizeOperational({ ctx: context(OWNER), period: PERIOD, enabledBlocks: ALL_BLOCKS, reader, timeBudgetMs: 1_000, elapsedMs: () => elapsed }))
      .rejects.toMatchObject({ code: 'REPORT_TIMEOUT', statusCode: 503 });
    expect(limits).toEqual([1_000, 400]);
    expect(calls.map((call) => call.method)).not.toContain('tasks');
  });
});
describe('F6-I1: métricas do resumo operacional no catálogo', () => {
  it('cada métrica tem origem, fórmula, base e limitações; o catálogo com elas passa no validateCatalog', () => {
    expect(OPERATIONAL_METRICS.length).toBeGreaterThanOrEqual(14);
    const withOwn = [...METRIC_CATALOG.filter((metric) => !OPERATIONAL_METRICS.some((own) => own.key === metric.key)), ...OPERATIONAL_METRICS];
    expect(validateCatalog(withOwn)).toEqual([]);
    for (const metric of OPERATIONAL_METRICS) {
      expect(metric.domain, metric.key).toBe('operacional');
      expect(metric.estimate, metric.key).toBe(false);
      expect(metric.limitations.join(' '), metric.key).not.toMatch(PALAVRAS_EM_INGLES);
    }
  });

  it('a conversão do catálogo escreve a fórmula correta (ganhas ÷ (ganhas + perdidas)), em pontos-base, e diz que abertas ficam fora', () => {
    const conversion = OPERATIONAL_METRICS.find((metric) => metric.key === 'operacional_conversao_crm_bp')!;
    expect(conversion).toMatchObject({ unit: 'pontos_base', basis: 'emissao' });
    expect(conversion.formula).toMatch(/ganhas\s*÷\s*\(ganhas \+ perdidas\)/u);
    expect(conversion.limitations.join(' ')).toMatch(/abertas/u);
  });

  it('recebido é caixa, em aberto e vencido são posição (GOAL §9: não são sinônimos)', () => {
    const byKey = new Map(OPERATIONAL_METRICS.map((metric) => [metric.key, metric]));
    expect(byKey.get('operacional_recebido')).toMatchObject({ unit: 'centavos', basis: 'caixa' });
    expect(byKey.get('operacional_contas_a_receber_em_aberto')).toMatchObject({ unit: 'centavos', basis: 'posicao' });
    expect(byKey.get('operacional_contas_a_receber_vencidas')).toMatchObject({ unit: 'centavos', basis: 'posicao' });
    expect(byKey.get('operacional_recebido')!.label).not.toMatch(/receita/iu);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Rota
 * ---------------------------------------------------------------------------------------------- */

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

type BuildOptions = NonNullable<Parameters<typeof buildTestApp>[1]>;

async function buildFixture(access: EffectiveAccess, options: { disabled?: string[] } = {}) {
  const executorCalls: unknown[] = [];
  const executor: ReportReadExecutor = {
    async run(input, work) {
      executorCalls.push(input);
      return work({ tx: { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction, dataAsOf: AS_OF });
    },
  };
  const moduleAccess = new InMemoryWorkspaceModuleAccessService(new Set(['trace', 'fiscal']));
  // O CRM é módulo do núcleo no app de teste (não desliga); o "módulo ligado" da rota é injetado para provar o bloco ausente.
  const disabled = new Set(options.disabled ?? []);
  const moduleScopes: Array<{ tenantId: string; companyId: string }> = [];
  const moduleEnabled = async (scope: { tenantId: string; companyId: string }, moduleId: string) => {
    moduleScopes.push({ tenantId: scope.tenantId, companyId: scope.companyId });
    return !disabled.has(moduleId);
  };
  const { reader } = fakeReader();
  const deps: OperationalSummaryPluginDependencies = { executor, reader, now: () => NOW, timeZoneOf: async () => 'America/Sao_Paulo', moduleEnabled };
  const members = accessTestMemberData();
  const buildOptions: BuildOptions & { reportsOperationalSummary?: OperationalSummaryPluginDependencies } = { ...members, moduleAccess, reportsOperationalSummary: deps };
  const context = await buildTestApp({}, buildOptions);
  // Antes da junção do app de teste a rota é registrada à mão (depois dela, `buildTestApp` já registra com `deps`).
  if (!context.app.hasRoute({ method: 'GET', url: URL })) await registerOperationalSummaryRoutes(context.app, deps);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async () => access);
  fixtures.push({ close: () => context.close() });
  return { app: context.app, get: (url: string) => sendAs(context.app, 'admin-1', { method: 'GET', url }), executorCalls, moduleScopes };
}

describe('F6-I1: rota GET /api/reports/indicators/operational-summary', () => {
  it('o fragmento de acesso cobre a rota: perfil sem nenhuma fonte → 403 (nega); fontes = as dos blocos', () => {
    expect(operationalSummaryRouteAccess.name).toBe('f6-indicadores');
    expect(Object.keys(operationalSummaryRouteAccess.routes)).toEqual([`GET ${URL}`]);
    const decision = operationalSummaryRouteAccess.routes[`GET ${URL}`]!;
    expect(decision).toMatchObject({ kind: 'profile', probe: 'deny' });
    const checks = decision.kind === 'profile' ? decision.checks.map(([resource, action]) => `${resource}:${action}`).sort() : [];
    expect(checks).toEqual(OPERATIONAL_SOURCE_TARGETS.map((target) => `${target.resource}:${target.action}`).sort());
    expect(checks).toEqual(['customers:view', 'finance_receivables:view', 'inbox:view', 'pos:view', 'products:view', 'sales:view', 'tasks:view']);
  });

  it('sem sessão → 401', async () => {
    const { app } = await buildFixture(OWNER);
    const response = await app.inject({ method: 'GET', url: URL });
    expect(response.statusCode).toBe(401);
  });

  it('perfil que não vê nenhuma fonte, com consulta inválida (from=lixo) → 403 ANTES da consulta e sem nenhuma leitura', async () => {
    const { get, executorCalls } = await buildFixture(EMPTY_ACCESS);
    const response = await get(`${URL}?preset=personalizado&from=lixo&to=lixo&campo=x`);
    expect(response.statusCode, response.body).toBe(403);
    expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
    expect(executorCalls).toHaveLength(0);
  });

  it('companyId de outra empresa → 403 WORKSPACE_RECORD_COMPANY_DENIED', async () => {
    const { get, executorCalls } = await buildFixture(OWNER);
    const response = await get(`${URL}?companyId=empresa-b-SINTETICO`);
    expect(response.statusCode, response.body).toBe(403);
    expect(errorCode(response.body)).toBe('WORKSPACE_RECORD_COMPANY_DENIED');
    expect(executorCalls).toHaveLength(0);
  });

  it('consulta fora do formato → 400 REPORT_QUERY_INVALID; período impossível → 422; longo demais (367 dias) → 422', async () => {
    const { get } = await buildFixture(OWNER);
    const unknown = await get(`${URL}?campo=x`);
    expect(unknown.statusCode, unknown.body).toBe(400);
    expect(errorCode(unknown.body)).toBe('REPORT_QUERY_INVALID');
    const impossible = await get(`${URL}?preset=personalizado&from=2026-12-21&to=2026-12-01`);
    expect(impossible.statusCode, impossible.body).toBe(422);
    expect(errorCode(impossible.body)).toBe('REPORT_PERIOD_INVALID');
    const tooLong = await get(`${URL}?preset=personalizado&from=2025-01-01&to=2026-01-02`);
    expect(tooLong.statusCode, tooLong.body).toBe(422);
    expect(errorCode(tooLong.body)).toBe('REPORT_PERIOD_TOO_LONG');
    expect(JSON.parse(tooLong.body).error.message).not.toMatch(PALAVRAS_EM_INGLES);
  });

  it('dono: 200 com os blocos; padrão = últimos 30 dias no fuso da empresa; uma transação de leitura com as unidades "todas"', async () => {
    const { get, executorCalls } = await buildFixture(OWNER);
    const response = await get(URL);
    expect(response.statusCode, response.body).toBe(200);
    const summary = JSON.parse(response.body).data.summary;
    expect(summary.period).toEqual(PERIOD);
    expect(summary.blocks.crm.conversionBp).toBe(6667);
    expect(summary.blocks.financeiro).toEqual({ receivedCents: 30_000, openCents: 70_000, overdueCents: 15_000, periodTitlesCount: 6 });
    expect(executorCalls).toEqual([expect.objectContaining({ businessUnitIds: 'all' })]);
  });

  it('módulo do CRM desligado → bloco ausente; perfil sem conversas → null + restricted (mesma resposta 200)', async () => {
    const { get, moduleScopes } = await buildFixture(NO_INBOX, { disabled: ['crm'] });
    const response = await get(`${URL}?preset=mes_atual`);
    expect(response.statusCode, response.body).toBe(200);
    expect(moduleScopes.length).toBeGreaterThan(0);
    for (const scope of moduleScopes) expect(scope).toEqual({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY });
    const summary = JSON.parse(response.body).data.summary;
    expect(summary.period).toEqual({ from: '2026-12-01', to: '2026-12-21' });
    expect(summary.blocks).not.toHaveProperty('crm');
    expect(summary.blocks.conversas).toBeNull();
    expect(summary.restricted).toEqual(['conversas']);
  });

  it('FIX-L1: últimos 90 dias, último ano (365 dias) e todo o período são aceitos só por esta rota', async () => {
    const { get } = await buildFixture(OWNER);
    const periodOf = async (preset: string) => {
      const response = await get(`${URL}?preset=${preset}`);
      expect(response.statusCode, response.body).toBe(200);
      const { period, allTime } = JSON.parse(response.body).data.summary;
      return { ...period, allTime };
    };
    expect(await periodOf('ultimos_90_dias')).toEqual({ from: '2026-09-23', to: '2026-12-21', allTime: false });
    expect(await periodOf('ultimo_ano')).toEqual({ from: '2025-12-22', to: '2026-12-21', allTime: false });
    expect(await periodOf('todo_o_periodo')).toEqual({ from: '2021-03-05', to: '2026-12-21', allTime: true });
    expect(errorCode((await get(`${URL}?preset=desde_sempre`)).body)).toBe('REPORT_QUERY_INVALID');
  });
});
