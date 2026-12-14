import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  CardTerminalError,
  TEF_RECHECK_EVERY_MS,
  TEF_RECHECK_JOB,
  TEF_SYSTEM_ACTOR,
  TefService,
  TefSimulatorAdapter,
  createTefRecheckJob,
  inMemoryTefBackend,
} from '../api/src/pos/tef/index.js';
import { FinanceJobDegradedError } from '../api/src/scheduler/finance-job-degraded.js';
import { startTefSimulator, type TefSimulator } from '../scripts/simuladores/tef-simulador.js';
import { validEnv } from './helpers/env.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { RecheckReport, TefActorContext, TefRecheckRuntime } from '../api/src/pos/tef/index.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';

/*
 * F5-D4: rotina `reconsulta-tef` (worker de operações). Consulta na maquininha as cobranças pendentes/incertas vencidas — 1, 2 e
 * 5 min depois da incerteza, depois a cada 5 min; aos 30 min alerta uma vez e passa a cada 30 min — e grava o resultado pelo
 * mesmo caminho da tela. Erro de uma cobrança não para as outras; cobrança aberta há mais de 30 min degrada a saúde
 * (FinanceJobDegradedError, sem laço apertado). Sem provedor, não faz nada. Simulador local; dados SINTÉTICOS.
 */
const SCOPE = { tenantId: 'tenant_1', companyId: 'company-1' };
const UNIT = '99999999-9999-4999-8999-999999999999';
const TERMINAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SHIFT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const T0 = new Date('2026-12-13T12:00:00.000Z');
const MIN = 60_000;

let simulator: TefSimulator;
let seq = 0;
/** A rotina com runtime injetado não abre conexão: o serviço do banco só existe para o tipo do contexto (sem conectar). */
const database = new DatabaseService(ConfigService.fromEnv(validEnv()));

beforeAll(async () => {
  simulator = await startTefSimulator({ slowMs: 2_000 });
});

