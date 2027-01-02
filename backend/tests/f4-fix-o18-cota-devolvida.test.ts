import { describe, expect, it } from 'vitest';

import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  FakeFiscalProvider,
  SINTETICO_EST,
  calculations,
  fakeComposer,
  fakeOrigins,
  fakeQuota,
  fakeResolver,
  rejectedOutcome,
} from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext, FiscalOriginReader } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-FIX-O18 (ruling R-F4-38): a cota é gasta no fim do PREPARO da emissão (FIX-O17, fora da transação). Toda saída depois do
 * gasto que não reserva a nota devolve a cota — prévia velha (a operação mudou), última tentativa que mudou, nota viva que
 * apareceu, "só os seus", replay que perde a corrida e exceção inesperada na transação. Uma por teste. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico-o18-cota' };
const ORIGIN = '18181818-1818-4818-8818-181818181818';

function setup(options: { origins?: FiscalOriginReader } = {}) {
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  const composer = fakeComposer();
  const quota = fakeQuota();
  const calcs = calculations();
  const service = new FiscalIssuanceService({
    backend, origins: options.origins ?? fakeOrigins(), composer, calculations: calcs, providers: fakeResolver(provider), quota,
    clock: { now: () => new Date('2026-12-12T15:00:00.000Z') },
  });
  const actor = (actorId = 'dono-1', ownOnly = false): FiscalActorContext => ({ ...SCOPE, actorId, actorKind: 'pessoa', ownOnly, audit: async () => undefined });
  let seq = 0;
  const input = (key = `chave-o18-cota-${++seq}-sintetico`) => ({
    origin: { kind: 'manual' as const, id: ORIGIN }, type: 'nfe' as const, establishmentId: SINTETICO_EST, previewHash: composer.previewHash(), idempotencyKey: key,
  });
  /** Substitui um método do repositório a partir da N-ésima chamada (a 1ª é a do preparo; a 2ª, a da transação). */
  const fromCall = <K extends keyof typeof backend.repository>(name: K, from: number, replace: (original: (...args: never[]) => Promise<unknown>, args: unknown[]) => Promise<unknown>) => {
    const original = (backend.repository[name] as unknown as (...args: never[]) => Promise<unknown>).bind(backend.repository);
    let calls = 0;
    (backend.repository as unknown as Record<string, unknown>)[name as string] = async (...args: unknown[]) => {
      calls += 1;
      return calls >= from ? replace(original, args) : original(...(args as never[]));
    };
  };
  return { backend, provider, composer, quota, calcs, service, actor, input, fromCall };
}

async function failure(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await promise;
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error('era para falhar');
}

const settledToZero = (quota: { consumed: number; refunded: number }) => {
  expect(quota.consumed).toBeGreaterThan(0);
  expect(quota.consumed - quota.refunded).toBe(0);
};

