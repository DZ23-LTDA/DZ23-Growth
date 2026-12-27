/** PEND-306: a parada espera a rotina em curso e não começa outra. */
import { describe, expect, it } from 'vitest';

import { FinanceWorkerRuntime } from '../api/src/scheduler/finance-worker.runtime.js';
import { ReportsWorkerRuntime } from '../api/src/scheduler/reports-worker.runtime.js';
import { createInFlight } from '../api/src/scheduler/worker-stop.js';
import { SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';

import type { FinanceJob, FinanceWorkerDeps } from '../api/src/scheduler/finance-worker.runtime.js';
import type { SchedulerLeaseStore } from '../api/src/scheduling/index.js';

const companies = [1, 2, 3].map((n) => ({ tenantId: `00000000-0000-4000-8000-00000000000${n}`, companyId: `10000000-0000-4000-8000-00000000000${n}`, timeZone: 'America/Sao_Paulo' }));
const gate = () => { let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; }); return { open, wait }; };

function deps(job: FinanceJob): FinanceWorkerDeps {
  // Sem disputa nesta prova: a trava sempre é concedida.
  const store: SchedulerLeaseStore = {
    claim: async (jobKey, holderId) => ({ jobKey, holderId, fencingToken: 1 }),
    release: async () => true,
    renew: async () => true,
  } as unknown as SchedulerLeaseStore;
  return { jobs: [job], lease: new SchedulerLeaseCoordinator(store, 60_000), slots: store, database: {} as FinanceWorkerDeps['database'],
    listCompanies: async () => companies, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } };
}

describe('PEND-306: parada limpa', () => {
  it.each(['financeiro', 'relatorios'])('%s: a empresa em curso termina e as outras ficam para a próxima subida', async (kind) => {
    const running = gate();
    const started = gate();
    const done: string[] = [];
    const job: FinanceJob = { name: 'rotina-de-teste', everyMs: 60_000, async run({ scope }) {
      started.open();
      await running.wait;
      done.push(scope.companyId);
      return { processed: 1, failed: 0 };
    } };
    const runtime = kind === 'financeiro' ? new FinanceWorkerRuntime(deps(job)) : new ReportsWorkerRuntime(deps(job));
    const inFlight = createInFlight();
    const round = inFlight.track(runtime.tick());
    await started.wait;
    runtime.requestStop();
    let drained = false;
    const draining = inFlight.drain(5_000).then((ok) => { drained = true; return ok; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(drained).toBe(false);
    running.open();
    expect(await draining).toBe(true);
    expect(done).toEqual([companies[0]!.companyId]);
    expect((await round).ran).toHaveLength(1);
  });

  it('o que não termina no prazo é informado', async () => {
    const inFlight = createInFlight();
    void inFlight.track(new Promise<void>(() => undefined));
    expect(await inFlight.drain(20)).toBe(false);
  });
});
