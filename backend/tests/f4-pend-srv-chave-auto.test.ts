import { describe, expect, it } from 'vitest';

import { FiscalIssuanceService, fiscalIssuanceErrorStatus, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  FakeFiscalProvider,
  SINTETICO_EST,
  calculations,
  fakeComposer,
  fakeOrigins,
  fakeQuota,
  fakeResolver,
  syntheticRequestVault,
} from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-PEND-SRV item 6: o prefixo `auto:` da chave de envio é reservado ao consumidor da emissão automática (sistema, com a
 * autorização permanente do dono). As emissões manuais — venda, contrato, PDV e manual (todas passam por `issue` com uma
 * pessoa) — e a nova tentativa recusam a chave com `auto:` (400 FISCAL_IDEMPOTENCY_KEY_RESERVED), antes de qualquer gravação
 * ou envio. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' };
const ORIGIN = '22222222-2222-4222-8222-222222222222';
const APPROVAL = '33333333-3333-4333-8333-333333333333';

function setup() {
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  const composer = fakeComposer();
  const resolver = fakeResolver(provider, 'simulacao', { notConnected: false });
  const service = new FiscalIssuanceService({
    backend, origins: fakeOrigins({}), composer, calculations: calculations(), providers: resolver,
    quota: fakeQuota(), clock: { now: () => new Date('2026-12-11T15:00:00.000Z') }, requestVault: syntheticRequestVault(),
  });
  const actor = (actorKind: 'pessoa' | 'sistema'): FiscalActorContext => ({
    ...SCOPE, actorId: actorKind === 'pessoa' ? 'financeiro-1' : 'sistema:emissao-automatica', actorKind, ownOnly: false, requestId: 'req-sintetico',
    audit: async () => undefined,
  });
  return { resolver, composer, service, actor };
}

const errorOf = async (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as { code?: string; statusCode?: number });

describe('F4-PEND-SRV item 6: chave auto: reservada', () => {
  it.each(['auto:evento-SINTETICO:grupo-1', 'AUTO:evento-SINTETICO:grupo-1', '  auto:evento-SINTETICO:grupo-1'])('pessoa com a chave %j → 400 FISCAL_IDEMPOTENCY_KEY_RESERVED, nada enviado', async (idempotencyKey) => {
    const env = setup();
    const error = await errorOf(env.service.issue(env.actor('pessoa'), {
      origin: { kind: 'manual', id: ORIGIN }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: env.composer.previewHash(), idempotencyKey,
    }));
    expect(error?.code).toBe('FISCAL_IDEMPOTENCY_KEY_RESERVED');
    expect(error?.statusCode).toBe(400);
    expect(fiscalIssuanceErrorStatus('FISCAL_IDEMPOTENCY_KEY_RESERVED')).toBe(400);
    expect(env.resolver.issueCalls).toBe(0);
  });

  it('nova tentativa de pessoa com a chave auto: também recusa', async () => {
    const env = setup();
    const error = await errorOf(env.service.retryAfterRejection(env.actor('pessoa'), '44444444-4444-4444-8444-444444444444', {
      previewHash: env.composer.previewHash(), idempotencyKey: 'auto:evento-SINTETICO:grupo-1',
    }));
    expect(error?.code).toBe('FISCAL_IDEMPOTENCY_KEY_RESERVED');
  });

  it('o sistema sem autorização permanente também não usa o prefixo; com ela (o consumidor da emissão automática), segue', async () => {
    const env = setup();
    const base = { origin: { kind: 'manual' as const, id: ORIGIN }, type: 'nfe' as const, establishmentId: SINTETICO_EST, previewHash: env.composer.previewHash(),
      idempotencyKey: 'auto:evento-SINTETICO:grupo-1' };
    expect((await errorOf(env.service.issue(env.actor('sistema'), base)))?.code).toBe('FISCAL_IDEMPOTENCY_KEY_RESERVED');
    const issued = await env.service.issue(env.actor('sistema'), { ...base, standingApprovalId: APPROVAL });
    expect(issued.document.id).toBeTruthy();
  });

  it('chave comum de pessoa continua valendo', async () => {
    const env = setup();
    const issued = await env.service.issue(env.actor('pessoa'), {
      origin: { kind: 'manual', id: ORIGIN }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: env.composer.previewHash(), idempotencyKey: 'chave-manual-SINTETICO-0001',
    });
    expect(issued.document.id).toBeTruthy();
  });
});
