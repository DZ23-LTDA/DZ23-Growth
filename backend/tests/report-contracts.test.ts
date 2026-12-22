import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { CONTRACTS_METRICS } from '../api/src/reports/catalog/metrics/contratos.metrics.js';
import { validateCatalog } from '../api/src/reports/catalog/validate-catalog.js';
import { assertLibrary, metricLookupOf, runReport, reportScopeOf } from '../api/src/reports/engine/index.js';
import {
  CONTRACTS_REPORT_KEY,
  contractsReport,
  contractValueAtCents,
  createContractsReport,
  isActiveAt,
  monthlyRecurringCents,
} from '../api/src/reports/library/contracts.report.js';
import { postgresContractsReader } from '../api/src/reports/library/contracts.reader.js';

import type { SQL } from 'drizzle-orm';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportReadExecutor, ReportReadInput } from '../api/src/reports/engine/index.js';
import type { ContractBilledFact, ContractFact, ContractsReader, ContractsReaderQuery } from '../api/src/reports/library/contracts.reader.js';
import type { ReportRunContext } from '../api/src/reports/types.js';

/*
 * F6-C3 (REQ-F6-007, REQ-F6-034, REQ-F6-025): relatório de contratos recorrentes — receita recorrente mensal (posição no
 * último dia), contratos ativos, encerrados e receita recorrente perdida (competência), faturado na competência e a
 * conferência com os títulos a receber de origem contrato. Roda PELO MOTOR da B2 (`runReport`, executor falso, sem banco)
 * com um leitor falso que devolve os fatos do cenário SINTETICO do plano. A soma de verdade no Postgres (fuso, "só os
 * seus", isolamento, títulos) está em `f6-relatorio-contratos.integration.test.ts`.
 *
 * Cenário SINTETICO (empresa A):
 *   - A mensal R$ 300,00 desde 01/2026; reajuste de 10 % APLICADO na competência 2026-12 (valor atual R$ 330,00 = 33000;
 *     antes 30000); cobranças 2026-11 (30000) e 2026-12 (33000);
 *   - B trimestral R$ 900,00 (30000 mensalizado), cobranças em 2026-10 e 2027-01;
 *   - C mensal R$ 200,00, encerrado (cancelado) em 30/11/2026; cobrança 2026-11 (20000);
 *   - D anual R$ 1.000,00 (100000 ÷ 12 = 8333,33 → 8333 mensalizado); cobrança 2026-03.
 * Esperado: receita recorrente mensal em dez/2026 = 71333 (33000 + 30000 + 8333); em nov/2026 = 68333 (C não está ativo
 * no último dia: encerrado em 30/11; A ainda valia 30000); dez × nov = +3000 (439 bp); encerrados em nov = 1, perdida
 * 20000; faturado na competência dez = 33000; conferência com os títulos sem diferença.
 */

const ACTOR = 'u-financeiro';
const PARTY_A = 'a0000000-0000-4000-8000-00000000000a';
const PARTY_B = 'a0000000-0000-4000-8000-00000000000b';
const C_A = 'c0000000-0000-4000-8000-0000000000a1';
const C_B = 'c0000000-0000-4000-8000-0000000000b2';
const C_C = 'c0000000-0000-4000-8000-0000000000c3';
const C_D = 'c0000000-0000-4000-8000-0000000000d4';
const ITEM = 'b0000000-0000-4000-8000-0000000000f1';

const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const access = (grants: EffectiveAccess['grants'], scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner: false, grants, scopes,
});
const CONTRACTS_AND_FINANCE = access([
  { resource: 'contracts', actions: ['view'], ownOnly: false },
  { resource: 'finance_receivables', actions: ['view'], ownOnly: false },
]);
const CONTRACTS_ONLY = access([{ resource: 'contracts', actions: ['view'], ownOnly: false }]);
const OWN_CONTRACTS = access([
  { resource: 'contracts', actions: ['view'], ownOnly: true },
  { resource: 'finance_receivables', actions: ['view'], ownOnly: false },
]);
const FINANCE_OWN_ONLY = access([
  { resource: 'contracts', actions: ['view'], ownOnly: false },
  { resource: 'finance_receivables', actions: ['view'], ownOnly: true },
]);
const FINANCE_COST_CENTER = access([
  { resource: 'contracts', actions: ['view'], ownOnly: false },
  { resource: 'finance_receivables', actions: ['view'], ownOnly: false },
], { bankAccountIds: 'all', costCenterIds: ['cc-sintetico'] });
const NO_CONTRACTS = access([{ resource: 'finance_receivables', actions: ['view'], ownOnly: false }, { resource: 'reports', actions: ['view'], ownOnly: false }]);

