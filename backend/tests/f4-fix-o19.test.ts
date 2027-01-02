import { afterEach, describe, expect, it } from 'vitest';

import { EVENT_TRANSIENT_MAX_ROUNDS, eventConsumerState } from '../api/src/accounting-events/event-cursor.js';
import { isTransientDatabaseError } from '../api/src/database/transient-error.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createFiscalAutoIssueJob } from '../api/src/fiscal/origins/auto-issue.job.js';
import {
  InMemorySettlementLinkStore,
  SETTLEMENT_LINK_RECOVERED_ACTION,
  SETTLEMENT_LINK_SKIPPED_ACTION,
  SettlementLinkConsumer,
  createSettlementLinkJob,
  openSkippedOf,
  openSkippedPage,
} from '../api/src/fiscal/settlement/index.js';
import { FinanceWorkerRuntime, financeWorkerHealth, resetFinanceWorkerHealth } from '../api/src/scheduler/finance-worker.runtime.js';
import { SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { validEnv } from './helpers/env.js';

import type { SettlementConsumerBackend } from '../api/src/fiscal/settlement/index.js';
import type { FinanceJob, FinanceWorkerLogger } from '../api/src/scheduler/finance-worker.runtime.js';
import type { SchedulerLeaseHandle, SchedulerLeaseStore } from '../api/src/scheduling/index.js';

/*
 * F4-FIX-O19: o que a auditoria de a9ec0a4e..4e5bbf67 achou nos consumidores do log contábil e no worker.
 *   T1 — rotina que termina com falha "de saúde" (o consumidor fez a rodada; só sinaliza que algo ficou para trás) não roda mais a
 *        cada tick: a marca de frequência fica; a saúde continua com falha.
 *   T2 — erro passageiro do banco tem teto de rodadas por evento; esgotado, segue a desistência normal.
 *   T3 — a reconferência do título deixado para trás e o registro da volta ficam no MESMO ponto de salvamento.
 *   T4 — a reconferência dos títulos abertos é por rodízio justo (o mesmo nos dois armazenamentos) e a contagem não tem limite.
 *   T5 — mais formas de erro passageiro (queda do servidor, conexões esgotadas, conexão recusada).
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico-o19', companyId: 'company-sintetico-o19' };
const TITLE = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const silentLogger: FinanceWorkerLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const database = new DatabaseService(ConfigService.fromEnv(validEnv()));

afterEach(() => resetFinanceWorkerHealth());

/* ------------------------------------------------------------------------------------------------
 * Log e trilha em memória com a semântica de transação do Postgres: o que a transação grava só fica no fim; um erro FORA de ponto
 * de salvamento aborta a transação (todo comando seguinte falha com 25P02 e o COMMIT vira ROLLBACK); voltar ao ponto de
 * salvamento limpa o aborto.
 * ---------------------------------------------------------------------------------------------- */
type Tx = { aborted: boolean; writes: Array<{ action: string; financeDocumentId: string; code: string | null }> };

function pgLikeLog() {
  const events: Array<{ seq: string; title: string }> = [];
  const audits: Array<{ action: string; financeDocumentId: string; code: string | null }> = [];
  const failRecovered = new Set<string>();
  const pages: Array<{ afterId: string | null; limit: number } | undefined> = [];
  let cursor = '0';
  const guard = (tx: Tx) => {
    if (tx.aborted) throw Object.assign(new Error('current transaction is aborted (SINTETICO)'), { code: '25P02' });
  };
  const seen = (tx: Tx) => [...audits, ...tx.writes];
  const backend: SettlementConsumerBackend<Tx> = {
    transaction: async (_scope, work) => {
      const tx: Tx = { aborted: false, writes: [] };
      const result = await work(tx);
      // COMMIT de transação abortada = ROLLBACK (nada do que ela gravou fica).
      if (!tx.aborted) audits.push(...tx.writes);
      return result;
    },
    savepoint: async (tx, work) => {
      guard(tx);
      const mark = tx.writes.length;
      try {
        return await work(tx);
      } catch (error) {
        tx.writes.length = mark;
        tx.aborted = false;
        throw error;
      }
    },
    readCursor: async (tx) => { guard(tx); return cursor; },
    advanceCursor: async (tx, _scope, from, to) => {
      guard(tx);
      if (BigInt(to) <= BigInt(from)) return true;
      if (cursor !== from) return false;
      cursor = to;
      return true;
    },
    listEvents: async (tx, _scope, filter) => {
      guard(tx);
      return events.filter((event) => BigInt(event.seq) > BigInt(filter.afterSeq) && (filter.upToSeq === undefined || BigInt(event.seq) <= BigInt(filter.upToSeq)))
        .slice(0, filter.limit).map((event) => ({ seq: event.seq, financeDocumentIds: [event.title] }));
    },
    eventWatermark: async () => ({ xmin: '1', barrier: '1', maxSeq: events.at(-1)?.seq ?? '0' }),
    recordSkipped: async (tx, _scope, input) => {
      guard(tx);
      tx.writes.push({ action: SETTLEMENT_LINK_SKIPPED_ACTION, financeDocumentId: input.financeDocumentId, code: input.code });
    },
    recordRecovered: async (tx, _scope, financeDocumentId) => {
      guard(tx);
      if (failRecovered.has(financeDocumentId)) {
        // O INSERT na trilha falha no banco: sem ponto de salvamento, a transação inteira fica abortada.
        tx.aborted = true;
        throw Object.assign(new Error('violação SINTETICO na trilha'), { code: '23514' });
      }
      tx.writes.push({ action: SETTLEMENT_LINK_RECOVERED_ACTION, financeDocumentId, code: null });
    },
    openSkipped: async (tx, _scope, page) => {
      guard(tx);
      pages.push(page);
      return openSkippedPage(openSkippedOf(seen(tx)), page);
    },
    countOpenSkipped: async (tx) => {
      guard(tx);
      return openSkippedOf(seen(tx)).length;
    },
  };
  return {
    backend,
    audits,
    failRecovered,
    pages,
    cursor: () => cursor,
    add(title: string) {
      const seq = String(events.length + 1);
      events.push({ seq, title });
      return seq;
    },
    skip(...titles: string[]) {
      for (const title of titles) audits.push({ action: SETTLEMENT_LINK_SKIPPED_ACTION, financeDocumentId: title, code: 'FISCAL_SINTETICO' });
    },
    open: () => openSkippedOf(audits),
  };
}

function consumerOver(log: ReturnType<typeof pgLikeLog>, recompute: (title: string) => Promise<number> = async () => 1) {
  const recomputed: string[] = [];
  const logs: Array<{ context: Record<string, unknown>; message: string }> = [];
  const consumer = new SettlementLinkConsumer({
    backend: log.backend,
    service: { recomputeForFinanceDocument: async (_tx, _scope, title) => { recomputed.push(title); return recompute(title); } },
    logger: { error: (context, message) => { logs.push({ context, message }); } },
  });
  return { consumer, recomputed, logs };
}

/* ------------------------------------------------------------------------------------------------
 * Worker com relógio falso (o mesmo runtime da produção; as marcas de frequência em memória).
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

function workerFor(job: FinanceJob, clock: { now: Date }) {
  const store = new MemoryLeaseStore(() => clock.now);
  return new FinanceWorkerRuntime({
    jobs: [job],
    lease: new SchedulerLeaseCoordinator(store, 60_000, 'instancia-o19', () => clock.now.getTime()),
    slots: store,
    database,
    listCompanies: async () => [SCOPE],
    clock: () => clock.now,
    logger: silentLogger,
  });
}

const START = new Date('2026-12-12T15:00:00.000Z');
const at = (ms: number) => new Date(START.getTime() + ms);

describe('F4-FIX-O19 (T1): rotina com falha de saúde não roda em laço apertado', () => {
  it('conferencia-liquidacao com título quebrado: 5 ticks em 1 minuto → 1 reconferência, a falha continua na saúde; depois de 10 min roda de novo', async () => {
    const log = pgLikeLog();
    log.skip(TITLE(1));
    const { consumer, recomputed } = consumerOver(log, async () => { throw Object.assign(new Error('falha SINTETICO'), { code: 'FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED' }); });
    const reports: Array<{ openSkipped: number }> = [];
    const job = createSettlementLinkJob(() => ({ run: async (scope: typeof SCOPE) => { const report = await consumer.run(scope); reports.push(report); return report; } }) as unknown as SettlementLinkConsumer<never>);
    const clock = { now: START };
    const worker = workerFor(job, clock);
    const ticks = [];
    for (const seconds of [0, 15, 30, 45, 59]) {
      clock.now = at(seconds * 1000);
      ticks.push(await worker.tick());
    }
    expect(recomputed).toEqual([TITLE(1)]);
    expect(reports.map((report) => report.openSkipped)).toEqual([1]);
    expect(ticks[0]!.ran).toEqual([expect.objectContaining({ job: 'conferencia-liquidacao', error: 'FISCAL_SETTLEMENT_LINK_SKIPPED' })]);
    for (const tick of ticks.slice(1)) expect(tick.skipped).toEqual([expect.objectContaining({ reason: 'not_due' })]);
    // A falha continua na saúde (nenhum sucesso no meio), sem trabalho repetido.
    expect(financeWorkerHealth()).toEqual([expect.objectContaining({ job: 'conferencia-liquidacao', consecutiveFailures: 1, lastSuccessAt: null })]);
    clock.now = at(10 * 60_000);
    await worker.tick();
    expect(recomputed).toEqual([TITLE(1), TITLE(1)]);
    expect(financeWorkerHealth()[0]).toMatchObject({ consecutiveFailures: 2 });
  });

  it('emissao-automatica com o cursor parado por erro: 5 ticks em 1 minuto → 1 rodada; depois de 2 min roda de novo', async () => {
    let runs = 0;
    const job = createFiscalAutoIssueJob(async () => ({
      consumer: { run: async () => { runs += 1; return { processed: 0, issued: 0, pendings: 0, blocked: true, failed: 1, stoppedByError: true, cursor: '0' }; } },
      audit: async () => undefined, issueAudit: async () => undefined,
    }));
    const clock = { now: START };
    const worker = workerFor(job, clock);
    for (const seconds of [0, 15, 30, 45, 59]) {
      clock.now = at(seconds * 1000);
      await worker.tick();
    }
    expect(runs).toBe(1);
    expect(financeWorkerHealth()).toEqual([expect.objectContaining({ job: 'emissao-automatica', consecutiveFailures: 1 })]);
    clock.now = at(2 * 60_000);
    await worker.tick();
    expect(runs).toBe(2);
  });

  it('erro de verdade da rotina (banco fora, exceção comum) continua devolvendo a marca: a rodada seguinte tenta de novo', async () => {
    let runs = 0;
    const job: FinanceJob = { name: 'rotina-o19', everyMs: 10 * 60_000, async run() { runs += 1; throw Object.assign(new Error('banco caiu SINTETICO'), { code: 'FAKE_DOWN' }); } };
    const clock = { now: START };
    const worker = workerFor(job, clock);
    await worker.tick();
    clock.now = at(60_000);
    await worker.tick();
    expect(runs).toBe(2);
  });
});

describe('F4-FIX-O19 (T2): teto de rodadas para o erro passageiro na conferência da liquidação', () => {
  const statementTimeout = () => Object.assign(new Error('canceling statement due to statement timeout (SINTETICO)'), { code: '57014' });

  it(`o teto é de ${30} rodadas por evento`, () => {
    expect(EVENT_TRANSIENT_MAX_ROUNDS).toBe(30);
  });

  it('30 rodadas de 57014 esperam; na 31ª o título fica para trás (trilha + transient_exhausted) e a fila anda', async () => {
    const log = pgLikeLog();
    const { consumer, logs } = consumerOver(log, async (title) => { if (title === TITLE(1)) throw statementTimeout(); return 1; });
    log.add(TITLE(1));
    const next = log.add(TITLE(2));
    for (let round = 1; round <= 30; round += 1) {
      expect(await consumer.run(SCOPE)).toMatchObject({ events: 0, skipped: 0, blocked: true });
    }
    expect(log.audits).toEqual([]);
    expect(await consumer.run(SCOPE)).toMatchObject({ events: 2, skipped: 1, blocked: false, openSkipped: 1 });
    expect(log.cursor()).toBe(next);
    expect(log.audits).toEqual([{ action: SETTLEMENT_LINK_SKIPPED_ACTION, financeDocumentId: TITLE(1), code: '57014' }]);
    const exhausted = logs.filter((entry) => entry.context.event === 'fiscal.settlement_link.transient_exhausted');
    expect(exhausted).toEqual([expect.objectContaining({ context: expect.objectContaining({ financeDocumentId: TITLE(1), code: '57014', rounds: 31 }) })]);
  });

  it('30 rodadas passageiras e depois sucesso: o título é conferido e o contador do evento zera', async () => {
    const log = pgLikeLog();
    let failing = 30;
    const { consumer } = consumerOver(log, async () => { if (failing > 0) { failing -= 1; throw statementTimeout(); } return 1; });
    const only = log.add(TITLE(1));
    for (let round = 0; round < 30; round += 1) await consumer.run(SCOPE);
    expect([...eventConsumerState(log.backend).transient.values()]).toEqual([30]);
    expect(await consumer.run(SCOPE)).toMatchObject({ events: 1, recomputed: 1, skipped: 0 });
    expect(log.cursor()).toBe(only);
    expect(eventConsumerState(log.backend).transient.size).toBe(0);
  });

  it('um 40P01 isolado continua não contando como tentativa (desiste só na 3ª falha comum)', async () => {
    const log = pgLikeLog();
    let calls = 0;
    const { consumer } = consumerOver(log, async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('deadlock SINTETICO'), { code: '40P01' });
      throw Object.assign(new Error('falha SINTETICO'), { code: 'FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED' });
    });
    log.add(TITLE(1));
    const skipped = [];
    for (let round = 0; round < 4; round += 1) skipped.push((await consumer.run(SCOPE)).skipped);
    expect(skipped).toEqual([0, 0, 0, 1]);
  });
});

describe('F4-FIX-O19 (T3): a volta do título e a reconferência ficam no mesmo ponto de salvamento', () => {
  it('a trilha falha no 2º de 3 títulos: os outros dois ficam conferidos (a transação não aborta inteira)', async () => {
    const log = pgLikeLog();
    log.skip(TITLE(1), TITLE(2), TITLE(3));
    log.failRecovered.add(TITLE(2));
    const { consumer, logs } = consumerOver(log);
    expect(await consumer.run(SCOPE)).toMatchObject({ openSkipped: 1 });
    expect(log.open()).toEqual([TITLE(2)]);
    expect(log.audits.filter((entry) => entry.action === SETTLEMENT_LINK_RECOVERED_ACTION).map((entry) => entry.financeDocumentId)).toEqual([TITLE(1), TITLE(3)]);
    expect(logs.filter((entry) => entry.context.event === 'fiscal.settlement_link.still_failing'))
      .toEqual([expect.objectContaining({ context: expect.objectContaining({ financeDocumentId: TITLE(2), code: '23514' }) })]);
  });
});

describe('F4-FIX-O19 (T4): rodízio justo na reconferência dos títulos abertos', () => {
  it('a página dá a volta a partir do último reconferido, na ordem do id', () => {
    const ids = [TITLE(3), TITLE(1), TITLE(2), TITLE(5), TITLE(4)];
    expect(openSkippedPage(ids, { afterId: null, limit: 2 })).toEqual([TITLE(1), TITLE(2)]);
    expect(openSkippedPage(ids, { afterId: TITLE(2), limit: 2 })).toEqual([TITLE(3), TITLE(4)]);
    expect(openSkippedPage(ids, { afterId: TITLE(4), limit: 3 })).toEqual([TITLE(5), TITLE(1), TITLE(2)]);
    expect(openSkippedPage(ids, { afterId: TITLE(5), limit: 10 })).toEqual([TITLE(1), TITLE(2), TITLE(3), TITLE(4), TITLE(5)]);
  });

  it('101 abertos que nunca consertam (loja em memória): cada rodada reconfere 100, a contagem é 101 e o 101º não fica esquecido', async () => {
    const store = new InMemorySettlementLinkStore();
    const backend = store.consumerBackend({ list: async () => ({ items: [], nextAfterSeq: null }), findBySource: async () => null });
    for (let n = 1; n <= 101; n += 1) await backend.recordSkipped(undefined, SCOPE, { financeDocumentId: TITLE(n), eventSeq: String(n), code: 'FISCAL_SINTETICO' });
    const recomputed: string[] = [];
    const consumer = new SettlementLinkConsumer({
      backend,
      service: { recomputeForFinanceDocument: async (_tx, _scope, title) => { recomputed.push(title); throw Object.assign(new Error('falha SINTETICO'), { code: 'FISCAL_SINTETICO' }); } },
    });
    expect(await consumer.run(SCOPE)).toMatchObject({ openSkipped: 101 });
    expect(recomputed).toHaveLength(100);
    expect(recomputed.at(-1)).toBe(TITLE(100));
    recomputed.length = 0;
    expect(await consumer.run(SCOPE)).toMatchObject({ openSkipped: 101 });
    expect(recomputed).toHaveLength(100);
    expect(recomputed[0]).toBe(TITLE(101));
    expect(recomputed[1]).toBe(TITLE(1));
  });

  it('o consumidor pede a página depois do último reconferido (a mesma regra que o Postgres aplica)', async () => {
    const log = pgLikeLog();
    for (let n = 1; n <= 101; n += 1) log.skip(TITLE(n));
    const { consumer } = consumerOver(log, async () => { throw Object.assign(new Error('falha SINTETICO'), { code: 'FISCAL_SINTETICO' }); });
    await consumer.run(SCOPE);
    await consumer.run(SCOPE);
    expect(log.pages).toEqual([{ afterId: null, limit: 100 }, { afterId: TITLE(100), limit: 100 }]);
  });
});

describe('F4-FIX-O19 (T5): formas de erro passageiro do banco', () => {
  it.each([
    ['servidor derrubando a sessão (57P01)', { code: '57P01' }],
    ['queda do servidor (57P02)', { code: '57P02' }],
    ['servidor subindo (57P03)', { code: '57P03' }],
    ['conexões esgotadas (53300)', { code: '53300' }],
    ['conexão reiniciada (ECONNRESET)', { code: 'ECONNRESET' }],
    ['conexão recusada (ECONNREFUSED)', { code: 'ECONNREFUSED' }],
    ['tempo de rede esgotado (ETIMEDOUT)', { code: 'ETIMEDOUT' }],
    ['cliente do pool que perdeu a conexão', { message: 'Client has encountered a connection error and is not queryable' }],
    ['embrulhado pelo Drizzle (causa 57P01)', { cause: { code: '57P01' } }],
  ])('%s é passageiro', (_label, shape) => {
    expect(isTransientDatabaseError(Object.assign(new Error(shape.message ?? 'passageiro SINTETICO'), shape))).toBe(true);
  });

  it.each([
    ['divisão por zero (22012)', { code: '22012' }],
    ['violação de unicidade (23505)', { code: '23505' }],
    ['embrulhado (causa 23505)', { cause: { code: '23505' } }],
  ])('%s NÃO é passageiro', (_label, shape) => {
    expect(isTransientDatabaseError(Object.assign(new Error('determinístico SINTETICO'), shape))).toBe(false);
  });
});
