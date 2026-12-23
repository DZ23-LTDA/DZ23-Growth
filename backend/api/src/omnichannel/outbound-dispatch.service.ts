import { OmnichannelError } from './omnichannel.types.js';

import type { ChannelDeliveryStatus } from './omnichannel.types.js';
import type { ThrottleTarget } from './provider-reasons.js';
import type { OmnichannelRepository, OutboundDispatchLeaseStore } from './omnichannel.repository.js';
import type { ChannelProviderRegistry } from './omnichannel.service.js';

/**
 * F0-D8b (DEC-51): envio de um `outbound_send` pedido pelo processo dedicado da fila.
 * F0-D8c (DEC-52): o envio ao provedor acontece NO MÁXIMO UMA VEZ automaticamente.
 *
 * O worker (dz23_omnichannel_worker) não tem credencial de canal nem lê tabela: ele reclama a
 * linha, chama a rota interna com id + lease token, e a API faz o envio aqui. Ordem, de
 * propósito:
 *   1. begin: confere id + lease vivo (função SECURITY DEFINER) e marca o token; devolve o
 *      escopo da própria linha. Sem lease: 409. Mesmo token já enviando: 409 in_progress.
 *      Já enviado (por este ou por um lease anterior): devolve o mesmo id, sem reenviar e
 *      ANTES de carregar o conteúdo. Envio começado por um lease anterior sem id do provedor:
 *      a linha vira incerta e a resposta é 409 OMNICHANNEL_DISPATCH_UNCERTAIN (não envia);
 *   2. carrega conteúdo e destinatário sob RLS desse escopo (nada de outro inquilino); sem
 *      conteúdo, libera o token (o provedor não foi chamado) e responde 422;
 *   3. envia pelo provedor da empresa. O erro do provedor diz se a chamada aconteceu
 *      (`dispatchOutcome`): `not_attempted` libera o token e responde 503 (retry seguro);
 *      `rejected` (o provedor respondeu 4xx) libera e responde 422; qualquer outro, inclusive
 *      sem classificação, é resultado desconhecido: a linha vira incerta já (409);
 *   4. finish: grava o provider_message_id na linha ANTES de responder (é a marca que
 *      impede um segundo envio se a resposta se perder);
 *   5. correlaciona a mensagem (provider_message_id, status, evento de entrega, auditoria).
 *
 * F7-B1: entre 2 e 3 a política de mensagens decide de novo, e o provedor da empresa a consulta mais uma vez (`confirm`) logo antes da
 * chamada. Recusou: nada sai, 422 com o código da política. Não deu para ler: nada sai, 503 (tenta depois). Se o provedor
 * responde que passou do limite, a linha volta à fila com espera (409 OMNICHANNEL_OUTBOX_DEFERRED).
 *
 * Idempotência no provedor: a chave estável da linha (correlation_id) vai ao adaptador. A Meta
 * Cloud API não deduplica por chave (o campo vai em `biz_opaque_callback_data`, só para
 * correlação no webhook) e a Evolution não aceita nada equivalente: a garantia "no máximo uma
 * vez" vem do estado incerto, não do provedor.
 */
export const OMNICHANNEL_WORKER_SERVICE_NAME = 'dz23-omnichannel-worker';
export const OMNICHANNEL_OUTBOX_DISPATCH_ROUTE = '/api/internal/omnichannel/outbox/:id/dispatch';
export const omnichannelOutboxDispatchPath = (id: string) => `/api/internal/omnichannel/outbox/${encodeURIComponent(id)}/dispatch`;

export type OutboundDispatchResult =
  | { status: 'sent'; providerMessageId: string; deliveryStatus: ChannelDeliveryStatus }
  | { status: 'already_sent'; providerMessageId: string; correlated: boolean };

/** O que se sabe de uma chamada ao provedor que falhou. */
export type DispatchOutcome = 'not_attempted' | 'rejected' | 'uncertain';

export const OMNICHANNEL_OUTBOX_DEFERRED = 'OMNICHANNEL_OUTBOX_DEFERRED';
const STABLE_REASON = /^[A-Z][A-Z0-9_]{0,99}$/u;

