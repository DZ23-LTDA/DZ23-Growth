import { afterEach, describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { INVENTORY_RECONCILIATION_EVERY_MS, INVENTORY_RECONCILIATION_JOB, InventoryReconciliationDivergentError } from '../api/src/inventory/ledger/index.js';
import { EXPIRY_ALERTS_JOB } from '../api/src/inventory/lots/index.js';
import { INVENTORY_RESERVATION_EXPIRY_EVERY_MS, INVENTORY_RESERVATION_EXPIRY_JOB } from '../api/src/inventory/reservations/index.js';
import { TEF_RECHECK_EVERY_MS, TEF_RECHECK_JOB, tefRecheckOperationsJob } from '../api/src/pos/tef/tef-recheck.job.js';
import { FINANCE_JOBS } from '../api/src/scheduler/finance-jobs.js';
import { FinanceJobDegradedError } from '../api/src/scheduler/finance-job-degraded.js';
import { financeWorkerJobHealth, resetFinanceWorkerHealth } from '../api/src/scheduler/finance-worker.runtime.js';
import { FISCAL_JOBS } from '../api/src/scheduler/fiscal-jobs.js';
import { OPERATIONS_JOBS, inventoryReconciliationOperationsJob, operationsWorkerHealthEntry } from '../api/src/scheduler/operations-jobs.js';
import {
  OPERATIONS_DEGRADE_AFTER_FAILURES, OperationsWorkerRuntime, createOperationsWorkerHealthEntry, degradeAfterRepeatedFailures, parseOperationsWorkerArgs,
  workerAuditRequest,
} from '../api/src/scheduler/operations-worker.runtime.js';
import { MEDIA_RETENTION_EVERY_MS, MEDIA_RETENTION_JOB, MEDIA_RETENTION_NOT_BEFORE_HOUR } from '../api/src/service-orders/attachments/media-retention.job.js';
import { ORPHAN_PHOTOS_JOB } from '../api/src/service-orders/attachments/orphan-photos.job.js';
import { SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { validEnv } from './helpers/env.js';

import type { ProviderHealthEnv, StoredProviderHealth } from '../api/src/integrations/health/registry.js';
import type { FinanceJob, FinanceJobContext, FinanceWorkerLogger } from '../api/src/scheduler/finance-worker.runtime.js';
import type { SchedulerLeaseHandle, SchedulerLeaseStore } from '../api/src/scheduling/index.js';

/*
 * F5-B3: worker de operações (`worker:operacoes`). Padrão do worker financeiro/fiscal: trava por (rotina, empresa), marca de
 * frequência, saúde por rotina e empresa, erro isolado por empresa e a regra do `finance-job-degraded.ts` (falha de saúde NÃO
 * devolve a marca: sem laço apertado). Liga as rotinas `conferencia-estoque` (B2) e `reconsulta-tef` (D4) e as da B3
 * (`alertas-validade`, `limpeza-fotos-os`). Relógio falso.
 */
const A = { tenantId: 'tenant-ops', companyId: 'empresa-a', timeZone: 'America/Sao_Paulo' };
const B = { tenantId: 'tenant-ops', companyId: 'empresa-b', timeZone: 'America/Sao_Paulo' };

afterEach(() => resetFinanceWorkerHealth());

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

function worker(jobs: readonly FinanceJob[], clock: { now: Date }, options: { filter?: { job?: string; companyId?: string; tenantId?: string } } = {}) {
  const store = new MemoryLeaseStore(() => clock.now);
  return new OperationsWorkerRuntime({
    jobs, lease: new SchedulerLeaseCoordinator(store, 60_000, 'instancia-1', () => clock.now.getTime()), slots: store, database,
    listCompanies: async () => [A, B], clock: () => clock.now, logger: silent, ...(options.filter ? { filter: options.filter } : {}),
  });
}

/** As rotinas de verdade (nome, frequência, horário), com a execução trocada por um contador. */
function counted(calls: Map<string, number>, behavior: (job: FinanceJob, ctx: FinanceJobContext) => void = () => undefined): FinanceJob[] {
  return OPERATIONS_JOBS.map((job) => ({
    ...job,
    async run(ctx: FinanceJobContext) {
      calls.set(`${job.name}:${ctx.scope.companyId}`, (calls.get(`${job.name}:${ctx.scope.companyId}`) ?? 0) + 1);
      behavior(job, ctx);
      return { processed: 0, failed: 0 };
    },
  }));
}

describe('F5-B3: rotinas registradas no worker de operações', () => {
  it('registra alertas-validade, conferencia-estoque (B2), reconsulta-tef (D4), limpeza-fotos-os, reservas-expiradas (B4, junção O3), expurgo-midia-os (FIX-PEND-88, JUNCAO-W3 da F6), limpeza-oauth (F7-B3), limpeza-pedidos-ia (F7-FIX-K4) e acerto-limite-ia (F7-LOTE-IA), com a frequência e o horário de cada uma', () => {
    expect(OPERATIONS_JOBS.map((job) => job.name)).toEqual([EXPIRY_ALERTS_JOB, INVENTORY_RECONCILIATION_JOB, TEF_RECHECK_JOB, ORPHAN_PHOTOS_JOB, INVENTORY_RESERVATION_EXPIRY_JOB, MEDIA_RETENTION_JOB, 'limpeza-oauth', 'limpeza-pedidos-ia', 'acerto-limite-ia']);
    expect(OPERATIONS_JOBS).toContain(tefRecheckOperationsJob);
    expect(OPERATIONS_JOBS).toContain(inventoryReconciliationOperationsJob);
    const schedule = Object.fromEntries(OPERATIONS_JOBS.map((job) => [job.name, { everyMs: job.everyMs, notBeforeHour: job.notBeforeHour, daily: job.oncePerBusinessDay === true }]));
    expect(schedule).toEqual({
      'alertas-validade': { everyMs: 86_400_000, notBeforeHour: 6, daily: true },
      'conferencia-estoque': { everyMs: INVENTORY_RECONCILIATION_EVERY_MS, notBeforeHour: undefined, daily: false },
      'reconsulta-tef': { everyMs: TEF_RECHECK_EVERY_MS, notBeforeHour: undefined, daily: false },
      'limpeza-fotos-os': { everyMs: 86_400_000, notBeforeHour: 3, daily: true },
      'reservas-expiradas': { everyMs: INVENTORY_RESERVATION_EXPIRY_EVERY_MS, notBeforeHour: undefined, daily: false },
      'expurgo-midia-os': { everyMs: 86_400_000, notBeforeHour: 4, daily: true },
      'limpeza-oauth': { everyMs: 86_400_000, notBeforeHour: 3, daily: true },
      'limpeza-pedidos-ia': { everyMs: 86_400_000, notBeforeHour: 3, daily: true },
      'acerto-limite-ia': { everyMs: 300_000, notBeforeHour: undefined, daily: false },
    });
    expect(MEDIA_RETENTION_EVERY_MS).toBe(86_400_000);
    expect(MEDIA_RETENTION_NOT_BEFORE_HOUR).toBe(4);
    expect(INVENTORY_RESERVATION_EXPIRY_EVERY_MS).toBe(300_000);
    expect(INVENTORY_RECONCILIATION_EVERY_MS).toBe(3_600_000);
    expect(TEF_RECHECK_EVERY_MS).toBe(60_000);
    // O runtime valida nomes e frequências na criação (lança se algo estiver fora).
    expect(() => worker(OPERATIONS_JOBS, { now: new Date() })).not.toThrow();
  });

  it('os nomes não colidem com as rotinas do financeiro nem do fiscal (as chaves de lease têm o mesmo prefixo)', () => {
    const others = new Set([...FINANCE_JOBS, ...FISCAL_JOBS].map((job) => job.name));
    for (const job of OPERATIONS_JOBS) expect(others.has(job.name), job.name).toBe(false);
  });

  it('roda cada rotina no intervalo certo (relógio falso, 2 dias, tick de 1 min, fuso de São Paulo)', async () => {
    const calls = new Map<string, number>();
    const clock = { now: new Date('2027-01-01T03:00:00.000Z') }; // 00:00 em São Paulo
    const runtime = worker(counted(calls), clock);
    for (let minute = 0; minute < 2 * 24 * 60; minute += 1) {
      await runtime.tick();
      clock.now = new Date(clock.now.getTime() + 60_000);
    }
    for (const company of [A.companyId, B.companyId]) {
      expect(calls.get(`reconsulta-tef:${company}`)).toBe(2 * 24 * 60);
      expect(calls.get(`conferencia-estoque:${company}`)).toBe(48);
      expect(calls.get(`alertas-validade:${company}`)).toBe(2);
      expect(calls.get(`limpeza-fotos-os:${company}`)).toBe(2);
    }
  });

  it('rotina degradada (FinanceJobDegradedError) roda no intervalo normal, não a cada tick; a saúde conta as falhas', async () => {
    const calls = new Map<string, number>();
    const clock = { now: new Date('2027-01-01T15:00:00.000Z') };
    const runtime = worker(counted(calls, (job, ctx) => {
      if (job.name === INVENTORY_RECONCILIATION_JOB && ctx.scope.companyId === A.companyId) {
        throw new InventoryReconciliationDivergentError([{ level: 'empresa_x_depositos', productId: 'p', found: '1.000', expected: '0.000', difference: '1.000' }]);
      }
    }), clock, { filter: { job: INVENTORY_RECONCILIATION_JOB } });
    for (let minute = 0; minute < 180; minute += 1) {
      await runtime.tick();
      clock.now = new Date(clock.now.getTime() + 60_000);
    }
    expect(calls.get(`conferencia-estoque:${A.companyId}`)).toBe(3);
    expect(calls.get(`conferencia-estoque:${B.companyId}`)).toBe(3);
    expect(financeWorkerJobHealth(A).find((item) => item.job === INVENTORY_RECONCILIATION_JOB)).toMatchObject({ consecutiveFailures: 3 });
    expect(financeWorkerJobHealth(B).find((item) => item.job === INVENTORY_RECONCILIATION_JOB)).toMatchObject({ consecutiveFailures: 0 });
  });

  it('erro comum devolve a marca e tenta no tick seguinte; a 3ª falha seguida vira degradada (mantém a marca, mesmo código)', async () => {
    let failing = true;
    const calls: number[] = [];
    const job = degradeAfterRepeatedFailures({
      name: 'rotina-teste', everyMs: 3_600_000,
      async run(ctx) {
        calls.push(ctx.now.getTime());
        if (failing) throw Object.assign(new Error('banco caiu SINTETICO'), { code: 'FAKE_DB_DOWN' });
        return { processed: 1, failed: 0 };
      },
    });
    const ctx = (now: Date): FinanceJobContext => ({ now, scope: A, timeZone: A.timeZone, today: '2027-01-01', database, logger: silent, checkpoint: async () => undefined });
    await expect(job.run(ctx(new Date(1)))).rejects.not.toBeInstanceOf(FinanceJobDegradedError);
    await expect(job.run(ctx(new Date(2)))).rejects.not.toBeInstanceOf(FinanceJobDegradedError);
    const third = job.run(ctx(new Date(3)));
    await expect(third).rejects.toBeInstanceOf(FinanceJobDegradedError);
    await expect(third).rejects.toMatchObject({ code: 'FAKE_DB_DOWN' });
    // A contagem recomeça depois da degradada; outra empresa tem a sua própria; sucesso zera.
    await expect(job.run(ctx(new Date(4)))).rejects.not.toBeInstanceOf(FinanceJobDegradedError);
    await expect(job.run({ ...ctx(new Date(5)), scope: B })).rejects.not.toBeInstanceOf(FinanceJobDegradedError);
    failing = false;
    await expect(job.run(ctx(new Date(6)))).resolves.toEqual({ processed: 1, failed: 0 });
    failing = true;
    await expect(job.run(ctx(new Date(7)))).rejects.not.toBeInstanceOf(FinanceJobDegradedError);
    expect(OPERATIONS_DEGRADE_AFTER_FAILURES).toBe(3);

    // No worker: 3 tentativas em 3 ticks e depois espera o intervalo normal (1 h), sem laço.
    const counter = new Map<string, number>();
    const clock = { now: new Date('2027-01-01T15:00:00.000Z') };
    const runtime = worker(counted(counter, (each, context) => {
      if (each.name === TEF_RECHECK_JOB) return;
      if (each.name === INVENTORY_RECONCILIATION_JOB && context.scope.companyId === A.companyId) throw Object.assign(new Error('x'), { code: 'FAKE_DB_DOWN' });
    }), clock, { filter: { job: INVENTORY_RECONCILIATION_JOB } });
    for (let minute = 0; minute < 59; minute += 1) {
      await runtime.tick();
      clock.now = new Date(clock.now.getTime() + 60_000);
    }
    expect(counter.get(`conferencia-estoque:${A.companyId}`)).toBe(3);
    expect(counter.get(`conferencia-estoque:${B.companyId}`)).toBe(1);
  });

  it('--once --job=alertas-validade roda só essa rotina; rotina desconhecida não sobe', async () => {
    expect(parseOperationsWorkerArgs(['--once', '--job=alertas-validade'])).toEqual({ once: true, force: false, intervalMs: 60_000, filter: { job: 'alertas-validade' } });
    expect(parseOperationsWorkerArgs(['--company=empresa-a', '--tenant=tenant-ops', '--force'])).toMatchObject({ force: true, filter: { companyId: 'empresa-a', tenantId: 'tenant-ops' } });
    expect(() => parseOperationsWorkerArgs(['--qualquer'])).toThrow(/FINANCE_WORKER_ARGUMENT_UNKNOWN/u);
    const calls = new Map<string, number>();
    const clock = { now: new Date('2027-01-01T12:00:00.000Z') };
    const report = await worker(counted(calls), clock, { filter: { job: EXPIRY_ALERTS_JOB } }).tick();
    expect([...calls.keys()].sort()).toEqual([`alertas-validade:${A.companyId}`, `alertas-validade:${B.companyId}`]);
    expect(report.ran.map((item) => item.job)).toEqual(['alertas-validade', 'alertas-validade']);
    expect(() => worker(OPERATIONS_JOBS, clock, { filter: { job: 'nao-existe' } })).toThrow(/FINANCE_WORKER_JOB_UNKNOWN/u);
  });

  it('cartão de saúde das rotinas de operações: lê as linhas worker:<rotina> do banco, mostra a pior e ignora as do financeiro', async () => {
    const row = (job: string, failures: number): StoredProviderHealth => ({
      providerId: `worker:${job}`, status: 'ok', checkedAt: '2027-01-01T12:00:00.000Z', latencyMs: null, message: '', lastSuccessAt: '2027-01-01T11:00:00.000Z', consecutiveFailures: failures,
    });
    const card = operationsWorkerHealthEntry({ env: {} as ProviderHealthEnv, workerRows: async () => [row('alertas-validade', 0), row('conferencia-estoque', 3), row('recorrencias', 9)] });
    expect(card.id).toBe('rotinas-operacoes');
    expect(await card.mode(A)).toBe('real');
    const health = await card.check(A);
    expect(health).toMatchObject({ status: 'degradado' });
    expect(health.message).toContain('conferencia-estoque');
    expect(card.fromStored?.([row('alertas-validade', 1), row('recorrencias', 9)])?.health).toMatchObject({ status: 'ok' });
    expect(card.nextAction?.('real', { status: 'nao_configurado', checkedAt: '', latencyMs: null, message: '' })).toContain('npm run worker:operacoes');
    const empty = createOperationsWorkerHealthEntry(() => [])({ env: {} as ProviderHealthEnv });
    expect(await empty.mode(A)).toBe('desligado');
  });

  it('trilha das rotinas: requisição sintética sem sessão e sem IP (a trilha grava como sistema)', () => {
    const request = workerAuditRequest('worker:alertas-validade');
    expect(request.id).toBe('worker:alertas-validade');
    expect(request.ip).toBeUndefined();
    expect(request.authenticated).toBe(false);
    expect(request.actor).toBeUndefined();
  });
});
