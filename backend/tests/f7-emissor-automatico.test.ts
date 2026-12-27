import { randomUUID } from 'node:crypto';
import { createServer, type AddressInfo, type Socket } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FiscalCancellationService } from '../api/src/fiscal/events/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend, type FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import { fiscalRecheckJob } from '../api/src/fiscal/issuance/recheck.job.js';
import {
  ISSUER_KEY_SCOPES, IssuerRound, createIssuerConsumerClient, issuerKeyContext, issuerNoticeContext, issuerSetupView, issuerSlug, prepareIssuerAccount, prepareIssuerFiscalJob, usePrepareIssuer,
  type IssuerScope, type PrepareIssuerDeps,
} from '../api/src/fiscal/issuer-account/index.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/v2/client.js';
import { createFiscalProviderRouter } from '../api/src/fiscal/providers/router.js';
import { IntegrationCredentialCrypto } from '../api/src/integration-connections/index.js';
import { FiscalWorkerRuntime } from '../api/src/scheduler/fiscal-worker.runtime.js';
import { WORKER_STOP_LIMIT_MS } from '../api/src/scheduler/worker-stop.js';
import { SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { CNPJ_SINTETICO, documentoV2 } from './fixtures/open-notas/documentos-v2.js';
import { SINTETICO_EST, calculations, fakeComposer, fakeOrigins, fakeQuota, syntheticRequestVault } from './helpers/fiscal-issuance-fakes.js';
import { memoryIssuerStore } from './helpers/issuer-account-memory.js';

import type { FiscalProviderResolver } from '../api/src/fiscal/issuance/index.js';
import type { SchedulerLeaseHandle, SchedulerLeaseStore } from '../api/src/scheduling/index.js';
import type { FiscalEnvironment, ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * F7-ON-AUTO (DEC-79): a conta de cada empresa no emissor próprio nasce sozinha, contra o simulador HTTP do contrato publicado. Sem banco (o Postgres:
 * f7-emissor-automatico.integration.test.ts) e sem rede externa. Dados SINTETICOS.
 */
const CONSUMER_KEY = 'nbc_SINTETICO-credencial-do-servidor-0001';
const CREATE = '/v1/consumidor/tenants';
const ROTATE = '/v1/me/rotacionar-chave';
const MINUTE = 60_000;
const START = new Date('2026-12-26T12:00:00.000Z');

describe('F7-ON-AUTO: conta do emissor preparada pelo DZ23', () => {
  let simulator: OpenNotasSimulator;
  let memory: ReturnType<typeof memoryIssuerStore>;
  const crypto = new IntegrationCredentialCrypto({ secret: 'segredo-SINTETICO-'.repeat(3), keyId: 'integration-v1' });
  const newScope = (): IssuerScope => ({ tenantId: randomUUID(), companyId: randomUUID() });

  beforeEach(async () => {
    simulator = await startOpenNotasSimulator({ consumerKey: CONSUMER_KEY, sharedAuthority: true });
    memory = memoryIssuerStore();
  });
  afterEach(async () => {
    usePrepareIssuer(null);
    await simulator.close();
  });

  const keyOf = (scope: IssuerScope): string | null => {
    const connection = memory.connections.get(scope.companyId);
    return connection?.envelope ? crypto.decrypt(connection.envelope, issuerKeyContext(scope, connection.id)) : null;
  };
  const deps = (overrides: Partial<PrepareIssuerDeps> & { consumerKey?: string; baseUrl?: string } = {}): PrepareIssuerDeps => {
    const { consumerKey = CONSUMER_KEY, baseUrl = simulator.url, ...rest } = overrides;
    return {
      store: memory.store, crypto, notice: null,
      client: createIssuerConsumerClient({ NODE_ENV: 'test', OPEN_NOTAS_BR_MODE: 'simulador', OPEN_NOTAS_BR_BASE_URL: baseUrl, OPEN_NOTAS_BR_CONSUMER_KEY: consumerKey })!,
      ...rest,
    };
  };
  const calls = (path: string, method = 'POST') => simulator.requests.filter((item) => item.path === path && item.method === method).length;
  /** Esquece os pedidos já feitos ao simulador. */
  const forget = () => { (simulator.requests as unknown[]).length = 0; };
  const at = (minutes: number) => new Date(START.getTime() + minutes * MINUTE);

  it('empresa nova: uma conta, com os escopos de emissão, chave só cifrada e nenhum passo da pessoa', async () => {
    const scope = newScope();
    expect(await prepareIssuerAccount(deps(), scope, START)).toEqual({ outcome: 'pronto' });
    const [conta] = simulator.consumidor.contas;
    expect(conta!.slug).toBe(issuerSlug(scope));
    expect(conta!.tenant.escopos).toEqual([...ISSUER_KEY_SCOPES]);
    expect(keyOf(scope)).toBe(conta!.tenant.apiKey);
    expect(memory.account(scope)).toMatchObject({ status: 'pronto', accountId: conta!.tenant.id, firstKeyEnvelope: null });
    expect(JSON.stringify([memory.account(scope), [...memory.connections.values()]])).not.toContain('nb_SINTETICO');
  });

  it('repetir não cria outra conta nem troca a chave em uso', async () => {
    const scope = newScope();
    await prepareIssuerAccount(deps(), scope, START);
    const key = keyOf(scope);
    for (const minute of [1, 60, 600]) expect(await prepareIssuerAccount(deps({ force: true }), scope, at(minute))).toEqual({ outcome: 'ja_estava' });
    expect(keyOf(scope)).toBe(key);
    expect([calls(CREATE), calls(ROTATE)]).toEqual([1, 1]);
  });

  /** Conexão que a própria empresa fez, com uma chave que existe (ou não) no emissor. */
  async function byHand(scope: IssuerScope, status: 'connected' | 'error' | 'pending_verification', key?: string) {
    const created = key ? null : await createIssuerConsumerClient({ NODE_ENV: 'test', OPEN_NOTAS_BR_MODE: 'simulador', OPEN_NOTAS_BR_BASE_URL: simulator.url, OPEN_NOTAS_BR_CONSUMER_KEY: CONSUMER_KEY })!
      .createAccount({ slug: `da-pessoa-${scope.companyId}`, name: 'Conta da pessoa SINTETICO' });
    forget();
    const apiKey = key ?? created!.apiKey;
    memory.connectByHand(scope, { status, updatedAt: START, envelope: crypto.encrypt(apiKey, issuerKeyContext(scope, 'conexao-da-pessoa')) });
    return apiKey;
  }
  const viewOf = async (scope: IssuerScope, now: Date) => issuerSetupView(await memory.store.load(scope), { enabled: true, now });

  it('quem já conectou à mão continua como está: nada é criado nem trocado', async () => {
    const scope = newScope();
    const key = await byHand(scope, 'connected');
    expect(await prepareIssuerAccount(deps({ notice: { baseUrl: 'https://api.exemplo.test', urlFor: () => 'https://api.exemplo.test/aviso' } }), scope, START)).toEqual({ outcome: 'ja_estava' });
    expect(simulator.requests.filter((item) => item.method !== 'GET')).toEqual([]);
    expect(keyOf(scope)).toBe(key);
    expect(await viewOf(scope, START)).toMatchObject({ status: 'pronto', attention: null });
  });

  it.each(['error', 'pending_verification'] as const)('conexão feita à mão em %s: em 10 rodadas, nenhuma conta e nenhuma troca, e a tela pede para conferir a conexão', async (status) => {
    const scope = newScope();
    const key = await byHand(scope, status, 'nb_SINTETICO-chave-que-falhou-01');
    for (let round = 0; round < 10; round += 1) await prepareIssuerAccount(deps(), scope, at(round));
    expect([simulator.consumidor.contas.length, calls(CREATE), calls(ROTATE)]).toEqual([0, 0, 0]);
    expect(keyOf(scope)).toBe(key);
    expect(memory.connections.get(scope.companyId)).toMatchObject({ id: 'conexao-da-pessoa', managed: false, status });
    for (const minute of [0, 10, 600]) expect(await viewOf(scope, at(minute))).toMatchObject({ status: 'atencao', attention: 'propria' });
  });

  it('chave recusada pelo emissor: a tela pede atenção, quem opera é avisado, nada é trocado, e volta sozinho quando a chave vale de novo', async () => {
    const scope = newScope();
    await prepareIssuerAccount(deps(), scope, START);
    const key = keyOf(scope);
    const revalidate = simulator.consumidor.revogarChave(issuerSlug(scope));
    usePrepareIssuer(() => deps());
    const failure = await prepareIssuerFiscalJob.run({ now: at(180), scope, database: null as never }).then(() => null, (error: Error & { code: string }) => error);
    expect(failure).toMatchObject({ name: 'FinanceJobDegradedError', code: 'EMISSOR_CHAVE_RECUSADA' });
    expect(failure!.message).not.toMatch(/nbc?_SINTETICO/u);
    expect(await viewOf(scope, at(180))).toMatchObject({ status: 'atencao', attention: 'dz23' });
    expect(await prepareIssuerAccount(deps(), scope, at(200))).toEqual({ outcome: 'ja_estava' });
    expect(await prepareIssuerAccount(deps(), scope, at(240))).toEqual({ outcome: 'atencao', code: 'CHAVE_RECUSADA', managed: true });
    expect([calls(CREATE), calls(ROTATE), keyOf(scope)]).toEqual([1, 1, key]);
    revalidate();
    expect(await prepareIssuerAccount(deps(), scope, at(300))).toEqual({ outcome: 'ja_estava' });
    expect(await viewOf(scope, at(300))).toMatchObject({ status: 'pronto', attention: null });
  });

  it('segredo do servidor trocado: a tela pede atenção sem chamar o emissor; com o segredo anterior, a MESMA chave é cifrada de novo e o aviso é refeito', async () => {
    const scope = newScope();
    const notice = { baseUrl: 'https://api.exemplo.test', urlFor: (_scope: IssuerScope, id: string) => `https://api.exemplo.test/aviso/${id}` };
    await prepareIssuerAccount(deps({ notice }), scope, START);
    const key = keyOf(scope);
    const next = new IntegrationCredentialCrypto({ secret: 'outro-segredo-SINTETICO-'.repeat(3), keyId: 'integration-v1' });
    forget();
    expect(await prepareIssuerAccount(deps({ notice, crypto: next }), scope, at(1))).toEqual({ outcome: 'atencao', code: 'CHAVE_ILEGIVEL', managed: true });
    expect(await prepareIssuerAccount(deps({ notice, crypto: next }), scope, at(2))).toEqual({ outcome: 'ja_estava' });
    expect(await viewOf(scope, at(2))).toMatchObject({ status: 'atencao', attention: 'dz23' });
    expect(simulator.requests).toEqual([]);
    expect(await prepareIssuerAccount(deps({ notice, crypto: next, previousCrypto: crypto }), scope, at(3))).toEqual({ outcome: 'ja_estava' });
    const connection = memory.connections.get(scope.companyId)!;
    expect(next.decrypt(connection.envelope, issuerKeyContext(scope, connection.id))).toBe(key);
    expect(next.decrypt(memory.account(scope)!.noticeSecretEnvelope!, issuerNoticeContext(scope, connection.id))).toBe(simulator.consumidor.contas[0]!.webhookSegredo);
    expect(await viewOf(scope, at(3))).toMatchObject({ status: 'pronto', attention: null });
    expect(await prepareIssuerAccount(deps({ notice, crypto: next }), scope, at(4))).toEqual({ outcome: 'ja_estava' });
    expect([calls(CREATE), calls(ROTATE)]).toEqual([0, 0]);
  });

  it('segredo trocado antes de a conta ficar pronta: situação de chave perdida, sem outra conta', async () => {
    const scope = newScope();
    simulator.respondNext(503, { detail: 'SINTETICO' }, ROTATE);
    await prepareIssuerAccount(deps(), scope, START);
    const next = new IntegrationCredentialCrypto({ secret: 'outro-segredo-SINTETICO-'.repeat(3), keyId: 'integration-v1' });
    expect(await prepareIssuerAccount(deps({ crypto: next }), scope, at(1))).toMatchObject({ outcome: 'falhou', code: 'CHAVE_PERDIDA', needsOperator: true });
    expect(await prepareIssuerAccount(deps({ crypto: next, previousCrypto: crypto }), scope, at(3))).toEqual({ outcome: 'pronto' });
    expect(simulator.consumidor.contas).toHaveLength(1);
  });

  it('empresa pronta não é conferida a cada minuto: de hora em hora sem produção liberada, de 3 em 3 horas depois', async () => {
    const scope = newScope();
    await prepareIssuerAccount(deps(), scope, START);
    forget();
    for (let minute = 1; minute < 60; minute += 1) await prepareIssuerAccount(deps(), scope, at(minute));
    expect(simulator.requests).toEqual([]);
    await prepareIssuerAccount(deps(), scope, at(60));
    expect(calls('/v1/me', 'GET')).toBe(1);
    await memory.store.patch(scope, { production: { released: ['nfe'], missing: [] }, productionTriedAt: at(60), nextCheckAt: at(240) }, at(60));
    for (let minute = 61; minute < 240; minute += 1) await prepareIssuerAccount(deps(), scope, at(minute));
    expect(calls('/v1/me', 'GET')).toBe(1);
    await prepareIssuerAccount(deps(), scope, at(240));
    expect(calls('/v1/me', 'GET')).toBe(2);
  });

  it('a rodada tem orçamento de tempo por minuto, conta a empresa em andamento e para com o emissor fora; o comando à mão não tem orçamento', async () => {
    let now = 0;
    const round = new IssuerRound({ budgetMs: 15_000, pauseMs: 45_000, clock: () => now });
    await round.measure(async () => { now = 14_000; expect(round.closed()).toBe(false); now = 15_500; expect(round.closed()).toBe(true); });
    expect(round.closed()).toBe(true);
    now = 60_000;
    round.begin();
    expect(round.closed()).toBe(false);
    round.stop();
    now = 104_000;
    round.begin();
    expect(round.closed()).toBe(true);
    now = 105_000;
    expect(round.closed()).toBe(false);
    const byHandRound = new IssuerRound({ unlimited: true, clock: () => now });
    await byHandRound.measure(async () => { now += 600_000; });
    expect(byHandRound.closed()).toBe(false);
  });

  it('uma empresa cabe com folga na parada do programa, mesmo com o emissor lento e o minuto virando no meio dela', async () => {
    let now = 0;
    // Cada resposta chega no fim do prazo da chamada (4 s de leitura, 10 s de escrita).
    const slow: typeof fetch = async (url, init) => { now += init?.method === 'GET' ? 3_900 : 9_900; return fetch(url, init); };
    const client = createIssuerConsumerClient({ NODE_ENV: 'test', OPEN_NOTAS_BR_MODE: 'simulador', OPEN_NOTAS_BR_BASE_URL: simulator.url, OPEN_NOTAS_BR_CONSUMER_KEY: CONSUMER_KEY }, { fetch: slow })!;
    const round = new IssuerRound({ clock: () => now });
    const notice = { baseUrl: 'https://api.exemplo.test', urlFor: () => 'https://api.exemplo.test/aviso' };
    for (const startsAt of [0, 41_000, 50_000, 58_000]) {
      const scope = newScope();
      memory.company(scope, { headOffice: { cnpj: CNPJ_SINTETICO, uf: 'SP', cityIbge: '3550308' } });
      now = Math.ceil(now / 60_000) * 60_000 + 120_000;
      round.begin();
      now += startsAt;
      const started = now;
      expect(await prepareIssuerAccount(deps({ client, round, notice }), scope, START)).toEqual({ outcome: 'pronto' });
      expect(now - started).toBeLessThan(30_000);
    }
    expect(30_000).toBeLessThan(WORKER_STOP_LIMIT_MS);
  });

  it('200 empresas e o emissor mudo: a reconsulta de nota incerta roda em todas, no intervalo dela, rodada após rodada', async () => {
    const sockets = new Set<Socket>();
    const mute = createServer((socket) => { sockets.add(socket); socket.on('error', () => undefined); });
    await new Promise<void>((resolve) => { mute.listen(0, '127.0.0.1', resolve); });
    try {
      const scopes = Array.from({ length: 200 }, newScope);
      // Metade já pronta (só conferência), metade nova (criação).
      for (const scope of scopes.slice(0, 100)) await prepareIssuerAccount(deps(), scope, at(-600));
      let base = START.getTime();
      let started = performance.now();
      const clock = () => new Date(base + (performance.now() - started));
      const handles = new Map<string, SchedulerLeaseHandle>();
      const leases: SchedulerLeaseStore = {
        async claim(key, holderId, leaseMs) {
          if ((handles.get(key)?.expiresAt.getTime() ?? 0) > clock().getTime()) return undefined;
          const handle = { key, holderId, fencingToken: '1', expiresAt: new Date(clock().getTime() + leaseMs) };
          handles.set(key, handle);
          return handle;
        },
        async release(handle) { return handles.delete(handle.key); },
        async renew() { return true; },
      };
      const rechecked: string[] = [];
      usePrepareIssuer(() => mutedDeps);
      const mutedDeps = deps({ baseUrl: `http://127.0.0.1:${(mute.address() as AddressInfo).port}`, round: new IssuerRound({ clock: () => clock().getTime() }) });
      const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
      const worker = new FiscalWorkerRuntime({
        jobs: [{ ...fiscalRecheckJob, run: async ({ scope }) => { rechecked.push(scope.companyId); return { processed: 1, failed: 0 }; } }, prepareIssuerFiscalJob],
        lease: new SchedulerLeaseCoordinator(leases, 600_000, randomUUID(), () => clock().getTime()), slots: leases, database: null as never,
        listCompanies: async () => scopes, clock, logger: quiet,
      });
      for (let round = 1; round <= 3; round += 1) {
        base = START.getTime() + (round - 1) * fiscalRecheckJob.everyMs + (round - 1) * 100;
        started = performance.now();
        await worker.tick();
        expect(performance.now() - started).toBeLessThan(fiscalRecheckJob.everyMs / 2);
        expect(rechecked).toHaveLength(200 * round);
      }
      expect(sockets.size).toBeLessThanOrEqual(6);
      expect([...memory.connections.values()].filter((item) => item.managed)).toHaveLength(100);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => { mute.close(resolve); });
    }
  }, 90_000);

  it('emissor fora do ar: tenta de novo em 1, 2, 5, 15 e 60 min, avisa que falhou na 5ª e fica pronto quando ele volta', async () => {
    const scope = newScope();
    const down = deps({ baseUrl: 'http://127.0.0.1:9' });
    let minute = 0;
    for (const [index, wait] of [1, 2, 5, 15, 60].entries()) {
      expect(await prepareIssuerAccount(down, scope, at(minute))).toEqual({ outcome: 'falhou', code: 'MOTOR_FORA_DO_AR', attempts: index + 1, needsOperator: false });
      expect(memory.account(scope)!.status).toBe(index < 4 ? 'preparando' : 'falhou');
      expect(await prepareIssuerAccount(down, scope, at(minute + wait - 0.5))).toEqual({ outcome: 'aguardando' });
      minute += wait;
    }
    expect(await prepareIssuerAccount(deps(), scope, at(minute))).toEqual({ outcome: 'pronto' });
    expect(simulator.consumidor.contas).toHaveLength(1);
  });

  it('resposta da criação perdida: não cria outra conta, diz a situação exata a quem opera e segue tentando', async () => {
    const scope = newScope();
    simulator.consumidor.perderResposta(CREATE);
    expect(await prepareIssuerAccount(deps(), scope, START)).toMatchObject({ outcome: 'falhou', code: 'MOTOR_FORA_DO_AR' });
    expect(await prepareIssuerAccount(deps(), scope, at(1))).toMatchObject({ outcome: 'falhou', code: 'CHAVE_PERDIDA', needsOperator: true });
    expect(simulator.consumidor.contas).toHaveLength(1);
    expect(memory.account(scope)).toMatchObject({ status: 'falhou', lastErrorCode: 'CHAVE_PERDIDA', nextAttemptAt: at(3) });
    expect(memory.connections.size).toBe(0);
  });

  it('chave recebida é gravada antes de ser usada: se os escopos falham, a repetição usa a guardada', async () => {
    const scope = newScope();
    simulator.respondNext(503, { detail: 'SINTETICO' }, ROTATE);
    expect(await prepareIssuerAccount(deps(), scope, START)).toMatchObject({ outcome: 'falhou', code: 'MOTOR_FORA_DO_AR' });
    expect(memory.account(scope)!.firstKeyEnvelope).not.toBeNull();
    expect(await prepareIssuerAccount(deps(), scope, at(1))).toEqual({ outcome: 'pronto' });
    expect(calls(CREATE)).toBe(1);
  });

  it('resposta da troca de escopos perdida: a chave guardada já não vale e a situação é a de chave perdida', async () => {
    const scope = newScope();
    simulator.consumidor.perderResposta(ROTATE);
    await prepareIssuerAccount(deps(), scope, START);
    expect(await prepareIssuerAccount(deps(), scope, at(1))).toMatchObject({ outcome: 'falhou', code: 'CHAVE_PERDIDA' });
    expect(simulator.consumidor.contas).toHaveLength(1);
  });

  it('falha passageira do banco depois da resposta do emissor não perde a chave', async () => {
    const scope = newScope();
    memory.control.failSaves = 2;
    expect(await prepareIssuerAccount(deps(), scope, START)).toEqual({ outcome: 'pronto' });
  });

  it('nome já usado por outro projeto: nada da conta alheia é usado', async () => {
    const scope = newScope();
    simulator.consumidor.ocuparSlug(issuerSlug(scope));
    expect(await prepareIssuerAccount(deps(), scope, START)).toMatchObject({ outcome: 'falhou', code: 'NOME_EM_USO', needsOperator: true });
  });

  it.each([
    ['sem credencial no servidor', { consumerKey: '' }, null, 'SERVIDOR_SEM_CHAVE'],
    ['credencial recusada', { consumerKey: 'nbc_SINTETICO-errada-000000' }, null, 'CREDENCIAL_RECUSADA'],
    ['sem escopo', {}, 403, 'SEM_PERMISSAO'],
    ['emissor ocupado', {}, 429, 'MOTOR_OCUPADO'],
    ['pedido recusado', {}, 422, 'PEDIDO_RECUSADO'],
    ['resposta fora do contrato', {}, 201, 'RESPOSTA_INVALIDA'],
  ] as const)('%s → código próprio, sem chave nem endereço no log de quem opera', async (_name, overrides, status, code) => {
    const scope = newScope();
    if (status) simulator.respondNext(status, { detail: 'nb_SINTETICO-vazou' }, CREATE);
    usePrepareIssuer(() => deps(overrides));
    const failure = await prepareIssuerFiscalJob.run({ now: START, scope, database: null as never }).then(() => null, (error: Error & { code: string }) => error);
    expect(failure).toMatchObject({ name: 'FinanceJobDegradedError', code: `EMISSOR_${code}` });
    expect(`${failure!.message} ${JSON.stringify(failure)}`).not.toMatch(/nbc?_SINTETICO|127\.0\.0\.1|dz23-/u);
  });

  it('o simulador responde com os campos do openapi publicado do emissor (extrato de 2ff4aa62)', async () => {
    const ask = async (key: string, method: string, path: string, body?: unknown) => (await fetch(`${simulator.url}${path}`, {
      method, headers: { 'x-api-key': key, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    })).json() as Promise<Record<string, unknown>>;
    const fields = (value: unknown) => Object.keys(value as object).sort();
    const account = ['created_at', 'id', 'nome', 'relacao', 'slug', 'status'];
    const created = await ask(CONSUMER_KEY, 'POST', CREATE, { slug: 'dz23-contrato', nome: 'Empresa SINTETICO' });
    expect(fields(created)).toEqual([...account, 'api_key', 'webhook_secret'].sort());
    const [listed] = await ask(CONSUMER_KEY, 'GET', CREATE) as unknown as unknown[];
    expect(fields(listed)).toEqual(account);
    const rotated = await ask(created.api_key as string, 'POST', ROTATE, { escopos: [...ISSUER_KEY_SCOPES] });
    expect(fields(rotated)).toEqual(['api_key', 'api_key_escopos', 'api_key_expira_em', 'api_key_prefix', 'tenant_id']);
    const key = rotated.api_key as string;
    expect(fields(await ask(key, 'POST', '/v1/me/webhook', { url: 'https://api.exemplo.com.br/aviso', rotacionar_segredo: true }))).toEqual(['aviso', 'segredo', 'tem_segredo', 'url']);
    simulator.setAccountCnpj('dz23-contrato', CNPJ_SINTETICO);
    const preflight = await ask(key, 'GET', `/v2/preflight?modelo=nfe&ambiente=producao&cnpj=${CNPJ_SINTETICO}&uf=SP`);
    expect(fields(preflight)).toEqual(['ambiente', 'cnpj', 'itens', 'modelo', 'municipio', 'pronto', 'uf']);
    expect(fields((preflight.itens as unknown[])[0])).toEqual(['bloqueia', 'dependencia', 'detalhe', 'fonte', 'item', 'situacao']);
  });

  it('emissor desligado neste servidor: a rotina não faz nada', async () => {
    usePrepareIssuer(() => null);
    expect(await prepareIssuerFiscalJob.run({ now: START, scope: newScope(), database: null as never })).toEqual({ processed: 0, failed: 0 });
    expect(createIssuerConsumerClient({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'none' })).toBeNull();
  });

  it('aviso: endereço e segredo próprios da empresa; falha nele não segura o emissor e só se repete de hora em hora', async () => {
    const scope = newScope();
    const notice = { baseUrl: 'https://api.exemplo.test', urlFor: (_scope: IssuerScope, id: string) => `https://api.exemplo.test/aviso/${id}` };
    simulator.respondNext(422, { detail: 'SINTETICO' }, '/v1/me/webhook');
    expect(await prepareIssuerAccount(deps({ notice }), scope, START)).toEqual({ outcome: 'pronto' });
    await prepareIssuerAccount(deps({ notice }), scope, at(30));
    expect(calls('/v1/me/webhook')).toBe(1);
    await prepareIssuerAccount(deps({ notice }), scope, at(61));
    await prepareIssuerAccount(deps({ notice }), scope, at(200));
    expect(calls('/v1/me/webhook')).toBe(2);
    const account = memory.account(scope)!;
    const [conta] = simulator.consumidor.contas;
    expect(conta!.webhookUrl).toBe(`https://api.exemplo.test/aviso/${account.connectionId}`);
    expect(crypto.decrypt(account.noticeSecretEnvelope!, issuerNoticeContext(scope, account.connectionId))).toBe(conta!.webhookSegredo);
    expect(() => crypto.decrypt(account.noticeSecretEnvelope!, issuerKeyContext(scope, account.connectionId))).toThrow();
  });

  it('sem CNPJ a conta nasce igual; com CNPJ lê a produção; trocar o CNPJ mantém conta e chave', async () => {
    const scope = newScope();
    await prepareIssuerAccount(deps(), scope, START);
    expect(memory.account(scope)!.production).toBeNull();
    const key = keyOf(scope);
    simulator.setAccountCnpj(issuerSlug(scope), CNPJ_SINTETICO);
    memory.company(scope, { headOffice: { cnpj: CNPJ_SINTETICO, uf: 'SP', cityIbge: '3550308' } });
    await prepareIssuerAccount(deps(), scope, at(5));
    expect(memory.account(scope)!.production).toEqual({ released: [], missing: ['ambiente', 'csc'] });
    memory.company(scope, { headOffice: { cnpj: '12345678000195', uf: 'SP', cityIbge: '3550308' } });
    await prepareIssuerAccount(deps(), scope, at(70));
    expect(memory.account(scope)!.production).toEqual({ released: [], missing: [] });
    expect(keyOf(scope)).toBe(key);
    expect(simulator.consumidor.contas).toHaveLength(1);
  });

  it('a tela nunca diz que a produção vale sem o emissor dizer, e só mostra texto simples', async () => {
    const scope = newScope();
    await prepareIssuerAccount(deps(), scope, START);
    const state = await memory.store.load(scope);
    const view = (production: { released: string[]; missing: string[] } | null, checkedAt = START) =>
      issuerSetupView({ ...state, account: { ...state.account!, production, productionCheckedAt: production ? checkedAt : null } }, { enabled: true, now: at(60) }).production;
    expect(view(null)).toEqual({ status: 'nao_conferida', checkedAt: null, released: [], missing: [] });
    expect(view({ released: [], missing: ['ambiente'] })).toEqual({ status: 'aguardando_liberacao', checkedAt: START.toISOString(), released: [], missing: [] });
    expect(view({ released: [], missing: ['ambiente', 'certificado'] })).toEqual({ status: 'falta', checkedAt: START.toISOString(), released: [], missing: ['certificado digital A1 válido desta empresa'] });
    expect(view({ released: ['nfe'], missing: [] })).toMatchObject({ status: 'liberada', released: ['nfe'] });
    expect(view({ released: ['nfe'], missing: [] }, at(-25 * 60))).toMatchObject({ status: 'nao_conferida', checkedAt: at(-25 * 60).toISOString(), released: [] });
    expect(issuerSetupView({ account: null, connection: null, companyCreatedAt: START }, { enabled: true, now: START }).status).toBe('preparando');
    expect(issuerSetupView({ account: null, connection: null, companyCreatedAt: START }, { enabled: true, now: at(61) }).status).toBe('demorando');
    // Preparo que não termina deixa de prometer "poucos minutos", sem inventar uma falha.
    const stuck = { connection: null, companyCreatedAt: START, account: { ...state.account!, status: 'preparando' as const } };
    expect([59, 61].map((minute) => issuerSetupView(stuck, { enabled: true, now: at(minute) }).status)).toEqual(['preparando', 'demorando']);
    expect(issuerSetupView(state, { enabled: false, now: START }).status).toBe('desligado');
  });

  /* ------------------------------------------------------------------------------------------------ emissão com a conta automática */

  function issuance(scope: IssuerScope, environment: FiscalEnvironment, options: { serie?: () => number } = {}) {
    const client = new OpenNotasV2Adapter({ mode: environment === 'simulacao' ? 'simulador' : 'real', baseUrl: simulator.url });
    const context = (): ProviderContext => ({ ...scope, establishmentId: SINTETICO_EST, emitterCnpj: CNPJ_SINTETICO, environment,
      credential: { apiKey: keyOf(scope)!, connectionRef: `${memory.account(scope)!.connectionId}:${'a'.repeat(32)}` } });
    const resolved = () => ({ client, providerId: 'open_notas_br' as const, environment, context: context() });
    const providers: FiscalProviderResolver = { forIssue: async () => resolved(), forDocument: async () => resolved() };
    const composer = fakeComposer();
    const compose = composer.compose.bind(composer);
    composer.compose = async (tx, input) => {
      const document = documentoV2('nfe') as { documento: Record<string, unknown> };
      if (options.serie) document.documento.serie = options.serie();
      return { ...await compose(tx, input), document };
    };
    const quota = fakeQuota();
    const backend = inMemoryFiscalIssuanceBackend();
    const service = new FiscalIssuanceService({ backend, origins: fakeOrigins(), composer, calculations: calculations(), providers, quota, clock: { now: () => new Date(Date.now()) }, requestVault: syntheticRequestVault() });
    const actor: FiscalActorContext = { ...scope, actorId: 'dona-sintetica', actorKind: 'pessoa', ownOnly: false, requestId: 'req-sintetico', audit: async () => undefined };
    const issue = () => service.issue(actor, { origin: { kind: 'manual', id: '22222222-2222-4222-8222-222222222222' }, type: 'nfe', establishmentId: SINTETICO_EST,
      previewHash: composer.previewHash(), idempotencyKey: `emissor-automatico-${randomUUID()}` });
    return { service, actor, issue, quota, client, context, backend };
  }
  async function ready(): Promise<IssuerScope> {
    const scope = newScope();
    await prepareIssuerAccount(deps(), scope, START);
    simulator.setAccountCnpj(issuerSlug(scope), CNPJ_SINTETICO);
    return scope;
  }

  it('produção ainda não liberada: a nota não saiu, não fica incerta, a cota volta e dá para emitir de novo', async () => {
    const env = issuance(await ready(), 'producao');
    const { document } = await env.issue();
    expect(document.status).toBe('erro_envio');
    expect(document.rejection?.message).toBe('A emissão valendo ainda não foi liberada para este tipo de nota. Nada foi enviado e a venda continua salva.');
    expect([env.quota.consumed, env.quota.refunded]).toEqual([1, 1]);
    expect(simulator.transmissions).toBe(0);
    const again = await env.issue();
    expect(again.document.status).toBe('erro_envio');
  });

  it('produção confirmada e ainda não liberada não impede consultar nem cancelar a nota que já existe, no ambiente em que ela nasceu', async () => {
    const scope = await ready();
    const env = issuance(scope, 'simulacao');
    const { document } = await env.issue();
    expect(document.status).toBe('autorizada');

    // Roteador de verdade, com o perfil da empresa já em produção.
    const router = createFiscalProviderRouter({
      providers: { get: () => env.client, isSimulator: () => true },
      connections: { credential: async () => env.context().credential },
      establishments: { find: async (_scope, id) => ({ id, cnpj: CNPJ_SINTETICO, active: true }) },
      profiles: { current: async () => ({ fiscalProviderOverride: null, emissionEnvironment: 'producao' as const }) },
    });
    const { client, context, environment } = await router.forDocument(scope, { providerId: 'open_notas_br', environment: 'simulacao', type: 'nfe', establishmentId: SINTETICO_EST });
    expect(environment).toBe('simulacao');
    expect(await client.consult(context, { type: 'nfe', reference: document.reference })).toMatchObject({ status: 'autorizada', accessKey: document.accessKey });

    // A emissão nova, em produção, é recusada; o cancelamento da nota antiga, não.
    expect((await issuance(scope, 'producao').issue()).document.status).toBe('erro_envio');
    const cancellation = new FiscalCancellationService({ backend: env.backend, providers: router, clock: { now: () => new Date() } });
    const preview = await cancellation.preview(env.actor, document.id);
    const cancelled = await cancellation.cancel(env.actor, document.id, { justification: 'Pedido SINTETICO cancelado a pedido do cliente', previewHash: preview.previewHash, idempotencyKey: `cancelar-${randomUUID()}` });
    const settled = cancelled.status === 'cancelada' ? cancelled : await env.service.refresh(env.actor, document.id);
    expect(settled.status).toBe('cancelada');
  });

  it('mesmo CNPJ em duas organizações: contas separadas; número repetido na mesma série é recusado e outra série resolve', async () => {
    const [scopeA, scopeB] = [await ready(), await ready()];
    const a = issuance(scopeA, 'simulacao');
    let serie = 1;
    const b = issuance(scopeB, 'simulacao', { serie: () => serie });
    const first = await a.issue();
    expect(first.document.status).toBe('autorizada');

    // Isolamento: a chave de uma conta não lê a nota da outra.
    const alien = await b.client.consult(b.context(), { type: 'nfe', reference: first.document.reference });
    expect(alien.status).toBe('erro_envio');
    expect(JSON.stringify(alien)).not.toContain(first.document.accessKey!);

    const collided = await b.issue();
    expect(collided.document.status).toBe('situacao_incerta');
    const resolved = await b.service.refresh(b.actor, collided.document.id);
    expect(resolved.status).toBe('erro_envio');
    expect(resolved.rejection).toMatchObject({ code: '539' });
    expect(resolved.rejection!.message).toContain('Use outra série');
    expect(resolved.rejection!.message).not.toMatch(/organiza|999999/iu);
    expect([b.quota.consumed, b.quota.refunded]).toEqual([1, 1]);

    serie = 2;
    const retried = await b.issue();
    expect(retried.document).toMatchObject({ status: 'autorizada', attempt: 2 });
  });
});
