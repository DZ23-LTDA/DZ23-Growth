import { describe, expect, it } from 'vitest';

import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  FakeFiscalProvider, SINTETICO_EST, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, rejectedOutcome,
} from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-FIX-O16 (M-2 da revisão independente): o replay pela chave de idempotência devolvia a nota gravada ANTES de conferir o
 * dono. Quem está em "só os seus" e conhece a chave de outra pessoa recebia a nota dela. Agora o replay só devolve a nota a quem
 * pode vê-la (dono da origem, ou perfil sem "só os seus"); senão, 403 ACCESS_OWN_ONLY, nada devolvido. Vale para a emissão e
 * para "emitir de novo" depois da rejeição. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico-o16' };
const ORIGIN_A = '16161616-1616-4616-8616-16161616a001';

function setup() {
  const provider = new FakeFiscalProvider();
  const composer = fakeComposer();
  const service = new FiscalIssuanceService({
    backend: inMemoryFiscalIssuanceBackend(), origins: fakeOrigins({ [ORIGIN_A]: 'vendedor-a' }), composer, calculations: calculations(),
    providers: fakeResolver(provider), quota: fakeQuota(), clock: { now: () => new Date('2026-12-12T15:00:00.000Z') },
  });
  const actor = (actorId: string, ownOnly: boolean): FiscalActorContext => ({ ...SCOPE, actorId, actorKind: 'pessoa', ownOnly, audit: async () => undefined });
  const input = (idempotencyKey: string) => ({
    origin: { kind: 'manual' as const, id: ORIGIN_A }, type: 'nfe' as const, establishmentId: SINTETICO_EST, previewHash: composer.previewHash(), idempotencyKey,
  });
  return { provider, composer, service, actor, input };
}

const codeOf = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string }) => error.code);

describe('FIX-O16 (M-2): replay pela chave só devolve a nota a quem pode vê-la', () => {
  it('emissão: "só os seus" com a chave de outra pessoa → ACCESS_OWN_ONLY; o dono e o perfil sem restrição recebem o replay', async () => {
    const env = setup();
    const key = 'chave-fix-o16-m2-emissao-sintetico';
    const first = await env.service.issue(env.actor('vendedor-a', true), env.input(key));
    expect(first.replayed).toBe(false);
    expect(await codeOf(env.service.issue(env.actor('vendedor-b', true), env.input(key)))).toBe('ACCESS_OWN_ONLY');
    expect((await env.service.issue(env.actor('vendedor-a', true), env.input(key))).replayed).toBe(true);
    expect((await env.service.issue(env.actor('gerente-1', false), env.input(key))).replayed).toBe(true);
    expect(env.provider.issued).toHaveLength(1);
  });

  it('"emitir de novo" depois da rejeição: o replay da chave também confere o dono', async () => {
    const env = setup();
    env.provider.issueScript = () => rejectedOutcome();
    const { document } = await env.service.issue(env.actor('vendedor-a', true), env.input('chave-fix-o16-m2-rejeitada-sintetico'));
    expect(document.status).toBe('rejeitada');
    env.provider.issueScript = () => rejectedOutcome('998', 'Outra rejeição SINTETICO');
    const retryKey = 'chave-fix-o16-m2-reemissao-sintetico';
    await env.service.retryAfterRejection(env.actor('vendedor-a', true), document.id, { previewHash: env.composer.previewHash(), idempotencyKey: retryKey });
    expect(await codeOf(env.service.retryAfterRejection(env.actor('vendedor-b', true), document.id, { previewHash: env.composer.previewHash(), idempotencyKey: retryKey })))
      .toBe('ACCESS_OWN_ONLY');
    expect((await env.service.retryAfterRejection(env.actor('vendedor-a', true), document.id, { previewHash: env.composer.previewHash(), idempotencyKey: retryKey })).replayed)
      .toBe(true);
  });
});
