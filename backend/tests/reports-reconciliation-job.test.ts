import { afterEach, describe, expect, it } from 'vitest';

import { auditContentVisibility } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema } from '../api/src/reports/engine/index.js';
import { REPORTS_LIBRARY } from '../api/src/reports/library/index.js';
import {
  REPORT_CHECKS, REPORTS_NOT_RECONCILED, REPORTS_RECONCILIATION_JOB, REPORTS_RECONCILIATION_RESOURCE, ReportsReconciliationDivergentError,
  createReportsReconciliationJob, reconcileCompanyReports, reconciliationPeriods, uncoveredReports,
} from '../api/src/reports/reconciliation/index.js';
import { isFinanceJobDegraded } from '../api/src/scheduler/finance-job-degraded.js';
import { financeWorkerJobHealth, resetFinanceWorkerHealth } from '../api/src/scheduler/finance-worker.runtime.js';
import { REPORTS_JOBS } from '../api/src/scheduler/reports-jobs.js';
import { ReportsWorkerRuntime } from '../api/src/scheduler/reports-worker.runtime.js';
import { SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { validEnv } from './helpers/env.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { AnyLibraryReport, ReportReadExecutor, ReportReadInput } from '../api/src/reports/engine/index.js';
import type { ReportCheck, ReportsReconciliationRuntime, TrailEntry } from '../api/src/reports/reconciliation/index.js';
import type { FinanceWorkerLogger } from '../api/src/scheduler/finance-worker.runtime.js';
import type { SchedulerLeaseHandle, SchedulerLeaseStore } from '../api/src/scheduling/index.js';

/*
 * F6-H1 (REQ-F6-034, REQ-F6-035): regras da rotina `conferencia-relatorios` sem banco — cobertura da biblioteca, períodos,
 * divergência, trilha sem repetição, erro isolado por relatório e por empresa, tempo-limite e saúde. Os números de cada SQL
 * bruto são provados no Postgres em `f6-conferencia-relatorios.integration.test.ts`. Dados SINTETICOS.
 */
const A = { tenantId: 'tenant-sintetico', companyId: 'empresa-a' };
const B = { tenantId: 'tenant-sintetico', companyId: 'empresa-b' };
/** 22/12/2026 05:30 em São Paulo. */
const NOW = new Date('2026-12-22T08:30:00.000Z');

const METRIC: MetricDefinition = {
  key: 'sintetico_total', label: 'Total SINTETICO', domain: 'vendas', unit: 'centavos', basis: 'emissao', formula: 'Soma SINTETICO',
  origin: { tables: ['tabela_sintetica'], columns: [] }, refresh: 'tempo_real_na_consulta', limitations: ['SINTETICO'], revealedBy: [{ resource: 'sales', action: 'view' }], estimate: false,
};
const LOOKUP = metricLookupOf([METRIC]);

/** Relatório de teste pelo motor de verdade; `total` decide o número (ou lança) e `block` a diferença do bloco de conferência. */
function fakeReport(key: string, total: (companyId: string, from: string) => number, block = 0, blockLabel = 'Bloco SINTETICO'): AnyLibraryReport {
  return {
    key, title: `Relatório ${key} SINTETICO`, module: 'crm', access: () => ({ allowed: true }), filters: reportFiltersSchema({}),
    async run(ctx, filters) {
      const value = total(ctx.companyId, filters.period.from);
      return buildReportResult(ctx, {
        reportKey: key, title: `Relatório ${key} SINTETICO`, period: filters.period, columns: [], rows: [], page: null, totals: { total: value },
        reconciliation: [{ label: blockLabel, reportCents: value, sourceCents: value - block, differenceCents: block, source: 'fonte SINTETICO' }],
        metrics: ['sintetico_total'],
      }, LOOKUP);
    },
  } as AnyLibraryReport;
}

const check = (reportKey: string, raw: number | null, extra: Partial<ReportCheck> = {}): ReportCheck => ({
  reportKey, notReconciled: {},
  variants: [{ name: 'padrao', query: {}, totals: [{ total: 'total', unit: 'centavos', label: 'Total', source: 'tabela SINTETICO' }], read: async () => ({ total: raw }) }],
  ...extra,
});

type Stored = TrailEntry & { event: AuditEvent };
function harness(input: { reports: AnyLibraryReport[]; checks: ReportCheck[]; elapsed?: () => number; budgetMs?: number }) {
  const trail = new Map<string, Stored[]>();
  const reads: ReportReadInput[] = [];
  let open = 0;
  let maxOpen = 0;
  const executor: ReportReadExecutor = {
    async run(read, work) {
      reads.push(read);
      open += 1;
      maxOpen = Math.max(maxOpen, open);
      try {
        return await work({ tx: {} as DatabaseTransaction, dataAsOf: NOW });
      } finally {
        open -= 1;
      }
    },
  };
  const runtime: ReportsReconciliationRuntime = {
    executor, reports: input.reports, checks: input.checks, metricLookup: LOOKUP, timeZoneOf: async () => 'America/Sao_Paulo',
    ...(input.elapsed ? { elapsedMs: input.elapsed } : {}), ...(input.budgetMs === undefined ? {} : { budgetMs: input.budgetMs }),
    trail: {
      async append(scope, businessDate, plan) {
        const key = `${scope.companyId}|${businessDate}`;
        const stored = trail.get(key) ?? [];
        const events = plan(stored);
        trail.set(key, [...stored, ...events.map((event) => ({ action: event.action, hash: typeof event.after?.hash === 'string' ? event.after.hash : null, event }))]);
        return events.length;
      },
    },
  };
  const eventsOf = (scope: typeof A) => [...trail.entries()].filter(([key]) => key.startsWith(`${scope.companyId}|`)).flatMap(([, stored]) => stored.map((item) => item.event));
  return { runtime, reads, eventsOf, maxOpen: () => maxOpen };
}

const run = (runtime: ReportsReconciliationRuntime, scope = A, now = NOW) => reconcileCompanyReports(runtime, scope, now);

afterEach(() => resetFinanceWorkerHealth());

describe('F6-H1: toda a biblioteca é conferida', () => {
  it('cada relatório tem conferência ou motivo escrito; nada sobra e nada aparece nos dois lados', () => {
    expect(uncoveredReports(REPORTS_LIBRARY)).toEqual([]);
    const library = new Set(REPORTS_LIBRARY.map((report) => report.key));
    const checked = REPORT_CHECKS.map((item) => item.reportKey);
    expect(new Set(checked).size).toBe(checked.length);
    for (const key of [...checked, ...Object.keys(REPORTS_NOT_RECONCILED)]) expect(library.has(key), key).toBe(true);
    for (const key of checked) expect(Object.hasOwn(REPORTS_NOT_RECONCILED, key), key).toBe(false);
    for (const [key, reason] of Object.entries(REPORTS_NOT_RECONCILED)) expect(reason.trim().length, key).toBeGreaterThan(30);
    expect(checked).toContain('movimentacoes_estoque');
  });

  it('F6-FECHO-REQ: resumo da empresa, tarefas, produtos e serviços e atendimentos são conferidos todo dia, sem motivo de isenção', () => {
    for (const key of ['resumo_operacional', 'tarefas', 'catalogo_itens', 'atendimentos']) {
      expect(REPORT_CHECKS.some((item) => item.reportKey === key), key).toBe(true);
      expect(Object.hasOwn(REPORTS_NOT_RECONCILED, key), key).toBe(false);
    }
    expect(REPORT_CHECKS.filter((item) => item.requiresBlock).map((item) => item.reportKey)).toEqual(['resumo_operacional']);
  });

  it('relatório novo sem conferência nem motivo é apontado; motivo vazio não vale', () => {
    const novo = fakeReport('relatorio_novo', () => 0);
    expect(uncoveredReports([...REPORTS_LIBRARY, novo])).toEqual(['relatorio_novo']);
    expect(uncoveredReports([novo], [], { relatorio_novo: '  ' })).toEqual(['relatorio_novo']);
    expect(uncoveredReports([novo], [], { relatorio_novo: 'Motivo SINTETICO escrito com mais de trinta letras.' })).toEqual([]);
    expect(uncoveredReports([novo], [check('relatorio_novo', 0)])).toEqual([]);
  });

  it('total sem conferência traz motivo escrito e não repete um total conferido', () => {
    for (const item of REPORT_CHECKS) {
      const checkedTotals = new Set(item.variants.flatMap((variant) => variant.totals.map((total) => total.total)));
      // Sem `totals`, só vale quem é conferido pelo próprio bloco (e o bloco vazio é falha).
      if (item.requiresBlock !== true) expect(checkedTotals.size, item.reportKey).toBeGreaterThan(0);
      for (const [total, reason] of Object.entries(item.notReconciled)) {
        expect(checkedTotals.has(total), `${item.reportKey}.${total}`).toBe(false);
        expect(reason.trim().length, `${item.reportKey}.${total}`).toBeGreaterThan(30);
      }
      for (const ignored of item.ignoredLines ?? []) expect(ignored.reason.trim().length, item.reportKey).toBeGreaterThan(30);
    }
  });
});

describe('F6-H1: períodos', () => {
  it('mês fechado anterior e mês corrente até ontem', () => {
    expect(reconciliationPeriods('2026-12-22')).toEqual([{ from: '2026-11-01', to: '2026-11-30' }, { from: '2026-12-01', to: '2026-12-21' }]);
    expect(reconciliationPeriods('2027-01-02')).toEqual([{ from: '2026-12-01', to: '2026-12-31' }, { from: '2027-01-01', to: '2027-01-01' }]);
  });

  it('no dia 1 só existe o mês fechado', () => {
    expect(reconciliationPeriods('2027-03-01')).toEqual([{ from: '2027-02-01', to: '2027-02-28' }]);
  });

  it('relatório de meses inteiros usa o mês corrente inteiro', () => {
    expect(reconciliationPeriods('2026-12-22', true)).toEqual([{ from: '2026-11-01', to: '2026-11-30' }, { from: '2026-12-01', to: '2026-12-31' }]);
  });
});

describe('F6-H1: divergência e trilha', () => {
  it('F6-FECHO-REQ: diferença de quantidade no bloco vai para a trilha como quantidade, nunca como dinheiro', async () => {
    const report = fakeReport('resumo', () => 7);
    const counting = { ...report, run: async (...args: Parameters<typeof report.run>) => {
      const result = await report.run(...args);
      return { ...result, reconciliation: [{ label: 'Tarefas SINTETICO', reportCents: 7, sourceCents: 5, differenceCents: 2, source: 'fonte SINTETICO', unit: 'quantidade' as const }] };
    } };
    const h = harness({ reports: [counting], checks: [check('resumo', 7)] });
    const [divergence] = (await run(h.runtime)).divergences;
    expect(divergence).toMatchObject({ differenceCents: null, lines: [{ check: 'bloco_do_relatorio', unit: 'quantidade', report: 7, source: 5, difference: 2 }] });
    expect(JSON.stringify(h.eventsOf(A)[0]!.after)).toContain('"differenceValue":2');
  });

  it('F6-FECHO-REQ: relatório conferido só pelo bloco, com o bloco vazio, é falha: nunca "ok"', async () => {
    const report = fakeReport('resumo', () => 7);
    const empty = { ...report, run: async (...args: Parameters<typeof report.run>) => ({ ...(await report.run(...args)), reconciliation: [] }) };
    const only: ReportCheck = { ...check('resumo', 7), variants: [{ name: 'padrao', query: {}, totals: [], read: async () => ({}) }], requiresBlock: true };
    const h = harness({ reports: [empty], checks: [only] });
    const result = await run(h.runtime);
    expect(result).toMatchObject({ checked: 0, divergences: [] });
    expect(result.failures.map((failure) => failure.code)).toEqual(['REPORTS_RECONCILIATION_BLOCK_MISSING', 'REPORTS_RECONCILIATION_BLOCK_MISSING']);
    expect(h.eventsOf(A).map((event) => event.action)).not.toContain('reports.reconciliation.ok');
    expect(await run(harness({ reports: [report], checks: [only] }).runtime)).toMatchObject({ checked: 2, failures: [], divergences: [] });
  });
  it('sem divergência: um "ok" por dia, mesmo rodando de novo; no dia seguinte, outro', async () => {
    const h = harness({ reports: [fakeReport('cmv', () => 5500)], checks: [check('cmv', 5500)] });
    expect(await run(h.runtime)).toMatchObject({ divergences: [], failures: [], checked: 2 });
    await run(h.runtime);
    expect(h.eventsOf(A).map((event) => event.action)).toEqual(['reports.reconciliation.ok']);
    expect(h.eventsOf(A)[0]).toMatchObject({ resource: REPORTS_RECONCILIATION_RESOURCE, recordId: '2026-12-22', actorKind: 'system' });
    await run(h.runtime, A, new Date('2026-12-23T08:30:00.000Z'));
    expect(h.eventsOf(A)).toHaveLength(2);
  });

  it('divergência da fonte bruta: relatório, período e diferença na trilha; resumo sem número; não repete no mesmo dia', async () => {
    const h = harness({ reports: [fakeReport('cmv', (_company, from) => (from === '2026-12-01' ? 5600 : 0))], checks: [check('cmv', 0, {
      variants: [{ name: 'padrao', query: {}, totals: [{ total: 'total', unit: 'centavos', label: 'CMV', source: 'razão' }], read: async (_tx, query) => ({ total: query.from === '2026-12-01' ? 5500 : 0 }) }],
    })] });
    const report = await run(h.runtime);
    expect(report.divergences).toHaveLength(1);
    expect(report.divergences[0]).toMatchObject({ reportKey: 'cmv', period: { from: '2026-12-01', to: '2026-12-21' }, differenceCents: 100 });
    await run(h.runtime);
    const events = h.eventsOf(A);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'reports.reconciliation.divergent', recordId: '2026-12-22',
      after: { report: 'cmv', from: '2026-12-01', to: '2026-12-21', differenceCents: 100 } });
    expect(events[0]!.summary).toContain('01/12/2026');
    expect(events[0]!.summary).not.toMatch(/5600|5500|\b100\b|R\$/u);
  });

  it('diferença do bloco de conferência do próprio relatório também acusa; linha ignorada com motivo não', async () => {
    const reports = [fakeReport('cmv', () => 5500, 33000)];
    const h = harness({ reports, checks: [check('cmv', 5500)] });
    expect((await run(h.runtime)).divergences.map((item) => item.differenceCents)).toEqual([33000, 33000]);
    const ignored = harness({ reports, checks: [check('cmv', 5500, { ignoredLines: [{ label: /^Bloco SINTETICO$/u, reason: 'Motivo SINTETICO escrito para o teste da linha ignorada.' }] })] });
    expect((await run(ignored.runtime)).divergences).toEqual([]);
  });

  it('um lado sem base e o outro com número é divergência; os dois sem base, não', async () => {
    const h = harness({ reports: [fakeReport('cmv', () => 0)], checks: [check('cmv', null)] });
    expect((await run(h.runtime)).divergences[0]?.lines[0]).toMatchObject({ report: 0, source: null, difference: null });
  });

  it('corrigido no mesmo dia: o ok entra depois da divergência, e a mesma divergência de volta é gravada de novo', async () => {
    let value = 5600;
    const h = harness({ reports: [fakeReport('cmv', () => value)], checks: [check('cmv', 5500)] });
    await run(h.runtime);
    value = 5500;
    await run(h.runtime);
    value = 5600;
    await run(h.runtime);
    expect(h.eventsOf(A).map((event) => event.action.split('.').at(-1))).toEqual(['divergent', 'divergent', 'ok', 'divergent', 'divergent']);
  });

  it('o conteúdo do evento (valores de custo) só sai para o dono', () => {
    const access = (isOwner: boolean): EffectiveAccess => ({ profileId: 'p', profileName: 'SINTETICO', isOwner,
      grants: isOwner ? [] : [{ resource: 'reports', actions: ['view'], ownOnly: false }, { resource: 'audit', actions: ['view'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
    expect(auditContentVisibility('u', access(true))(REPORTS_RECONCILIATION_RESOURCE)).toBe(true);
    expect(auditContentVisibility('u', access(false))(REPORTS_RECONCILIATION_RESOURCE)).toBe(false);
  });
});

describe('F6-H1: leitura segura e erro isolado', () => {
  it('relatório e fonte bruta no mesmo retrato, uma transação por vez, com tempo-limite e só a empresa da rodada', async () => {
    const h = harness({ reports: [fakeReport('cmv', () => 1), fakeReport('compras', () => 1)], checks: [check('cmv', 1), check('compras', 1)] });
    await run(h.runtime);
    expect(h.reads).toHaveLength(4);
    expect(h.maxOpen()).toBe(1);
    for (const read of h.reads) expect(read).toMatchObject({ tenantId: A.tenantId, companyId: A.companyId, businessUnitIds: 'all', statementTimeoutMs: 60_000 });
  });

  it('um relatório que falha não impede os outros e nunca vira "ok"', async () => {
    const broken = fakeReport('compras', () => { throw Object.assign(new Error('falha SINTETICA'), { code: 'REPORT_TIMEOUT' }); });
    const h = harness({ reports: [broken, fakeReport('cmv', () => 1)], checks: [check('compras', 1), check('cmv', 1)] });
    const report = await run(h.runtime);
    expect(report.checked).toBe(2);
    expect(report.failures.map((item) => [item.reportKey, item.code])).toEqual([['compras', 'REPORT_TIMEOUT'], ['compras', 'REPORT_TIMEOUT']]);
    // FIX-F6-W6: nunca "ok", e o que ficou sem conferência vai para a trilha (antes sumia em silêncio para o dono).
    expect(h.eventsOf(A).map((event) => event.action)).toEqual(['reports.reconciliation.incomplete']);
  });

  it('período grande demais para o relatório é conferido em partes', async () => {
    const seen: string[] = [];
    const big = fakeReport('vendas', () => 1);
    const original = big.run.bind(big);
    big.run = async (ctx, filters) => {
      if (filters.period.to.slice(-2) > filters.period.from.slice(-2) && Number(filters.period.to.slice(-2)) - Number(filters.period.from.slice(-2)) > 20) {
        throw Object.assign(new Error('grande SINTETICO'), { code: 'SALES_REPORT_TOO_LARGE' });
      }
      seen.push(`${filters.period.from}..${filters.period.to}`);
      return original(ctx, filters);
    };
    const h = harness({ reports: [big], checks: [check('vendas', 1)] });
    expect((await run(h.runtime)).failures).toEqual([]);
    expect(seen).toEqual(['2026-11-01..2026-11-15', '2026-11-16..2026-11-30', '2026-12-01..2026-12-21']);
  });

  it('passou do tempo da empresa: o que faltou é apontado, sem "ok"', async () => {
    let clock = 0;
    const h = harness({ reports: [fakeReport('cmv', () => { clock += 100; return 1; })], checks: [check('cmv', 1)], elapsed: () => clock, budgetMs: 50 });
    const report = await run(h.runtime);
    expect(report.checked).toBe(1);
    expect(report.failures.map((item) => item.code)).toEqual(['REPORTS_RECONCILIATION_TIME_BUDGET']);
    expect(h.eventsOf(A).map((event) => event.action)).toEqual(['reports.reconciliation.incomplete']);
  });

  it('FIX-F6-W6: conferência incompleta vai para a trilha uma vez por dia, com o nome dos relatórios e sem valor; completa depois, entra o "ok"', async () => {
    let down = true;
    const slow = fakeReport('compras', () => { if (down) throw Object.assign(new Error('falha SINTETICA'), { code: 'REPORT_TIMEOUT' }); return 1; });
    const h = harness({ reports: [slow, fakeReport('cmv', () => 1)], checks: [check('compras', 1), check('cmv', 1)] });
    await run(h.runtime);
    await run(h.runtime);
    expect(h.eventsOf(A)).toHaveLength(1);
    expect(h.eventsOf(A)[0]).toMatchObject({ action: 'reports.reconciliation.incomplete', resource: REPORTS_RECONCILIATION_RESOURCE, recordId: '2026-12-22', actorKind: 'system',
      after: { reports: ['compras'], titles: ['Relatório compras SINTETICO'], codes: ['REPORT_TIMEOUT'] } });
    expect(h.eventsOf(A)[0]!.summary).not.toMatch(/R\$|REPORT_/u);
    down = false;
    await run(h.runtime);
    expect(h.eventsOf(A).map((event) => event.action.split('.').at(-1))).toEqual(['incomplete', 'ok']);
  });

  it('FIX-F6-W6: divergência e falha na mesma rodada: as duas ficam na trilha', async () => {
    const broken = fakeReport('compras', () => { throw Object.assign(new Error('falha SINTETICA'), { code: 'REPORT_TIMEOUT' }); });
    const h = harness({ reports: [broken, fakeReport('cmv', () => 2)], checks: [check('compras', 1), check('cmv', 1)] });
    await run(h.runtime);
    expect(h.eventsOf(A).map((event) => event.action.split('.').at(-1)).sort()).toEqual(['divergent', 'divergent', 'incomplete']);
  });

  it('FIX-F6-W6: empresa que não cabe no tempo começa cada dia por outro relatório: nenhum fica sem conferência para sempre', async () => {
    const keys = ['cmv', 'compras', 'estoque', 'vendas'];
    const checked = new Set<string>();
    for (let day = 22; day < 26; day += 1) {
      let clock = 0;
      // Cada relatório gasta o tempo todo: só o primeiro do dia é conferido.
      const h = harness({ reports: keys.map((key) => fakeReport(key, () => { checked.add(key); clock += 100; return 1; })), checks: keys.map((key) => check(key, 1)), elapsed: () => clock, budgetMs: 50 });
      expect((await run(h.runtime, A, new Date(`2026-12-${day}T08:30:00.000Z`))).checked).toBe(1);
    }
    expect([...checked].sort()).toEqual(keys);
  });

  it('relatório da biblioteca sem conferência deixa a rodada incompleta', async () => {
    const h = harness({ reports: [fakeReport('cmv', () => 1), fakeReport('relatorio_novo', () => 1)], checks: [check('cmv', 1)] });
    expect((await run(h.runtime)).failures).toEqual([expect.objectContaining({ reportKey: 'relatorio_novo', code: 'REPORTS_RECONCILIATION_UNCOVERED' })]);
  });
});

/* ---------------------------------------- no worker ---------------------------------------- */

class MemoryLeaseStore implements SchedulerLeaseStore {
  constructor(private readonly now: () => Date) {}
  private readonly leases = new Map<string, SchedulerLeaseHandle>();
  private fence = 0;
  async claim(key: string, holderId: string, leaseMs: number): Promise<SchedulerLeaseHandle | undefined> {
    const current = this.leases.get(key);
    if (current && current.expiresAt.getTime() > this.now().getTime()) return undefined;
    this.fence += 1;
    const handle = { key, holderId, fencingToken: String(this.fence), expiresAt: new Date(this.now().getTime() + leaseMs) };
    this.leases.set(key, handle);
    return { ...handle };
  }
  async release(handle: SchedulerLeaseHandle): Promise<boolean> {
    const current = this.leases.get(handle.key);
    if (!current || current.fencingToken !== handle.fencingToken) return false;
    current.expiresAt = new Date(this.now());
    return true;
  }
  async renew(handle: SchedulerLeaseHandle, leaseMs: number): Promise<boolean> {
    const current = this.leases.get(handle.key);
    if (!current || current.fencingToken !== handle.fencingToken) return false;
    current.expiresAt = new Date(this.now().getTime() + leaseMs);
    return true;
  }
}
const silent: FinanceWorkerLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const database = new DatabaseService(ConfigService.fromEnv(validEnv()));

function worker(runtime: ReportsReconciliationRuntime, clock: { now: Date }, companies: Array<typeof A & { timeZone?: string }> = [A, B]) {
  const store = new MemoryLeaseStore(() => clock.now);
  return new ReportsWorkerRuntime({
    jobs: [createReportsReconciliationJob(() => runtime)], lease: new SchedulerLeaseCoordinator(store, 60_000, 'instancia-1', () => clock.now.getTime()), slots: store,
    database, listCompanies: async () => companies, clock: () => clock.now, logger: silent,
  });
}

describe('F6-H1: a rotina no worker:relatorios', () => {
  it('nome livre, uma vez por dia de negócio, a partir das 05:00 de cada empresa', async () => {
    const job = createReportsReconciliationJob(() => harness({ reports: [], checks: [] }).runtime);
    expect(job).toMatchObject({ name: 'conferencia-relatorios', notBeforeHour: 5, oncePerBusinessDay: true });
    expect(REPORTS_JOBS.filter((other) => other.name !== REPORTS_RECONCILIATION_JOB).map((other) => other.name)).not.toContain(job.name);
    const h = harness({ reports: [fakeReport('cmv', () => 1)], checks: [check('cmv', 1)] });
    const clock = { now: new Date('2026-12-22T07:59:00.000Z') }; // 04:59 em São Paulo
    const tick = worker(h.runtime, clock, [A, { ...B, timeZone: 'America/Manaus' }]);
    expect((await tick.tick()).ran).toEqual([]);
    clock.now = new Date('2026-12-22T08:00:00.000Z'); // 05:00 em São Paulo, 04:00 em Manaus
    expect((await tick.tick()).ran.map((item) => item.companyId)).toEqual(['empresa-a']);
    clock.now = new Date('2026-12-22T09:00:00.000Z');
    expect((await tick.tick()).ran.map((item) => item.companyId)).toEqual(['empresa-b']);
  });

  it('divergência numa empresa conta como falha dela, mantém a marca do dia e não para as outras', async () => {
    const h = harness({ reports: [fakeReport('cmv', (company) => (company === 'empresa-a' ? 5600 : 5500))], checks: [check('cmv', 5500)] });
    const clock = { now: NOW };
    const tick = worker(h.runtime, clock);
    expect((await tick.tick()).ran).toEqual([
      expect.objectContaining({ companyId: 'empresa-a', error: 'REPORTS_RECONCILIATION_DIVERGENT' }), { job: REPORTS_RECONCILIATION_JOB, companyId: 'empresa-b', processed: 2, failed: 0 },
    ]);
    expect(financeWorkerJobHealth(A)[0]?.consecutiveFailures).toBe(1);
    expect(financeWorkerJobHealth(B)[0]?.consecutiveFailures).toBe(0);
    clock.now = new Date('2026-12-22T08:31:00.000Z');
    expect((await tick.tick()).ran).toEqual([]);
    expect(h.eventsOf(B).map((event) => event.action)).toEqual(['reports.reconciliation.ok']);
  });

  it('empresa com erro em tudo tenta de novo na rodada seguinte; a outra segue conferida', async () => {
    const h = harness({ reports: [fakeReport('cmv', (company) => { if (company === 'empresa-a') throw Object.assign(new Error('banco fora SINTETICO'), { code: 'ECONNREFUSED' }); return 1; })], checks: [check('cmv', 1)] });
    const clock = { now: NOW };
    const tick = worker(h.runtime, clock);
    expect((await tick.tick()).ran.map((item) => [item.companyId, item.error])).toEqual([['empresa-a', 'ECONNREFUSED'], ['empresa-b', undefined]]);
    clock.now = new Date('2026-12-22T08:31:00.000Z');
    expect((await tick.tick()).ran.map((item) => item.companyId)).toEqual(['empresa-a']);
    // Vai tentar de novo em um minuto: não é "sem conferência hoje".
    expect(h.eventsOf(A)).toEqual([]);
  });

  it('FIX-F6-W6: tudo sem tempo (empresa grande) não é queda do banco: fica para amanhã, sem repetir a rodada pesada a cada minuto', async () => {
    const h = harness({ reports: [fakeReport('cmv', () => { throw Object.assign(new Error('sem tempo SINTETICO'), { code: 'REPORT_TIMEOUT' }); })], checks: [check('cmv', 1)] });
    const clock = { now: NOW };
    const tick = worker(h.runtime, clock, [A]);
    expect((await tick.tick()).ran).toEqual([expect.objectContaining({ companyId: 'empresa-a', error: 'REPORTS_RECONCILIATION_INCOMPLETE' })]);
    expect(financeWorkerJobHealth(A)[0]?.consecutiveFailures).toBe(1);
    clock.now = new Date('2026-12-22T08:31:00.000Z');
    expect((await tick.tick()).ran).toEqual([]);
  });

  it('o erro da divergência é o de "saúde degradada", sem valor na mensagem', () => {
    const error = new ReportsReconciliationDivergentError([]);
    expect(isFinanceJobDegraded(error)).toBe(true);
    expect(error.message).not.toMatch(/R\$/u);
  });
});
