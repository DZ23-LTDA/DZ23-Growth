import { describe, expect, it, vi } from 'vitest';

import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { FakeFiscalProvider, SINTETICO_EST, authorizedOutcome, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-FIX-O21 (V3, m-3 da revisão independente 2): quem tem "só os seus" não faz o DZ23 perguntar ao emissor (capacidades) por uma
 * origem de outra pessoa — o 403 `ACCESS_OWN_ONLY` vem antes de qualquer chamada externa. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico-o21' };

function setup() {
  const clock = { now: () => new Date('2026-12-12T15:00:00.000Z') };
  const provider = new FakeFiscalProvider();
  provider.issueScript = (_reference, kind) => authorizedOutcome(kind);
  const base = fakeComposer();
  const preflight = vi.fn(async () => ({}));
  const composer = { ...base, preflight };
  const resolver = fakeResolver(provider);
  const issuance = new FiscalIssuanceService({
    backend: inMemoryFiscalIssuanceBackend(), origins: fakeOrigins({ 'origem-alheia-o21': 'outra-pessoa' }), composer, calculations: calculations(),
    providers: resolver, quota: fakeQuota(), clock,
  });
  const actor = (actorId: string): FiscalActorContext => ({ ...SCOPE, actorId, actorKind: 'pessoa', ownOnly: true, audit: async () => undefined });
  const request = (id: string, key: string) => ({ origin: { kind: 'manual' as const, id }, type: 'nfe' as const, establishmentId: SINTETICO_EST,
    previewHash: base.previewHash(), idempotencyKey: key });
  return { issuance, provider, preflight, resolver, actor, request };
}

describe('F4-FIX-O21 (V3): "só os seus" antes de qualquer chamada ao emissor', () => {
  it('origem de outra pessoa → 404, como inexistente sem perguntar as capacidades ao emissor, sem rota e sem envio', async () => {
    const env = setup();
    await expect(env.issuance.issue(env.actor('vendedor-o21'), env.request('origem-alheia-o21', 'chave-emissao-o21-alheia-sintetico')))
      .rejects.toMatchObject({ code: expect.stringMatching(/_NOT_FOUND$/u) });
    expect(env.preflight).not.toHaveBeenCalled();
    expect(env.resolver.issueCalls).toBe(0);
    expect(env.provider.issued).toHaveLength(0);
  });

  it('origem da própria pessoa continua perguntando as capacidades (uma vez) e emite', async () => {
    const env = setup();
    const issued = await env.issuance.issue(env.actor('vendedor-o21'), env.request('origem-propria-o21', 'chave-emissao-o21-propria-sintetico'));
    expect(issued.document.status).toBe('autorizada');
    expect(env.preflight).toHaveBeenCalledTimes(1);
  });
});