afterAll(async () => {
  await simulator.close();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function setup() {
  let now = T0;
  const backend = inMemoryTefBackend({ now: () => now });
  backend.memory.addTerminal(SCOPE, { id: TERMINAL, code: 'CAIXA-2', active: true });
  backend.memory.addShift(SCOPE, { id: SHIFT, terminalId: TERMINAL, createdBy: 'vendedor-1', businessUnitId: UNIT });
  backend.memory.setBusinessUnits(SCOPE, [UNIT]);
  const service = new TefService({ backend, provider: new TefSimulatorAdapter({ baseUrl: simulator.url, timeoutMs: 1_500 }), now: () => now });
  const events: AuditEvent[] = [];
  const audit = async (event: AuditEvent) => { events.push(event); };
  const operator: TefActorContext = { scope: { ...SCOPE, businessUnitIds: [UNIT] }, actorId: 'vendedor-1', ownOnly: false, audit };
  const runtime: TefRecheckRuntime = { recheckDue: (scope, options) => service.recheckDue(scope, options), audit };
  return {
    backend, service, events, operator, runtime,
    at: (offsetMs: number) => { now = new Date(T0.getTime() + offsetMs); },
    startUncertain: async (amountCents = 9_903) => service.start(operator, {
      terminalId: TERMINAL, shiftId: SHIFT, cartRef: `carrinho-rotina-${++seq}`, method: 'credito', installments: 1, amountCents,
    }, `chave-rotina-${String(++seq).padStart(8, '0')}`),
  };
}

function jobContext(now: Date): FinanceJobContext {
  return {
    now, scope: SCOPE, timeZone: 'America/Sao_Paulo', today: now.toISOString().slice(0, 10), database,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, checkpoint: async () => undefined,
  };
}

describe('F5-D4: rotina reconsulta-tef', () => {
  it('nome, frequência e "sem provedor não faz nada"', async () => {
    const job = createTefRecheckJob(() => null);
    expect([job.name, job.everyMs]).toEqual([TEF_RECHECK_JOB, TEF_RECHECK_EVERY_MS]);
    expect([TEF_RECHECK_JOB, TEF_RECHECK_EVERY_MS]).toEqual(['reconsulta-tef', 60_000]);
    expect(await job.run(jobContext(T0))).toEqual({ processed: 0, failed: 0 });
  });

  it('configuração perigosa (simulador em produção) falha a rotina com o código', async () => {
    const job = createTefRecheckJob(() => { throw new Error('TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION'); });
    await expect(job.run(jobContext(T0))).rejects.toMatchObject({ code: 'TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION' });
  });

  it('reconsulta resolve a incerta quando vence (1 min), como sistema, com a trilha', async () => {
    const { runtime, events, at, startUncertain } = setup();
    const uncertain = await startUncertain();
    expect(uncertain.transaction.status).toBe('incerta');
    const job = createTefRecheckJob(() => runtime);
    at(30_000);
    expect(await job.run(jobContext(new Date(T0.getTime() + 30_000)))).toEqual({ processed: 0, failed: 0 });
    at(MIN);
    expect(await job.run(jobContext(new Date(T0.getTime() + MIN)))).toEqual({ processed: 1, failed: 0 });
    const resolved = events.at(-1);
    expect(resolved?.action).toBe('pos.tef.aprovada');
    expect(TEF_SYSTEM_ACTOR).toBe('sistema:reconsulta-tef');
  });

  it('enquanto a maquininha não responde: 1, 2 e 5 min, depois a cada 5; aos 30 min alerta UMA vez e degrada a saúde sem laço', async () => {
    const { runtime, service, events, at, startUncertain, operator } = setup();
    const uncertain = await startUncertain(4_403);
    expect(uncertain.transaction.status).toBe('incerta');
    // Força "incerta" com a maquininha fora do ar a partir daqui.
    vi.spyOn(TefSimulatorAdapter.prototype, 'status').mockRejectedValue(new CardTerminalError('incerto', 'TEF_PROVIDER_TIMEOUT', 'sem resposta'));
    const job = createTefRecheckJob(() => runtime);
    const nextChecks: string[] = [];
    const checkpoints = [1, 3, 8, 13, 18, 23, 28];
    for (const minute of checkpoints) {
      at(minute * MIN);
      await job.run(jobContext(new Date(T0.getTime() + minute * MIN)));
      nextChecks.push((await service.get(operator.scope, uncertain.transaction.id, null)).nextCheckAt!);
    }
    // incerta às 12:00 → consultas em 12:01, 12:03, 12:08, 12:13… (atrasos de 2, 5, 5, 5… depois da 1ª).
    expect(nextChecks.slice(0, 3)).toEqual(['2026-12-13T12:03:00.000Z', '2026-12-13T12:08:00.000Z', '2026-12-13T12:13:00.000Z']);
    expect(events.filter((event) => event.action === 'pos.tef.alerta')).toHaveLength(0);
    at(33 * MIN);
    await expect(job.run(jobContext(new Date(T0.getTime() + 33 * MIN)))).rejects.toBeInstanceOf(FinanceJobDegradedError);
    const alerted = await service.get(operator.scope, uncertain.transaction.id, null);
    expect(alerted.alertedAt).toBe('2026-12-13T12:33:00.000Z');
    expect(alerted.nextCheckAt).toBe('2026-12-13T13:03:00.000Z');
    expect(events.filter((event) => event.action === 'pos.tef.alerta')).toHaveLength(1);
    // Antes da próxima marca a maquininha não é consultada (sem laço apertado), mas a saúde continua degradada;
    // na seguinte, consulta de novo e não alerta outra vez.
    const statusCalls = vi.mocked(TefSimulatorAdapter.prototype.status).mock.calls.length;
    at(40 * MIN);
    await expect(job.run(jobContext(new Date(T0.getTime() + 40 * MIN)))).rejects.toBeInstanceOf(FinanceJobDegradedError);
    expect(vi.mocked(TefSimulatorAdapter.prototype.status).mock.calls.length).toBe(statusCalls);
    at(63 * MIN);
    await expect(job.run(jobContext(new Date(T0.getTime() + 63 * MIN)))).rejects.toBeInstanceOf(FinanceJobDegradedError);
    expect(events.filter((event) => event.action === 'pos.tef.alerta')).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it('erro de uma cobrança não para as outras', async () => {
    const { runtime, service, at, startUncertain, operator } = setup();
    const first = await startUncertain(19_903);
    const second = await startUncertain(29_903);
    const original = TefSimulatorAdapter.prototype.status;
    vi.spyOn(TefSimulatorAdapter.prototype, 'status').mockImplementation(async function (this: TefSimulatorAdapter, input) {
      if (input.idempotencyKey.endsWith(first.transaction.id)) throw new Error('falha inesperada só desta');
      return original.call(this, input);
    });
    // A falha inesperada do adaptador vira "incerto" (reagenda); a outra resolve.
    at(MIN);
    const report: RecheckReport = await service.recheckDue(SCOPE, { audit: runtime.audit });
    expect(report).toMatchObject({ checked: 2, resolved: 1, stillOpen: 1, errors: [] });
    expect((await service.get(operator.scope, second.transaction.id, null)).status).toBe('aprovada');
    expect((await service.get(operator.scope, first.transaction.id, null)).status).toBe('incerta');
    vi.restoreAllMocks();
  });

  it('a rotina enxerga as cobranças de todas as unidades da empresa (escopo com as unidades)', async () => {
    const { runtime, at, startUncertain } = setup();
    await startUncertain(39_903);
    const seen: unknown[] = [];
    const spying: TefRecheckRuntime = { audit: runtime.audit, recheckDue: async (scope, options) => { seen.push(scope); return runtime.recheckDue(scope, options); } };
    at(MIN);
    expect(await createTefRecheckJob(() => spying).run(jobContext(new Date(T0.getTime() + MIN)))).toEqual({ processed: 1, failed: 0 });
    expect(seen).toEqual([SCOPE]);
  });
});