/** Catálogo com as métricas da C3 (antes da junção elas ainda não estão no `METRIC_CATALOG`; depois, já estão). */
const CATALOG = METRIC_CATALOG.some((metric) => metric.key === 'contratos_faturado') ? METRIC_CATALOG : [...METRIC_CATALOG, ...CONTRACTS_METRICS];
const LOOKUP = metricLookupOf(CATALOG);

const item = (unitPriceCents: number, quantity = '1.0000') => ({ itemId: ITEM, quantity, unitPriceCents, discountCents: 0 });
const NO_DISCOUNT = { type: 'valor' as const, value: 0 };

function fact(input: Partial<ContractFact> & Pick<ContractFact, 'id' | 'number' | 'frequency' | 'items'>): ContractFact {
  return {
    partyId: PARTY_A, partyName: 'Cliente SINTETICO A', status: 'ativo', startDate: '2026-01-01', activatedAt: '2026-01-01T12:00:00.000Z', suspendedAt: null,
    endedOn: null, discount: NO_DISCOUNT, adjustments: [], ownerId: 'u-vendedor', ...input,
  };
}

const SCENARIO: ContractFact[] = [
  fact({ id: C_A, number: 1, frequency: 'mensal', items: [item(33000)], adjustments: [{ competence: '2026-12', beforeCents: 30000 }] }),
  fact({ id: C_B, number: 2, frequency: 'trimestral', items: [item(90000)], partyId: PARTY_B, partyName: 'Cliente SINTETICO B', startDate: '2026-10-01',
    activatedAt: '2026-10-01T12:00:00.000Z' }),
  fact({ id: C_C, number: 3, frequency: 'mensal', items: [item(20000)], status: 'encerrado', endedOn: '2026-11-30' }),
  fact({ id: C_D, number: 4, frequency: 'anual', items: [item(100000)], partyId: PARTY_B, partyName: 'Cliente SINTETICO B', startDate: '2026-03-01',
    activatedAt: '2026-03-01T12:00:00.000Z' }),
];

const BILLINGS: Array<{ contractId: string; competence: string; cents: number }> = [
  { contractId: C_A, competence: '2026-11', cents: 30000 },
  { contractId: C_A, competence: '2026-12', cents: 33000 },
  { contractId: C_B, competence: '2026-10', cents: 90000 },
  { contractId: C_B, competence: '2027-01', cents: 90000 },
  { contractId: C_C, competence: '2026-11', cents: 20000 },
  { contractId: C_D, competence: '2026-03', cents: 100000 },
];

/** Leitor falso: devolve TODOS os contratos (o relatório decide quem está ativo, encerrado ou faturado no período). */
function scenarioReader(options: { ledgerDeltaCents?: number; contracts?: ContractFact[] } = {}): ContractsReader & { queries: ContractsReaderQuery[]; ledgerCalls: number } {
  const queries: ContractsReaderQuery[] = [];
  const billedIn = (q: ContractsReaderQuery): ContractBilledFact[] => {
    const byContract = new Map<string, number>();
    for (const billing of BILLINGS) {
      if (billing.competence < q.fromMonth || billing.competence > q.toMonth) continue;
      byContract.set(billing.contractId, (byContract.get(billing.contractId) ?? 0) + billing.cents);
    }
    return [...byContract.entries()].map(([contractId, cents]) => ({ contractId, cents }));
  };
  const reader = {
    queries,
    ledgerCalls: 0,
    async contracts(_tx: DatabaseTransaction, q: ContractsReaderQuery): Promise<ContractFact[]> {
      queries.push(q);
      return (options.contracts ?? SCENARIO).map((contract) => ({ ...contract }));
    },
    async billed(_tx: DatabaseTransaction, q: ContractsReaderQuery): Promise<ContractBilledFact[]> {
      queries.push(q);
      return billedIn(q);
    },
    async ledgerBilled(_tx: DatabaseTransaction, q: ContractsReaderQuery): Promise<number> {
      queries.push(q);
      reader.ledgerCalls += 1;
      return billedIn(q).reduce((sum, billed) => sum + billed.cents, 0) + (options.ledgerDeltaCents ?? 0);
    },
  };
  return reader;
}

