import { afterEach, describe, expect, it, vi } from 'vitest';

import { customerHealthRouteAccess } from '../api/src/access-control/route-inventory/f6-saude-cliente.js';
import { registerCustomerHealthRoutes } from '../api/src/plugins/customer-health.js';
import {
  DEFAULT_HEALTH_SETTINGS, HEALTH_BANDS, HEALTH_SOURCES, bandOf, customerHealth, healthSettingsOf, weightedScore,
} from '../api/src/reports/indicators/customer-health.service.js';
import { reportRunContextOf, reportScopeOf } from '../api/src/reports/engine/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { CustomerHealthPluginDependencies } from '../api/src/plugins/customer-health.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { CustomerHealthReader, HealthConversationRecord, HealthTaskRecord } from '../api/src/reports/indicators/customer-health.reader.js';
import type { CustomerHealthQuery, HealthSource } from '../api/src/reports/indicators/customer-health.service.js';
import type { ReportRunContext } from '../api/src/reports/types.js';

/*
 * F6-I2 (REQ-F6-039, REQ-F6-038, REQ-F6-041): saúde do cliente calculada no SERVIDOR, sempre com o selo "Estimativa".
 * Contas fechadas à mão. Dados SINTETICOS; agora = 21/12/2026 12:00 em Brasília; pesos padrão 30/30/20/20.
 *
 *   A: 1 negócio ganho + conversa resolvida há 10 dias → engajamento 40+25+20+15 = 100; 3 parcelas, 1 vencida e 2 pagas →
 *      financeiro 80−25+10 = 65; atendimento 85; recência 100−2×10 = 80, menos 1 tarefa atrasada (10) = 70.
 *      (100×30 + 65×30 + 85×20 + 70×20) ÷ 100 = (3000+1950+1700+1400) ÷ 100 = 8050 ÷ 100 = 80,5 → 80 (empate vai ao par).
 *   B: nada, nem data de cadastro → 50 em tudo → 50.
 *   C: 2 parcelas vencidas → 80−50 = 30; cadastro há 10 dias → recência 90−0,5×10 = 85; o resto sem dado (50).
 *      (50×30 + 30×30 + 50×20 + 85×20) ÷ 100 = (1500+900+1000+1700) ÷ 100 = 51.
 *   Média: (80+50+51) ÷ 3 = 60,33 → 60.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const DAY = 86_400_000;
const URL = '/api/reports/indicators/customer-health';
const ME = 'pessoa-SINTETICO';
const A = 'cliente-a-SINTETICO';
const B = 'cliente-b-SINTETICO';
const C = 'cliente-c-SINTETICO';

const grant = (resource: string, ownOnly = false) => ({ resource, actions: ['view'], ownOnly }) as EffectiveAccess['grants'][number];
const profile = (grants: EffectiveAccess['grants'], isOwner = false, scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }): EffectiveAccess =>
  ({ profileId: 'perfil-SINTETICO', profileName: 'Perfil SINTETICO', isOwner, grants, scopes });
const OWNER = profile([], true);
const RESOURCES = ['customers', 'reports', 'sales', 'inbox', 'tasks', 'finance_receivables'];
const without = (...denied: string[]) => profile(RESOURCES.filter((resource) => !denied.includes(resource)).map((resource) => grant(resource)));

function context(access: EffectiveAccess): ReportRunContext {
  return {
    tx: { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction,
    tenantId: 'tenant-SINTETICO', companyId: 'empresa-a-SINTETICO', actorId: ME, access, businessUnitIds: null,
    timeZone: 'America/Sao_Paulo', today: '2026-12-21', generatedAt: NOW.toISOString(), dataAsOf: NOW.toISOString(),
  };
}

const conversation = (customerId: string, patch: Partial<HealthConversationRecord> = {}): HealthConversationRecord =>
  ({ id: `conversa-${customerId}`, customerId, status: 'Resolvida', updatedAtMs: NOW.getTime() - 10 * DAY, slaDueAt: undefined, ownerId: ME, ...patch });
const task = (customerId: string, dueAt: unknown, patch: Partial<HealthTaskRecord> = {}): HealthTaskRecord =>
  ({ id: `tarefa-${customerId}`, customerId, status: 'Aberta', dueAt, ownerId: ME, ...patch });

function fakeReader(overrides: Partial<CustomerHealthReader> = {}) {
  const calls: Array<{ method: string; owner?: string | null }> = [];
  const reader: CustomerHealthReader = {
    async customers(_tx, _scope, ownerId) {
      calls.push({ method: 'customers', owner: ownerId });
      return [
        { id: A, name: 'Ávila SINTETICO', createdAtMs: Date.parse('2026-01-01T12:00:00Z') },
        { id: B, name: 'Bruna SINTETICO', createdAtMs: null },
        { id: C, name: 'Caio SINTETICO', createdAtMs: NOW.getTime() - 10 * DAY },
      ];
    },
    async deals(_tx, _scope, ownerId) { calls.push({ method: 'deals', owner: ownerId }); return [{ customerId: A, dealCount: 1, won: true }]; },
    async receivables() {
      calls.push({ method: 'receivables' });
      return [{ customerId: A, titleCount: 3, overdueCount: 1, paidCount: 2 }, { customerId: C, titleCount: 2, overdueCount: 2, paidCount: 0 }];
    },
    async conversations() { calls.push({ method: 'conversations' }); return [conversation(A)]; },
    async tasks() { calls.push({ method: 'tasks' }); return [task(A, '2026-12-20')]; },
    async settings() { calls.push({ method: 'settings' }); return null; },
    ...overrides,
  };
  return { reader, calls };
}

const ALL_SOURCES = new Set<HealthSource>(HEALTH_SOURCES);
const QUERY: CustomerHealthQuery = { page: 1, pageSize: 50 };
const run = (access: EffectiveAccess, options: { reader?: CustomerHealthReader; query?: Partial<CustomerHealthQuery>; sources?: ReadonlySet<HealthSource> } = {}) =>
  customerHealth({ ctx: context(access), query: { ...QUERY, ...options.query }, enabledSources: options.sources ?? ALL_SOURCES, reader: options.reader ?? fakeReader().reader });
type Result = Awaited<ReturnType<typeof run>>;
const client = (result: Result, id: string) => result.items.find((item) => item.customerId === id)!;
const factor = (result: Result, id: string, key: string) => client(result, id).factors.find((item) => item.key === key)!;
const settings = (patch: Record<string, unknown>) => async () => ({
  recordType: 'health_score_settings', weights: { engajamento: 0.3, financeiro: 0.3, suporte: 0.2, recencia: 0.2 },
  thresholds: { critical: 25, atRisk: 50, neutral: 70, healthy: 85 }, overrides: {}, ...patch,
});

describe('F6-I2: conta da pontuação (pesos inteiros, NBR 5891)', () => {
  const values = (engajamento: number) => ({ engajamento, financeiro: 60, atendimento: 50, recencia: 40 });

  it('80/60/50/40 com pesos 30/30/20/20 → (2400+1800+1000+800) ÷ 100 = 60', () => {
    expect(weightedScore(values(80), { engajamento: 30, financeiro: 30, atendimento: 20, recencia: 20 })).toBe(60);
  });

  it('81/60/50/40 com pesos 25/25/25/25 → 5775 ÷ 100 = 57,75 → 58', () => {
    expect(weightedScore(values(81), { engajamento: 25, financeiro: 25, atendimento: 25, recencia: 25 })).toBe(58);
  });

  it('empate exato vai ao par: 58,5 → 58 e 59,5 → 60', () => {
    const half = { engajamento: 50, financeiro: 50, atendimento: 0, recencia: 0 };
    expect(weightedScore({ ...values(57), financeiro: 60 }, half)).toBe(58);
    expect(weightedScore({ ...values(59), financeiro: 60 }, half)).toBe(60);
  });

  it('pesos que não somam 100 continuam normalizados pela soma, como na tela: 30/30/20/0 → 5200 ÷ 80 = 65', () => {
    expect(weightedScore(values(80), { engajamento: 30, financeiro: 30, atendimento: 20, recencia: 0 })).toBe(65);
  });

  it('faixas com os limites de hoje (25/50/70/85)', () => {
    expect([0, 24, 25, 49, 50, 69, 70, 84, 85, 100].map((score) => bandOf(score, DEFAULT_HEALTH_SETTINGS.thresholds)))
      .toEqual(['critico', 'critico', 'em_risco', 'em_risco', 'neutro', 'neutro', 'saudavel', 'saudavel', 'promotor', 'promotor']);
  });
});

describe('F6-I2: configuração da empresa (health-score-settings)', () => {
  it('frações gravadas viram pesos inteiros (0,35 → 35); "suporte" gravado é o fator atendimento', () => {
    const read = healthSettingsOf({ recordType: 'health_score_settings', weights: { engajamento: 0.35, financeiro: 0.25, suporte: 0.55, recencia: 0.05 },
      thresholds: { critical: 10, atRisk: 20, neutral: 30, healthy: 40 }, overrides: { a: 81, b: 120, c: '90' } });
    expect(read.weights).toEqual({ engajamento: 35, financeiro: 25, atendimento: 55, recencia: 5 });
    expect(read.thresholds).toEqual({ critical: 10, atRisk: 20, neutral: 30, healthy: 40 });
    expect([...read.overrides]).toEqual([['a', 81]]);
  });

  it('sem registro, de outro tipo, com limites fora de ordem ou com todos os pesos zerados → padrão', () => {
    expect(healthSettingsOf(null)).toEqual(DEFAULT_HEALTH_SETTINGS);
    expect(healthSettingsOf({ recordType: 'outro', weights: { engajamento: 1 } })).toEqual(DEFAULT_HEALTH_SETTINGS);
    expect(healthSettingsOf({ recordType: 'health_score_settings', thresholds: { critical: 90, atRisk: 20, neutral: 30, healthy: 40 } }).thresholds).toEqual(DEFAULT_HEALTH_SETTINGS.thresholds);
    const zero = healthSettingsOf({ recordType: 'health_score_settings', weights: { engajamento: 0, financeiro: 0, suporte: 0, recencia: 0 } });
    expect(zero.weights).toEqual(DEFAULT_HEALTH_SETTINGS.weights);
    expect(zero.zeroWeights).toBe(true);
  });
});

describe('F6-I2: saúde do cliente (serviço)', () => {
  it('cenário à mão: A 80, B 50, C 51; do pior para o melhor; média 60; contagem por faixa', async () => {
    const result = await run(OWNER);
    expect(result.items.map((item) => [item.customerId, item.score, item.faixa])).toEqual([[B, 50, 'neutro'], [C, 51, 'neutro'], [A, 80, 'saudavel']]);
    expect(client(result, A).factors.map((item) => [item.key, item.value, item.weight])).toEqual([['engajamento', 100, 30], ['financeiro', 65, 30], ['atendimento', 85, 20], ['recencia', 70, 20]]);
    expect(client(result, C).factors.map((item) => item.value)).toEqual([50, 30, 50, 85]);
    expect(result.summary).toEqual({ customerCount: 3, averageScore: 60, faixas: { critico: 0, em_risco: 0, neutro: 2, saudavel: 1, promotor: 0 } });
    expect(result).toMatchObject({ total: 3, page: 1, pageSize: 50, restricted: [], partial: false, today: '2026-12-21', timeZone: 'America/Sao_Paulo' });
  });

  it('é sempre Estimativa, com as limitações escritas', async () => {
    const result = await run(OWNER);
    expect(result.estimate).toBe(true);
    expect(result.items.every((item) => item.estimate === true)).toBe(true);
    expect(result.limitations).toContain('Estimativa. Atendimento medido pelo prazo de resposta das conversas; o DZ23 não tem NPS.');
    expect(result.limitations).toContain('Fator sem dado vale 50 (neutro).');
  });

  it('cliente sem nenhum dado → 50 e as quatro limitações de fator neutro', async () => {
    const empty = client(await run(OWNER), B);
    expect(empty.score).toBe(50);
    expect(empty.factors.every((item) => item.neutral && item.value === 50)).toBe(true);
    expect(empty.limitations).toEqual([
      'Engajamento sem dado: vale 50 (neutro).', 'Financeiro sem dado: vale 50 (neutro).',
      'Atendimento sem dado: vale 50 (neutro).', 'Recência sem dado: vale 50 (neutro).',
    ]);
  });

  it.each([
    ['sem acesso a contas a receber', without('finance_receivables')],
    ['"só os seus" em contas a receber', profile([...without('finance_receivables').grants, grant('finance_receivables', true)])],
    ['centro de custo restrito', profile(without().grants, false, { bankAccountIds: 'all', costCenterIds: [] })],
  ])('%s → financeiro neutro, restricted, e a leitura nem acontece', async (_name, access) => {
    const { reader, calls } = fakeReader();
    const result = await run(access, { reader });
    expect(factor(result, A, 'financeiro')).toMatchObject({ value: 50, neutral: true, restricted: true });
    expect(result.restricted).toEqual(['financeiro']);
    expect(result.limitations.join(' ')).toMatch(/Financeiro fora do seu acesso/u);
    expect(calls.map((call) => call.method)).not.toContain('receivables');
    // (100×30 + 50×30 + 85×20 + 70×20) ÷ 100 = 7600 ÷ 100.
    expect(client(result, A).score).toBe(76);
  });

  it('sem acesso às conversas → atendimento neutro; recência volta à data de cadastro; nada das conversas é lido', async () => {
    const { reader, calls } = fakeReader();
    const result = await run(without('inbox'), { reader });
    expect(factor(result, A, 'atendimento')).toMatchObject({ value: 50, neutral: true, restricted: true });
    expect(factor(result, A, 'engajamento')).toMatchObject({ value: 75, restricted: true });
    expect(result.restricted).toEqual(['conversas']);
    expect(calls.map((call) => call.method)).not.toContain('conversations');
  });

  it('módulo desligado: a fonte não é lida, o fator fica neutro e não é tratado como falta de acesso', async () => {
    const { reader, calls } = fakeReader();
    const result = await run(OWNER, { reader, sources: new Set<HealthSource>(['vendas', 'conversas', 'tarefas']) });
    expect(factor(result, A, 'financeiro')).toMatchObject({ value: 50, neutral: true, restricted: false });
    expect(result.restricted).toEqual([]);
    expect(result.limitations.join(' ')).toMatch(/Módulo desligado: financeiro/u);
    expect(calls.map((call) => call.method)).not.toContain('receivables');
  });

  it('"só os seus": clientes e negócios vão ao leitor com o dono; conversa e tarefa de outra pessoa não contam; parcial', async () => {
    const { reader, calls } = fakeReader({
      conversations: async () => [conversation(A, { ownerId: 'outra-SINTETICO' })],
      tasks: async () => [task(A, '2026-12-20', { ownerId: 'outra-SINTETICO' })],
    });
    const result = await run(profile([grant('customers', true), grant('reports', true), grant('sales', true), grant('inbox', true), grant('tasks', true), grant('finance_receivables')]), { reader });
    expect(calls.filter((call) => 'owner' in call)).toEqual([{ method: 'customers', owner: ME }, { method: 'deals', owner: ME }]);
    expect(factor(result, A, 'atendimento').neutral).toBe(true);
    expect(result.partial).toBe(true);
  });

  it('atendimento: só conversa ABERTA com prazo passado estoura; sem prazo gravado não estoura; acima de 2 abertas desconta 5 cada', async () => {
    const past = '2026-12-21T14:00:00.000Z';
    const open = (id: string, slaDueAt?: string) => conversation(A, { id, status: 'Aberta', slaDueAt });
    const score = async (rows: HealthConversationRecord[]) => factor(await run(OWNER, { reader: fakeReader({ conversations: async () => rows }).reader }), A, 'atendimento').value;
    expect(await score([open('1', past)])).toBe(55);
    expect(await score([open('1')])).toBe(85);
    expect(await score([conversation(A, { slaDueAt: past })])).toBe(85);
    expect(await score([open('1'), open('2'), open('3'), open('4')])).toBe(75);
    expect(await score([open('1', past), open('2', past), open('3', past)])).toBe(0);
  });

  it('tarefa: atrasa pelo dia da empresa; concluída, prazo de hoje e data que não existe não descontam', async () => {
    const recency = async (row: HealthTaskRecord) => factor(await run(OWNER, { reader: fakeReader({ tasks: async () => [row] }).reader }), A, 'recencia').value;
    expect(await recency(task(A, '2026-12-20'))).toBe(70);
    expect(await recency(task(A, '2026-12-21'))).toBe(80);
    expect(await recency(task(A, '2026-12-21T14:00:00.000Z'))).toBe(70);
    expect(await recency(task(A, '2026-02-30'))).toBe(80);
    expect(await recency(task(A, '2026-12-01', { status: 'Concluída' }))).toBe(80);
  });

  it('tarefa pelo dia da empresa: às 23h30 de 21/12 em Manaus (22/12 em Brasília), o prazo de 21/12 só atrasou em Brasília', async () => {
    const night = new Date('2026-12-22T03:30:00.000Z');
    const recency = async (timeZone: string, now: Date, dueAt: string) => {
      const reportScope = reportScopeOf({ tenantId: 't', companyId: 'c', actorId: ME, access: OWNER, memberBusinessUnitIds: [], timeZone, now });
      const ctx = reportRunContextOf(reportScope, { tx: {} as DatabaseTransaction, dataAsOf: now }, now);
      // Só o cadastro (sem conversa), criado agora: recência 90 antes das tarefas.
      const { reader } = fakeReader({ customers: async () => [{ id: A, name: 'Ávila', createdAtMs: now.getTime() }], conversations: async () => [], tasks: async () => [task(A, dueAt)] });
      return factor(await customerHealth({ ctx, query: QUERY, enabledSources: ALL_SOURCES, reader }), A, 'recencia').value;
    };
    expect(await recency('America/Manaus', night, '2026-12-21')).toBe(90);
    expect(await recency('America/Sao_Paulo', night, '2026-12-21')).toBe(80);
    expect(await recency('America/Manaus', new Date('2026-12-22T04:30:00.000Z'), '2026-12-21')).toBe(80);
    expect(await recency('America/Sao_Paulo', night, '2026-13-45')).toBe(90);
    // FIX-F6-W4 junção 5: prazo com hora e sem fuso vale no fuso da empresa. 12:00 em Brasília = 11:00 em Manaus.
    expect(await recency('America/Manaus', NOW, '2026-12-21T11:30')).toBe(90);
    expect(await recency('America/Sao_Paulo', NOW, '2026-12-21T11:30')).toBe(80);
  });

  it('engajamento: etapa ganha soma 15 sobre a aberta; financeiro: em dia vale 80 e só a vencida desconta 25', async () => {
    const base = fakeReader({
      deals: async () => [{ customerId: A, dealCount: 1, won: false }],
      receivables: async () => [{ customerId: A, titleCount: 1, overdueCount: 0, paidCount: 0 }, { customerId: C, titleCount: 1, overdueCount: 1, paidCount: 0 }],
    });
    const result = await run(OWNER, { reader: base.reader });
    expect(factor(result, A, 'engajamento').value).toBe(85);
    expect(factor(await run(OWNER), A, 'engajamento').value).toBe(100);
    expect(factor(result, A, 'financeiro').value).toBe(80);
    expect(factor(result, C, 'financeiro').value).toBe(55);
  });

  it('ajuste manual da empresa vale no lugar da conta, muda a faixa e a conta continua à mostra', async () => {
    const result = await run(OWNER, { reader: fakeReader({ settings: settings({ overrides: { [A]: 20 } }) }).reader });
    expect(client(result, A)).toMatchObject({ score: 20, faixa: 'critico', calculatedScore: 80, manualOverride: 20 });
    expect(client(result, A).limitations).toContain('Pontuação ajustada à mão pela empresa (a conta dá 80).');
    expect(client(result, B).manualOverride).toBeNull();
  });

  it('filtro por faixa, busca sem acento e página; o resumo continua o da carteira inteira', async () => {
    const band = await run(OWNER, { query: { faixa: 'saudavel' } });
    expect(band.items.map((item) => item.customerId)).toEqual([A]);
    expect(band.total).toBe(1);
    expect(band.summary.customerCount).toBe(3);
    expect((await run(OWNER, { query: { busca: 'avila' } })).items.map((item) => item.customerId)).toEqual([A]);
    const second = await run(OWNER, { query: { page: 2, pageSize: 2 } });
    expect(second.items.map((item) => item.customerId)).toEqual([A]);
    expect(second).toMatchObject({ total: 3, page: 2, pageCount: 2 });
    expect((await run(OWNER, { query: { busca: 'ninguém' } }))).toMatchObject({ total: 0, pageCount: 1, items: [] });
  });

  it('carteira vazia → média "sem base" (null), nunca 0', async () => {
    const result = await run(OWNER, { reader: fakeReader({ customers: async () => [] }).reader });
    expect(result.summary).toMatchObject({ customerCount: 0, averageScore: null });
  });
});

/* ------------------------------------------------------------------------------------------------ Rota */

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(access: EffectiveAccess) {
  const executorCalls: unknown[] = [];
  const executor: ReportReadExecutor = {
    async run(input, work) {
      executorCalls.push(input);
      return work({ tx: { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction, dataAsOf: NOW });
    },
  };
  const moduleScopes: unknown[] = [];
  const deps: CustomerHealthPluginDependencies = {
    executor, reader: fakeReader().reader, now: () => NOW, timeZoneOf: async () => 'America/Sao_Paulo',
    moduleEnabled: async (scope) => { moduleScopes.push({ tenantId: scope.tenantId, companyId: scope.companyId }); return true; },
  };
  const options: NonNullable<Parameters<typeof buildTestApp>[1]> & { customerHealth?: CustomerHealthPluginDependencies } = { ...accessTestMemberData(), customerHealth: deps };
  const built = await buildTestApp({}, options);
  // Antes da junção do app de teste a rota é registrada à mão; depois dela, `buildTestApp` já registra com `deps`.
  if (!built.app.hasRoute({ method: 'GET', url: URL })) await registerCustomerHealthRoutes(built.app, deps);
  await built.app.ready();
  vi.spyOn(built.app.access, 'forRequest').mockImplementation(async () => access);
  fixtures.push({ close: () => built.close() });
  return { app: built.app, get: (url: string) => sendAs(built.app, 'admin-1', { method: 'GET', url }), executorCalls, moduleScopes };
}

describe('F6-I2: rota GET /api/reports/indicators/customer-health', () => {
  it('o fragmento de acesso cobre a rota e exige clientes e relatórios', () => {
    expect(customerHealthRouteAccess.name).toBe('f6-saude-cliente');
    expect(customerHealthRouteAccess.routes).toMatchObject({ [`GET ${URL}`]: { kind: 'profile', probe: 'deny', checks: [['customers', 'view'], ['reports', 'view']] } });
  });

  it('sem sessão → 401', async () => {
    const { app } = await buildFixture(OWNER);
    expect((await app.inject({ method: 'GET', url: URL })).statusCode).toBe(401);
  });

  it.each([['clientes', 'customers'], ['relatórios', 'reports']])('sem ver %s → 403 antes de ler a consulta inválida, sem nenhuma leitura', async (_name, denied) => {
    const { get, executorCalls } = await buildFixture(without(denied));
    const response = await get(`${URL}?page=lixo&campo=x`);
    expect(response.statusCode, response.body).toBe(403);
    expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
    expect(executorCalls).toHaveLength(0);
  });

  it('companyId de outra empresa → 403', async () => {
    const { get, executorCalls } = await buildFixture(OWNER);
    const response = await get(`${URL}?companyId=empresa-b-SINTETICO`);
    expect(errorCode(response.body)).toBe('WORKSPACE_RECORD_COMPANY_DENIED');
    expect(executorCalls).toHaveLength(0);
  });

  it.each(['campo=x', 'page=0', 'page=1.5', 'pageSize=201', 'faixa=otima', 'faixa=neutro&faixa=critico', `busca=${'x'.repeat(121)}`])('consulta "%s" → 400 REPORT_QUERY_INVALID', async (query) => {
    const { get } = await buildFixture(OWNER);
    const response = await get(`${URL}?${query}`);
    expect(response.statusCode, response.body).toBe(400);
    expect(errorCode(response.body)).toBe('REPORT_QUERY_INVALID');
  });

  it('200: uma transação de leitura, faixa e busca aplicadas no servidor, estimate: true', async () => {
    const { get, executorCalls, moduleScopes } = await buildFixture(OWNER);
    const response = await get(`${URL}?faixa=saudavel&busca=avila&page=1&pageSize=10`);
    expect(response.statusCode, response.body).toBe(200);
    const body = JSON.parse(response.body).data.customerHealth;
    expect(body).toMatchObject({ estimate: true, total: 1, pageSize: 10, config: { weights: { engajamento: 30, financeiro: 30, atendimento: 20, recencia: 20 } } });
    expect(body.items[0]).toMatchObject({ customerId: A, score: 80, faixa: 'saudavel', estimate: true });
    expect(executorCalls).toHaveLength(1);
    expect(moduleScopes[0]).toEqual({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY });
    expect(HEALTH_BANDS).toEqual(['critico', 'em_risco', 'neutro', 'saudavel', 'promotor']);
  });
});
