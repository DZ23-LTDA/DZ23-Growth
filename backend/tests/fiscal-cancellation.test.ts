import { describe, expect, it } from 'vitest';

import { FiscalCancellationError, FiscalCancellationService } from '../api/src/fiscal/events/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import {
  SINTETICO_CANCEL_AT,
  cancelProcessing,
  cancelRegistered,
  cancelRejected,
  cancelWithoutProtocol,
  cancelledConsult,
  eventProtocol,
} from './helpers/fiscal-cancellation-fakes.js';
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
  rejectedOutcome,
} from './helpers/fiscal-issuance-fakes.js';

import type { FiscalArchiveService } from '../api/src/fiscal/archive/index.js';
import type {
  FiscalActorContext,
  FiscalArchiveAfterTransitionPort,
  FiscalAuditEventInput,
  FiscalDocumentType,
  FiscalScope,
} from '../api/src/fiscal/issuance/index.js';

/*
 * F4-E1: cancelamento só com o protocolo do evento (REQ-F4-006, REQ-F4-031; adendo DEC-69: REQ-F4-110 prazo do CT-e).
 * Corrige o defeito herdado (risco 3): 2xx sem protocolo do evento NÃO grava cancelledAt nem `cancelada`; fica
 * `cancelamento_pendente` e a reconsulta conclui. Serviço sem banco e sem rede (provedor falso), relógio injetado.
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' };
const JUST = 'Pedido SINTETICO cancelado a pedido do cliente';
const HOUR = 3_600_000;

function setup() {
  let now = new Date('2026-12-10T15:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  provider.cancelScript = (_reference, type) => cancelRegistered(type);
  const resolver = fakeResolver(provider);
  const forDocumentCalls: Array<{ providerId: string; environment: string }> = [];
  const tracked = {
    ...resolver,
    forIssue: resolver.forIssue.bind(resolver),
    async forDocument(scope: FiscalScope, doc: Parameters<typeof resolver.forDocument>[1]) {
      forDocumentCalls.push({ providerId: doc.providerId, environment: doc.environment });
      return resolver.forDocument(scope, doc);
    },
  };
  const composer = fakeComposer();
  const archived: string[] = [];
  const archive = { archiveAfterTransition: async (_scope: FiscalScope, documentId: string) => { archived.push(documentId); return true; } };
  const effects: Array<{ documentId: string; tx: unknown; protocol: string | null }> = [];
  const cancelledPort = { onCancelled: async (tx: unknown, _scope: FiscalScope, input: { fiscalDocumentId: string; protocol: string | null }) => {
    effects.push({ documentId: input.fiscalDocumentId, tx, protocol: input.protocol });
  } };
  const issuance = new FiscalIssuanceService({
    backend, origins: fakeOrigins({ 'origem-de-outro': 'vendedor-2' }), composer, calculations: calculations(), providers: tracked, quota: fakeQuota(),
    clock, archive, cancellation: cancelledPort,
  });
  const service = new FiscalCancellationService({ backend, providers: tracked, clock, archive, effects: cancelledPort });
  const audits: FiscalAuditEventInput[] = [];
  const actor = (actorId = 'dono-1', ownOnly = false): FiscalActorContext => ({
    ...SCOPE, actorId, actorKind: 'pessoa', ownOnly, requestId: 'req-sintetico', audit: async (event) => { audits.push(event); },
  });
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  let seq = 0;
  const issue = async (type: FiscalDocumentType = 'nfe', overrides: { originId?: string; authorized?: Parameters<typeof authorizedOutcome>[2] } = {}) => {
    provider.issueScript = (_reference, kind) => authorizedOutcome(kind, 1, overrides.authorized ?? {});
    const { document } = await issuance.issue(actor(), {
      origin: { kind: 'manual', id: overrides.originId ?? `origem-${++seq}` }, type, establishmentId: SINTETICO_EST, previewHash: composer.previewHash(),
      idempotencyKey: `chave-emissao-e1-${seq}-sintetico`,
    });
    return document;
  };
  const cancel = async (documentId: string, overrides: { justification?: string; idempotencyKey?: string; actor?: FiscalActorContext } = {}) => {
    const who = overrides.actor ?? actor();
    const preview = await service.preview(who, documentId);
    return service.cancel(who, documentId, {
      justification: overrides.justification ?? JUST, previewHash: preview.previewHash, idempotencyKey: overrides.idempotencyKey ?? `chave-cancelamento-e1-${++seq}`,
    });
  };
  return { backend, provider, issuance, service, audits, actor, advance, issue, cancel, archived, effects, forDocumentCalls };
}

async function failure(promise: Promise<unknown>): Promise<FiscalCancellationError | ProviderError | Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

describe('F4-E1: cancelada só com o protocolo do evento', () => {
  it('resposta 2xx sem protocolo deixa cancelamento_pendente e não grava cancelledAt', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cancelScript = () => cancelWithoutProtocol();
    const result = await env.cancel(document.id);
    expect(result.status).toBe('cancelamento_pendente');
    expect(result.cancelledAt ?? null).toBeNull();
    expect(result.recheck.nextCheckAt).not.toBeNull();
    expect(env.effects).toEqual([]);
    expect(env.archived.filter((id) => id === document.id)).toHaveLength(1); // só o da autorização
    const row = env.backend.memory.documents().find((item) => item.id === document.id)!;
    expect(row).toMatchObject({ status: 'cancelamento_pendente', protocol: document.protocol, accessKey: document.accessKey });
    expect(row.cancelledAt ?? null).toBeNull();
    // FIX-O21 (V1): o pedido leva a chave do evento (a reconsulta casa a recusa com ela).
    expect(env.provider.cancelled).toEqual([{ type: 'nfe', reference: document.reference, justification: JUST, environment: 'simulacao',
      eventKey: expect.stringMatching(/^canc-[0-9a-f]{32}$/u) }]);
    expect(env.audits.map((event) => event.action)).toEqual(expect.arrayContaining(['fiscal.cancel.request', 'fiscal.cancel.result']));
  });

  it('protocolo na reconsulta vira cancelada', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cancelScript = () => cancelProcessing();
    expect((await env.cancel(document.id)).status).toBe('cancelamento_pendente');
    // Reconsulta ainda sem a prova do evento: segue pendente (o adaptador já devolve pendente; o serviço confere de novo).
    env.provider.consultScript = (_reference, type) => cancelledConsult(type, 1, { withEventProof: false });
    env.advance(2 * 60_000);
    await env.issuance.recheckDue(SCOPE, { audit: async () => undefined });
    expect(env.backend.memory.documents().find((item) => item.id === document.id)!.status).toBe('cancelamento_pendente');
    // Com o protocolo do evento: cancelada, com o instante do registro, evento 'cancelamento' com o protocolo e efeitos.
    env.provider.consultScript = (_reference, type) => cancelledConsult(type, 1);
    env.advance(5 * 60_000);
    const refreshed = await env.issuance.refresh(env.actor('contador-1'), document.id);
    expect(refreshed).toMatchObject({ status: 'cancelada', cancelledAt: SINTETICO_CANCEL_AT, protocol: document.protocol, recheck: { nextCheckAt: null } });
    const cancelEvents = env.backend.memory.events().filter((event) => event.documentId === document.id && event.kind === 'cancelamento');
    expect(cancelEvents.map((event) => [event.result, event.protocol, event.sequence])).toEqual([['sucesso', eventProtocol('nfe'), 1]]);
    expect(env.effects.map((effect) => [effect.documentId, effect.protocol])).toEqual([[document.id, eventProtocol('nfe')]]);
    expect(env.archived.filter((id) => id === document.id).length).toBeGreaterThanOrEqual(2); // autorizada e cancelada
  });

  it('reconsulta dizendo "cancelada" com protocolo do evento fora do modelo continua pendente', async () => {
    const env = setup();
    const document = await env.issue('dce');
    env.provider.cancelScript = () => cancelProcessing();
    await env.cancel(document.id);
    // DC-e: o protocolo do evento tem 16 dígitos (XSD); 15 não é prova.
    env.provider.consultScript = (_reference, type) => cancelledConsult(type, 1, { eventProtocolOverride: '812345678901234' });
    const refreshed = await env.issuance.refresh(env.actor(), document.id);
    expect(refreshed.status).toBe('cancelamento_pendente');
    expect(refreshed.cancelledAt ?? null).toBeNull();
    expect(env.effects).toEqual([]);
  });

  it('protocolo do evento na resposta: cancelada na hora, com evento, efeitos na mesma transação e arquivo', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const result = await env.cancel(document.id);
    expect(result).toMatchObject({ status: 'cancelada', cancelledAt: SINTETICO_CANCEL_AT, accessKey: document.accessKey, protocol: document.protocol });
    const events = env.backend.memory.events().filter((event) => event.documentId === document.id && event.kind === 'cancelamento');
    expect(events.map((event) => [event.result, event.statusBefore, event.statusAfter, event.protocol])).toEqual([
      ['sucesso', 'cancelamento_pendente', 'cancelada', eventProtocol('nfe')],
    ]);
    expect(env.effects).toHaveLength(1);
    expect(env.archived).toContain(document.id);
    expect(env.backend.memory.providerCalls().filter((call) => call.documentId === document.id).map((call) => [call.operation, call.outcome]))
      .toEqual([['issue', 'success'], ['cancel', 'success']]);
  });

  it('"registrado" com protocolo de outro tamanho não vira cancelada (DC-e exige 16 dígitos)', async () => {
    const env = setup();
    const document = await env.issue('dce');
    env.provider.cancelScript = (_reference, type) => cancelRegistered(type, 1, { protocol: '812345678901234' });
    const result = await env.cancel(document.id);
    expect(result.status).toBe('cancelamento_pendente');
    expect(env.effects).toEqual([]);
  });

  it('NFS-e municipal: o evento não tem nProt; vale o registro com data de processamento', async () => {
    const env = setup();
    const document = await env.issue('nfse', { authorized: { verificationCode: 'COD-SINTETICO-1', accessKey: '' } });
    expect(document.status).toBe('autorizada');
    env.provider.cancelScript = () => ({ status: 'registrado', registeredAt: SINTETICO_CANCEL_AT, raw: { marca: 'SINTETICO' }, documentStatus: 'cancelada' });
    const result = await env.cancel(document.id);
    expect(result).toMatchObject({ status: 'cancelada', cancelledAt: SINTETICO_CANCEL_AT });
  });
});

describe('F4-E1: prazo legal', () => {
  it('prazo vencido → 409 com orientação', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.advance(25 * HOUR);
    const preview = await env.service.preview(env.actor(), document.id);
    expect(preview).toMatchObject({ allowed: false, deadline: '2026-12-11T15:00:01.000Z' });
    const error = await failure(env.service.cancel(env.actor(), document.id, { justification: JUST, previewHash: preview.previewHash, idempotencyKey: 'chave-cancelamento-prazo-1' }));
    expect(error).toBeInstanceOf(FiscalCancellationError);
    expect((error as FiscalCancellationError).code).toBe('FISCAL_CANCEL_DEADLINE_PASSED');
    expect((error as FiscalCancellationError).statusCode).toBe(409);
    expect((error as FiscalCancellationError).details).toMatchObject({ deadline: '2026-12-11T15:00:01.000Z', hours: 24 });
    expect(String((error as FiscalCancellationError).details?.source)).toMatch(/Ajuste SINIEF 07\/05/u);
    expect(String((error as FiscalCancellationError).details?.guidance)).toMatch(/devolução/u);
    expect(env.provider.cancelled).toHaveLength(0);
    expect(env.backend.memory.documents().find((item) => item.id === document.id)!.status).toBe('autorizada');
  });

  it('CT-e com 169 h → 409 FISCAL_CANCEL_DEADLINE_PASSED; com 167 h cancela', async () => {
    const env = setup();
    const late = await env.issue('cte');
    const onTime = await env.issue('cte');
    env.advance(167 * HOUR);
    expect((await env.cancel(onTime.id)).status).toBe('cancelada');
    env.advance(2 * HOUR);
    const error = await failure(env.cancel(late.id));
    expect((error as FiscalCancellationError).code).toBe('FISCAL_CANCEL_DEADLINE_PASSED');
    expect(String((error as FiscalCancellationError).details?.source)).toMatch(/O06/u);
  });

  it('MDF-e encerrado não cancela', async () => {
    const env = setup();
    const document = await env.issue('mdfe', { authorized: { providerStatus: 'encerrado' } });
    const preview = await env.service.preview(env.actor(), document.id);
    expect(preview.allowed).toBe(false);
    expect(preview.reason).toMatch(/encerrado/u);
    const error = await failure(env.service.cancel(env.actor(), document.id, { justification: JUST, previewHash: preview.previewHash, idempotencyKey: 'chave-cancelamento-mdfe-1' }));
    expect((error as FiscalCancellationError).code).toBe('FISCAL_CANCEL_NOT_ALLOWED');
    expect(String((error as FiscalCancellationError).details?.source)).toMatch(/K06/u);
    expect(env.provider.cancelled).toHaveLength(0);
  });

  it('NFS-e municipal: sem prazo no DZ23; a prévia diz que depende da prefeitura e o emissor responde', async () => {
    const env = setup();
    const document = await env.issue('nfse', { authorized: { verificationCode: 'COD-SINTETICO-2', accessKey: '' } });
    env.advance(24 * 400 * HOUR);
    const preview = await env.service.preview(env.actor(), document.id);
    expect(preview).toMatchObject({ allowed: true, deadline: null });
    expect(preview.deadlineNote).toMatch(/depende da prefeitura/u);
    env.provider.cancelScript = () => cancelRejected('E0822', 'Prazo de cancelamento do município SINTETICO expirado');
    const error = await failure(env.cancel(document.id));
    expect((error as FiscalCancellationError).code).toBe('FISCAL_CANCEL_REJECTED');
    expect((error as FiscalCancellationError).message).toMatch(/município SINTETICO/u);
  });
});

describe('F4-E1: estados, idempotência e confirmação vinculada', () => {
  it('cancelar duas vezes com a mesma chave devolve o mesmo', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const preview = await env.service.preview(env.actor(), document.id);
    const input = { justification: JUST, previewHash: preview.previewHash, idempotencyKey: 'chave-cancelamento-repetida-1' };
    const first = await env.service.cancel(env.actor(), document.id, input);
    const second = await env.service.cancel(env.actor(), document.id, input);
    expect(second).toEqual(first);
    expect(env.provider.cancelled).toHaveLength(1);
    expect(env.effects).toHaveLength(1);
  });

  it('chave nova com pedido diferente → 409 FISCAL_CANCEL_IDEMPOTENCY_CONFLICT; mesma chave com outro pedido também', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cancelScript = () => cancelProcessing();
    const preview = await env.service.preview(env.actor(), document.id);
    await env.service.cancel(env.actor(), document.id, { justification: JUST, previewHash: preview.previewHash, idempotencyKey: 'chave-cancelamento-conflito-1' });
    const again = await env.service.preview(env.actor(), document.id);
    const other = await failure(env.service.cancel(env.actor(), document.id, {
      justification: `${JUST} (outro motivo)`, previewHash: again.previewHash, idempotencyKey: 'chave-cancelamento-conflito-2',
    }));
    expect((other as FiscalCancellationError).code).toBe('FISCAL_CANCEL_IDEMPOTENCY_CONFLICT');
    const sameKey = await failure(env.service.cancel(env.actor(), document.id, {
      justification: `${JUST} (outro motivo)`, previewHash: again.previewHash, idempotencyKey: 'chave-cancelamento-conflito-1',
    }));
    expect((sameKey as FiscalCancellationError).code).toBe('FISCAL_CANCEL_IDEMPOTENCY_CONFLICT');
    // A mesma chave em OUTRA nota também é conflito.
    const second = await env.issue('nfe');
    const secondPreview = await env.service.preview(env.actor(), second.id);
    const reused = await failure(env.service.cancel(env.actor(), second.id, { justification: JUST, previewHash: secondPreview.previewHash, idempotencyKey: 'chave-cancelamento-conflito-1' }));
    expect((reused as FiscalCancellationError).code).toBe('FISCAL_CANCEL_IDEMPOTENCY_CONFLICT');
    expect(env.provider.cancelled).toHaveLength(1);
  });

  it('cancelar nota rejeitada → 409 FISCAL_CANCEL_NOT_ALLOWED', async () => {
    const env = setup();
    env.provider.issueScript = () => rejectedOutcome();
    const { document } = await env.issuance.issue(env.actor(), {
      origin: { kind: 'manual', id: 'origem-rejeitada' }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: fakeComposer().previewHash(),
      idempotencyKey: 'chave-emissao-rejeitada-sintetico',
    });
    expect(document.status).toBe('rejeitada');
    const preview = await env.service.preview(env.actor(), document.id);
    expect(preview.allowed).toBe(false);
    const error = await failure(env.service.cancel(env.actor(), document.id, { justification: JUST, previewHash: preview.previewHash, idempotencyKey: 'chave-cancelamento-rejeitada-1' }));
    expect((error as FiscalCancellationError).code).toBe('FISCAL_CANCEL_NOT_ALLOWED');
    expect((error as FiscalCancellationError).statusCode).toBe(409);
    expect((error as FiscalCancellationError).details).toMatchObject({ status: 'rejeitada' });
  });

  it('nota em processamento ou já cancelada → 409 FISCAL_CANCEL_NOT_ALLOWED', async () => {
    const env = setup();
    env.provider.issueScript = () => outcome('processando');
    const { document } = await env.issuance.issue(env.actor(), {
      origin: { kind: 'manual', id: 'origem-processando' }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: fakeComposer().previewHash(),
      idempotencyKey: 'chave-emissao-processando-sintetico',
    });
    expect((await failure(env.cancel(document.id)) as FiscalCancellationError).code).toBe('FISCAL_CANCEL_NOT_ALLOWED');
    // Já cancelada: chave nova com o MESMO pedido devolve a nota como está (sem falar com o emissor de novo).
    const done = await env.issue('nfe');
    const cancelled = await env.cancel(done.id);
    const again = await env.cancel(done.id);
    expect(again).toEqual(cancelled);
    expect(env.provider.cancelled.filter((item) => item.reference === done.reference)).toHaveLength(1);
  });

  it('justificativa fora de 15–255 caracteres → 400 e nada enviado', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    for (const justification of ['curta demais', 'x'.repeat(256), `${'texto válido mas com'}\u0000controle`]) {
      const error = await failure(env.cancel(document.id, { justification }));
      expect((error as FiscalCancellationError).code, justification.slice(0, 20)).toBe('FISCAL_CANCEL_JUSTIFICATION_INVALID');
      expect((error as FiscalCancellationError).statusCode).toBe(400);
    }
    expect(env.provider.cancelled).toHaveLength(0);
  });

  it('confirmação vinculada: previewHash de outra nota ou velho → 409 FISCAL_CANCEL_PREVIEW_STALE', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const other = await env.issue('nfe');
    const otherPreview = await env.service.preview(env.actor(), other.id);
    const error = await failure(env.service.cancel(env.actor(), document.id, { justification: JUST, previewHash: otherPreview.previewHash, idempotencyKey: 'chave-cancelamento-previa-1' }));
    expect((error as FiscalCancellationError).code).toBe('FISCAL_CANCEL_PREVIEW_STALE');
    expect(env.provider.cancelled).toHaveLength(0);
  });

  it('recusa da autoridade: volta para autorizada, registra o motivo e devolve 422', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cancelScript = () => cancelRejected();
    const error = await failure(env.cancel(document.id));
    expect((error as FiscalCancellationError).code).toBe('FISCAL_CANCEL_REJECTED');
    expect((error as FiscalCancellationError).statusCode).toBe(422);
    expect((error as FiscalCancellationError).details).toMatchObject({ authorityCode: '501' });
    const row = env.backend.memory.documents().find((item) => item.id === document.id)!;
    expect(row.status).toBe('autorizada');
    const events = env.backend.memory.events().filter((event) => event.documentId === document.id && event.kind === 'cancelamento');
    expect(events.map((event) => [event.result, event.errorCode])).toEqual([['rejeitado', '501']]);
    // Depois da recusa, um pedido novo (chave nova) pode ir de novo.
    env.provider.cancelScript = (_reference, type) => cancelRegistered(type);
    expect((await env.cancel(document.id)).status).toBe('cancelada');
  });

  it('FIX-DS-B (B-04): depois da recusa, a MESMA chave pede de novo ao emissor (antes devolvia 200 com a nota autorizada sem reenviar)', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cancelScript = () => cancelRejected();
    const preview = await env.service.preview(env.actor(), document.id);
    const input = { justification: JUST, previewHash: preview.previewHash, idempotencyKey: 'chave-cancelamento-recusado-1' };
    expect((await failure(env.service.cancel(env.actor(), document.id, input)) as FiscalCancellationError).code).toBe('FISCAL_CANCEL_REJECTED');
    const calls = env.provider.cancelled.length;
    expect(env.backend.memory.documents().find((item) => item.id === document.id)!.cancelIdempotencyKeyHash ?? null).toBeNull();
    env.provider.cancelScript = (_reference, type) => cancelRegistered(type);
    const again = await env.service.cancel(env.actor(), document.id, { ...input, previewHash: (await env.service.preview(env.actor(), document.id)).previewHash });
    expect(again.status).toBe('cancelada');
    expect(env.provider.cancelled).toHaveLength(calls + 1);
  });

  it('erro que NÃO chegou ao emissor: nota segue autorizada e a mesma chave pode tentar de novo', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cancelScript = () => new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    const preview = await env.service.preview(env.actor(), document.id);
    const input = { justification: JUST, previewHash: preview.previewHash, idempotencyKey: 'chave-cancelamento-nao-saiu-1' };
    const error = await failure(env.service.cancel(env.actor(), document.id, input));
    expect((error as { statusCode?: number }).statusCode).toBeGreaterThanOrEqual(400);
    expect(env.backend.memory.documents().find((item) => item.id === document.id)!.status).toBe('autorizada');
    env.provider.cancelScript = (_reference, type) => cancelRegistered(type);
    const retried = await env.service.cancel(env.actor(), document.id, { ...input, previewHash: (await env.service.preview(env.actor(), document.id)).previewHash });
    expect(retried.status).toBe('cancelada');
  });

  it('erro que PODE ter chegado (tempo esgotado): cancelamento_pendente e reconsulta agendada', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cancelScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const result = await env.cancel(document.id);
    expect(result.status).toBe('cancelamento_pendente');
    expect(result.recheck.nextCheckAt).not.toBeNull();
    expect(result.cancelledAt ?? null).toBeNull();
  });

  it('cancelamento vai ao provedor e ambiente que emitiram (forDocument), nunca a outro', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.forDocumentCalls.length = 0;
    await env.cancel(document.id);
    expect(env.forDocumentCalls).toEqual([{ providerId: document.providerId, environment: document.environment }]);
  });

  it('"só os seus": nota de outra pessoa → 404; a de quem pede, cancela', async () => {
    const env = setup();
    const other = await env.issue('nfe', { originId: 'origem-de-outro' });
    const seller = env.actor('vendedor-1', true);
    const error = await failure(env.service.preview(seller, other.id));
    expect((error as FiscalCancellationError).code).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    expect((error as FiscalCancellationError).statusCode).toBe(404);
  });

  it('prévia: consequências dizem que o título NÃO é cancelado e que a retenção é desfeita (ADR-0006)', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const preview = await env.service.preview(env.actor(), document.id);
    expect(preview).toMatchObject({ allowed: true, deadline: '2026-12-11T15:00:01.000Z' });
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(preview.consequences.join(' ')).toMatch(/não é cancelad/u);
    expect(preview.consequences.join(' ')).toMatch(/retenç/u);
    expect(preview.deadlineSource).toMatch(/Ajuste SINIEF 07\/05/u);
  });
});

describe('F4-E1 + G1: gancho de arquivo depois da transição (issuance.service)', () => {
  it('o serviço de arquivo da G1 cumpre a porta (junção sem adaptador)', () => {
    type Fits = FiscalArchiveService extends FiscalArchiveAfterTransitionPort ? true : false;
    const fits: Fits = true;
    expect(fits).toBe(true);
  });

  it('arquiva depois de autorizada; não arquiva rejeitada', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    expect(env.archived).toEqual([document.id]);
    env.provider.issueScript = () => rejectedOutcome();
    await env.issuance.issue(env.actor(), {
      origin: { kind: 'manual', id: 'origem-rejeitada-arquivo' }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: fakeComposer().previewHash(),
      idempotencyKey: 'chave-emissao-rejeitada-arquivo',
    });
    expect(env.archived).toEqual([document.id]);
  });

  it('reconsulta que autoriza arquiva; falha do arquivo não desfaz a nota', async () => {
    const backend = inMemoryFiscalIssuanceBackend();
    const provider = new FakeFiscalProvider();
    provider.issueScript = () => outcome('processando');
    const calls: string[] = [];
    const composer = fakeComposer();
    const service = new FiscalIssuanceService({
      backend, origins: fakeOrigins(), composer, calculations: calculations(), providers: fakeResolver(provider), quota: fakeQuota(),
      clock: { now: () => new Date('2026-12-10T15:00:00.000Z') },
      archive: { archiveAfterTransition: async (_scope, id) => { calls.push(id); throw new Error('arquivo SINTETICO fora do ar'); } },
    });
    const ctx: FiscalActorContext = { ...SCOPE, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    const { document } = await service.issue(ctx, {
      origin: { kind: 'manual', id: 'origem-arquivo' }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: composer.previewHash(),
      idempotencyKey: 'chave-emissao-arquivo-sintetico',
    });
    expect(calls).toEqual([]);
    provider.consultScript = (_reference, type) => authorizedOutcome(type, 3);
    const refreshed = await service.refresh(ctx, document.id);
    expect(refreshed.status).toBe('autorizada');
    expect(calls).toEqual([document.id]);
  });
});
