import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { defaultDreLayoutId } from '../api/src/finance/dre/default-layout.js';
import { inMemoryDreBackend } from '../api/src/finance/dre/dre.service.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository, defaultCategoryId } from '../api/src/finance/setup/index.js';
import { registerFinanceDreRoutes } from '../api/src/plugins/finance-dre.js';
import { registerReportsLibraryRoutes } from '../api/src/plugins/reports-library.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { FINANCE_METRICS } from '../api/src/reports/catalog/metrics/financeiro.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import { assertLibrary } from '../api/src/reports/engine/index.js';
import { cashFlowReport } from '../api/src/reports/library/cash-flow.report.js';
import { DRE_REPORT_KEY, createDreReport, dreReport } from '../api/src/reports/library/dre.report.js';
import {
  ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { FinanceDrePluginDependencies } from '../api/src/plugins/finance-dre.js';
import type { ReportsLibraryPluginDependencies } from '../api/src/plugins/reports-library.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { ReportResult } from '../api/src/reports/types.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F6-C4 (REQ-F6-001, REQ-F6-029, REQ-F6-048, REQ-F6-023): a DRE gerencial na biblioteca é um ADAPTADOR do `DreService`
 * da F3-B7 — o mesmo serviço, o mesmo armazenamento e a mesma visibilidade do `GET /api/finance/dre`. App de teste sem
 * banco (razão e cadastros em memória da F3; o Postgres real está em f6-relatorio-dre-fluxo.integration.test.ts), com a
 * rota antiga E a biblioteca registradas no MESMO app e lendo o MESMO armazenamento. Dados SINTETICOS (empresa A):
 *
 *   - D1 a receber "Serviço SINTETICO CC1", competência 01/12/2026, 60000 no centro CC1, pago em 05/12 na conta X;
 *   - D2 a receber "Serviço SINTETICO CC2", competência 01/12/2026, 40000 no centro CC2, vence 28/12 (em aberto);
 *   - D3 a receber "Serviço SINTETICO de novembro", competência 01/11/2026, 80000 no CC1, venceu 20/11 (em aberto);
 *   - D4 a pagar "Aluguel SINTETICO", competência 01/12/2026, 30000 no CC1, pago em 10/12 na conta X.
 *
 * Esperado (DRE padrão): competência dez → receita bruta 100000, despesas operacionais −30000, lucro líquido 70000;
 * nov → receita bruta 80000 (dez × nov: deltaCents 20000, percentBp 2500); perfil só com CC1 → parcial, receita 60000;
 * caixa dez → entradas 60000, saídas 30000, resultado 30000.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const NOW = new Date('2026-12-22T15:00:00.000Z');
const AS_OF = new Date('2026-12-22T14:59:59.000Z');
const LIB = `/api/reports/library/${'dre_gerencial'}`;
const DEZ = 'preset=personalizado&from=2026-12-01&to=2026-12-31';

type DreRow = { chave: string; rotulo: string; tipo: string; totalCents: number; percentualReceitaBp: number | null } & Record<string, unknown>;
type OldLine = { key: string; label: string; kind: string; months: Record<string, number>; totalCents: number; percentOfRevenueBp: number | null };
type OldReport = { lines: OldLine[]; unclassified: OldLine; partial: boolean; ledgerCheck: { ledgerResultCents: number; reportResultCents: number; differenceCents: number } };

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const profile = (grants: Array<[string, boolean]>, scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }): EffectiveAccess => ({
  profileId: 'perfil-SINTETICO', profileName: 'Perfil SINTETICO', isOwner: false,
  grants: grants.map(([resource, ownOnly]) => ({ resource, actions: ['view'], ownOnly })) as EffectiveAccess['grants'],
  scopes,
});
const FINANCE_VIEW: Array<[string, boolean]> = [['reports', false], ['finance_receivables', false], ['finance_payables', false]];

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

const actor: FinanceActor = { actorId: 'financeiro-1', access: 'system', via: 'api' };