describe('FIX-O18 (R-F4-38): toda saída depois do gasto da cota devolve a cota', () => {
  it('FISCAL_PREVIEW_STALE: a operação mudou entre o preparo e a transação', async () => {
    let reads = 0;
    const base = fakeOrigins();
    const env = setup({ origins: { async read(tx, scope, origin, actor) {
      reads += 1;
      const snapshot = await base.read(tx, scope, origin, actor);
      return reads > 1 ? { ...snapshot, factDate: '2026-12-11' } : snapshot;
    } } });
    expect((await failure(env.service.issue(env.actor(), env.input()))).code).toBe('FISCAL_PREVIEW_STALE');
    settledToZero(env.quota);
    expect(env.backend.memory.documents()).toHaveLength(0);
  });

  it('FISCAL_DOCUMENT_CONCURRENT_UPDATE: a última tentativa mudou entre o preparo e a transação', async () => {
    const env = setup();
    env.provider.issueScript = () => rejectedOutcome();
    const first = await env.service.issue(env.actor(), env.input());
    expect(first.document.status).toBe('rejeitada');
    const before = { consumed: env.quota.consumed, refunded: env.quota.refunded };
    env.fromCall('findLatestAttempt', 2, async (original, args) => {
      const row = await original(...(args as never[])) as { rowVersion: number } | null;
      return row ? { ...row, rowVersion: row.rowVersion + 1 } : row;
    });
    const error = await failure(env.service.retryAfterRejection(env.actor(), first.document.id, { previewHash: env.composer.previewHash(), idempotencyKey: 'chave-o18-cota-retry-sintetico' }));
    expect(error.code).toBe('FISCAL_DOCUMENT_CONCURRENT_UPDATE');
    expect(env.quota.consumed - before.consumed).toBe(1);
    expect(env.quota.refunded - before.refunded).toBe(1);
  });

  it('FISCAL_DOCUMENT_ALREADY_ISSUED: outra nota viva da origem apareceu entre o preparo e a transação', async () => {
    const env = setup();
    env.fromCall('findLiveByOrigin', 2, async () => ({ id: 'nota-viva-concorrente-sintetica' }));
    const error = await failure(env.service.issue(env.actor(), env.input()));
    expect(error.code).toBe('FISCAL_DOCUMENT_ALREADY_ISSUED');
    settledToZero(env.quota);
  });

  it('corrida entre comandos da transação: a nota viva confirma DEPOIS do "nota viva?" e antes da "última tentativa" → 409 ALREADY_ISSUED com o id (como antes do FIX-O17), cota devolvida', async () => {
    const env = setup();
    const winner = { id: '' };
    // O "nota viva?" da transação não vê a vencedora (ainda não confirmada); a "última tentativa", lida logo depois, vê.
    env.fromCall('findLiveByOrigin', 2, async () => null);
    env.fromCall('findLatestAttempt', 2, async () => ({ id: winner.id, status: 'enviando', attempt: 1, rowVersion: 0 }));
    winner.id = 'nota-vencedora-sintetica';
    const error = await failure(env.service.issue(env.actor(), env.input())) as Error & { code?: string; details?: unknown };
    expect(error.code).toBe('FISCAL_DOCUMENT_ALREADY_ISSUED');
    expect(error.details).toEqual({ documentId: 'nota-vencedora-sintetica' });
    settledToZero(env.quota);
  });

  it('FISCAL_ORIGIN_NOT_FOUND: o dono da operação mudou entre o preparo e a transação', async () => {
    let reads = 0;
    const base = fakeOrigins();
    const env = setup({ origins: { async read(tx, scope, origin, actor) {
      reads += 1;
      const snapshot = await base.read(tx, scope, origin, actor);
      return reads > 1 ? { ...snapshot, ownerUserId: 'outra-pessoa' } : snapshot;
    } } });
    expect((await failure(env.service.issue(env.actor('vendedor-1', true), env.input()))).code).toBe('FISCAL_ORIGIN_NOT_FOUND');
    settledToZero(env.quota);
  });

  it('replay que perde a corrida: a mesma chave foi reservada por outro pedido depois do preparo', async () => {
    const env = setup();
    const key = 'chave-o18-cota-corrida-sintetico';
    const winner = await env.service.issue(env.actor(), env.input(key));
    // O pedido perdedor fez o replay do início e o preparo ANTES da reserva do vencedor (não viu nem a chave nem a nota): simulado
    // com o "não achei" das leituras de antes da transação.
    const beforeReservation = <K extends 'findByIdempotencyKey' | 'findLiveByOrigin' | 'findLatestAttempt'>(name: K) => {
      let calls = 0;
      env.fromCall(name, 1, async (original, args) => {
        calls += 1;
        return calls === 1 ? null : original(...(args as never[]));
      });
    };
    beforeReservation('findByIdempotencyKey');
    beforeReservation('findLiveByOrigin');
    beforeReservation('findLatestAttempt');
    const before = { consumed: env.quota.consumed, refunded: env.quota.refunded };
    const loser = await env.service.issue(env.actor(), env.input(key));
    expect(loser).toMatchObject({ replayed: true, document: { id: winner.document.id } });
    expect(env.quota.consumed - before.consumed).toBe(1);
    expect(env.quota.refunded - before.refunded).toBe(1);
    expect(env.provider.issued).toHaveLength(1);
  });

  it('exceção inesperada dentro da transação (gravação do cálculo falhou): nada reservado e a cota volta', async () => {
    const env = setup();
    (env.calcs as unknown as { insert: () => Promise<never> }).insert = async () => { throw new TypeError('falha SINTETICO ao gravar o cálculo'); };
    const error = await failure(env.service.issue(env.actor(), env.input()));
    expect(error).toBeInstanceOf(TypeError);
    settledToZero(env.quota);
    expect(env.backend.memory.documents()).toHaveLength(0);
  });

  it('a recusa ANTES do gasto (prévia velha no preparo) nem gasta', async () => {
    const env = setup();
    const stale = env.composer.previewHash();
    env.composer.state.version = 2;
    expect((await failure(env.service.issue(env.actor(), { ...env.input(), previewHash: stale }))).code).toBe('FISCAL_PREVIEW_STALE');
    expect(env.quota.consumed).toBe(0);
  });
});