const fakeTx = {} as unknown as DatabaseTransaction;
/** "Agora" fixo: 05/01/2027 12:00 no fuso da empresa → `mes_anterior` = dezembro de 2026 inteiro. */
const NOW = new Date('2027-01-05T15:00:00.000Z');
const AS_OF = new Date('2027-01-05T14:59:59.000Z');
const DEZ = { preset: 'mes_anterior' };
const NOV = { preset: 'personalizado', from: '2026-11-01', to: '2026-11-30' };

type Viewer = { access?: EffectiveAccess; actorId?: string; units?: string[] };

/** Executa pelo motor (a mesma função da rota `GET /api/reports/library/contratos`), com o executor falso. */
async function execute(reader: ContractsReader, query: Record<string, unknown> = DEZ, viewer: Viewer = {}) {
  const calls: ReportReadInput[] = [];
  const contexts: ReportRunContext[] = [];
  const executor: ReportReadExecutor = {
    async run(input, work) {
      calls.push(input);
      return work({ tx: fakeTx, dataAsOf: AS_OF });
    },
  };
  const report = createContractsReport(reader, LOOKUP);
  const spied = { ...report, run: (ctx: ReportRunContext, filters: Parameters<typeof report.run>[1]) => { contexts.push(ctx); return report.run(ctx, filters); } };
  const scope = reportScopeOf({
    tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico', actorId: viewer.actorId ?? ACTOR, access: viewer.access ?? OWNER,
    memberBusinessUnitIds: viewer.units ?? [], timeZone: 'America/Sao_Paulo', now: NOW,
  });
  const result = await runReport(spied, scope, query, { executor, now: () => NOW, metricLookup: LOOKUP });
  return Object.assign(result, { calls, contexts });
}

