import { afterEach, describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InMemoryStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import {
  EXPIRY_ALERTS_JOB, InMemoryLotRepository, LotService, createExpiryAlertsJob, expiryAlertId, expiryAlertTitle, expiryThresholds, runExpiryAlerts, thresholdFor,
} from '../api/src/inventory/lots/index.js';
import { FinanceJobDegradedError } from '../api/src/scheduler/finance-job-degraded.js';
import { financeWorkerJobHealth, resetFinanceWorkerHealth } from '../api/src/scheduler/finance-worker.runtime.js';
import { OperationsWorkerRuntime, createOperationsWorkerHealthEntry } from '../api/src/scheduler/operations-worker.runtime.js';
import { SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { validEnv } from './helpers/env.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { ExpiryAlertsRuntime } from '../api/src/inventory/lots/index.js';
import type { ProviderHealthEnv } from '../api/src/integrations/health/registry.js';
import type { FinanceJobContext, FinanceWorkerLogger } from '../api/src/scheduler/finance-worker.runtime.js';
import type { SchedulerLeaseHandle, SchedulerLeaseStore } from '../api/src/scheduling/index.js';

/*
 * F5-B3: rotina `alertas-validade` (ADR-0007 §2.7). Faixas = antecedência da empresa (padrão 30), 7 e 0 dias; um alerta por
 * lote e faixa (id idempotente + UNIQUE no banco); erro de um lote não para os outros; erro de uma empresa não para as
 * outras e 3 seguidas degradam a saúde SEM laço apertado (relógio falso). "Hoje" é injetado. Dados SINTETICOS.
 */
const A = { tenantId: 'tenant-b3', companyId: 'empresa-a' };
const B = { tenantId: 'tenant-b3', companyId: 'empresa-b' };
const P = '10000000-0000-4000-8000-0000000000c3';
const NO_EXPIRY = '10000000-0000-4000-8000-0000000000c4';
const MAIN = '20000000-0000-4000-8000-0000000000c3';

afterEach(() => resetFinanceWorkerHealth());

function fixture() {
  const ledgerRepository = new InMemoryStockLedgerRepository();
  for (const scope of [A, B]) {
    ledgerRepository.seedProduct(scope, { productId: P, name: 'Iogurte natural', tracksLots: true, tracksExpiry: true });
    // Controla lote mas não validade: lote sem validade nunca gera alerta.
    ledgerRepository.seedProduct(scope, { productId: NO_EXPIRY, name: 'Parafuso', tracksLots: true });
    ledgerRepository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  }
  const ledger = new StockLedgerService<unknown>(ledgerRepository, { today: () => '2027-01-01' });
  const lots = new InMemoryLotRepository(ledgerRepository);
  const events: Array<AuditEvent & { company: string }> = [];
  const runtime: ExpiryAlertsRuntime<unknown> = {
    repository: lots,
    transaction: (_scope, work) => lots.transaction(work),
    audit: async (scope, event) => { events.push({ ...event, company: scope.companyId }); },
  };
  let key = 0;
  const entry = async (scope: typeof A, code: string, expiresOn: string | null, qtyMilli: number) => ledgerRepository.transaction((tx) => ledger.post(tx, scope, 'teste', [{
    kind: 'entry', productId: expiresOn ? P : NO_EXPIRY, locationId: MAIN, lotId: null, newLot: { code, ...(expiresOn ? { expiresOn } : {}) }, qtyMilli, valueCents: qtyMilli,
    origin: { kind: 'estoque_manual', id: `entrada-${key += 1}` }, effectKey: `teste-b3-alerta:${key}`, reason: 'Entrada SINTETICO',
  }]));
  const output = async (scope: typeof A, lotCode: string, qtyMilli: number) => {
    const lotId = ledgerRepository.lotRows(scope).find((lot) => lot.code === lotCode)!.id;
    await ledgerRepository.transaction((tx) => ledger.post(tx, scope, 'teste', [{
      kind: 'output', productId: P, locationId: MAIN, lotId, qtyMilli, origin: { kind: 'estoque_manual', id: `saida-${key += 1}` },
      effectKey: `teste-b3-saida:${key}`, reason: 'Saída SINTETICO',
    }]));
  };
  const lotIdOf = (scope: typeof A, code: string) => ledgerRepository.lotRows(scope).find((lot) => lot.code === code)!.id;
  return { ledgerRepository, lots, runtime, events, entry, output, lotIdOf };
}

describe('F5-B3: faixas do alerta de validade (funções puras)', () => {
  it('faixas = antecedência, 7 (se menor que a antecedência) e 0; a faixa do dia é a menor que cobre os dias que faltam', () => {
    expect(expiryThresholds(30)).toEqual([30, 7, 0]);
    expect(expiryThresholds(7)).toEqual([7, 0]);
    expect(expiryThresholds(5)).toEqual([5, 0]);
    expect(expiryThresholds(60)).toEqual([60, 7, 0]);
    expect(() => expiryThresholds(0)).toThrow(/1 a 365/u);
    expect(() => expiryThresholds(366)).toThrow(/1 a 365/u);
    const bands = expiryThresholds(30);
    expect([31, 30, 8, 7, 1, 0, -3].map((days) => thresholdFor(days, bands))).toEqual([null, 30, 30, 7, 7, 0, 0]);
  });

  it('id idempotente por (inquilino, empresa, lote, faixa) e texto do aviso', () => {
    const lot = '40000000-0000-4000-8000-0000000000c3';
    expect(expiryAlertId(A, lot, 7)).toBe(expiryAlertId(A, lot.toUpperCase(), 7));
    expect(expiryAlertId(A, lot, 7)).not.toBe(expiryAlertId(A, lot, 30));
    expect(expiryAlertId(A, lot, 7)).not.toBe(expiryAlertId(B, lot, 7));
    expect(expiryAlertTitle('L-01', 'Iogurte', 5)).toBe('Lote L-01 de Iogurte vence em 5 dias');
    expect(expiryAlertTitle('L-01', 'Iogurte', 1)).toBe('Lote L-01 de Iogurte vence em 1 dia');
    expect(expiryAlertTitle('L-01', 'Iogurte', 0)).toBe('Lote L-01 de Iogurte vence hoje');
    expect(expiryAlertTitle('L-01', 'Iogurte', -2)).toBe('Lote L-01 de Iogurte venceu há 2 dias');
  });
});

describe('F5-B3: rodada da rotina numa empresa', () => {
  it('alerta de validade sai uma vez por faixa e não repete na rodada seguinte; muda de faixa com o passar dos dias', async () => {
    const { runtime, lots, events, entry, lotIdOf } = fixture();
    await entry(A, 'L-JAN', '2027-01-31', 2_000);
    await entry(A, 'L-LONGE', '2027-06-01', 1_000);
    await entry(A, 'L-SEM', null, 1_000);
    // 2027-01-01: faltam 30 dias → faixa 30.
    expect(await runExpiryAlerts(runtime, A, '2027-01-01')).toMatchObject({ alertDays: 30, created: 1, repeated: 0, failed: 0, truncated: false });
    expect(lots.alertRows(A)).toEqual([expect.objectContaining({
      id: expiryAlertId(A, lotIdOf(A, 'L-JAN'), 30), lotId: lotIdOf(A, 'L-JAN'), productId: P, thresholdDays: 30, expiresOn: '2027-01-31', onHandMilli: 2_000,
      businessDate: '2027-01-01',
    })]);
    // Mesma faixa no dia seguinte: nada novo (nem trilha).
    expect(await runExpiryAlerts(runtime, A, '2027-01-02')).toMatchObject({ created: 0, candidates: 0 });
    expect(events).toHaveLength(1);
    // Faltam 7 dias → faixa 7; depois 0 (vence hoje); depois vencido continua na faixa 0 (sem repetir).
    expect((await runExpiryAlerts(runtime, A, '2027-01-24')).created).toBe(1);
    expect((await runExpiryAlerts(runtime, A, '2027-01-25')).created).toBe(0);
    expect((await runExpiryAlerts(runtime, A, '2027-01-31')).created).toBe(1);
    expect((await runExpiryAlerts(runtime, A, '2027-02-05')).created).toBe(0);
    expect(lots.alertRows(A).map((alert) => alert.thresholdDays).sort((left, right) => right - left)).toEqual([30, 7, 0]);
    expect(events.map((event) => event.action)).toEqual(['inventory.lot.expiry_alerted', 'inventory.lot.expiry_alerted', 'inventory.lot.expiry_alerted']);
    expect(events[0]).toMatchObject({ resource: 'inventory_lot_expiry_alerts', company: A.companyId });
  });

  it('rotina parada alguns dias: o lote pula para a faixa de hoje (sem alertar as que passaram); antecedência da empresa vale', async () => {
    const { runtime, lots, entry } = fixture();
    await entry(A, 'L-01', '2027-01-10', 1_000);
    expect((await runExpiryAlerts(runtime, A, '2027-01-06')).created).toBe(1);
    expect(lots.alertRows(A).map((alert) => alert.thresholdDays)).toEqual([7]);
    lots.setExpiryAlertDays(B, 5);
    await entry(B, 'L-B', '2027-01-10', 1_000);
    expect(await runExpiryAlerts(runtime, B, '2027-01-04')).toMatchObject({ alertDays: 5, created: 0 });
    expect(await runExpiryAlerts(runtime, B, '2027-01-05')).toMatchObject({ alertDays: 5, created: 1 });
    expect(lots.alertRows(B).map((alert) => alert.thresholdDays)).toEqual([5]);
  });

  it('lote sem saldo, sem validade, longe do vencimento ou de outra empresa não gera alerta', async () => {
    const { runtime, lots, entry, output } = fixture();
    await entry(A, 'L-ZERADO', '2027-01-05', 1_000);
    await output(A, 'L-ZERADO', 1_000);
    await entry(A, 'L-SEM', null, 1_000);
    await entry(A, 'L-LONGE', '2027-03-01', 1_000);
    await entry(B, 'L-OUTRA', '2027-01-05', 1_000);
    expect((await runExpiryAlerts(runtime, A, '2027-01-01')).created).toBe(0);
    expect(lots.alertRows(A)).toEqual([]);
    expect(lots.alertRows(B)).toEqual([]);
  });

  it('duas rodadas ao mesmo tempo no mesmo dia (duas instâncias) não duplicam: a segunda cai no "já tinha"', async () => {
    const { runtime, lots, events, entry } = fixture();
    await entry(A, 'L-01', '2027-01-20', 1_000);
    const [first, second] = await Promise.all([runExpiryAlerts(runtime, A, '2027-01-01'), runExpiryAlerts(runtime, A, '2027-01-01')]);
    expect(first.created + second.created).toBe(1);
    expect(first.repeated + second.repeated).toBe(1);
    expect(lots.alertRows(A)).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  it('erro de um lote não para os outros; a rotina termina degradada (sem devolver a marca)', async () => {
    const { runtime, lots, entry, lotIdOf } = fixture();
    await entry(A, 'L-01', '2027-01-05', 1_000);
    await entry(A, 'L-02', '2027-01-06', 1_000);
    await entry(A, 'L-03', '2027-01-07', 1_000);
    const broken = lotIdOf(A, 'L-02');
    const failing: ExpiryAlertsRuntime<unknown> = {
      ...runtime,
      repository: Object.assign(Object.create(lots) as InMemoryLotRepository, {
        insertExpiryAlert: (tx: unknown, scope: typeof A, actor: string, alert: Parameters<InMemoryLotRepository['insertExpiryAlert']>[3]) =>
          (alert.lotId === broken ? Promise.reject(Object.assign(new Error('falha SINTETICA'), { code: 'FAKE_LOT_DOWN' })) : lots.insertExpiryAlert(tx, scope, actor, alert)),
      }),
    };
    const report = await runExpiryAlerts(failing, A, '2027-01-01');
    expect(report).toMatchObject({ created: 2, failed: 1, codes: ['FAKE_LOT_DOWN'] });
    expect(lots.alertRows(A).map((alert) => alert.lotId).sort()).toEqual([lotIdOf(A, 'L-01'), lotIdOf(A, 'L-03')].sort());
    const job = createExpiryAlertsJob(() => failing);
    await expect(job.run(context(A, '2027-01-01'))).rejects.toBeInstanceOf(FinanceJobDegradedError);
    await expect(job.run(context(A, '2027-01-01'))).rejects.toMatchObject({ code: 'INVENTORY_EXPIRY_ALERTS_PARTIAL' });
  });

  it('mais candidatos que o teto: grava até o teto e termina degradada (o resto entra na próxima rodada)', async () => {
    const { runtime, lots, entry } = fixture();
    for (const code of ['L-01', 'L-02', 'L-03']) await entry(A, code, '2027-01-05', 1_000);
    await expect(createExpiryAlertsJob(() => runtime, { maxLots: 2 }).run(context(A, '2027-01-01'))).rejects.toMatchObject({ code: 'INVENTORY_EXPIRY_ALERTS_PARTIAL' });
    expect(lots.alertRows(A)).toHaveLength(2);
    expect(await createExpiryAlertsJob(() => runtime, { maxLots: 2 }).run(context(A, '2027-01-01'))).toEqual({ processed: 1, failed: 0 });
    expect(lots.alertRows(A)).toHaveLength(3);
  });

  it('o sino mostra o alerta mais urgente de cada lote ainda com saldo, mais urgente primeiro, com o texto do dia', async () => {
    const { runtime, lots, entry, output, lotIdOf } = fixture();
    await entry(A, 'L-JAN', '2027-01-31', 2_000);
    await entry(A, 'L-FEV', '2027-01-08', 1_000);
    await entry(A, 'L-ZERA', '2027-01-03', 1_000);
    await runExpiryAlerts(runtime, A, '2027-01-01');
    await runExpiryAlerts(runtime, A, '2027-01-24');
    await output(A, 'L-ZERA', 1_000);
    const service = new LotService<unknown>({ repository: lots, transaction: (_scope, work) => lots.transaction(work), auditTransaction: () => undefined, today: () => '2027-01-25' });
    const bell = await service.expiryAlerts(A, { locationIds: [MAIN], limit: 10 });
    expect(bell.count).toBe(2);
    expect(bell.alerts.map((alert) => [alert.lotCode, alert.thresholdDays, alert.daysLeft, alert.title])).toEqual([
      ['L-FEV', 0, -17, 'Lote L-FEV de Iogurte natural venceu há 17 dias'],
      ['L-JAN', 7, 6, 'Lote L-JAN de Iogurte natural vence em 6 dias'],
    ]);
    expect(bell.alerts[1]).toMatchObject({ lotId: lotIdOf(A, 'L-JAN'), onHandMilli: 2_000, productId: P });
    // Depósito fora do acesso: o lote some do sino.
    expect((await service.expiryAlerts(A, { locationIds: [], limit: 10 })).count).toBe(0);
    expect((await service.expiryAlerts(A, { locationIds: [MAIN], limit: 1 })).alerts).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------------
 * No worker de operações (relógio falso)
 * ---------------------------------------------------------------------------------------------- */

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

function context(scope: typeof A, today: string): FinanceJobContext {
  return { now: new Date(`${today}T12:00:00.000Z`), scope, timeZone: 'America/Sao_Paulo', today, database, logger: silent, checkpoint: async () => undefined };
}

describe('F5-B3: alertas-validade no worker de operações', () => {
  it('erro de uma empresa não para as outras; 3 seguidas degradam a saúde sem laço (a próxima tentativa só no dia seguinte)', async () => {
    const { runtime, lots, entry } = fixture();
    await entry(B, 'L-B', '2027-01-05', 1_000);
    const calls: string[] = [];
    const job = createExpiryAlertsJob((ctx) => {
      calls.push(ctx.scope.companyId);
      if (ctx.scope.companyId === A.companyId) {
        return { ...runtime, transaction: () => Promise.reject(Object.assign(new Error('banco caiu SINTETICO'), { code: 'FAKE_DB_DOWN' })) };
      }
      return runtime;
    });
    const clock = { now: new Date('2027-01-01T09:00:00.000Z') }; // 06:00 em São Paulo
    const store = new MemoryLeaseStore(() => clock.now);
    const worker = new OperationsWorkerRuntime({
      jobs: [job], lease: new SchedulerLeaseCoordinator(store, 60_000, 'instancia-1', () => clock.now.getTime()), slots: store, database,
      listCompanies: async () => [{ ...A, timeZone: 'America/Sao_Paulo' }, { ...B, timeZone: 'America/Sao_Paulo' }], clock: () => clock.now, logger: silent,
    });
    const codes: Array<string | undefined> = [];
    for (let minute = 0; minute < 120; minute += 1) {
      const report = await worker.tick();
      codes.push(...report.ran.filter((item) => item.companyId === A.companyId).map((item) => item.error));
      clock.now = new Date(clock.now.getTime() + 60_000);
    }
    // A: 3 tentativas (06:00, 06:01, 06:02) e para — sem laço de minuto em minuto; B rodou uma vez e gravou o alerta.
    expect(calls.filter((company) => company === A.companyId)).toHaveLength(3);
    expect(calls.filter((company) => company === B.companyId)).toHaveLength(1);
    expect(codes).toEqual(['FAKE_DB_DOWN', 'FAKE_DB_DOWN', 'FAKE_DB_DOWN']);
    expect(lots.alertRows(B)).toHaveLength(1);
    const health = financeWorkerJobHealth(A).find((item) => item.job === EXPIRY_ALERTS_JOB);
    expect(health).toMatchObject({ consecutiveFailures: 3 });
    const card = createOperationsWorkerHealthEntry(() => [EXPIRY_ALERTS_JOB])({ env: {} as ProviderHealthEnv });
    expect((await card.check(A)).status).toBe('degradado');
    expect((await card.check(B)).status).toBe('ok');
    // Dia seguinte, 06:00 em São Paulo: tenta de novo uma vez.
    clock.now = new Date('2027-01-02T09:00:00.000Z');
    await worker.tick();
    expect(calls.filter((company) => company === A.companyId)).toHaveLength(4);
  });
});