async function buildFixture(options: { access?: Partial<Record<string, EffectiveAccess>> } = {}) {
  const now = () => NOW;
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const backend = inMemoryDreBackend({ setup, ledger, now });
  for (const scope of [SCOPE, OTHER]) {
    await setup.provisionDefaults(scope);
    backend.memory.repository.provisionDefault(scope);
  }
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties: new InMemoryFinancePartyReader(), now, audit: async () => undefined }));
  const account = await setup.saveBankAccount(undefined, SCOPE, { name: 'Conta SINTETICO X', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 50_000 }, 'financeiro-1');
  const cc1 = await setup.saveCostCenter(undefined, SCOPE, { name: 'CC1 SINTETICO' }, 'financeiro-1');
  const cc2 = await setup.saveCostCenter(undefined, SCOPE, { name: 'CC2 SINTETICO' }, 'financeiro-1');
  const servicos = defaultCategoryId(SCOPE, 'servicos');
  const d1 = await service.createDocument(undefined, actor, SCOPE, {
    direction: 'receber', description: 'Serviço SINTETICO CC1', competenceDate: '2026-12-01', origin: 'manual', ownerId: 'financeiro-1',
    allocations: [{ categoryId: servicos, costCenterId: cc1.id, amountCents: 60_000 }], installments: [{ dueDate: '2026-12-05', amountCents: 60_000 }],
    idempotencyKey: `d1-${randomUUID()}`,
  });
  await service.settle(undefined, actor, SCOPE, { installmentId: d1.installments[0]!.id, paidOn: '2026-12-05', bankAccountId: account.id, method: 'pix', source: 'manual',
    idempotencyKey: `baixa-d1-${randomUUID()}` });
  await service.createDocument(undefined, actor, SCOPE, {
    direction: 'receber', description: 'Serviço SINTETICO CC2', competenceDate: '2026-12-01', origin: 'manual', ownerId: 'financeiro-1',
    allocations: [{ categoryId: servicos, costCenterId: cc2.id, amountCents: 40_000 }], installments: [{ dueDate: '2026-12-28', amountCents: 40_000 }],
    idempotencyKey: `d2-${randomUUID()}`,
  });
  await service.createDocument(undefined, actor, SCOPE, {
    direction: 'receber', description: 'Serviço SINTETICO de novembro', competenceDate: '2026-11-01', origin: 'manual', ownerId: 'financeiro-1',
    allocations: [{ categoryId: servicos, costCenterId: cc1.id, amountCents: 80_000 }], installments: [{ dueDate: '2026-11-20', amountCents: 80_000 }],
    idempotencyKey: `d3-${randomUUID()}`,
  });
  await service.createDocument(undefined, actor, SCOPE, {
    direction: 'pagar', description: 'Aluguel SINTETICO', competenceDate: '2026-12-01', origin: 'manual', ownerId: 'financeiro-1',
    allocations: [{ categoryId: defaultCategoryId(SCOPE, 'aluguel'), costCenterId: cc1.id, amountCents: 30_000 }], installments: [{ dueDate: '2026-12-10', amountCents: 30_000 }],
    settleNow: { paidOn: '2026-12-10', bankAccountId: account.id, method: 'pix' }, idempotencyKey: `d4-${randomUUID()}`,
  });

  const executorCalls: unknown[] = [];
  const executor: ReportReadExecutor = {
    async run(input, work) {
      executorCalls.push(input);
      return work({ tx: { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction, dataAsOf: AS_OF });
    },
  };
  // A biblioteca lê o MESMO armazenamento em memória da rota antiga (o adaptador recebe o repositório da F3).
  const library = createDreReport({ repository: backend.memory.repository, txOf: () => undefined });
  const catalog = [...METRIC_CATALOG.filter((metric) => !FINANCE_METRICS.some((own) => own.key === metric.key)), ...FINANCE_METRICS];
  // O fluxo de caixa entra na lista (não é executado aqui) para o perfil que abre ALGUM relatório (R-F6-07).
  const reportsLibrary: ReportsLibraryPluginDependencies = {
    reports: [library, cashFlowReport], executor, now: () => NOW, timeZoneOf: async () => 'America/Sao_Paulo', metricCatalog: catalog, moduleEnabled: async () => true,
  };
  const financeDre: FinanceDrePluginDependencies = { backend, audit: { record: async () => undefined } };
  const members = accessTestMemberData();
  const context = await buildTestApp({}, {
    ...members, financeDre, reportsLibrary,
    membershipFallbackData: {
      ...members.membershipFallbackData,
      tenantMemberships: members.membershipFallbackData.tenantMemberships.map((membership) => ({ ...membership, role: 'operator' as const })),
    },
  });
  if (!context.app.hasRoute({ method: 'GET', url: '/api/finance/dre' })) await registerFinanceDreRoutes(context.app, financeDre);
  if (!context.app.hasRoute({ method: 'GET', url: '/api/reports/library/:key' })) await registerReportsLibraryRoutes(context.app, reportsLibrary);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    const id = request.actor?.id ?? '';
    const custom = options.access?.[id];
    if (custom) return custom;
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const get = (member: string, url: string) => sendAs(context.app, member, { method: 'GET', url });
  return { get, executorCalls, repository: backend.memory.repository, cc1: cc1.id, cc2: cc2.id };
}

