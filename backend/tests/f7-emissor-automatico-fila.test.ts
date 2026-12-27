import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  IssuerRound, IssuerSetupError, issuerKeyContext, issuerSetupView, issuerWaitFiscalJob, issuerVaultVersion, prepareIssuerAccount, prepareIssuerFiscalJob, usePrepareIssuer,
  type IssuerConsumerClient, type IssuerErrorCode, type IssuerScope, type PrepareIssuerDeps,
} from '../api/src/fiscal/issuer-account/index.js';
import { IntegrationCredentialCrypto } from '../api/src/integration-connections/index.js';
import { FISCAL_JOBS, FISCAL_LOOPS } from '../api/src/scheduler/fiscal-jobs.js';
import { FiscalWorkerRuntime } from '../api/src/scheduler/fiscal-worker.runtime.js';
import { loopRound } from '../api/src/scheduler/worker-loop.js';
import { SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { CNPJ_SINTETICO } from './fixtures/open-notas/documentos-v2.js';
import { memoryIssuerStore } from './helpers/issuer-account-memory.js';

import type { FinanceJob } from '../api/src/scheduler/finance-worker.runtime.js';
import type { SchedulerLeaseHandle, SchedulerLeaseStore } from '../api/src/scheduling/index.js';

/*
 * F7-ON-AUTO: a vez de cada empresa. O motor das rotinas, a rotina, o serviço e o limite da rodada são os de verdade; o relógio e o emissor são
 * falsos (cada chamada adianta o relógio). A fila em memória segue a ordem do Postgres, provada em f7-emissor-automatico.integration.test.ts.
 */
const MINUTE = 60_000;
const START = new Date('2026-12-26T12:00:00.000Z').getTime();
const crypto = new IntegrationCredentialCrypto({ secret: 'segredo-SINTETICO-'.repeat(3), keyId: 'integration-v1' });
const slugOf = (scope: IssuerScope) => `dz23-${scope.companyId.replaceAll('-', '')}`;

describe('F7-ON-AUTO: a vez de cada empresa no preparo do emissor', () => {
  let memory: ReturnType<typeof memoryIssuerStore>;
  let now: number;
  let companies: IssuerScope[];
  let calls: Array<{ work: string; key: string; at: number }>;
  /** O emissor falso: quanto demora e o que falha. */
  let engine: { ms: number; fails(work: string, key: string): { code: IssuerErrorCode; ms?: number } | null; released: string[] };
  let logged: Array<Record<string, unknown>>;
  let slots: Map<string, number>;

  const answer = async <T>(work: string, key: string, value: T): Promise<T> => {
    calls.push({ work, key, at: now });
    const failure = engine.fails(work, key);
    now += failure?.ms ?? engine.ms;
    if (failure) throw new IssuerSetupError(failure.code);
    return value;
  };
  const client: IssuerConsumerClient = {
    createAccount: ({ slug }) => answer('criar', slug, { accountId: randomUUID(), apiKey: `nb_SINTETICO-${slug}` }),
    findAccount: (slug) => answer('procurar', slug, null),
    grantScopes: (key) => answer('escopos', key, { apiKey: key }),
    checkKey: (key) => answer('conferir', key, undefined),
    configureNotices: (key) => answer('aviso', key, { secret: 'segredo-SINTETICO-do-aviso' }),
    // Três consultas por leitura, como no cliente de verdade (NF-e, NFC-e e NFS-e).
    readProduction: async (key) => {
      for (let model = 0; model < 3; model += 1) await answer('producao', key, null);
      return { released: engine.released, missing: [] };
    },
  };
  const keyOf = (scope: IssuerScope) => `nb_SINTETICO-${slugOf(scope)}`;
  const checksOf = (scope: IssuerScope) => calls.filter((call) => call.work === 'conferir' && call.key === keyOf(scope)).length;
  const newCompany = (): IssuerScope => {
    const scope = { tenantId: randomUUID(), companyId: randomUUID() };
    companies.push(scope);
    return scope;
  };

  beforeEach(() => {
    memory = memoryIssuerStore();
    now = START;
    companies = [];
    calls = [];
    logged = [];
    slots = new Map();
    engine = { ms: 0, fails: () => null, released: [] };
  });
  afterEach(() => usePrepareIssuer(null));

  /** Empresas prontas, com CNPJ e sem produção liberada, todas com a conferência vencida. */
  async function readyOnes(count: number): Promise<IssuerScope[]> {
    const ready = Array.from({ length: count }, newCompany);
    const before = new Date(START - 600 * MINUTE);
    for (const scope of ready) {
      memory.company(scope, { headOffice: { cnpj: CNPJ_SINTETICO, uf: 'SP', cityIbge: '3550308' } });
      expect(await prepareIssuerAccount({ store: memory.store, client, crypto, notice: null }, scope, before)).toEqual({ outcome: 'pronto' });
    }
    now = START;
    calls = [];
    return ready;
  }

  /** O programa no ar: orçamento e motor novos (nada em memória), a mesma base. */
  function program(jobs: readonly FinanceJob[] = [prepareIssuerFiscalJob], extra: Partial<PrepareIssuerDeps> = {}, filter: { companyId?: string } = {}) {
    const round = new IssuerRound({ clock: () => now });
    const deps: PrepareIssuerDeps = { store: memory.store, client, crypto, notice: null, round, queue: memory.queue(() => companies), ...extra };
    usePrepareIssuer(() => deps);
    const leases: SchedulerLeaseStore = {
      async claim(key, holderId, leaseMs) {
        if ((slots.get(key) ?? 0) > now) return undefined;
        slots.set(key, now + leaseMs);
        return { key, holderId, fencingToken: '1', expiresAt: new Date(now + leaseMs) };
      },
      async release(handle: SchedulerLeaseHandle) { return slots.delete(handle.key); },
      async renew() { return true; },
    };
    const worker = new FiscalWorkerRuntime({
      jobs, lease: new SchedulerLeaseCoordinator(leases, 600_000, randomUUID(), () => now), slots: leases, database: null as never,
      filter, listCompanies: async () => companies, clock: () => new Date(now),
      logger: { info: () => undefined, warn: () => undefined, error: (payload) => { logged.push({ ...payload, at: now }); } },
    });
    return {
      worker,
      /** Uma rodada, e o relógio vai para o próximo minuto do laço. */
      async minute() {
        await worker.tick();
        now = START + (Math.floor((now - START) / MINUTE) + 1) * MINUTE;
      },
    };
  }

  /** Minuto em que a empresa ficou com emissor; `null` se não ficou no prazo. */
  async function readyAt(scope: IssuerScope, limit: number, run = program()): Promise<number | null> {
    while (now - START <= limit * MINUTE) {
      await run.minute();
      const created = calls.find((call) => call.work === 'escopos' && call.key === keyOf(scope));
      if (memory.connections.has(scope.companyId)) return (created!.at - START) / MINUTE;
    }
    return null;
  }

  it.each([
    [5, 300, 5], [500, 300, 5], [5_000, 300, 5],
    [5, 1_000, 10], [500, 1_000, 10], [5_000, 1_000, 10],
    [500, 3_900, 10],
  ])('%i empresas prontas na frente e %i ms por chamada: a nova, no fim da lista, fica pronta em até %i minutos', async (ahead, ms, limit) => {
    await readyOnes(ahead);
    engine.ms = ms;
    const run = program();
    // Uma já esperava quando o programa subiu; a outra chega no meio das conferências.
    for (let arrival = 0; arrival < 2; arrival += 1) {
      const last = newCompany();
      const arrived = (now - START) / MINUTE;
      const minute = await readyAt(last, arrived + limit, run);
      expect(minute).not.toBeNull();
      expect(minute! - arrived).toBeLessThanOrEqual(limit);
    }
  }, 120_000);

  it.each([['com erro', 200], ['sem resposta', 4_000]])('leitura da produção falhando (%s): a empresa nova fica pronta na primeira rodada, e a leitura só se repete em 1 hora', async (_name, ms) => {
    const ready = await readyOnes(5);
    engine = { ms: 200, released: [], fails: (work) => (work === 'producao' ? { code: 'MOTOR_FORA_DO_AR', ms } : null) };
    const last = newCompany();
    const run = program();
    expect(await readyAt(last, 5, run)).toBeLessThan(1);
    while (now < START + 59 * MINUTE) await run.minute();
    for (const scope of ready) expect(calls.filter((call) => call.work === 'producao' && call.key === keyOf(scope))).toHaveLength(1);
    while (now < START + 75 * MINUTE) await run.minute();
    for (const scope of ready) expect(calls.filter((call) => call.work === 'producao' && call.key === keyOf(scope))).toHaveLength(2);
  });

  it.each([['com erro', 200], ['sem resposta', 10_000]])('criação falhando em 60 empresas (%s): cada uma espera a hora dela e a nova fica pronta em até 5 minutos', async (_name, ms) => {
    const broken = Array.from({ length: 60 }, newCompany);
    const slugs = new Set(broken.map(slugOf));
    engine = { ms: 300, released: [], fails: (work, key) => (work === 'criar' && slugs.has(key) ? { code: 'MOTOR_FORA_DO_AR', ms } : null) };
    const run = program();
    const present = newCompany();
    const presentAt = await readyAt(present, 5, run);
    expect(presentAt).not.toBeNull();
    while (now < START + 120 * MINUTE) await run.minute();
    const last = newCompany();
    const lastAt = await readyAt(last, 125, run);
    expect(lastAt).not.toBeNull();
    for (const scope of broken) expect(memory.account(scope)!.attempts).toBeLessThanOrEqual(7);
  });

  it('ordem: quem espera há mais tempo sai primeiro, e quem falhou volta para o fim', async () => {
    const [first, second, third] = [newCompany(), newCompany(), newCompany()];
    await memory.store.begin(second, { slug: slugOf(second), connectionId: randomUUID(), now: new Date(START - 3 * MINUTE) });
    await memory.store.begin(third, { slug: slugOf(third), connectionId: randomUUID(), now: new Date(START - 2 * MINUTE) });
    await memory.store.begin(first, { slug: slugOf(first), connectionId: randomUUID(), now: new Date(START - 9 * MINUTE) });
    await memory.store.patch(first, { attempts: 1, nextAttemptAt: new Date(START - 8 * MINUTE) }, new Date(START));
    await program().minute();
    expect(calls.filter((call) => call.work === 'criar').map((call) => call.key)).toEqual([second, third, first].map(slugOf));
  });

  it('emissor inteiro fora: para depois de 2 conferências, sem mudar a situação das outras, e volta sozinho', async () => {
    const ready = await readyOnes(20);
    let down = true;
    engine = { ms: 300, released: [], fails: () => (down ? { code: 'MOTOR_FORA_DO_AR', ms: 4_000 } : null) };
    const last = newCompany();
    const run = program();
    await run.minute();
    expect(calls.map((call) => call.work)).toEqual(['criar', 'conferir', 'conferir']);
    expect(ready.filter((scope) => memory.account(scope)!.nextCheckAt!.getTime() <= START)).toHaveLength(18);
    down = false;
    expect(await readyAt(last, 3, run)).toBeLessThanOrEqual(3);
  });

  it('programa reiniciado no meio da volta: a conferência continua de onde parou, sem repetir nem pular ninguém', async () => {
    const ready = await readyOnes(50);
    engine.ms = 300;
    const seen = new Set<string>();
    for (let round = 1; round <= 6; round += 1) {
      await program().minute();
      const checked = new Set(calls.filter((call) => call.work === 'conferir').map((call) => call.key));
      expect(checked.size).toBe(Math.min(50, round * 8));
      for (const key of seen) expect(checked.has(key)).toBe(true);
      for (const key of checked) seen.add(key);
    }
    await program().minute();
    for (const scope of ready) expect(checksOf(scope)).toBe(1);
  });

  it('com 500 prontas e 1 s por chamada, todas são conferidas na volta, com no máximo 32 chamadas por minuto', async () => {
    const ready = await readyOnes(500);
    engine.ms = 1_000;
    engine.released = ['nfe'];
    const run = program();
    for (let minute = 0; minute < 63; minute += 1) {
      const before = calls.length;
      await run.minute();
      expect(calls.length - before).toBeLessThanOrEqual(32);
    }
    for (const scope of ready) expect(checksOf(scope)).toBe(1);
  }, 60_000);

  it('empresa sem emissor há mais de 1 hora: quem opera é avisado uma vez por hora, com o motivo, mesmo sem nenhuma tentativa; a tela não inventa falha', async () => {
    const [waiting, failing] = [newCompany(), newCompany()];
    engine = { ms: 300, released: [], fails: (work, key) => (key === slugOf(failing) ? { code: 'PEDIDO_RECUSADO' } : null) };
    const alerts = (scope: IssuerScope) => logged.filter((entry) => entry.job === 'emissor-em-espera' && entry.companyId === scope.companyId);
    // A vez de `waiting` nunca chega: a rodada termina antes dela.
    const queue = memory.queue(() => companies);
    const run = program([prepareIssuerFiscalJob, issuerWaitFiscalJob], { queue: { ...queue, next: async (input) => {
      const turns = await queue.next(input);
      return { ...turns, waiting: turns.waiting.filter((scope) => scope.companyId !== waiting.companyId) };
    } } });
    while (now < START + 59 * MINUTE) await run.minute();
    expect([...alerts(waiting), ...alerts(failing)]).toEqual([]);
    const view = async (scope: IssuerScope) => issuerSetupView(await memory.store.load(scope), { enabled: true, now: new Date(now) }).status;
    expect(await view(waiting)).toBe('preparando');
    while (now < START + 170 * MINUTE) await run.minute();
    expect(alerts(waiting)).toHaveLength(2);
    expect(alerts(waiting)[0]).toMatchObject({ code: 'EMISSOR_EM_ESPERA', message: 'empresa sem emissor há 1 h (0 tentativas; a vez dela na fila ainda não chegou)' });
    expect(alerts(failing)).toHaveLength(2);
    expect(String(alerts(failing)[0]!.message)).toContain('último motivo: PEDIDO_RECUSADO');
    expect(JSON.stringify(logged)).not.toMatch(/nbc?_SINTETICO/u);
    expect([await view(waiting), await view(failing)]).toEqual(['demorando', 'falhou']);
    // Com emissor, o alerta acaba.
    engine.fails = () => null;
    const healthy = program([prepareIssuerFiscalJob, issuerWaitFiscalJob]);
    while (now < START + 240 * MINUTE) await healthy.minute();
    expect([await view(waiting), await view(failing)]).toEqual(['pronto', 'pronto']);
    const count = logged.length;
    while (now < START + 400 * MINUTE) await healthy.minute();
    expect(logged.slice(count).filter((entry) => entry.job === 'emissor-em-espera')).toEqual([]);
  });

  it('cofre trocado: todas as prontas são reabertas em minutos, sem esperar a conferência nem gastar a cota do emissor', async () => {
    const ready = await readyOnes(600);
    const secrets = ['segredo-SINTETICO-'.repeat(3), 'novo-SINTETICO-'.repeat(4)] as const;
    for (const scope of ready) await memory.store.patch(scope, { vaultVersion: issuerVaultVersion(secrets[0]), nextCheckAt: new Date(START + 180 * MINUTE) }, new Date(START));
    engine.ms = 300;
    const next = new IntegrationCredentialCrypto({ secret: secrets[1], keyId: 'integration-v1' });
    const vault = issuerVaultVersion(secrets[1], secrets[0]);
    const run = program([prepareIssuerFiscalJob], { crypto: next, previousCrypto: crypto, vault });
    await run.minute();
    await run.minute();
    for (const scope of ready) {
      const link = memory.connections.get(scope.companyId)!;
      expect(next.decrypt(link.envelope, issuerKeyContext(scope, link.id))).toBe(keyOf(scope));
      expect(memory.account(scope)!.vaultVersion).toBe(vault);
    }
    expect(calls.length).toBeLessThanOrEqual(64);
    expect(vault).not.toContain('SINTETICO');
  });

  it('conexão feita pela pessoa não é aceita com o segredo anterior: a chave fica como está, nada é chamado e a tela pede para conferir', async () => {
    const scope = newCompany();
    const envelope = crypto.encrypt('nb_SINTETICO-chave-da-pessoa', issuerKeyContext(scope, 'conexao-da-pessoa'));
    memory.connectByHand(scope, { updatedAt: new Date(START), envelope });
    const next = new IntegrationCredentialCrypto({ secret: 'novo-SINTETICO-'.repeat(4), keyId: 'integration-v1' });
    expect(await prepareIssuerAccount({ store: memory.store, client, crypto: next, previousCrypto: crypto, notice: null }, scope, new Date(START)))
      .toEqual({ outcome: 'atencao', code: 'CHAVE_ILEGIVEL', managed: false });
    expect(memory.connections.get(scope.companyId)!.envelope).toBe(envelope);
    expect(calls).toEqual([]);
    expect(issuerSetupView(await memory.store.load(scope), { enabled: true, now: new Date(START) })).toMatchObject({ status: 'atencao', attention: 'propria' });
  });

  it('uma empresa pedida à mão roda mesmo fora da vez dela, e só ela', async () => {
    const [asked] = await readyOnes(20);
    await memory.store.patch(asked!, { nextCheckAt: new Date(START - MINUTE) }, new Date(START));
    await program(undefined, {}, { companyId: asked!.companyId }).minute();
    expect(calls.filter((call) => call.work === 'conferir').map((call) => call.key)).toEqual([keyOf(asked!)]);
  });

  it.each([[300, 3], [1_000, 10], [3_000, 30]])('200 empresas novas de uma vez, %i ms por chamada: todas com emissor em até %i minutos, uma conta cada; aviso e leitura da produção vêm depois', async (ms, limit) => {
    const fresh = Array.from({ length: 200 }, newCompany);
    for (const scope of fresh) memory.company(scope, { headOffice: { cnpj: CNPJ_SINTETICO, uf: 'SP', cityIbge: '3550308' } });
    engine.ms = ms;
    const run = program(undefined, { notice: { baseUrl: 'https://api.exemplo.com.br', urlFor: () => 'https://api.exemplo.com.br/aviso' } });
    while (memory.connections.size < 200 && now < START + 120 * MINUTE) await run.minute();
    expect((now - START) / MINUTE).toBeLessThanOrEqual(limit);
    expect(calls.filter((call) => call.work === 'criar')).toHaveLength(200);
    while (fresh.some((scope) => !memory.account(scope)!.production) && now < START + 180 * MINUTE) await run.minute();
    for (const scope of fresh) expect(memory.account(scope)).toMatchObject({ production: { released: [] }, noticeBaseUrl: 'https://api.exemplo.com.br' });
    expect(calls.filter((call) => call.work === 'criar')).toHaveLength(200);
  });

  it('empresa nova sozinha: conta, aviso e leitura da produção na mesma rodada', async () => {
    const scope = newCompany();
    memory.company(scope, { headOffice: { cnpj: CNPJ_SINTETICO, uf: 'SP', cityIbge: '3550308' } });
    await program().minute();
    expect(memory.account(scope)!.production).toEqual({ released: [], missing: [] });
  });

  it('o limite de conferências é da rodada, mesmo que a fila traga mais gente', async () => {
    await readyOnes(30);
    const queue = memory.queue(() => companies);
    await program(undefined, { queue: { ...queue, next: (input) => queue.next({ ...input, checks: Number.POSITIVE_INFINITY }) } }).minute();
    expect(calls.filter((call) => call.work === 'conferir')).toHaveLength(8);
  });

  it('nunca duas rodadas do emissor juntas: a que chega no meio não começa, e a seguinte começa; as notas seguem no laço delas', async () => {
    expect(FISCAL_LOOPS.map(({ name, overlap }) => [name, overlap])).toEqual([['fiscal', true], ['emissor', false]]);
    expect(FISCAL_LOOPS.flatMap(({ jobs }) => jobs.map((job) => job.name)).sort()).toEqual(FISCAL_JOBS.map((job) => job.name).sort());
    for (const loop of FISCAL_LOOPS) {
      const open: Array<() => void> = [];
      const round = loopRound(loop, () => new Promise<void>((resolve) => { open.push(resolve); }));
      const first = round();
      void round();
      expect(open, loop.name).toHaveLength(loop.name === 'emissor' ? 1 : 2);
      open[0]!();
      await first;
      void round();
      expect(open, loop.name).toHaveLength(loop.name === 'emissor' ? 2 : 3);
    }
    // Rodada que falha não tranca o laço.
    let runs = 0;
    const failing = loopRound({ overlap: false }, async () => { runs += 1; throw new Error('falha SINTETICO'); });
    await expect(failing()).rejects.toThrow('SINTETICO');
    await expect(failing()).rejects.toThrow('SINTETICO');
    expect(runs).toBe(2);
  });

  it('até 10 empresas esperando, um aviso por empresa; acima disso, um só por hora, com total, motivo mais comum e até 10 ids', async () => {
    engine = { ms: 10, released: [], fails: () => ({ code: 'MOTOR_FORA_DO_AR' }) };
    for (let index = 0; index < 10; index += 1) newCompany();
    const run = program([prepareIssuerFiscalJob, issuerWaitFiscalJob]);
    const alerts = () => logged.filter((entry) => entry.code === 'EMISSOR_EM_ESPERA');
    while (now < START + 90 * MINUTE) await run.minute();
    expect(new Set(alerts().map((entry) => entry.companyId)).size).toBe(10);
    expect(alerts()).toHaveLength(10);
    for (let index = 0; index < 40; index += 1) newCompany();
    while (now < START + 149 * MINUTE) await run.minute();
    expect(alerts()).toHaveLength(20);
    logged = [];
    while (now < START + 330 * MINUTE) await run.minute();
    const lines = alerts();
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.length).toBeLessThanOrEqual(5);
    const last = lines.at(-1)!;
    expect(last).toMatchObject({ total: 50, reason: 'MOTOR_FORA_DO_AR', message: expect.stringMatching(/^50 empresas sem emissor há mais de 1 hora; motivo mais comum \(\d+\): MOTOR_FORA_DO_AR, /u) });
    expect(last.companyIds).toHaveLength(10);
    expect(Object.keys(last).sort()).toEqual(['at', 'code', 'companyIds', 'event', 'job', 'message', 'reason', 'reasonTotal', 'total']);
  });

  it('leitura da produção com mais de 24 horas não vale: a tela recebe a hora da última e nada se afirma', async () => {
    const scope = newCompany();
    memory.company(scope, { headOffice: { cnpj: CNPJ_SINTETICO, uf: 'SP', cityIbge: '3550308' } });
    engine.released = ['nfe'];
    await program().minute();
    const at = async (minutes: number) => issuerSetupView(await memory.store.load(scope), { enabled: true, now: new Date(START + minutes * MINUTE) }).production;
    const checkedAt = memory.account(scope)!.productionCheckedAt!.toISOString();
    expect(await at(24 * 60)).toEqual({ status: 'liberada', checkedAt, released: ['nfe'], missing: [] });
    expect(await at(24 * 60 + 1)).toEqual({ status: 'nao_conferida', checkedAt, released: [], missing: [] });
  });

  it('a parada do programa vale no meio da fila: a empresa em curso termina e nenhuma outra começa', async () => {
    await readyOnes(8);
    engine.ms = 300;
    const run = program();
    engine.fails = (work) => { if (work === 'conferir') run.worker.requestStop(); return null; };
    await run.minute();
    expect(calls.filter((call) => call.work === 'conferir')).toHaveLength(1);
  });
});
