import { describe, expect, it } from 'vitest';

import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import {
  FakeFiscalProvider,
  SINTETICO_EST,
  authorizedOutcome,
  calculations,
  fakeComposer,
  fakeOrigins,
  fakeQuota,
  fakeResolver,
  outcome,
  syntheticRequestVault,
} from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext, FiscalIssuanceError } from '../api/src/fiscal/issuance/index.js';
import type { ProviderOutcome } from '../api/src/fiscal/providers/index.js';

/*
 * FIX-CODEX-O6 (auditoria Codex da onda 6, achados C1 e C9) — serviço de emissão, sem banco e sem rede. Dados SINTETICOS.
 *  C1: a reconsulta feita enquanto o POST ainda está em voo nunca encerra a tentativa (nem libera outro envio), e o resultado
 *      do POST que volta depois é reconciliado com a nota, nunca descartado.
 *  C9: a devolução da cota da nota que não chegou ao emissor é uma OBRIGAÇÃO gravada na mesma transação que encerra a nota e
 *      processada de forma idempotente (queda ou falha do billing depois do commit não perde a devolução).
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' };
const ORIGIN = '33333333-3333-4333-8333-333333333333';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((done) => setImmediate(done));
  if (!check()) throw new Error('a condição esperada não aconteceu');
}

function setup(quota = fakeQuota()) {
  let now = new Date('2026-12-11T12:00:00.000Z');
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  const resolver = fakeResolver(provider, 'simulacao');
  const composer = fakeComposer();
  const errors: Array<Record<string, unknown>> = [];
  const service = new FiscalIssuanceService({
    backend, origins: fakeOrigins(), composer, calculations: calculations(), providers: resolver, quota,
    clock: { now: () => new Date(now.getTime()) }, requestVault: syntheticRequestVault(),
    logger: { error: (context) => { errors.push(context); } },
  });
  const actor = (): FiscalActorContext => ({ ...SCOPE, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, requestId: 'req-sintetico', audit: async () => undefined });
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  return { backend, provider, resolver, composer, quota, service, actor, advance, errors };
}

let seq = 0;
const key = () => `chave-fix-codex-o6-${++seq}-sintetico`;
const notFound = () => outcome('erro_envio', {
  providerStatus: 'nao_localizada', httpStatus: 404,
  rejection: { code: 'nao_localizada', message: 'O emissor não tem documento com esta referência (SINTETICO).' },
});

/** O POST fica preso até o teste soltar: a sequência exata do relatório do Codex. */
function holdPost(env: ReturnType<typeof setup>) {
  const post = deferred<ProviderOutcome>();
  const original = env.provider.issue.bind(env.provider);
  let calls = 0;
  env.provider.issue = async (ctx, req) => {
    calls += 1;
    if (calls === 1) {
      env.provider.issued.push({ type: req.type, reference: req.reference, document: req.document, replacesReference: null });
      return post.promise;
    }
    return original(ctx, req);
  };
  return post;
}

async function failure(promise: Promise<unknown>): Promise<FiscalIssuanceError> {
  try {
    await promise;
  } catch (error) {
    return error as FiscalIssuanceError;
  }
  throw new Error('era para falhar');
}