/** F7-B1: a política recusou na hora do envio. */
export class OutboundPolicyRefusal extends Error {
  readonly statusCode = 409;

  constructor(readonly code: string) {
    super(code);
    this.name = 'OutboundPolicyRefusal';
  }
}

/** Erro com código estável para a resposta da rota; `reasonCode` vai em details. */
export class OutboundDispatchError extends OmnichannelError {
  constructor(code: string, message: string, statusCode: number, readonly reasonCode?: string) {
    super(code, message, statusCode);
    this.name = 'OutboundDispatchError';
  }
}

/**
 * Como quem pediu o envio (worker dedicado pela rota, ou o worker interno da API) deve tratar
 * uma resposta de erro da API. Uma regra só para os dois caminhos:
 *   - `lease_lost`   a linha já não é deste lease: não conclui nem falha;
 *   - `uncertain`    a API já encerrou a linha como incerta: não conclui nem falha;
 *   - `await`        resultado desconhecido (envio pode estar em curso): NÃO falha (falhar
 *                    devolveria a linha à fila); o lease vence e o próximo begin decide
 *                    (already_sent conclui, token antigo sem id vira incerto);
 *   - `retry`        comprovadamente não enviado: falha com backoff;
 *   - `permanent`    não enviado e não adianta tentar: dead_letter;
 *   - `config`       a rota recusou o pedido (autenticação/rota/formato): nada começou; a
 *                    linha volta sem gastar tentativa e o worker pausa com backoff (F0-D8d).
 *                    Só existe no worker dedicado (resposta HTTP da rota); o dispatcher nunca
 *                    lança 400/401/403/404.
 */
export type DispatchFailureHandling = 'lease_lost' | 'uncertain' | 'await' | 'retry' | 'permanent' | 'config';

export function classifyDispatchFailure(status: number, code: string | undefined): DispatchFailureHandling {
  if (status === 409 && code === 'OMNICHANNEL_OUTBOX_LEASE_INVALID') return 'lease_lost';
  // F7-B1: a API já devolveu a linha à fila; ela não é mais deste lease.
  if (status === 409 && code === OMNICHANNEL_OUTBOX_DEFERRED) return 'lease_lost';
  if (status === 409 && code === 'OMNICHANNEL_DISPATCH_UNCERTAIN') return 'uncertain';
  if (status === 422) return 'permanent';
  if (status === 503 && code === 'OUTBOUND_PROVIDER_NOT_ATTEMPTED') return 'retry';
  if (status === 400 || status === 401 || status === 403 || status === 404) return 'config';
  return 'await';
}

type DispatchTarget = { id: string; leaseToken: string; scope: { tenantId: string; companyId: string }; messageId: string };

