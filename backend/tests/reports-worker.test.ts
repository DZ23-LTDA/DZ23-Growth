import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema, reportScopeOf } from '../api/src/reports/engine/index.js';
import {
  EXPORT_CLEANUP_NOT_BEFORE_MINUTE, REPORTS_EXPORT_CLEANUP_JOB, REPORTS_PENDING_EXPORTS_JOB, createExportCleanupJob, createPendingExportsJob,
} from '../api/src/reports/export/export-jobs.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';
import { REPORTS_RECONCILIATION_JOB } from '../api/src/reports/reconciliation/index.js';
import { SCHEDULED_DELIVERIES_EVERY_MS, SCHEDULED_DELIVERIES_JOB } from '../api/src/reports/schedules/delivery.job.js';
import { FINANCE_JOBS } from '../api/src/scheduler/finance-jobs.js';
import { isFinanceJobDegraded } from '../api/src/scheduler/finance-job-degraded.js';
import { resetFinanceWorkerHealth } from '../api/src/scheduler/finance-worker.runtime.js';
import { FISCAL_JOBS } from '../api/src/scheduler/fiscal-jobs.js';
import { OPERATIONS_JOBS } from '../api/src/scheduler/operations-jobs.js';
import { REPORTS_JOBS, reportsWorkerHealthEntry } from '../api/src/scheduler/reports-jobs.js';
import {
  REPORTS_WORKER_HEALTH_ID, ReportsWorkerRuntime, businessMinuteOfDay, parseReportsWorkerArgs,
} from '../api/src/scheduler/reports-worker.runtime.js';
import { SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { validEnv } from './helpers/env.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ProviderHealthEnv, StoredProviderHealth } from '../api/src/integrations/health/registry.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { ReportExportJobRuntime } from '../api/src/reports/export/export-jobs.js';
import type { ReportExportStorage } from '../api/src/reports/export/export.service.js';
import type { FinanceJobContext, FinanceWorkerLogger } from '../api/src/scheduler/finance-worker.runtime.js';
import type { ReportsJob } from '../api/src/scheduler/reports-worker.runtime.js';
import type { SchedulerLeaseHandle, SchedulerLeaseStore } from '../api/src/scheduling/index.js';
import type { LibraryReport } from '../api/src/reports/types.js';

/*
 * F6-D2: worker de relatórios (`worker:relatorios`). Rotinas `exportacoes-pendentes` (a cada minuto) e `limpeza-exportacoes`
 * (uma vez por dia de negócio, a partir das 03:30 locais), lease e marca de frequência do runtime da F3 (relógio injetado),
 * saúde degradada sem laço apertado e o cartão "Rotinas de relatórios". Dados SINTETICOS.
 */
const A = { tenantId: 'tenant-sintetico', companyId: 'empresa-a', timeZone: 'America/Sao_Paulo' };
const B = { tenantId: 'tenant-sintetico', companyId: 'empresa-b', timeZone: 'America/Manaus' };

class MemoryLeaseStore implements SchedulerLeaseStore {
  constructor(private readonly now: () => Date) {}
  private readonly leases = new Map<string, SchedulerLeaseHandle>();
  private fence = 0n;
  async claim(key: string, holderId: string, leaseMs: number): Promise<SchedulerLeaseHandle | undefined> {
    const current = this.leases.get(key);
    if (current && current.expiresAt.getTime() > this.now().getTime()) return undefined;
    this.fence += 1n;
    const handle = { key, holderId, fencingToken: this.fence.toString(), expiresAt: new Date(this.now().getTime() + leaseMs) };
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

afterEach(() => resetFinanceWorkerHealth());

function runtime(jobs: readonly ReportsJob[], clock: { now: Date }) {
  const store = new MemoryLeaseStore(() => clock.now);
  return new ReportsWorkerRuntime({
    jobs, lease: new SchedulerLeaseCoordinator(store, 60_000, 'instancia-1', () => clock.now.getTime()), slots: store, database,
    listCompanies: async () => [A, B], clock: () => clock.now, logger: silent,
  });
}

function contados(calls: string[]): ReportsJob[] {
  return REPORTS_JOBS.map((job) => ({ ...job, async run(ctx: FinanceJobContext) { calls.push(`${job.name}:${ctx.scope.companyId}`); return { processed: 0, failed: 0 }; } }));
}

describe('F6-D2: rotinas do worker de relatórios', () => {
  it('as quatro rotinas, com nome e horário, sem colidir com as do financeiro, do fiscal e de operações', () => {
    expect(REPORTS_JOBS.map((job) => job.name)).toEqual([REPORTS_PENDING_EXPORTS_JOB, REPORTS_EXPORT_CLEANUP_JOB, SCHEDULED_DELIVERIES_JOB, REPORTS_RECONCILIATION_JOB]);
    expect(REPORTS_PENDING_EXPORTS_JOB).toBe('exportacoes-pendentes');
    expect(REPORTS_EXPORT_CLEANUP_JOB).toBe('limpeza-exportacoes');
    expect(SCHEDULED_DELIVERIES_JOB).toBe('envio-agendado-relatorios');
    const [pendentes, limpeza, envios] = REPORTS_JOBS;
    expect(envios).toMatchObject({ everyMs: SCHEDULED_DELIVERIES_EVERY_MS });
    expect(pendentes).toMatchObject({ everyMs: 60_000 });
    expect(pendentes!.oncePerBusinessDay).toBeUndefined();
    expect(limpeza).toMatchObject({ oncePerBusinessDay: true, notBeforeHour: 3, notBeforeMinuteOfDay: 3 * 60 + 30 });
    expect(EXPORT_CLEANUP_NOT_BEFORE_MINUTE).toBe(210);
    const outras = new Set([...FINANCE_JOBS, ...FISCAL_JOBS, ...OPERATIONS_JOBS].map((job) => job.name));
    for (const job of REPORTS_JOBS) expect(outras.has(job.name)).toBe(false);
    expect(() => runtime(REPORTS_JOBS, { now: new Date() })).not.toThrow();
  });

  it('limpeza só a partir das 03:30 no fuso de CADA empresa e uma vez por dia; pendentes a cada minuto', async () => {
    const calls: string[] = [];
    const clock = { now: new Date('2026-12-22T06:29:00.000Z') }; // 03:29 em São Paulo; 02:29 em Manaus
    const worker = runtime(contados(calls), clock);
    await worker.tick();
    expect(calls.sort()).toEqual(['envio-agendado-relatorios:empresa-a', 'envio-agendado-relatorios:empresa-b', 'exportacoes-pendentes:empresa-a', 'exportacoes-pendentes:empresa-b']);
    calls.length = 0;
    clock.now = new Date('2026-12-22T06:30:00.000Z'); // 03:30 em São Paulo
    await worker.tick();
    expect(calls.sort()).toEqual(['exportacoes-pendentes:empresa-a', 'exportacoes-pendentes:empresa-b', 'limpeza-exportacoes:empresa-a']);
    calls.length = 0;
    clock.now = new Date('2026-12-22T07:31:00.000Z'); // 04:31 em SP (já rodou hoje); 03:31 em Manaus
    await worker.tick();
    expect(calls.sort()).toEqual(['envio-agendado-relatorios:empresa-a', 'envio-agendado-relatorios:empresa-b', 'exportacoes-pendentes:empresa-a', 'exportacoes-pendentes:empresa-b', 'limpeza-exportacoes:empresa-b']);
    calls.length = 0;
    clock.now = new Date('2026-12-22T07:31:30.000Z'); // menos de um minuto depois: nada
    await worker.tick();
    expect(calls).toEqual([]);
  });

  it('minuto do dia no fuso da empresa; fuso inválido lança', () => {
    expect(businessMinuteOfDay(new Date('2026-12-22T06:30:00.000Z'), 'America/Sao_Paulo')).toBe(210);
    expect(businessMinuteOfDay(new Date('2026-12-22T00:05:00.000Z'), 'America/Sao_Paulo')).toBe(21 * 60 + 5);
    expect(() => businessMinuteOfDay(new Date(), 'Fuso/Inexistente')).toThrow();
  });

  it('argumentos do worker: os mesmos do financeiro', () => {
    expect(parseReportsWorkerArgs(['--once', '--job=limpeza-exportacoes'])).toMatchObject({ once: true, filter: { job: 'limpeza-exportacoes' } });
    expect(() => parseReportsWorkerArgs(['--qualquer'])).toThrow();
  });
});

const CATALOGO: MetricDefinition[] = [{
  key: 'sintetico_valor', label: 'Valor SINTETICO', unit: 'centavos', basis: 'emissao', origin: { tables: ['t'], columns: ['c'] }, formula: 'Σ',
  refresh: 'tempo_real_na_consulta', limitations: ['Nenhuma.'], revealedBy: [{ resource: 'sales', action: 'view' }], estimate: false, domain: 'teste',
}];
const lookup = metricLookupOf(CATALOGO);
const filtros = reportFiltersSchema({});
const RELATORIO: LibraryReport<z.infer<typeof filtros>, { id: string; valor: number }> = {
  key: 'sintetico_vendas', title: 'Vendas SINTETICO', module: 'crm',
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'sales', action: 'view' }),
  filters: filtros,
  async run(ctx, f) {
    return buildReportResult(ctx, {
      reportKey: 'sintetico_vendas', title: 'Vendas SINTETICO', period: f.period, columns: [{ key: 'valor', label: 'Valor', kind: 'centavos', metricKey: 'sintetico_valor' }],
      rows: [{ id: 'l1', valor: 500 }], page: { page: f.page, pageSize: f.pageSize, total: 1 }, totals: { valor: 500 }, reconciliation: [], metrics: ['sintetico_valor'], limitations: [],
    }, lookup);
  },
};

function preset(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return { profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

describe('F6-D2: rotinas de exportação ligadas ao serviço', () => {
  function montar(storageDown = false) {
    const backend = new InMemoryReportExportBackend();
    const objects = new Map<string, Uint8Array>();
    const storage: ReportExportStorage = {
      async putObject(input) { if (storageDown) throw new Error('fora'); objects.set(input.key, input.body); },
      async deleteObject(key) { objects.delete(key); },
      async createSignedDownloadUrl(input) { return `https://x.test/${input.key}`; },
    };
    const executor: ReportReadExecutor = { async run(_input, work) { return work({ tx: {} as DatabaseTransaction, dataAsOf: new Date('2026-12-22T09:59:00.000Z') }); } };
    const clock = { now: new Date('2026-12-22T10:00:00.000Z') };
    const service = new ReportExportService({ backend, storage, executor, reports: [RELATORIO], metricLookup: lookup, clock: () => clock.now });
    const events: AuditEvent[] = [];
    const jobRuntime: ReportExportJobRuntime = {
      service, requesterAccess: async () => ({ access: preset('dono'), businessUnitIds: [] }),
      audit: { sink: { async record(_request, event) { events.push(event); } }, request: { id: 'worker:SINTETICO' } },
    };
    const ctx = (): FinanceJobContext => ({ now: clock.now, scope: A, timeZone: A.timeZone, today: '2026-12-22', database, logger: silent, checkpoint: async () => undefined });
    const scope = reportScopeOf({ tenantId: A.tenantId, companyId: A.companyId, actorId: 'dono-1', access: preset('dono'), memberBusinessUnitIds: [], timeZone: A.timeZone, now: clock.now });
    const pedir = () => service.requestExport({ scope, audit: jobRuntime.audit }, { source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, query: {}, format: 'csv' });
    return { backend, objects, clock, ctx, pedir, jobRuntime, events };
  }

  it('exportacoes-pendentes gera o pedido; a segunda rodada não gera de novo', async () => {
    const { ctx, pedir, jobRuntime, backend, objects } = montar();
    await pedir();
    const job = createPendingExportsJob(() => jobRuntime);
    expect(await job.run(ctx())).toEqual({ processed: 1, failed: 0 });
    expect(await job.run(ctx())).toEqual({ processed: 0, failed: 0 });
    expect(backend.rows[0]).toMatchObject({ status: 'pronto' });
    expect(objects.size).toBe(1);
  });

  it('falha na rodada (armazenamento fora) → rotina DEGRADADA (saúde), sem laço apertado', async () => {
    const { ctx, pedir, jobRuntime } = montar(true);
    await pedir();
    const job = createPendingExportsJob(() => jobRuntime);
    const error = await job.run(ctx()).catch((caught: unknown) => caught);
    expect(isFinanceJobDegraded(error)).toBe(true);
    expect(error).toMatchObject({ code: 'REPORT_EXPORT_PARTIAL' });
  });

  it('limpeza-exportacoes expira o vencido (objeto apagado, trilha) e não toca no que está no prazo', async () => {
    const { ctx, pedir, jobRuntime, backend, objects, clock, events } = montar();
    await pedir();
    await createPendingExportsJob(() => jobRuntime).run(ctx());
    const cleanup = createExportCleanupJob(() => jobRuntime);
    expect(await cleanup.run(ctx())).toEqual({ processed: 0, failed: 0 });
    clock.now = new Date('2026-12-29T10:00:00.000Z');
    expect(await cleanup.run(ctx())).toEqual({ processed: 1, failed: 0 });
    expect(objects.size).toBe(0);
    expect(backend.rows[0]).toMatchObject({ status: 'expirado' });
    expect(events.at(-1)).toMatchObject({ action: 'reports.export.expired', actorKind: 'system', actorId: 'sistema:limpeza-exportacoes' });
  });

  it('sem runtime (ex.: sem armazenamento) a rotina não faz nada', async () => {
    const { ctx } = montar();
    expect(await createPendingExportsJob(() => null).run(ctx())).toEqual({ processed: 0, failed: 0 });
  });
});

describe('F6-D2: cartão de saúde "Rotinas de relatórios"', () => {
  const env = {} as ProviderHealthEnv;
  const row = (job: string, failures: number): StoredProviderHealth => ({
    providerId: `worker:${job}`, status: failures >= 3 ? 'degradado' : 'ok', checkedAt: '2026-12-22T10:00:00.000Z', latencyMs: null, message: '',
    consecutiveFailures: failures, lastSuccessAt: failures === 0 ? '2026-12-22T10:00:00.000Z' : null,
  });

  it('3 falhas seguidas de uma rotina → degradado; sem dado → não configurado com a próxima ação', async () => {
    const scope = { tenantId: A.tenantId, companyId: A.companyId };
    const degraded = reportsWorkerHealthEntry({ env, workerRows: async () => [row('exportacoes-pendentes', 3), row('limpeza-exportacoes', 0), row('alertas-validade', 9)] });
    expect(degraded.id).toBe(REPORTS_WORKER_HEALTH_ID);
    expect(degraded.name).toBe('Rotinas de relatórios');
    const health = await degraded.check(scope);
    expect(health.status).toBe('degradado');
    expect(health.message).toContain('exportacoes-pendentes');
    expect(degraded.nextAction?.('real', health)).toMatch(/suporte/u);
    const empty = reportsWorkerHealthEntry({ env, workerRows: async () => [] });
    const none = await empty.check(scope);
    expect(none.status).toBe('nao_configurado');
    expect(empty.nextAction?.('real', none)).toContain('npm run worker:relatorios');
    const ok = await reportsWorkerHealthEntry({ env, workerRows: async () => [row('exportacoes-pendentes', 0)] }).check(scope);
    expect(ok.status).toBe('ok');
  });

  it('F6-H1: a conferência é diária e degrada na primeira falha, mesmo com outra rotina falhando mais vezes; as outras seguem em três', async () => {
    const scope = { tenantId: A.tenantId, companyId: A.companyId };
    const check = (rows: StoredProviderHealth[]) => reportsWorkerHealthEntry({ env, workerRows: async () => rows }).check(scope);
    const divergent = await check([row('exportacoes-pendentes', 2), row('conferencia-relatorios', 1)]);
    expect(divergent.status).toBe('degradado');
    expect(divergent.message).toContain('conferencia-relatorios');
    expect((await check([row('exportacoes-pendentes', 2), row('conferencia-relatorios', 0)])).status).toBe('ok');
    expect(reportsWorkerHealthEntry({ env }).fromStored?.([row('conferencia-relatorios', 1)])?.health.status).toBe('degradado');
  });
});
