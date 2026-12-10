import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { ddaSyncFinanceJob } from '../api/src/banking/dda/dda-sync.job.js';
import { pixAutomaticoFinanceJob } from '../api/src/payments/mandates/mandate-charges.job.js';
import { FinanceWorkerRuntime, postgresFinanceCompanies, resetFinanceWorkerHealth } from '../api/src/scheduler/finance-worker.runtime.js';
import { SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { validEnv } from './helpers/env.js';

import type { FinanceJob, FinanceJobContext, FinanceWorkerLogger, FinanceWorkerScope } from '../api/src/scheduler/finance-worker.runtime.js';
import type { SchedulerLeaseHandle, SchedulerLeaseStore } from '../api/src/scheduling/index.js';
import type { SQL } from 'drizzle-orm';

/*
 * F3-FUSO: o worker do financeiro roda no relógio de CADA empresa — hora mínima (`notBeforeHour`), "hoje" da rodada
 * e a rotina diária (`oncePerBusinessDay`: uma vez por dia de negócio, a partir da meia-noite LOCAL da empresa).
 */
class MemoryLeaseStore implements SchedulerLeaseStore {
  constructor(private readonly now: () => Date) {}
  private readonly leases = new Map<string, SchedulerLeaseHandle>();
  private fence = 0n;
  readonly ttls = new Map<string, number>();

  async claim(key: string, holderId: string, leaseMs: number): Promise<SchedulerLeaseHandle | undefined> {
    const current = this.leases.get(key);
    if (current && current.expiresAt.getTime() > this.now().getTime()) return undefined;
    this.fence += 1n;
    const handle = { key, holderId, fencingToken: this.fence.toString(), expiresAt: new Date(this.now().getTime() + leaseMs) };
    this.leases.set(key, handle);
    this.ttls.set(key, leaseMs);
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

const silentLogger: FinanceWorkerLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const database = new DatabaseService(ConfigService.fromEnv(validEnv()));
const SP: FinanceWorkerScope = { tenantId: 't-fuso', companyId: 'empresa-sp', timeZone: 'America/Sao_Paulo' };
const RIO: FinanceWorkerScope = { tenantId: 't-fuso', companyId: 'empresa-rio-branco', timeZone: 'America/Rio_Branco' };
const NORONHA: FinanceWorkerScope = { tenantId: 't-fuso', companyId: 'empresa-noronha', timeZone: 'America/Noronha' };

type Call = { companyId: string; today: string; timeZone: string };

function recordingJob(name: string, calls: Call[], options: Partial<FinanceJob> = {}): FinanceJob {
  return {
    name,
    everyMs: options.everyMs ?? 3_600_000,
    ...(options.notBeforeHour === undefined ? {} : { notBeforeHour: options.notBeforeHour }),
    ...(options.oncePerBusinessDay ? { oncePerBusinessDay: true as const } : {}),
    async run(ctx: FinanceJobContext) {
      calls.push({ companyId: ctx.scope.companyId, today: ctx.today, timeZone: ctx.timeZone });
      return { processed: 1, failed: 0 };
    },
  };
}

function worker(jobs: readonly FinanceJob[], clock: { now: Date }, companies: FinanceWorkerScope[]) {
  const store = new MemoryLeaseStore(() => clock.now);
  return {
    store,
    runtime: new FinanceWorkerRuntime({
      jobs,
      lease: new SchedulerLeaseCoordinator(store, 60_000, 'instancia-fuso', () => clock.now.getTime()),
      slots: store,
      database,
      listCompanies: async () => companies,
      clock: () => clock.now,
      logger: silentLogger,
    }),
  };
}

afterEach(() => resetFinanceWorkerHealth());

describe('F3-FUSO: worker por empresa', () => {
  it('notBeforeHour 8 vale na hora LOCAL: 11h30 UTC roda em SP (08h30) e Noronha (09h30), pula Rio Branco (06h30)', async () => {
    const calls: Call[] = [];
    const { runtime } = worker([recordingJob('regua', calls, { notBeforeHour: 8 })], { now: new Date('2026-12-10T11:30:00.000Z') }, [SP, RIO, NORONHA]);
    const report = await runtime.tick();
    expect(calls.map((call) => call.companyId).sort()).toEqual(['empresa-noronha', 'empresa-sp']);
    expect(report.skipped).toEqual([{ job: 'regua', companyId: 'empresa-rio-branco', reason: 'before_hour' }]);
  });

  it('a rodada recebe o fuso e o "hoje" de cada empresa (23h30 em Rio Branco = dia 11 em SP)', async () => {
    const calls: Call[] = [];
    const { runtime } = worker([recordingJob('recorrencias', calls)], { now: new Date('2026-12-11T04:30:00.000Z') }, [SP, RIO]);
    await runtime.tick();
    expect(calls).toEqual([
      { companyId: 'empresa-sp', today: '2026-12-11', timeZone: 'America/Sao_Paulo' },
      { companyId: 'empresa-rio-branco', today: '2026-12-10', timeZone: 'America/Rio_Branco' },
    ]);
  });

  it('sem fuso informado (--company na mão) vale America/Sao_Paulo', async () => {
    const calls: Call[] = [];
    const { runtime } = worker([recordingJob('recorrencias', calls)], { now: new Date('2026-12-11T04:30:00.000Z') }, [{ tenantId: 't', companyId: 'sem-fuso' }]);
    await runtime.tick();
    expect(calls).toEqual([{ companyId: 'sem-fuso', today: '2026-12-11', timeZone: 'America/Sao_Paulo' }]);
  });

  it('fuso inválido de uma empresa: só ela falha (código BUSINESS_TIME_ZONE_INVALID), as outras rodam', async () => {
    const calls: Call[] = [];
    const { runtime } = worker([recordingJob('recorrencias', calls)], { now: new Date('2026-12-11T04:30:00.000Z') },
      [{ tenantId: 't', companyId: 'quebrada', timeZone: 'BRT' }, SP]);
    const report = await runtime.tick();
    expect(calls.map((call) => call.companyId)).toEqual(['empresa-sp']);
    expect(report.ran).toContainEqual({ job: 'recorrencias', companyId: 'quebrada', processed: 0, failed: 0, error: 'BUSINESS_TIME_ZONE_INVALID' });
  });

  it('rotina diária dispara por empresa na meia-noite LOCAL: SP às 03h00 UTC, Rio Branco às 05h00 UTC', async () => {
    const calls: Call[] = [];
    const clock = { now: new Date('2026-12-11T03:30:00.000Z') }; // SP 00h30 do dia 11; Rio Branco 22h30 do dia 10
    const { runtime, store } = worker([recordingJob('diaria', calls, { everyMs: 86_400_000, oncePerBusinessDay: true })], clock, [SP, RIO]);

    await runtime.tick();
    expect(calls).toEqual([
      { companyId: 'empresa-sp', today: '2026-12-11', timeZone: 'America/Sao_Paulo' },
      { companyId: 'empresa-rio-branco', today: '2026-12-10', timeZone: 'America/Rio_Branco' },
    ]);
    // A marca da rodada dura até a próxima meia-noite local de cada uma.
    expect(store.ttls.get('finance-slot:diaria:t-fuso:empresa-sp')).toBe(23.5 * 3_600_000);
    expect(store.ttls.get('finance-slot:diaria:t-fuso:empresa-rio-branco')).toBe(1.5 * 3_600_000);

    clock.now = new Date('2026-12-11T04:59:00.000Z'); // Rio Branco 23h59
    await runtime.tick();
    expect(calls).toHaveLength(2);

    clock.now = new Date('2026-12-11T05:00:00.000Z'); // meia-noite de Rio Branco (02h00 em SP)
    await runtime.tick();
    expect(calls.slice(2)).toEqual([{ companyId: 'empresa-rio-branco', today: '2026-12-11', timeZone: 'America/Rio_Branco' }]);

    clock.now = new Date('2026-12-12T02:59:00.000Z'); // SP 23h59 do dia 11
    await runtime.tick();
    expect(calls).toHaveLength(3);
    clock.now = new Date('2026-12-12T03:00:00.000Z'); // meia-noite de SP
    await runtime.tick();
    expect(calls.slice(3)).toEqual([{ companyId: 'empresa-sp', today: '2026-12-12', timeZone: 'America/Sao_Paulo' }]);
  });

  it('rotina diária com hora mínima: Noronha às 07h00 locais (09h00 UTC), Rio Branco às 07h00 locais (12h00 UTC)', async () => {
    const calls: Call[] = [];
    const clock = { now: new Date('2026-12-10T09:00:00.000Z') };
    const { runtime } = worker([recordingJob('dda', calls, { everyMs: 86_400_000, notBeforeHour: 7, oncePerBusinessDay: true })], clock, [NORONHA, RIO]);
    await runtime.tick();
    expect(calls.map((call) => call.companyId)).toEqual(['empresa-noronha']);
    clock.now = new Date('2026-12-10T12:00:00.000Z');
    await runtime.tick();
    expect(calls.map((call) => call.companyId)).toEqual(['empresa-noronha', 'empresa-rio-branco']);
  });

  it('DDA e Pix Automático são diários por empresa (uma vez por dia de negócio)', () => {
    expect(ddaSyncFinanceJob.oncePerBusinessDay).toBe(true);
    expect(pixAutomaticoFinanceJob.oncePerBusinessDay).toBe(true);
  });

  it('lista de empresas vem com o fuso (função do agendador finance_worker_company_zones)', async () => {
    const queries: string[] = [];
    const list = postgresFinanceCompanies({
      execute: async (query: SQL) => {
        queries.push(new PgDialect().sqlToQuery(query).sql);
        return { rows: [{ tenant_id: 't1', company_id: 'a', timezone: 'America/Manaus' }, { tenant_id: 't2', company_id: 'b', timezone: null }] };
      },
    });
    expect(await list()).toEqual([
      { tenantId: 't1', companyId: 'a', timeZone: 'America/Manaus' },
      { tenantId: 't2', companyId: 'b', timeZone: 'America/Sao_Paulo' },
    ]);
    expect(queries).toEqual(['SELECT tenant_id, company_id, timezone FROM dz23_private.finance_worker_company_zones()']);
  });
});
