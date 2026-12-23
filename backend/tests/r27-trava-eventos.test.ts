import { describe, expect, it } from 'vitest';

import { FiscalCancellationService, FiscalCorrectionLetterService, inMemoryCorrectionLetterBackend } from '../api/src/fiscal/events/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { cancelRegistered } from './helpers/fiscal-cancellation-fakes.js';
import { cceFakeProvider } from './helpers/fiscal-correction-letter-fakes.js';
import { SINTETICO_EST, authorizedOutcome, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext, FiscalDocumentType } from '../api/src/fiscal/issuance/index.js';

/*
 * R27-A6: a trava de 2027 segura EMISSÃO. Cancelar e corrigir nota de 2026 em janeiro não emite nada novo e precisa continuar
 * funcionando com a trava ligada: o prazo do cancelamento é curto (24 horas na NF-e, 30 minutos na NFC-e) e perdê-lo não tem volta.
 * Contra o emissor de verdade: `evidencias/R27/A6/janeiro/trava-real`. Dados SINTETICOS.
 */
const VESPERA = '2027-01-01T02:45:00.000Z'; // 31/12/2026 às 23:45 em Brasília
const VIRADA = '2027-01-01T03:05:00.000Z'; // 01/01/2027 às 00:05
const QUATRO_DE_JANEIRO = '2027-01-04T13:00:00.000Z';

function setup() {
  let now = new Date(VESPERA);
  const clock = { now: () => new Date(now.getTime()) };
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = cceFakeProvider();
  provider.issueScript = (_reference, kind) => authorizedOutcome(kind, 1, { authorizedAt: VESPERA });
  provider.cancelScript = (_reference, kind) => cancelRegistered(kind, 1, { registeredAt: now.toISOString() });
  const providers = fakeResolver(provider);
  const composer = fakeComposer();
  const issuance = new FiscalIssuanceService({ backend, origins: fakeOrigins(), composer, calculations: calculations(), providers, quota: fakeQuota(), clock });
  const actor: FiscalActorContext = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico', actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, requestId: 'req-sintetico', audit: async () => undefined };
  const issue = async (type: FiscalDocumentType) => (await issuance.issue(actor, {
    origin: { kind: 'manual', id: `origem-${type}` }, type, establishmentId: SINTETICO_EST, previewHash: composer.previewHash(), idempotencyKey: `chave-emissao-a6-${type}`,
  })).document;
  return {
    actor, issue, at: (instant: string) => { now = new Date(instant); },
    cancellation: new FiscalCancellationService({ backend, providers, clock }),
    letters: new FiscalCorrectionLetterService({ backend: inMemoryCorrectionLetterBackend(backend), providers, clock }),
  };
}

describe('R27-A6: cancelamento e carta de correção de nota de 2026, em 2027, com a trava ligada', () => {
  it.each(['nfe', 'nfce'] as const)('%s emitida em 31/12 é cancelada em 01/01, dentro do prazo', async (type) => {
    const env = setup();
    const document = await env.issue(type);
    expect(document).toMatchObject({ status: 'autorizada' });
    expect(document.factDate < '2027-01-01').toBe(true);
    env.at(VIRADA);
    const preview = await env.cancellation.preview(env.actor, document.id);
    expect(preview.allowed).toBe(true);
    const cancelled = await env.cancellation.cancel(env.actor, document.id, { justification: 'Cancelamento SINTETICO a pedido do cliente', previewHash: preview.previewHash, idempotencyKey: `chave-cancelar-a6-${type}` });
    expect(cancelled.status).toBe('cancelada');
  });

  it('NF-e emitida em 31/12 recebe carta de correção em 04/01', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.at(QUATRO_DE_JANEIRO);
    const text = 'Correção SINTETICA do endereço de entrega do destinatário';
    const preview = await env.letters.preview(env.actor, document.id, { text });
    expect(preview.allowed).toBe(true);
    const { letter } = await env.letters.correct(env.actor, document.id, { text, previewHash: preview.previewHash, idempotencyKey: 'chave-corrigir-a6-nfe' });
    expect(letter).toMatchObject({ sequence: 1, protocol: expect.stringMatching(/^8\d{14}$/u) });
  });

  it('no mesmo dia, a emissão da operação de 2026 é recusada: a trava estava mesmo ligada', async () => {
    const env = setup();
    env.at(QUATRO_DE_JANEIRO);
    await expect(env.issue('nfe')).rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED', statusCode: 409 });
  });
});
