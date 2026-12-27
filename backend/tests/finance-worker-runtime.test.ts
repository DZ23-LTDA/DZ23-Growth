import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { eventSendsFiscalJob } from '../api/src/fiscal/events/event-sends.job.js';
import { FINANCE_JOBS } from '../api/src/scheduler/finance-jobs.js';
import {
  FinanceWorkerRuntime,
  financeWorkerHealth,
  financeWorkerJobHealth,
  parseFinanceWorkerArgs,
  postgresFinanceCompanies,
  resetFinanceWorkerHealth,
  saoPauloHour,
} from '../api/src/scheduler/finance-worker.runtime.js';
import { SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { validEnv } from './helpers/env.js';

import type { FinanceJob, FinanceJobContext, FinanceWorkerLogger } from '../api/src/scheduler/finance-worker.runtime.js';
import type { SchedulerLeaseHandle, SchedulerLeaseStore } from '../api/src/scheduling/index.js';
import type { SQL } from 'drizzle-orm';

/*
 * F3-F2: o worker do financeiro. Cada (rotina, empresa) vencida roda sob lease próprio; erro de uma
 * não para as outras; `notBeforeHour` olha a hora de Brasília; a frequência (`everyMs`) vale entre
 * instâncias (marca no mesmo armazenamento dos leases); `--job` filtra.
 */

class MemoryLeaseStore implements SchedulerLeaseStore {
  constructor(private readonly now: () => Date) {}
  private readonly leases = new Map<string, SchedulerLeaseHandle>();
  private readonly fences = new Map<string, bigint>();

  async claim(key: string, holderId: string, leaseMs: number): Promise<SchedulerLeaseHandle | undefined> {
    const current = this.leases.get(key);
    if (current && current.expiresAt.getTime() > this.now().getTime()) return undefined;
    const fencingToken = (this.fences.get(key) ?? 0n) + 1n;
    this.fences.set(key, fencingToken);
    const handle = { key, holderId, fencingToken: fencingToken.toString(), expiresAt: new Date(this.now().getTime() + leaseMs) };
    this.leases.set(key, handle);
    return { ...handle };
  }

  async release(handle: SchedulerLeaseHandle): Promise<boolean> {
    const current = this.leases.get(handle.key);
    if (!current || current.holderId !== handle.holderId || current.fencingToken !== handle.fencingToken) return false;
    current.expiresAt = new Date(this.now());
    return true;
  }

  async renew(handle: SchedulerLeaseHandle, leaseMs: number): Promise<boolean> {
    const current = this.leases.get(handle.key);
    if (!current || current.holderId !== handle.holderId || current.fencingToken !== handle.fencingToken) return false;
    current.expiresAt = new Date(this.now().getTime() + leaseMs);
    return true;
  }

  holdByOther(key: string, ms: number): void {
    this.leases.set(key, { key, holderId: 'outra-instancia', fencingToken: '99', expiresAt: new Date(this.now().getTime() + ms) });
  }
}

const silentLogger: FinanceWorkerLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const database = new DatabaseService(ConfigService.fromEnv(validEnv()));
const A = { tenantId: 'tenant-1', companyId: 'empresa-a' };
const B = { tenantId: 'tenant-1', companyId: 'empresa-b' };
const C = { tenantId: 'tenant-2', companyId: 'empresa-c' };

/** Meio-dia em Brasília (15h UTC). */
const NOON = new Date('2026-12-03T15:00:00.000Z');

type Calls = Array<{ job: string; companyId: string }>;

function job(name: string, calls: Calls, options: Partial<FinanceJob> & { failFor?: string[] } = {}): FinanceJob {
  return {
    name,
    everyMs: options.everyMs ?? 3_600_000,
    ...(options.notBeforeHour === undefined ? {} : { notBeforeHour: options.notBeforeHour }),
    async run(ctx: FinanceJobContext) {
      calls.push({ job: name, companyId: ctx.scope.companyId });
      if (options.failFor?.includes(ctx.scope.companyId)) throw Object.assign(new Error('banco caiu: params: segredo'), { code: 'FAKE_DOWN' });
      return { processed: 2, failed: 0 };
    },
  };
}

function runtime(jobs: readonly FinanceJob[], options: {
  clock: { now: Date };
  store?: MemoryLeaseStore;
  holderId?: string;
  companies?: Array<{ tenantId: string; companyId: string }>;
  filter?: { job?: string; tenantId?: string; companyId?: string };
  force?: boolean;
}) {
  const store = options.store ?? new MemoryLeaseStore(() => options.clock.now);
  return {
    store,
    worker: new FinanceWorkerRuntime({
      jobs,
      lease: new SchedulerLeaseCoordinator(store, 60_000, options.holderId ?? 'instancia-1', () => options.clock.now.getTime()),
      slots: store,
      database,
      listCompanies: async () => options.companies ?? [A, B, C],
      clock: () => options.clock.now,
      logger: silentLogger,
      ...(options.filter ? { filter: options.filter } : {}),
      ...(options.force ? { force: true } : {}),
    }),
  };
}

afterEach(() => resetFinanceWorkerHealth());

describe('F3-F2: worker do financeiro', () => {
  it('as rotinas de envio seguram a empresa por um minuto se o programa cair; as outras, pelo tempo do programa', async () => {
    const clock = { now: NOON };
    const never = new Promise<never>(() => undefined);
    const calls: Calls = [];
    const stuck = (name: string, leaseMs?: number): FinanceJob => ({ name, everyMs: 60_000, ...(leaseMs === undefined ? {} : { leaseMs }), run: () => never });
    const store = new MemoryLeaseStore(() => clock.now);
    const down = new FinanceWorkerRuntime({ jobs: [stuck('envio-de-teste', 60_000)], lease: new SchedulerLeaseCoordinator(store, 600_000, '11111111-1111-4111-8111-111111111111', () => clock.now.getTime()), slots: store, database, listCompanies: async () => [A], clock: () => clock.now, logger: silentLogger });
    const other = new FinanceWorkerRuntime({ jobs: [stuck('outra-de-teste')], lease: new SchedulerLeaseCoordinator(store, 600_000, '11111111-1111-4111-8111-111111111111', () => clock.now.getTime()), slots: store, database, listCompanies: async () => [A], clock: () => clock.now, logger: silentLogger });
    void down.tick();
    void other.tick();
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    const up = () => new FinanceWorkerRuntime({ jobs: [job('envio-de-teste', calls, { everyMs: 60_000 }), job('outra-de-teste', calls, { everyMs: 60_000 })], lease: new SchedulerLeaseCoordinator(store, 600_000, '22222222-2222-4222-8222-222222222222', () => clock.now.getTime()), slots: store, database, listCompanies: async () => [A], clock: () => clock.now, logger: silentLogger }).tick();
    clock.now = new Date(NOON.getTime() + 59_000);
    await up();
    expect(calls).toEqual([]);
    clock.now = new Date(NOON.getTime() + 61_000);
    await up();
    expect(calls.map((call) => call.job)).toEqual(['envio-de-teste']);
    expect([FINANCE_JOBS.find((item) => item.name === 'envios-para-fora')?.leaseMs, eventSendsFiscalJob.leaseMs]).toEqual([60_000, 60_000]);
  });

  it.each([0, 29_999, 1_200_001, 60_000.5, Number.NaN])('reserva fora do intervalo não é aceita: %s', (leaseMs) => {
    expect(() => runtime([{ ...job('rotina-a', []), leaseMs }], { clock: { now: NOON } })).toThrow(/leaseMs/u);
  });

  it('erro de uma rotina numa empresa não impede as outras empresas nem as outras rotinas', async () => {
    const calls: Calls = [];
    const clock = { now: NOON };
    const { worker } = runtime([job('rotina-a', calls, { failFor: ['empresa-b'] }), job('rotina-b', calls)], { clock });

    const report = await worker.tick();

    expect(calls).toHaveLength(6);
    expect(report.ran).toHaveLength(6);
    const failed = report.ran.filter((item) => item.error !== undefined);
    expect(failed).toEqual([{ job: 'rotina-a', companyId: 'empresa-b', processed: 0, failed: 0, error: 'FAKE_DOWN' }]);
    expect(report.ran.filter((item) => item.error === undefined).every((item) => item.processed === 2)).toBe(true);
    // O texto do erro (que pode trazer parâmetros) não vai para o relatório: só o código.
    expect(JSON.stringify(report)).not.toContain('segredo');
  });

  it('notBeforeHour: 8 não roda às 07h59 de Brasília e roda às 08h00', async () => {
    const calls: Calls = [];
    const clock = { now: new Date('2026-12-03T10:59:00.000Z') }; // 07h59 em Brasília (UTC-3)
    const { worker } = runtime([job('regua', calls, { notBeforeHour: 8 })], { clock, companies: [A] });

    expect(saoPauloHour(clock.now)).toBe(7);
    const early = await worker.tick();
    expect(calls).toHaveLength(0);
    expect(early.ran).toHaveLength(0);
    expect(early.skipped).toEqual([{ job: 'regua', companyId: 'empresa-a', reason: 'before_hour' }]);

    clock.now = new Date('2026-12-03T11:00:00.000Z'); // 08h00 em Brasília
    const onTime = await worker.tick();
    expect(calls).toEqual([{ job: 'regua', companyId: 'empresa-a' }]);
    expect(onTime.ran).toHaveLength(1);
  });

  it('notBeforeHour usa o dia de Brasília, não o UTC (23h30 de Brasília já é outro dia em UTC)', () => {
    expect(saoPauloHour(new Date('2026-12-04T02:30:00.000Z'))).toBe(23);
    expect(saoPauloHour(new Date('2026-12-04T03:00:00.000Z'))).toBe(0);
  });

  it('respeita a frequência: não repete antes de everyMs e repete depois; falha tenta de novo na rodada seguinte', async () => {
    const calls: Calls = [];
    const clock = { now: NOON };
    const failing = { fail: true };
    const flaky: FinanceJob = {
      name: 'instavel',
      everyMs: 3_600_000,
      async run(ctx) {
        calls.push({ job: 'instavel', companyId: ctx.scope.companyId });
        if (failing.fail) throw new Error('fora do ar');
        return { processed: 1, failed: 0 };
      },
    };
    const { worker } = runtime([job('horaria', calls), flaky], { clock, companies: [A] });

    await worker.tick();
    expect(calls).toEqual([{ job: 'horaria', companyId: 'empresa-a' }, { job: 'instavel', companyId: 'empresa-a' }]);

    clock.now = new Date(NOON.getTime() + 60_000);
    failing.fail = false;
    const second = await worker.tick();
    // A horária não está vencida; a que falhou tenta de novo.
    expect(calls.slice(2)).toEqual([{ job: 'instavel', companyId: 'empresa-a' }]);
    expect(second.skipped).toContainEqual({ job: 'horaria', companyId: 'empresa-a', reason: 'not_due' });

    clock.now = new Date(NOON.getTime() + 3_600_000);
    await worker.tick();
    expect(calls.slice(3)).toEqual([{ job: 'horaria', companyId: 'empresa-a' }]);
  });

  it('duas instâncias na mesma rodada rodam cada (rotina, empresa) uma vez só', async () => {
    const calls: Calls = [];
    const clock = { now: NOON };
    const slow: FinanceJob = {
      name: 'lenta',
      everyMs: 3_600_000,
      async run(ctx) {
        calls.push({ job: 'lenta', companyId: ctx.scope.companyId });
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { processed: 1, failed: 0 };
      },
    };
    const first = runtime([slow], { clock, holderId: 'instancia-1' });
    const second = runtime([slow], { clock, holderId: 'instancia-2', store: first.store });

    const [one, two] = await Promise.all([first.worker.tick(), second.worker.tick()]);

    expect(calls.map((call) => call.companyId).sort()).toEqual(['empresa-a', 'empresa-b', 'empresa-c']);
    expect(one.ran.length + two.ran.length).toBe(3);
    // Depois que a primeira termina, a segunda também não repete (a marca de frequência fica).
    await second.worker.tick();
    expect(calls).toHaveLength(3);
  });

  it('pula a empresa cujo lease está com outra instância', async () => {
    const calls: Calls = [];
    const clock = { now: NOON };
    const { worker, store } = runtime([job('rotina-a', calls)], { clock, companies: [A, B] });
    store.holdByOther('finance:rotina-a:tenant-1:empresa-a', 60_000);

    const report = await worker.tick();

    expect(calls).toEqual([{ job: 'rotina-a', companyId: 'empresa-b' }]);
    expect(report.skipped).toContainEqual({ job: 'rotina-a', companyId: 'empresa-a', reason: 'leased' });
  });

  it('--job filtra a rotina; --company e --tenant filtram a empresa', async () => {
    const calls: Calls = [];
    const clock = { now: NOON };
    const { worker } = runtime([job('rotina-a', calls), job('rotina-b', calls)], { clock, filter: { job: 'rotina-b', companyId: 'empresa-b' } });

    await worker.tick();
    expect(calls).toEqual([{ job: 'rotina-b', companyId: 'empresa-b' }]);

    const tenantCalls: Calls = [];
    const byTenant = runtime([job('rotina-a', tenantCalls)], { clock, filter: { tenantId: 'tenant-2' } });
    await byTenant.worker.tick();
    expect(tenantCalls).toEqual([{ job: 'rotina-a', companyId: 'empresa-c' }]);
  });

  it('--job com rotina que não existe falha fechado', () => {
    expect(() => runtime([job('rotina-a', [])], { clock: { now: NOON }, filter: { job: 'nao-existe' } }))
      .toThrow('FINANCE_WORKER_JOB_UNKNOWN');
  });

  it('--force ignora só a frequência (o horário mínimo continua valendo)', async () => {
    const calls: Calls = [];
    const clock = { now: NOON };
    const store = new MemoryLeaseStore(() => clock.now);
    await runtime([job('horaria', calls)], { clock, store, companies: [A] }).worker.tick();
    await runtime([job('horaria', calls)], { clock, store, companies: [A], force: true }).worker.tick();
    expect(calls).toHaveLength(2);

    const early = { now: new Date('2026-12-03T10:00:00.000Z') }; // 07h em Brasília
    const lateCalls: Calls = [];
    await runtime([job('regua', lateCalls, { notBeforeHour: 8 })], { clock: early, companies: [A], force: true }).worker.tick();
    expect(lateCalls).toHaveLength(0);
  });

  it('a saúde é por rotina E empresa: o sucesso de uma empresa não zera a falha de outra (F3-F1)', async () => {
    const calls: Calls = [];
    const clock = { now: NOON };
    const { worker } = runtime([job('rotina-a', calls, { failFor: ['empresa-a', 'empresa-b'] }), job('rotina-b', calls)], { clock });

    expect(financeWorkerHealth()).toEqual([]);
    await worker.tick();

    const health = financeWorkerHealth();
    expect(health).toEqual([
      { job: 'rotina-a', tenantId: 'tenant-1', companyId: 'empresa-a', lastSuccessAt: null, lastFailureAt: NOON.toISOString(), consecutiveFailures: 1 },
      { job: 'rotina-a', tenantId: 'tenant-1', companyId: 'empresa-b', lastSuccessAt: null, lastFailureAt: NOON.toISOString(), consecutiveFailures: 1 },
      { job: 'rotina-a', tenantId: 'tenant-2', companyId: 'empresa-c', lastSuccessAt: NOON.toISOString(), lastFailureAt: null, consecutiveFailures: 0 },
      { job: 'rotina-b', tenantId: 'tenant-1', companyId: 'empresa-a', lastSuccessAt: NOON.toISOString(), lastFailureAt: null, consecutiveFailures: 0 },
      { job: 'rotina-b', tenantId: 'tenant-1', companyId: 'empresa-b', lastSuccessAt: NOON.toISOString(), lastFailureAt: null, consecutiveFailures: 0 },
      { job: 'rotina-b', tenantId: 'tenant-2', companyId: 'empresa-c', lastSuccessAt: NOON.toISOString(), lastFailureAt: null, consecutiveFailures: 0 },
    ]);

    clock.now = new Date(NOON.getTime() + 60_000);
    await worker.tick(); // a e b de rotina-a tentam de novo e falham; c não está vencida
    clock.now = new Date(NOON.getTime() + 120_000);
    await worker.tick();
    const failing = financeWorkerHealth().find((item) => item.job === 'rotina-a' && item.companyId === 'empresa-a');
    expect(failing).toMatchObject({ consecutiveFailures: 3, lastFailureAt: clock.now.toISOString() });
    // empresa-c (que funcionou) segue com 0; o pior estado da rotina mostra a falha.
    expect(financeWorkerHealth().find((item) => item.job === 'rotina-a' && item.companyId === 'empresa-c')).toMatchObject({ consecutiveFailures: 0 });
    expect(financeWorkerJobHealth()).toEqual([
      { job: 'rotina-a', lastSuccessAt: null, lastFailureAt: clock.now.toISOString(), consecutiveFailures: 3, failingCompanies: 2 },
      { job: 'rotina-b', lastSuccessAt: NOON.toISOString(), lastFailureAt: null, consecutiveFailures: 0, failingCompanies: 0 },
    ]);
    // Visão de uma empresa só: a C não vê a falha da A.
    expect(financeWorkerJobHealth({ tenantId: 'tenant-2', companyId: 'empresa-c' })).toEqual([
      { job: 'rotina-a', lastSuccessAt: NOON.toISOString(), lastFailureAt: null, consecutiveFailures: 0, failingCompanies: 0 },
      { job: 'rotina-b', lastSuccessAt: NOON.toISOString(), lastFailureAt: null, consecutiveFailures: 0, failingCompanies: 0 },
    ]);
  });

  it('avisa cada resultado ao gravador de saúde (onHealth) e falha dele não derruba a rodada', async () => {
    const calls: Calls = [];
    const clock = { now: NOON };
    const seen: Array<{ job: string; companyId: string; ok: boolean }> = [];
    const store = new MemoryLeaseStore(() => clock.now);
    const worker = new FinanceWorkerRuntime({
      jobs: [job('rotina-a', calls, { failFor: ['empresa-a'] })],
      lease: new SchedulerLeaseCoordinator(store, 60_000, 'instancia-1', () => clock.now.getTime()),
      slots: store,
      database,
      listCompanies: async () => [A, B],
      clock: () => clock.now,
      logger: silentLogger,
      onHealth: async (record) => {
        seen.push({ job: record.job, companyId: record.scope.companyId, ok: record.ok });
        if (record.scope.companyId === 'empresa-b') throw new Error('banco do gravador fora');
      },
    });
    const report = await worker.tick();
    expect(seen).toEqual([{ job: 'rotina-a', companyId: 'empresa-a', ok: false }, { job: 'rotina-a', companyId: 'empresa-b', ok: true }]);
    expect(report.ran).toHaveLength(2);
  });

  it('lista de empresas que cai derruba a rodada inteira (nada roda pela metade)', async () => {
    const calls: Calls = [];
    const worker = new FinanceWorkerRuntime({
      jobs: [job('rotina-a', calls)],
      lease: new SchedulerLeaseCoordinator(new MemoryLeaseStore(() => NOON), 60_000, 'x', () => NOON.getTime()),
      slots: new MemoryLeaseStore(() => NOON),
      database,
      listCompanies: async () => { throw new Error('sem agendador'); },
      clock: () => NOON,
      logger: silentLogger,
    });
    await expect(worker.tick()).rejects.toThrow('sem agendador');
    expect(calls).toHaveLength(0);
  });

  it('sem rotinas registradas não consulta a lista de empresas', async () => {
    let listed = false;
    const worker = new FinanceWorkerRuntime({
      jobs: [],
      lease: new SchedulerLeaseCoordinator(new MemoryLeaseStore(() => NOON), 60_000, 'x', () => NOON.getTime()),
      slots: new MemoryLeaseStore(() => NOON),
      database,
      listCompanies: async () => { listed = true; return [A]; },
      clock: () => NOON,
      logger: silentLogger,
    });
    expect(await worker.tick()).toEqual({ ran: [], skipped: [] });
    expect(listed).toBe(false);
  });

  it('rotina com configuração inválida é recusada na montagem', () => {
    const bad = (patch: Partial<FinanceJob>) => () => runtime([{ ...job('ok', []), ...patch }], { clock: { now: NOON } });
    expect(bad({ name: 'Com Espaço' })).toThrow('FINANCE_WORKER_JOB_INVALID');
    expect(bad({ everyMs: 1_000 })).toThrow('FINANCE_WORKER_JOB_INVALID');
    expect(bad({ notBeforeHour: 24 })).toThrow('FINANCE_WORKER_JOB_INVALID');
    expect(() => runtime([job('dup', []), job('dup', [])], { clock: { now: NOON } })).toThrow('FINANCE_WORKER_JOB_DUPLICATED');
  });

  it('a lista de rotinas começa vazia e cada nome é único', () => {
    const names = FINANCE_JOBS.map((item) => item.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('F3-F2: lista de empresas pelo agendador', () => {
  // F3-FUSO: a lista passou a trazer o fuso de negócio (função finance_worker_company_zones, migração 001799); sem fuso → padrão.
  it('lê só ids e o fuso da função do agendador', async () => {
    const queries: string[] = [];
    const list = postgresFinanceCompanies({
      execute: async (query: SQL) => {
        queries.push(new PgDialect().sqlToQuery(query).sql);
        return { rows: [{ tenant_id: 't1', company_id: 'a', timezone: 'America/Manaus' }, { tenant_id: 't2', company_id: 'b' }] };
      },
    });
    expect(await list()).toEqual([{ tenantId: 't1', companyId: 'a', timeZone: 'America/Manaus' }, { tenantId: 't2', companyId: 'b', timeZone: 'America/Sao_Paulo' }]);
    expect(queries).toEqual(['SELECT tenant_id, company_id, timezone FROM dz23_private.finance_worker_company_zones()']);
  });

  it('função ainda ausente no banco vira erro claro (FINANCE_WORKER_COMPANIES_SOURCE_MISSING)', async () => {
    const list = postgresFinanceCompanies({
      execute: async () => { throw Object.assign(new Error('Failed query'), { cause: { code: '42883' } }); },
    });
    await expect(list()).rejects.toMatchObject({ code: 'FINANCE_WORKER_COMPANIES_SOURCE_MISSING' });
    const other = postgresFinanceCompanies({ execute: async () => { throw Object.assign(new Error('x'), { code: '57P01' }); } });
    await expect(other()).rejects.toMatchObject({ code: '57P01' });
  });
});

describe('F3-F2: argumentos do worker:financeiro', () => {
  it('lê --once, --job, --company, --tenant, --force e --interval-ms', () => {
    expect(parseFinanceWorkerArgs([])).toEqual({ once: false, force: false, intervalMs: 60_000, filter: {} });
    expect(parseFinanceWorkerArgs(['--once', '--job=regua-cobranca', '--company=empresa-a', '--tenant=t1', '--force', '--interval-ms=120000']))
      .toEqual({ once: true, force: true, intervalMs: 120_000, filter: { job: 'regua-cobranca', companyId: 'empresa-a', tenantId: 't1' } });
  });

  it('recusa intervalo fora da faixa e argumento desconhecido', () => {
    expect(() => parseFinanceWorkerArgs(['--interval-ms=500'])).toThrow('FINANCE_WORKER_INTERVAL_INVALID');
    expect(() => parseFinanceWorkerArgs(['--jobs=x'])).toThrow('FINANCE_WORKER_ARGUMENT_UNKNOWN');
    expect(() => parseFinanceWorkerArgs(['--job='])).toThrow('FINANCE_WORKER_ARGUMENT_UNKNOWN');
  });
});