const oldReport = (response: { body: string }): OldReport => JSON.parse(response.body).data.report;
const libReport = (response: { body: string }): ReportResult<DreRow> => JSON.parse(response.body).data.report;

/** A DRE da biblioteca tem, linha a linha, os mesmos números da DRE do Financeiro (total, mês e percentual). */
function expectSameLines(lib: ReportResult<DreRow>, old: OldReport, months: string[]): void {
  const expected = [...old.lines, old.unclassified].map((line) => ({
    chave: line.key, rotulo: line.label, tipo: line.kind, totalCents: line.totalCents, percentualReceitaBp: line.percentOfRevenueBp,
    ...Object.fromEntries(months.map((month) => [`mes_${month.replace('-', '_')}`, line.months[month]])),
  }));
  expect(lib.rows).toEqual(expected);
  expect(lib.partial).toBe(old.partial);
  expect(lib.totals.dre_resultado).toBe(old.ledgerCheck.reportResultCents);
  expect(lib.reconciliation[0]).toMatchObject({ reportCents: old.ledgerCheck.reportResultCents, sourceCents: old.ledgerCheck.ledgerResultCents, differenceCents: 0 });
}

describe('F6-C4: DRE gerencial na biblioteca = GET /api/finance/dre', { timeout: 60_000 }, () => {
  it('equivalência linha a linha para o dono e o financeiro, nas bases competência e caixa', async () => {
    const { get } = await buildFixture();
    for (const member of ['dono-1', 'financeiro-1']) {
      for (const basis of ['competencia', 'caixa'] as const) {
        const old = await get(member, `/api/finance/dre?from=2026-12&to=2026-12&basis=${basis}`);
        expect(old.statusCode, old.body).toBe(200);
        const lib = await get(member, `${LIB}?${DEZ}&basis=${basis}`);
        expect(lib.statusCode, lib.body).toBe(200);
        expectSameLines(libReport(lib), oldReport(old), ['2026-12']);
      }
    }
  });

  it('competência dez: receita bruta 100000, despesas −30000, lucro 70000; bases, conferência e limitações no envelope', async () => {
    const { get } = await buildFixture();
    const report = libReport(await get('dono-1', `${LIB}?${DEZ}`));
    const byKey = Object.fromEntries(report.rows.map((row) => [row.chave, row.totalCents]));
    expect(byKey).toMatchObject({ receita_bruta: 100_000, despesas_operacionais: -30_000, lucro_liquido: 70_000, nao_classificado: 0 });
    expect(report.totals).toEqual({ dre_receita_bruta: 100_000, dre_resultado: 70_000 });
    expect(report.metrics).toEqual(['dre_receita_bruta', 'dre_resultado']);
    expect(report.metricBases).toEqual({ dre_receita_bruta: 'competencia', dre_resultado: 'competencia' });
    expect(report.reconciliation).toEqual([expect.objectContaining({ reportCents: 70_000, sourceCents: 70_000, differenceCents: 0 })]);
    expect(report).toMatchObject({ reportKey: 'dre_gerencial', period: { from: '2026-12-01', to: '2026-12-31' }, partial: false, restricted: [],
      timeZone: 'America/Sao_Paulo', generatedAt: NOW.toISOString(), dataAsOf: AS_OF.toISOString() });
    expect(report.columns.map((column) => [column.key, column.kind])).toEqual([
      ['rotulo', 'texto'], ['mes_2026_12', 'centavos'], ['totalCents', 'centavos'], ['percentualReceitaBp', 'pontos_base'],
    ]);
    expect(report.limitations.join(' ')).toMatch(/gerencial, não contábil/u);
    expect(report.limitations.join(' ')).toMatch(/Sem unidade de negócio/u);
    expect(report.title).not.toMatch(/cont[aá]bil/iu);
  });

  it('caixa dez: entradas 60000, saídas 30000, resultado 30000 (base caixa no envelope); entradas − saídas confere com o razão', async () => {
    const { get } = await buildFixture();
    const report = libReport(await get('contador-1', `${LIB}?${DEZ}&basis=caixa`));
    expect(report.totals).toEqual({ dre_caixa_entradas: 60_000, dre_caixa_saidas: 30_000, dre_resultado: 30_000 });
    expect(report.metricBases).toEqual({ dre_caixa_entradas: 'caixa', dre_caixa_saidas: 'caixa', dre_resultado: 'caixa' });
    expect(report.reconciliation.map((line) => [line.reportCents, line.sourceCents, line.differenceCents])).toEqual([[30_000, 30_000, 0], [30_000, 30_000, 0]]);
  });

  it('comparação com novembro: receita bruta 100000 × 80000 → deltaCents 20000, percentBp 2500', async () => {
    const { get } = await buildFixture();
    const report = libReport(await get('financeiro-1', `${LIB}?${DEZ}&comparison=periodo_anterior`));
    expect(report.comparison).toEqual({ mode: 'periodo_anterior', period: { from: '2026-11-01', to: '2026-11-30' } });
    expect(report.totalsComparison?.dre_receita_bruta).toEqual({ currentCents: 100_000, previousCents: 80_000, deltaCents: 20_000, percentBp: 2_500 });
    // Novembro sozinho: o mesmo número da rota antiga.
    const nov = libReport(await get('financeiro-1', '/api/reports/library/dre_gerencial?preset=personalizado&from=2026-11-01&to=2026-11-30'));
    expect(nov.totals.dre_receita_bruta).toBe(80_000);
  });

  it('perfil com escopo de centro de custo CC1: parcial e só CC1 somado (dez 60000), igual à rota antiga', async () => {
    const profiles: Partial<Record<string, EffectiveAccess>> = {};
    const { get, cc1 } = await buildFixture({ access: profiles });
    profiles['financeiro-1'] = profile(FINANCE_VIEW, { bankAccountIds: 'all', costCenterIds: [cc1] });
    const lib = libReport(await get('financeiro-1', `${LIB}?${DEZ}`));
    expect(lib.partial).toBe(true);
    expect(lib.totals.dre_receita_bruta).toBe(60_000);
    expect(lib.totals.dre_resultado).toBe(30_000);
    expectSameLines(lib, oldReport(await get('financeiro-1', '/api/finance/dre?from=2026-12&to=2026-12')), ['2026-12']);
    // Filtrar pelo próprio centro continua permitido (e igual à rota).
    const mine = await get('financeiro-1', `${LIB}?${DEZ}&costCenterIds=${cc1}`);
    expect(mine.statusCode, mine.body).toBe(200);
    expectSameLines(libReport(mine), oldReport(await get('financeiro-1', `/api/finance/dre?from=2026-12&to=2026-12&costCenterIds=${cc1}`)), ['2026-12']);
  });

  it('filtro costCenterIds com CC2 fora do escopo → 403 ACCESS_SCOPE_DENIED antes de ler o razão', async () => {
    const profiles: Partial<Record<string, EffectiveAccess>> = {};
    const { get, cc1, cc2, repository } = await buildFixture({ access: profiles });
    profiles['financeiro-1'] = profile(FINANCE_VIEW, { bankAccountIds: 'all', costCenterIds: [cc1] });
    const aggregate = vi.spyOn(repository, 'aggregate');
    const denied = await get('financeiro-1', `${LIB}?${DEZ}&costCenterIds=${cc1},${cc2}`);
    expect([denied.statusCode, errorCode(denied.body)]).toEqual([403, 'ACCESS_SCOPE_DENIED']);
    expect(aggregate).not.toHaveBeenCalled();
    // A rota antiga diz o mesmo.
    const old = await get('financeiro-1', `/api/finance/dre?from=2026-12&to=2026-12&costCenterIds=${cc1},${cc2}`);
    expect([old.statusCode, errorCode(old.body)]).toEqual([403, 'ACCESS_SCOPE_DENIED']);
    // O dono filtra por qualquer centro: só a parte do CC2.
    const owner = libReport(await get('dono-1', `${LIB}?${DEZ}&costCenterIds=${cc2}`));
    expect(owner.totals).toEqual({ dre_receita_bruta: 40_000, dre_resultado: 40_000 });
    expect(owner.partial).toBe(false);
  });

  it('vendedor com títulos "só os seus" → 403 ACCESS_OWN_ONLY antes da consulta; sem relatórios: ver → 403 e nada lido', async () => {
    // R-F6-07: quem abre algum relatório (aqui o fluxo de caixa: contas bancárias + "só os seus" a receber) e tem a ação na
    // fonte da DRE só para os próprios registros recebe 403 com o código da fonte.
    const own = profile([['reports', false], ['finance_receivables', true], ['finance_payables', true], ['bank_accounts', false]]);
    const { get, executorCalls } = await buildFixture({ access: { 'vendedor-1': own } });
    const ownOnly = await get('vendedor-1', `${LIB}?${DEZ}&basis=nao_existe`);
    expect([ownOnly.statusCode, errorCode(ownOnly.body)]).toEqual([403, 'ACCESS_OWN_ONLY']);
    const old = await get('vendedor-1', '/api/finance/dre?from=2026-12&to=2026-12');
    expect([old.statusCode, errorCode(old.body)]).toEqual([403, 'ACCESS_OWN_ONLY']);
    // Perfil de vendedor (sem relatórios: ver): nenhum relatório da biblioteca abre → 403.
    const seller = await buildFixture();
    const none = await seller.get('vendedor-1', `${LIB}?${DEZ}`);
    expect([none.statusCode, errorCode(none.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
    expect([...executorCalls, ...seller.executorCalls]).toEqual([]);
  });

  it('período: 25 meses → 422 REPORT_PERIOD_TOO_LONG; 24 meses passam; mês incompleto → 422 REPORT_PERIOD_INVALID', async () => {
    const { get } = await buildFixture();
    const long = await get('dono-1', `${LIB}?preset=personalizado&from=2024-12-01&to=2026-12-31&granularity=mes`);
    expect([long.statusCode, errorCode(long.body)]).toEqual([422, 'REPORT_PERIOD_TOO_LONG']);
    const ok = await get('dono-1', `${LIB}?preset=personalizado&from=2025-01-01&to=2026-12-31&granularity=mes`);
    expect(ok.statusCode, ok.body).toBe(200);
    const months = libReport(ok).columns.filter((column) => column.key.startsWith('mes_'));
    expect(months).toHaveLength(24);
    expect(months[0]).toMatchObject({ key: 'mes_2025_01', label: '01/2025', kind: 'centavos' });
    // O mês corrente até hoje (22/12) não é mês inteiro: a DRE não finge cobrir só até hoje.
    const partialMonth = await get('dono-1', `${LIB}?preset=mes_atual`);
    expect([partialMonth.statusCode, errorCode(partialMonth.body)]).toEqual([422, 'REPORT_PERIOD_INVALID']);
    expect(JSON.parse(partialMonth.body).error.message).toMatch(/mês inteiro/u);
    const previous = await get('dono-1', `${LIB}?preset=mes_anterior`);
    expect(previous.statusCode, previous.body).toBe(200);
  });

  it('filtros: base fora da lista e campo desconhecido → 400; modelo de outra empresa → 404 igual à rota antiga', async () => {
    const { get } = await buildFixture();
    const basis = await get('dono-1', `${LIB}?${DEZ}&basis=mensal`);
    expect([basis.statusCode, errorCode(basis.body)]).toEqual([400, 'REPORT_QUERY_INVALID']);
    const unknown = await get('dono-1', `${LIB}?${DEZ}&extra=1`);
    expect([unknown.statusCode, errorCode(unknown.body)]).toEqual([400, 'REPORT_QUERY_INVALID']);
    const foreign = await get('dono-1', `${LIB}?${DEZ}&layoutId=${defaultDreLayoutId(OTHER)}`);
    expect([foreign.statusCode, errorCode(foreign.body)]).toEqual([404, 'DRE_LAYOUT_NOT_FOUND']);
    const oldForeign = await get('dono-1', `/api/finance/dre?from=2026-12&to=2026-12&layoutId=${defaultDreLayoutId(OTHER)}`);
    expect([oldForeign.statusCode, errorCode(oldForeign.body)]).toEqual([404, 'DRE_LAYOUT_NOT_FOUND']);
    const own = await get('dono-1', `${LIB}?${DEZ}&layoutId=${defaultDreLayoutId(SCOPE)}`);
    expect(own.statusCode, own.body).toBe(200);
  });
});

describe('F6-C4: contrato da DRE da biblioteca', () => {
  it('chave, módulo do Financeiro e título; a lista com a DRE e o fluxo passa no assertLibrary', () => {
    expect(DRE_REPORT_KEY).toBe('dre_gerencial');
    expect(dreReport).toMatchObject({ key: 'dre_gerencial', module: 'finance', title: 'DRE gerencial' });
    expect(() => assertLibrary([dreReport, cashFlowReport])).not.toThrow();
  });

  it('acesso igual à rota antiga: relatórios: ver + a receber: ver + a pagar: ver, sem "só os seus"; dono sempre', () => {
    const decide = (access: EffectiveAccess) => dreReport.access('u-SINTETICO', access);
    expect(decide({ ...profile([]), isOwner: true })).toEqual({ allowed: true });
    expect(decide(profile(FINANCE_VIEW))).toEqual({ allowed: true });
    expect(decide(profile([['finance_receivables', false], ['finance_payables', false]]))).toEqual({ allowed: false, code: 'ACCESS_ACTION_DENIED' });
    expect(decide(profile([['reports', false], ['finance_receivables', false]]))).toEqual({ allowed: false, code: 'ACCESS_ACTION_DENIED' });
    expect(decide(profile([['reports', false], ['finance_receivables', false], ['finance_payables', true]]))).toEqual({ allowed: false, code: 'ACCESS_OWN_ONLY' });
    // "só os seus" em relatórios não bloqueia a DRE (FIX-F6-W1: ver relatórios é livre).
    expect(decide(profile([['reports', true], ['finance_receivables', false], ['finance_payables', false]]))).toEqual({ allowed: true });
  });

  it('catálogo: as 9 métricas da C4 passam no validateCatalog junto com o catálogo real; DRE nunca "contábil"', () => {
    const catalog = [...METRIC_CATALOG.filter((metric) => !FINANCE_METRICS.some((own) => own.key === metric.key)), ...FINANCE_METRICS];
    expect(validateCatalog(catalog)).toEqual([]);
    expect(FINANCE_METRICS.map((metric) => metric.key)).toEqual([
      'dre_receita_bruta', 'dre_resultado', 'dre_caixa_entradas', 'dre_caixa_saidas', 'fluxo_entradas_realizadas', 'fluxo_saidas_realizadas',
      'fluxo_previsto_entradas', 'fluxo_previsto_saidas', 'saldo_contas',
    ]);
    const byKey = Object.fromEntries(FINANCE_METRICS.map((metric) => [metric.key, metric]));
    expect(byKey.dre_resultado).toMatchObject({ label: 'Resultado da DRE gerencial', basis: 'competencia', allowedBases: ['competencia', 'caixa'] });
    expect(byKey.dre_receita_bruta).toMatchObject({ basis: 'competencia' });
    expect(byKey.saldo_contas).toMatchObject({ basis: 'posicao' });
    for (const metric of FINANCE_METRICS) {
      expect(metric.label, metric.key).not.toMatch(/cont[aá]bil/iu);
      expect(metric.limitations.join(' '), metric.key).toMatch(/Sem unidade de negócio/u);
    }
  });
});