describe('F6-C3: relatório de contratos recorrentes', () => {
  it('chave, título e módulo do relatório da biblioteca (módulo de contratos do catálogo de módulos)', () => {
    const report = createContractsReport(scenarioReader(), LOOKUP);
    expect(report.key).toBe(CONTRACTS_REPORT_KEY);
    expect(report.key).toBe('contratos');
    expect(report.title).toBe('Contratos recorrentes');
    expect(report.module).toBe('contracts');
    expect(contractsReport.key).toBe('contratos');
    expect(() => assertLibrary([report])).not.toThrow();
  });

  it('as métricas novas passam no validateCatalog junto com o catálogo inteiro', () => {
    expect(validateCatalog(CATALOG)).toEqual([]);
    expect(CONTRACTS_METRICS.map((metric) => [metric.key, metric.unit, metric.basis])).toEqual([
      ['contratos_receita_recorrente_mensal', 'centavos', 'posicao'],
      ['contratos_ativos', 'contagem', 'posicao'],
      ['contratos_cancelados', 'contagem', 'competencia'],
      ['contratos_receita_recorrente_perdida', 'centavos', 'competencia'],
      ['contratos_faturado', 'centavos', 'competencia'],
    ]);
    // "Receita" nunca com base caixa (R-F6-02): aqui é posição e competência.
    for (const metric of CONTRACTS_METRICS) expect(metric.basis).not.toBe('caixa');
  });

  it('receita recorrente mensal em dez/2026', async () => {
    const result = await execute(scenarioReader(), DEZ);
    expect(result.period).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(result.totals.receitaRecorrenteMensalCents).toBe(71333);
    expect(result.totals.contratosAtivos).toBe(3);
    expect(result.timeZone).toBe('America/Sao_Paulo');
    expect(result.generatedAt).toBe('2027-01-05T15:00:00.000Z');
    expect(result.dataAsOf).toBe('2027-01-05T14:59:59.000Z');
    expect(result.calls).toEqual([{ tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico', businessUnitIds: 'all', statementTimeoutMs: 15_000 }]);
  });

  it('em nov/2026 (C não está ativo no último dia: encerrado em 30/11; A ainda valia 30000)', async () => {
    const result = await execute(scenarioReader(), NOV);
    expect(result.totals.receitaRecorrenteMensalCents).toBe(68333);
    expect(result.totals.contratosAtivos).toBe(3);
  });

  it('comparação dez × nov', async () => {
    const result = await execute(scenarioReader(), { ...DEZ, comparison: 'periodo_anterior' });
    expect(result.comparison).toEqual({ mode: 'periodo_anterior', period: { from: '2026-11-01', to: '2026-11-30' } });
    expect(result.totalsComparison?.receitaRecorrenteMensalCents).toEqual({ currentCents: 71333, previousCents: 68333, deltaCents: 3000, percentBp: 439 });
    // Uma transação, duas execuções (atual e anterior) com o mesmo tx.
    expect(result.calls).toHaveLength(1);
    expect(result.contexts).toHaveLength(2);
    expect(result.contexts[0]!.tx).toBe(result.contexts[1]!.tx);
  });

  it('cancelamentos em nov', async () => {
    const result = await execute(scenarioReader(), NOV);
    expect(result.totals.contratosCancelados).toBe(1);
    expect(result.totals.receitaRecorrentePerdidaCents).toBe(20000);
    const december = await execute(scenarioReader(), DEZ);
    expect(december.totals.contratosCancelados).toBe(0);
    expect(december.totals.receitaRecorrentePerdidaCents).toBe(0);
  });

  it('faturado na competência dez', async () => {
    const result = await execute(scenarioReader(), DEZ);
    expect(result.totals.faturadoCents).toBe(33000);
    const november = await execute(scenarioReader(), NOV);
    expect(november.totals.faturadoCents).toBe(50000);
  });

  it('conferência com os títulos de origem contrato', async () => {
    const result = await execute(scenarioReader(), DEZ);
    expect(result.reconciliation).toEqual([{
      label: 'Faturado dos contratos × títulos a receber de origem contrato',
      reportCents: 33000, sourceCents: 33000, differenceCents: 0,
      source: 'Títulos a receber (fin_documents) de origem contrato, não cancelados, ligados às cobranças da competência',
    }]);
  });

  it('diferença na conferência aparece (nunca escondida)', async () => {
    const result = await execute(scenarioReader({ ledgerDeltaCents: -3000 }), DEZ);
    expect(result.reconciliation[0]).toMatchObject({ reportCents: 33000, sourceCents: 30000, differenceCents: 3000 });
  });

  it('anual mensalizado = 8333 com a limitação escrita', async () => {
    const annual = SCENARIO.find((contract) => contract.id === C_D)!;
    expect(monthlyRecurringCents(annual, '2026-12')).toBe(8333);
    const result = await execute(scenarioReader(), { ...DEZ, agruparPor: 'contrato' });
    expect(result.rows.find((row) => row.chave === C_D)?.receitaRecorrenteMensalCents).toBe(8333);
    expect(result.limitations.some((text) => /anual/iu.test(text) && text.includes('83,33') && text.includes('NBR 5891'))).toBe(true);
    const metric = CONTRACTS_METRICS.find((candidate) => candidate.key === 'contratos_receita_recorrente_mensal')!;
    expect(metric.formula).toMatch(/NBR 5891/u);
    expect(metric.limitations.some((text) => /anual/iu.test(text) && text.includes('83,33'))).toBe(true);
  });

  it('sem finance_receivables o faturado vem null e restricted', async () => {
    const reader = scenarioReader();
    const result = await execute(reader, DEZ, { access: CONTRACTS_ONLY });
    expect(result.totals.faturadoCents).toBeNull();
    expect(result.restricted).toEqual(['finance_receivables']);
    expect(result.partial).toBe(true);
    expect(result.rows.every((row) => row.faturadoCents === null)).toBe(true);
    // Nem a conferência com os títulos é lida (nada de financeiro para quem não o vê).
    expect(reader.ledgerCalls).toBe(0);
    expect(result.reconciliation).toEqual([]);
    expect(result.limitations.some((text) => /contas a receber/iu.test(text))).toBe(true);
    // A receita recorrente continua (é do contrato, não do financeiro).
    expect(result.totals.receitaRecorrenteMensalCents).toBe(71333);
  });

  it('financeiro só "os seus" ou com centro de custo restrito também não vê o faturado da empresa inteira', async () => {
    for (const viewer of [FINANCE_OWN_ONLY, FINANCE_COST_CENTER]) {
      const reader = scenarioReader();
      const result = await execute(reader, DEZ, { access: viewer });
      expect(result.totals.faturadoCents).toBeNull();
      expect(result.restricted).toEqual(['finance_receivables']);
      expect(reader.ledgerCalls).toBe(0);
    }
    const full = await execute(scenarioReader(), DEZ, { access: CONTRACTS_AND_FINANCE });
    expect(full.totals.faturadoCents).toBe(33000);
    expect(full.restricted).toEqual([]);
    expect(full.partial).toBe(false);
  });

  it('comparação sem faturado (restrito): o motor compara só o que existe; faturado fica fora, nunca vira 0', async () => {
    const result = await execute(scenarioReader(), { ...DEZ, comparison: 'periodo_anterior' }, { access: CONTRACTS_ONLY });
    expect(result.totalsComparison?.faturadoCents).toBeUndefined();
    expect(result.totalsComparison?.receitaRecorrenteMensalCents?.deltaCents).toBe(3000);
  });

  it('"só os seus" em contratos: o leitor recorta pelo dono do contrato e o resultado é parcial', async () => {
    const reader = scenarioReader();
    const result = await execute(reader, DEZ, { access: OWN_CONTRACTS, actorId: 'u-vendedor' });
    expect(reader.queries.length).toBeGreaterThan(0);
    for (const query of reader.queries) expect(query.ownerId).toBe('u-vendedor');
    expect(result.partial).toBe(true);
    expect(result.limitations.some((text) => /só os seus/iu.test(text))).toBe(true);
  });

  it('dono: sem recorte de dono, sem parcial; contratos não têm unidade (limitação escrita)', async () => {
    const reader = scenarioReader();
    const result = await execute(reader, DEZ);
    for (const query of reader.queries) expect(query.ownerId).toBeNull();
    expect(result.partial).toBe(false);
    expect(result.limitations.some((text) => /unidade de negócio/iu.test(text))).toBe(true);
  });

  it('membro com unidades: contratos não têm unidade, então ele vê a empresa inteira (limitação escrita), sem parcial por unidade', async () => {
    const result = await execute(scenarioReader(), DEZ, { access: CONTRACTS_AND_FINANCE, units: [] });
    expect(result.totals.receitaRecorrenteMensalCents).toBe(71333);
    expect(result.partial).toBe(false);
  });

  it('por contrato (padrão): uma linha por contrato com algo no período, em ordem de número', async () => {
    const result = await execute(scenarioReader(), DEZ);
    expect(result.rows.map((row) => row.chave)).toEqual([C_A, C_B, C_D]);
    expect(result.rows[0]).toEqual({
      chave: C_A, rotulo: 'Contrato nº 1 · Cliente SINTETICO A', contratosAtivos: 1, receitaRecorrenteMensalCents: 33000, contratosCancelados: 0,
      receitaRecorrentePerdidaCents: 0, faturadoCents: 33000,
    });
    expect(result.page).toEqual({ page: 1, pageSize: 50, total: 3 });
  });

  it('por cliente', async () => {
    const result = await execute(scenarioReader(), { ...DEZ, agruparPor: 'cliente' });
    expect(result.rows).toEqual([
      { chave: PARTY_A, rotulo: 'Cliente SINTETICO A', contratosAtivos: 1, receitaRecorrenteMensalCents: 33000, contratosCancelados: 0, receitaRecorrentePerdidaCents: 0,
        faturadoCents: 33000 },
      { chave: PARTY_B, rotulo: 'Cliente SINTETICO B', contratosAtivos: 2, receitaRecorrenteMensalCents: 38333, contratosCancelados: 0, receitaRecorrentePerdidaCents: 0,
        faturadoCents: 0 },
    ]);
  });

  it('por periodicidade (ordem fixa: mensal, bimestral, trimestral, semestral, anual)', async () => {
    const result = await execute(scenarioReader(), { ...NOV, agruparPor: 'periodicidade' });
    expect(result.rows.map((row) => [row.chave, row.rotulo, row.contratosAtivos, row.receitaRecorrenteMensalCents, row.contratosCancelados,
      row.receitaRecorrentePerdidaCents, row.faturadoCents])).toEqual([
      ['mensal', 'Mensal', 1, 30000, 1, 20000, 50000],
      ['trimestral', 'Trimestral', 1, 30000, 0, 0, 0],
      ['anual', 'Anual', 1, 8333, 0, 0, 0],
    ]);
  });

  it('paginação estável: página 2 de 1 linha traz o segundo contrato, e o total não muda', async () => {
    const result = await execute(scenarioReader(), { ...DEZ, page: '2', pageSize: '1' });
    expect(result.rows.map((row) => row.chave)).toEqual([C_B]);
    expect(result.page).toEqual({ page: 2, pageSize: 1, total: 3 });
    expect(result.totals.receitaRecorrenteMensalCents).toBe(71333);
  });

  it('métricas do catálogo, base de cada uma e colunas tipadas', async () => {
    const result = await execute(scenarioReader(), DEZ);
    expect(result.metrics).toEqual(['contratos_ativos', 'contratos_receita_recorrente_mensal', 'contratos_cancelados', 'contratos_receita_recorrente_perdida',
      'contratos_faturado']);
    expect(result.metricBases).toEqual({
      contratos_ativos: 'posicao', contratos_receita_recorrente_mensal: 'posicao', contratos_cancelados: 'competencia',
      contratos_receita_recorrente_perdida: 'competencia', contratos_faturado: 'competencia',
    });
    expect(result.columns.map((column) => [column.key, column.kind, column.metricKey ?? null])).toEqual([
      ['rotulo', 'texto', null],
      ['contratosAtivos', 'inteiro', 'contratos_ativos'],
      ['receitaRecorrenteMensalCents', 'centavos', 'contratos_receita_recorrente_mensal'],
      ['contratosCancelados', 'inteiro', 'contratos_cancelados'],
      ['receitaRecorrentePerdidaCents', 'centavos', 'contratos_receita_recorrente_perdida'],
      ['faturadoCents', 'centavos', 'contratos_faturado'],
    ]);
  });

  it('filtros de cliente e periodicidade chegam ao leitor (também separados por vírgula na URL); período em meses de competência', async () => {
    const reader = scenarioReader();
    await execute(reader, { ...DEZ, clienteIds: `${PARTY_A},${PARTY_B}`, periodicidades: 'mensal,anual' });
    expect(reader.queries[0]).toMatchObject({
      partyIds: [PARTY_A, PARTY_B], frequencies: ['mensal', 'anual'], from: '2026-12-01', to: '2026-12-31', fromMonth: '2026-12', toMonth: '2026-12',
      tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico',
    });
    // Fim exclusivo do último dia no fuso da empresa: 01/01/2027 00:00 em São Paulo.
    expect(reader.queries[0]!.end.toISOString()).toBe('2027-01-01T03:00:00.000Z');
  });

  it('filtros inválidos: agrupamento fora da lista, periodicidade desconhecida, id que não é uuid, campo desconhecido', async () => {
    await expect(execute(scenarioReader(), { ...DEZ, agruparPor: 'produto' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
    await expect(execute(scenarioReader(), { ...DEZ, periodicidades: 'quinzenal' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID' });
    await expect(execute(scenarioReader(), { ...DEZ, clienteIds: 'nao-e-uuid' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID' });
    await expect(execute(scenarioReader(), { ...DEZ, unidade: 'x' })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID' });
    await expect(execute(scenarioReader(), { preset: 'personalizado', from: '2026-12-31', to: '2026-12-01' })).rejects.toMatchObject({ code: 'REPORT_PERIOD_INVALID' });
  });

  it('perfil sem contracts.view → 403 antes da consulta (a decisão de acesso nega; nada é lido)', () => {
    const reader = scenarioReader();
    const report = createContractsReport(reader, LOOKUP);
    expect(report.access(ACTOR, NO_CONTRACTS)).toEqual({ allowed: false, code: 'ACCESS_ACTION_DENIED' });
    expect(report.access(ACTOR, CONTRACTS_ONLY)).toEqual({ allowed: true });
    expect(report.access(ACTOR, OWN_CONTRACTS)).toEqual({ allowed: true });
    expect(report.access(ACTOR, OWNER)).toEqual({ allowed: true });
    expect(reader.queries).toEqual([]);
  });
});

describe('F6-C3: regras puras (valor vigente, mensalização e situação na data)', () => {
  const contractA = SCENARIO[0]!;

  it('valor vigente: antes do reajuste aplicado vale o "antes"; a partir da competência do reajuste, o valor atual dos itens', () => {
    expect(contractValueAtCents(contractA, '2026-11')).toBe(30000);
    expect(contractValueAtCents(contractA, '2026-12')).toBe(33000);
    expect(contractValueAtCents(contractA, '2027-03')).toBe(33000);
    // Dois reajustes: vale o "antes" do PRIMEIRO reajuste depois do mês.
    const twice = fact({ id: C_A, number: 1, frequency: 'mensal', items: [item(36300)],
      adjustments: [{ competence: '2026-06', beforeCents: 30000 }, { competence: '2026-12', beforeCents: 33000 }] });
    expect(contractValueAtCents(twice, '2026-05')).toBe(30000);
    expect(contractValueAtCents(twice, '2026-06')).toBe(33000);
    expect(contractValueAtCents(twice, '2026-12')).toBe(36300);
  });

  it('valor do contrato pelos totais da venda (quantidade × preço − desconto da linha − desconto do cabeçalho); sem itens = 0', () => {
    const withDiscounts = fact({ id: C_A, number: 1, frequency: 'mensal', items: [{ itemId: ITEM, quantity: '2.5000', unitPriceCents: 1001, discountCents: 2 }],
      discount: { type: 'percentual', value: 1000 } });
    // 2,5 × 1001 = 2502,5 → 2502 (par); − 2 = 2500; − 10 % = 2250.
    expect(contractValueAtCents(withDiscounts, '2026-12')).toBe(2250);
    expect(contractValueAtCents(fact({ id: C_A, number: 1, frequency: 'mensal', items: [] }), '2026-12')).toBe(0);
  });

  it('mensalização por periodicidade com NBR 5891 (meio-par), por contrato', () => {
    const of = (frequency: ContractFact['frequency'], cents: number) => monthlyRecurringCents(fact({ id: C_B, number: 2, frequency, items: [item(cents)] }), '2026-12');
    expect(of('mensal', 30000)).toBe(30000);
    expect(of('bimestral', 30001)).toBe(15000); // 15000,5 → par 15000
    expect(of('bimestral', 30003)).toBe(15002); // 15001,5 → par 15002
    expect(of('trimestral', 90000)).toBe(30000);
    expect(of('semestral', 100000)).toBe(16667); // 16666,67
    expect(of('anual', 100000)).toBe(8333); // 8333,33
    expect(of('anual', 6)).toBe(0); // 0,5 → par 0
    expect(of('anual', 18)).toBe(2); // 1,5 → par 2
  });

  it('situação na data: começo, ativação, encerramento e suspensão', () => {
    const end = (date: string) => new Date(`${date}T03:00:00.000Z`);
    const base = fact({ id: C_C, number: 3, frequency: 'mensal', items: [item(20000)] });
    expect(isActiveAt(base, '2026-11-30', end('2026-12-01'))).toBe(true);
    // Encerrado em 30/11 não está ativo no dia 30/11 (último dia) nem depois; estava em 29/11.
    const ended = { ...base, status: 'encerrado' as const, endedOn: '2026-11-30' };
    expect(isActiveAt(ended, '2026-11-30', end('2026-12-01'))).toBe(false);
    expect(isActiveAt(ended, '2026-11-29', end('2026-11-30'))).toBe(true);
    // Começa depois da data: não está ativo.
    expect(isActiveAt({ ...base, startDate: '2026-12-01' }, '2026-11-30', end('2026-12-01'))).toBe(false);
    // Ativado depois do fim do dia: não estava ativo na data; sem carimbo (contrato antigo migrado) vale o início.
    expect(isActiveAt({ ...base, activatedAt: '2026-12-01T03:00:00.000Z' }, '2026-11-30', end('2026-12-01'))).toBe(false);
    expect(isActiveAt({ ...base, activatedAt: '2026-12-01T02:59:59.000Z' }, '2026-11-30', end('2026-12-01'))).toBe(true);
    expect(isActiveAt({ ...base, activatedAt: null }, '2026-11-30', end('2026-12-01'))).toBe(true);
    // Suspenso antes do fim do dia: não está ativo; suspenso depois: estava ativo na data.
    expect(isActiveAt({ ...base, status: 'suspenso', suspendedAt: '2026-11-15T12:00:00.000Z' }, '2026-11-30', end('2026-12-01'))).toBe(false);
    expect(isActiveAt({ ...base, status: 'suspenso', suspendedAt: '2026-12-02T12:00:00.000Z' }, '2026-11-30', end('2026-12-01'))).toBe(true);
  });
});

describe('F6-C3: o leitor do Postgres só lê e põe todo valor como parâmetro', () => {
  const dialect = new PgDialect();
  const query: ContractsReaderQuery = {
    tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico', from: '2026-12-01', to: '2026-12-31', end: new Date('2027-01-01T03:00:00.000Z'),
    fromMonth: '2026-12', toMonth: '2026-12', partyIds: [PARTY_A], frequencies: ['mensal'], ownerId: "u-vendedor'; DROP TABLE x; --",
  };

  /** Executor falso que guarda o SQL gerado (sem banco). */
  function capturingTx(rows: Array<Record<string, unknown>>[]): { tx: DatabaseTransaction; sql: Array<{ sql: string; params: unknown[] }> } {
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    let call = 0;
    const tx = {
      async execute(statement: SQL) {
        const compiled = dialect.sqlToQuery(statement);
        captured.push({ sql: compiled.sql, params: compiled.params });
        return { rows: rows[call++] ?? [] };
      },
    } as unknown as DatabaseTransaction;
    return { tx, sql: captured };
  }

  it('contratos: escopo da empresa, rascunho fora, dono e filtros como parâmetros; itens e reajustes aplicados', async () => {
    const { tx, sql } = capturingTx([
      [{ id: C_A, number: '1', party_id: PARTY_A, party_name: 'Cliente SINTETICO A', billing_frequency: 'mensal', status: 'ativo', start_date: '2026-01-01',
        activated_at: '2026-01-01T12:00:00.000Z', suspended_at: null, ended_on: null, discount_type: 'valor', discount_cents: '0', discount_bp: '0', owner_id: 'u-vendedor' }],
      [{ contract_id: C_A, item_id: ITEM, quantity: '1.0000', unit_price_cents: '33000', discount_cents: '0' }],
      [{ contract_id: C_A, competence: '2026-12', before_cents: '30000' }],
    ]);
    const facts = await postgresContractsReader.contracts(tx, query);
    expect(facts).toEqual([{
      id: C_A, number: 1, partyId: PARTY_A, partyName: 'Cliente SINTETICO A', frequency: 'mensal', status: 'ativo', startDate: '2026-01-01',
      activatedAt: '2026-01-01T12:00:00.000Z', suspendedAt: null, endedOn: null, discount: { type: 'valor', value: 0 }, ownerId: 'u-vendedor',
      items: [{ itemId: ITEM, quantity: '1.0000', unitPriceCents: 33000, discountCents: 0 }],
      adjustments: [{ competence: '2026-12', beforeCents: 30000 }],
    }]);
    expect(sql).toHaveLength(3);
    for (const statement of sql) {
      expect(statement.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/u);
      expect(statement.sql).toContain('deleted_at IS NULL');
      expect(statement.sql).toContain("status <> 'rascunho'");
      expect(statement.sql).not.toContain('DROP TABLE');
      expect(statement.params).toContain("u-vendedor'; DROP TABLE x; --");
      expect(statement.params).toContain('tenant-sintetico');
      expect(statement.params).toContain('empresa-a-sintetico');
    }
    expect(sql[2]!.sql).toContain("a.status = 'aplicado'");
  });

  it('faturado e conferência: cobranças geradas na competência; títulos de origem contrato não cancelados', async () => {
    const { tx, sql } = capturingTx([[{ contract_id: C_A, cents: '33000' }], [{ cents: '33000' }]]);
    expect(await postgresContractsReader.billed(tx, query)).toEqual([{ contractId: C_A, cents: 33000 }]);
    expect(await postgresContractsReader.ledgerBilled(tx, query)).toBe(33000);
    expect(sql[0]!.sql).toContain("b.status = 'gerada'");
    expect(sql[0]!.params).toEqual(expect.arrayContaining(['2026-12', '2026-12']));
    expect(sql[1]!.sql).toContain("d.origin = 'contrato'");
    expect(sql[1]!.sql).toContain("d.direction = 'receber'");
    expect(sql[1]!.sql).toContain("d.status <> 'cancelado'");
    expect(sql[1]!.sql).toContain('d.origin_ref = b.sales_document_id::text');
    for (const statement of sql) expect(statement.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/u);
  });

  it('valor do banco fora do formato é recusado (nunca vira número errado)', async () => {
    const { tx } = capturingTx([[{ contract_id: C_A, cents: '330.00' }]]);
    await expect(postgresContractsReader.billed(tx, query)).rejects.toThrow('REPORT_CONTRACTS_DB_CENTS_INVALID');
  });
});