describe('FIX-CODEX-O6 C1: reconsulta durante o POST em voo', () => {
  it('sequência do relatório: reconsulta com 404 durante o POST não encerra a tentativa, não libera reenvio e o POST que volta depois vale', async () => {
    const env = setup();
    const post = holdPost(env);
    const issuing = env.service.issue(env.actor(), {
      origin: { kind: 'manual', id: ORIGIN }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: env.composer.previewHash(), idempotencyKey: key(),
    });
    await until(() => env.provider.issued.length === 1);
    const reference = env.provider.issued[0]!.reference;
    const [reserved] = (await env.service.list(env.actor(), {})).items;
    expect(reserved).toMatchObject({ status: 'enviando', reference });

    // O emissor ainda não registrou o POST: a consulta diz "não encontrado".
    env.provider.consultScript = () => notFound();
    env.advance(30_000);
    const during = await env.service.refresh(env.actor(), reserved!.id);
    expect(during.status).toBe('enviando');

    // Nada liberado: nem tentativa nova, nem reenvio da mesma referência.
    const retry = await failure(env.service.retryAfterRejection(env.actor(), reserved!.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() }));
    expect(retry.code).toBe('FISCAL_RETRY_NOT_ALLOWED');
    expect(env.provider.issued).toHaveLength(1);

    // O POST original é aceito depois: o resultado é gravado (nunca FISCAL_DOCUMENT_CONCURRENT_UPDATE).
    post.resolve(authorizedOutcome('nfe', 7));
    const issued = await issuing;
    expect(issued.document).toMatchObject({ id: reserved!.id, status: 'autorizada', reference });
    expect(env.provider.issued.map((item) => item.reference)).toEqual([reference]);
    expect(env.quota.consumed).toBe(1);
    expect(env.quota.refunded).toBe(0);
  });

  it('resultado do POST que volta depois de outra gravação (reserva já reconsultada) é reconciliado, não descartado', async () => {
    const env = setup();
    const post = holdPost(env);
    const issuing = env.service.issue(env.actor(), {
      origin: { kind: 'manual', id: ORIGIN }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: env.composer.previewHash(), idempotencyKey: key(),
    });
    await until(() => env.provider.issued.length === 1);
    // Passou o prazo da reserva: a rotina reconsulta e o emissor diz "processando" (a nota muda de versão).
    env.provider.consultScript = () => outcome('processando');
    env.advance(6 * 60_000);
    await env.service.recheckDue(SCOPE, { audit: async () => undefined });
    const [current] = (await env.service.list(env.actor(), {})).items;
    expect(current!.status).toBe('processando');

    post.resolve(authorizedOutcome('nfe', 8));
    const issued = await issuing;
    expect(issued.document).toMatchObject({ id: current!.id, status: 'autorizada' });
    const detail = await env.service.get(env.actor(), current!.id);
    expect(detail.timeline.at(-1)).toMatchObject({ kind: 'emissao', statusBefore: 'processando', statusAfter: 'autorizada' });
  });

  it('depois do prazo da reserva, o "não encontrado" pela mesma conexão continua liberando a tentativa (A-02)', async () => {
    const env = setup();
    env.provider.issueScript = () => outcome('enviando');
    const { document } = await env.service.issue(env.actor(), {
      origin: { kind: 'manual', id: ORIGIN }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: env.composer.previewHash(), idempotencyKey: key(),
    });
    env.provider.consultScript = () => notFound();
    env.advance(30_000);
    expect((await env.service.refresh(env.actor(), document.id)).status).toBe('enviando');
    env.advance(6 * 60_000);
    expect((await env.service.refresh(env.actor(), document.id)).status).toBe('erro_envio');
  });
});

describe('FIX-CODEX-O6 C9: devolução da cota como obrigação gravada na transação', () => {
  function flakyQuota(failures: number) {
    const quota = {
      consumed: 0, refunded: 0, attempts: 0,
      async assertAvailable() { /* sempre há cota no teste */ },
      async consume() { quota.consumed += 1; },
      async refund() {
        quota.attempts += 1;
        if (quota.attempts <= failures) throw Object.assign(new Error('billing fora do ar (SINTETICO)'), { code: 'BILLING_UNAVAILABLE' });
        quota.refunded += 1;
      },
    };
    return quota;
  }

  it('o billing falha depois do commit que encerra a nota: a rotina devolve depois, uma vez só', async () => {
    const quota = flakyQuota(1);
    const env = setup(quota);
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const { document } = await env.service.issue(env.actor(), {
      origin: { kind: 'manual', id: ORIGIN }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: env.composer.previewHash(), idempotencyKey: key(),
    });
    expect(document.status).toBe('erro_envio');
    expect(quota.refunded).toBe(0);
    env.advance(20 * 60_000);
    await env.service.recheckDue(SCOPE, { audit: async () => undefined });
    expect(quota.refunded).toBe(1);
    env.advance(20 * 60_000);
    await env.service.recheckDue(SCOPE, { audit: async () => undefined });
    expect(quota.refunded).toBe(1);
  });

  it('queda depois do commit do "não encontrado" (a devolução nem começou): a rotina devolve na próxima rodada', async () => {
    const quota = flakyQuota(0);
    const env = setup(quota);
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await env.service.issue(env.actor(), {
      origin: { kind: 'manual', id: ORIGIN }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: env.composer.previewHash(), idempotencyKey: key(),
    });
    expect(document.status).toBe('situacao_incerta');
    // Queda logo depois do commit: o processo cai antes de chamar o billing (simulado com o billing que nunca responde).
    const hang = deferred<void>();
    let reached = false;
    quota.refund = async () => { reached = true; await hang.promise; };
    env.provider.consultScript = () => notFound();
    env.advance(6 * 60_000);
    void env.service.recheckDue(SCOPE, { audit: async () => undefined });
    await until(() => reached);
    // Processo novo (o mesmo banco): billing de volta.
    quota.refund = async () => { quota.refunded += 1; };
    const restarted = new FiscalIssuanceService({
      backend: env.backend, origins: fakeOrigins(), composer: env.composer, calculations: calculations(), providers: env.resolver, quota,
      clock: { now: () => new Date('2026-12-11T13:00:00.000Z') }, requestVault: syntheticRequestVault(),
    });
    await restarted.recheckDue(SCOPE, { audit: async () => undefined });
    expect((await restarted.get(env.actor(), document.id)).status).toBe('erro_envio');
    expect(quota.refunded).toBe(1);
  });
});