export class OmnichannelOutboundDispatcher {
  constructor(
    readonly repository: OmnichannelRepository,
    private readonly leases: OutboundDispatchLeaseStore,
    private readonly providers: ChannelProviderRegistry,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async dispatch(input: { id: string; leaseToken: string }): Promise<OutboundDispatchResult> {
    const begun = await this.leases.beginOutboundDispatch({ ...input, now: this.now() });
    if (!begun) throw new OutboundDispatchError('OMNICHANNEL_OUTBOX_LEASE_INVALID', 'Outbox lease is not active for this row.', 409);
    if (begun.outcome === 'in_progress') {
      throw new OutboundDispatchError('OMNICHANNEL_OUTBOX_DISPATCH_IN_PROGRESS', 'A dispatch with this lease already started.', 409);
    }
    if (begun.outcome === 'uncertain') {
      throw new OutboundDispatchError('OMNICHANNEL_DISPATCH_UNCERTAIN', 'A previous dispatch started without a provider result; the message was not resent.', 409, 'OUTBOX_DISPATCH_RECOVERED');
    }

    if (begun.outcome === 'already_sent' && begun.providerMessageId) {
      // Já saiu: responde sem depender do conteúdo. Correlação idempotente, só se a mensagem
      // ainda não tiver o id (não rebaixa um status que já chegou pelo webhook).
      const dispatch = await this.repository.loadOutboundDispatch({ scope: begun.scope, id: input.id, messageId: begun.messageId });
      // Mensagem não encontrada: o envio aconteceu, a linha conclui, e quem chamou registra
      // (correlated: false). Já correlacionada com o mesmo id: nada a fazer.
      if (!dispatch) return { status: 'already_sent', providerMessageId: begun.providerMessageId, correlated: false };
      if (dispatch.providerMessageId === begun.providerMessageId) return { status: 'already_sent', providerMessageId: begun.providerMessageId, correlated: true };
      const correlated = await this.repository.recordOutboundDispatch({
        scope: begun.scope, id: input.id, messageId: begun.messageId, channel: dispatch.channel,
        providerMessageId: begun.providerMessageId, status: 'accepted', occurredAt: this.now(), onlyIfUncorrelated: true,
      });
      // Correlação recusada por outro motivo (id diferente, canal trocado): não conclui em
      // silêncio. 500 = o worker aguarda; nada é reenviado (a linha já tem o id do provedor).
      if (!correlated) throw new OutboundDispatchError('OUTBOUND_DISPATCH_CORRELATION_FAILED', 'Message correlation failed for an already sent dispatch.', 500);
      return { status: 'already_sent', providerMessageId: begun.providerMessageId, correlated };
    }

    const dispatch = await this.repository.loadOutboundDispatch({ scope: begun.scope, id: input.id, messageId: begun.messageId });
    if (!dispatch) {
      await this.leases.releaseOutboundDispatch(input);
      throw new OutboundDispatchError('OUTBOUND_DISPATCH_NOT_FOUND', 'Outbound message is not available for dispatch.', 422);
    }

    // F0-D8d: provedor não registrado é falha ANTES de qualquer chamada: libera o token e
    // responde 503 not_attempted (retry seguro), nunca incerto.
    let provider: ReturnType<ChannelProviderRegistry['require']>;
    try {
      provider = this.providers.require(dispatch.channel);
    } catch (error) {
      await this.leases.releaseOutboundDispatch(input);
      const code = (error as { code?: unknown } | null)?.code;
      throw new OutboundDispatchError('OUTBOUND_PROVIDER_NOT_ATTEMPTED', 'Channel provider is not available; it was not called.', 503,
        typeof code === 'string' && STABLE_REASON.test(code) ? code : 'CHANNEL_PROVIDER_UNAVAILABLE');
    }

    // F7-B1: primeiro aqui, para nem preparar o canal; de novo pelo provedor (`confirm`), depois de tudo pronto.
    // O erro da política fica guardado: o adaptador pode embrulhá-lo, e "não chamou o provedor" não pode virar "incerto".
    let policyError: { error: unknown } | undefined;
    const confirm = async () => {
      try {
        const decision = await this.repository.checkOutboundPolicy({ scope: begun.scope, messageId: begun.messageId });
        if (!decision.allowed) throw new OutboundPolicyRefusal(decision.code);
      } catch (error) {
        policyError = { error };
        throw error;
      }
    };
    const target = { ...input, scope: begun.scope, messageId: begun.messageId };
    try {
      await confirm();
    } catch (error) {
      throw await this.policyFailure(target, error);
    }

    let sent: { providerMessageId: string; status: ChannelDeliveryStatus };
    try {
      sent = await provider.send({
        scope: dispatch.scope, recipient: dispatch.recipient, idempotencyKey: begun.correlationId,
        kind: dispatch.kind, body: dispatch.body, confirm,
        ...(dispatch.media ? { media: dispatch.media } : {}),
        ...(dispatch.template ? { template: dispatch.template } : {}),
      });
    } catch (error) {
      if (policyError) throw await this.policyFailure(target, policyError.error);
      throw await this.providerFailure(target, error);
    }
    if (!sent.providerMessageId) {
      // 2xx sem id: o provedor pode ter enviado. Incerto, nunca reenvio.
      await this.leases.markOutboundDispatchUncertain({ ...input, cause: 'OUTBOUND_PROVIDER_MESSAGE_ID_MISSING' });
      throw new OutboundDispatchError('OMNICHANNEL_DISPATCH_UNCERTAIN', 'Provider did not return a message id.', 409, 'OUTBOUND_PROVIDER_MESSAGE_ID_MISSING');
    }

    const finished = await this.leases.finishOutboundDispatch({ id: input.id, leaseToken: input.leaseToken, providerMessageId: sent.providerMessageId });
    if (!finished) throw new OutboundDispatchError('OMNICHANNEL_OUTBOX_LEASE_INVALID', 'Outbox lease changed during dispatch.', 409);

    const recorded = await this.repository.recordOutboundDispatch({
      scope: begun.scope, id: input.id, messageId: begun.messageId, channel: dispatch.channel,
      providerMessageId: sent.providerMessageId, status: sent.status, occurredAt: this.now(),
    });
    // A linha já tem o id: a nova tentativa cai em already_sent e correlaciona sem reenviar.
    if (!recorded) throw new OutboundDispatchError('OUTBOUND_DISPATCH_CORRELATION_FAILED', 'Message correlation failed after dispatch.', 500);
    return { status: 'sent', providerMessageId: sent.providerMessageId, deliveryStatus: sent.status };
  }

  /** Nada saiu. Recusa (4xx da política) é definitiva; qualquer outra falha tenta depois. */
  private async policyFailure(input: DispatchTarget, error: unknown): Promise<OutboundDispatchError> {
    const value = (error ?? {}) as { code?: unknown; statusCode?: unknown };
    const refused = typeof value.code === 'string' && STABLE_REASON.test(value.code) && typeof value.statusCode === 'number' && value.statusCode < 500;
    if (refused) await this.note(input, value.code as string);
    await this.leases.releaseOutboundDispatch(input);
    return refused
      ? new OutboundDispatchError(value.code as string, 'The messaging policy refused this message; the provider was not called.', 422)
      : new OutboundDispatchError('OUTBOUND_PROVIDER_NOT_ATTEMPTED', 'The messaging policy could not be read; the provider was not called.', 503, 'MESSAGING_POLICY_UNAVAILABLE');
  }

  /** O motivo público é acessório: não gravar não pode prender a linha nem mudar o desfecho. */
  private async note(input: DispatchTarget, reasonCode: string): Promise<void> {
    await this.repository.recordOutboundReason({ scope: input.scope, messageId: input.messageId, reasonCode }).catch(() => undefined);
  }

  private async providerFailure(input: DispatchTarget, error: unknown): Promise<OutboundDispatchError> {
    const value = (error ?? {}) as { code?: unknown; dispatchOutcome?: unknown; throttle?: ThrottleTarget };
    const reasonCode = typeof value.code === 'string' && STABLE_REASON.test(value.code) ? value.code : 'CHANNEL_SEND_FAILED';
    const outcome: DispatchOutcome = value.dispatchOutcome === 'not_attempted' || value.dispatchOutcome === 'rejected' ? value.dispatchOutcome : 'uncertain';
    if (outcome === 'uncertain') {
      await this.leases.markOutboundDispatchUncertain({ ...input, cause: reasonCode });
      return new OutboundDispatchError('OMNICHANNEL_DISPATCH_UNCERTAIN', 'Provider result is unknown; the message will not be resent automatically.', 409, reasonCode);
    }
    await this.note(input, reasonCode);
    if (value.throttle) {
      const deferred = await this.leases.deferOutboundDispatch({ id: input.id, leaseToken: input.leaseToken, reasonCode, target: value.throttle, now: this.now() });
      if (deferred === 'deferred') return new OutboundDispatchError(OMNICHANNEL_OUTBOX_DEFERRED, 'The provider asked to wait; the message returned to the queue.', 409, reasonCode);
      if (deferred === undefined) return new OutboundDispatchError('OMNICHANNEL_OUTBOX_LEASE_INVALID', 'Outbox lease changed during dispatch.', 409);
      await this.leases.releaseOutboundDispatch(input);
      return new OutboundDispatchError(reasonCode, 'The provider kept asking to wait for more than a day.', 422);
    }
    await this.leases.releaseOutboundDispatch(input);
    return outcome === 'rejected'
      ? new OutboundDispatchError('OUTBOUND_PROVIDER_REJECTED', 'Channel provider rejected the message.', 422, reasonCode)
      : new OutboundDispatchError('OUTBOUND_PROVIDER_NOT_ATTEMPTED', 'Channel provider was not called.', 503, reasonCode);
  }
}
