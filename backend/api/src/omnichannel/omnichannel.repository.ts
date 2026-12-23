import type { InboxAuditEvent, InboxConversation, InboxConversationRecipient, InboxMessage, InboxScope } from '../inbox/index.js';
import type { SendDecision } from '../messaging-policy/index.js';
import type { ChannelDeliveryStatus, ChannelIdentity, ChannelInboundMessage, ChannelKind } from './omnichannel.types.js';
import type { ThrottleTarget } from './provider-reasons.js';

/**
 * F0-B7: máximo de tentativas da fila do omnichannel, num lugar só. As funções SQL do worker
 * dedicado (claim/settle/fail) usam este mesmo número fixo (v_max_attempts = 5) e o relógio do
 * banco — o `maxAttempts`/`now` passados à loja por funções não mudam o SQL; por isso ela recusa
 * qualquer outro valor (OMNICHANNEL_OUTBOX_MAX_ATTEMPTS_FIXED). Os repositórios Drizzle e em
 * memória (modo api) respeitam o valor recebido.
 */
export const OMNICHANNEL_OUTBOX_MAX_ATTEMPTS = 5;

export type CanonicalChannelContact = InboxScope & {
  id: string;
  channel: ChannelKind;
  externalId: string;
  displayName: string;
  email?: string;
  phone?: string;
  /** F7-A2: todas as identidades recebidas. No banco, a tabela é da A1 (junção no README da A2). */
  identities?: ChannelIdentity[];
};

export type CanonicalChannelConversation = InboxScope & {
  id: string;
  queueId: string;
  contactId: string;
  channel: ChannelKind;
  providerConversationId: string;
};

export type CanonicalChannelMessage = InboxScope & {
  id: string;
  conversationId: string;
  channel: ChannelKind;
  providerMessageId: string;
  idempotencyKey: string;
  deliveryStatus: ChannelDeliveryStatus;
};

export type ChannelOutboxRecord = InboxScope & {
  id: string;
  messageId: string;
  effect: 'inbound_received' | 'outbound_send';
  status: 'pending' | 'processing' | 'completed' | 'dead_letter';
  attempts: number;
  nextAttemptAt: Date;
  reasonCode?: string;
  leaseOwner?: string;
  leaseToken?: string;
  leaseExpiresAt?: Date;
  correlationId: string;
  /** F0-D8b: id do provedor gravado pela API no envio pelo processo dedicado. */
  providerMessageId?: string;
  /** F0-D8b: lease token que começou o envio (impede envio em dobro com o mesmo token). */
  dispatchToken?: string;
  /** F7-B1: quantas vezes o provedor pediu para esperar. */
  throttledCount?: number;
};

export type ChannelOutboxLease = ChannelOutboxRecord & {
  status: 'processing';
  leaseOwner: string;
  leaseToken: string;
  leaseExpiresAt: Date;
};

export type OutboundDispatch = {
  scope: InboxScope;
  channel: ChannelKind;
  recipient: { externalId: string; displayName?: string; email?: string; phone?: string };
  kind: 'text' | 'audio' | 'image' | 'document';
  body: string;
  media?: { externalId: string };
  /** F0-D8c: id do provedor já correlacionado na mensagem (para o already_sent). */
  providerMessageId?: string;
  template?: { name: string; language: string; params: string[]; parameterNames: string[] | null };
};

/**
 * F0-D8b: resultado de begin_omnichannel_outbox_dispatch. `dispatch` = pode enviar (o token
 * ficou marcado); `already_sent` = já há provider_message_id; `in_progress` = este token já
 * começou um envio sem resultado. Sem lease vivo daquele id: undefined.
 * F0-D8c (DEC-52): `uncertain` = um lease ANTERIOR começou o envio e não há id do provedor; a
 * linha já foi encerrada como incerta (a API não envia).
 */
export type OutboundDispatchBegin = {
  outcome: 'dispatch' | 'already_sent' | 'in_progress' | 'uncertain';
  scope: InboxScope;
  messageId: string;
  correlationId: string;
  providerMessageId?: string;
};

/** F0-D8b: o que a API usa para conferir id + lease vivo sem enxergar a linha de outro jeito. */
export interface OutboundDispatchLeaseStore {
  beginOutboundDispatch(input: { id: string; leaseToken: string; now: Date }): Promise<OutboundDispatchBegin | undefined>;
  finishOutboundDispatch(input: { id: string; leaseToken: string; providerMessageId: string }): Promise<boolean>;
  /** F0-D8c: o provedor NÃO foi chamado; limpa o token deste lease para o retry ser seguro. */
  releaseOutboundDispatch(input: { id: string; leaseToken: string }): Promise<boolean>;
  /** F0-D8c: o provedor foi chamado e o resultado é desconhecido; encerra a linha como incerta. */
  markOutboundDispatchUncertain(input: { id: string; leaseToken: string; cause: string }): Promise<boolean>;
  /**
   * F7-B1: o provedor disse que passou do limite (não processou). Devolve a linha à fila sem gastar tentativa, com espera
   * crescente; `expired` = mais de 24 h assim. Sem o lease: undefined.
   */
  deferOutboundDispatch(input: { id: string; leaseToken: string; reasonCode: string; target: ThrottleTarget; now: Date }): Promise<'deferred' | 'expired' | undefined>;
}

export interface OutboundMessageEnqueuer {
  createOutboundConversation(input: {
    conversation: InboxConversation;
    audit: InboxAuditEvent;
    contactId: string;
    recipient: InboxConversationRecipient;
    providerConversationId: string;
  }): Promise<InboxConversation>;
  findConversationRecipient(
    scope: InboxScope,
    conversationId: string,
  ): Promise<{ recipient: InboxConversationRecipient; providerConversationId: string } | undefined>;
  findConversationRecipients(
    scope: InboxScope,
    conversationIds: readonly string[],
  ): Promise<Map<string, { recipient: InboxConversationRecipient; providerConversationId: string }>>;
  enqueueOutbound(input: {
    message: InboxMessage;
    audit: InboxAuditEvent;
    outboxId: string;
    correlationId: string;
  }): Promise<InboxMessage>;
}

export interface OmnichannelRepository extends OutboundMessageEnqueuer {
  ingest(input: {
    scope: InboxScope;
    channel: ChannelKind;
    queueId: string;
    message: ChannelInboundMessage;
    contactId: string;
    conversationId: string;
    canonicalMessageId: string;
    outboxId: string;
  }): Promise<{
    duplicate: boolean;
    contact: CanonicalChannelContact;
    conversation: CanonicalChannelConversation;
    message: CanonicalChannelMessage;
    outbox?: ChannelOutboxRecord;
  }>;
  /**
   * F7-A2: guarda o aviso (um por mensagem e status) e avança o status por `nextDeliveryStatus`.
   * Devolve false quando a mensagem ainda não é conhecida; o aviso fica guardado do mesmo jeito e
   * `recordOutboundDispatch` o aplica quando o envio for gravado.
   */
  updateDelivery(input: {
    scope: InboxScope;
    channel: ChannelKind;
    providerMessageId: string;
    status: ChannelDeliveryStatus;
    occurredAt: Date;
    /** Código estável da falha para a trilha (ex.: META_131047); nunca o texto do provedor. */
    reasonCode?: string;
    /** Chave da linha de envio devolvida pelo provedor: resolve o envio que ficou incerto. */
    correlationId?: string;
  }): Promise<boolean>;
  /**
   * F7-A2: troca de identidade avisada pelo provedor, uma vez por aviso. O contato conhecido só pelo
   * BSUID antigo passa para a identidade nova, na mesma conversa. Contato com telefone, ou identidade
   * nova que já é de outro contato, só fica registrado para conferência (`review`).
   */
  recordIdentityChange(input: {
    scope: InboxScope;
    channel: ChannelKind;
    providerEventId: string;
    eventType: 'user_changed_number' | 'user_changed_user_id';
    payloadHash: string;
    previousUserId?: string;
    userId?: string;
    phone?: string;
    occurredAt: Date;
  }): Promise<'duplicate' | 'updated' | 'review'>;
  loadOutboundDispatch(input: { scope: InboxScope; id: string; messageId: string }): Promise<OutboundDispatch | undefined>;
  /** F7-B1: a política, lida agora, para a mensagem que está para sair. */
  checkOutboundPolicy(input: { scope: InboxScope; messageId: string }): Promise<SendDecision>;
  /** F7-B1: o motivo público de não ter saído. Só enquanto a mensagem não tem o id do provedor. */
  recordOutboundReason(input: { scope: InboxScope; messageId: string; reasonCode: string }): Promise<void>;
  /**
   * O que cada mensagem na fila espera (R-F7-55), pelas regras de quem tira da fila: limite do canal, a anterior da conversa, nova
   * tentativa marcada ou só a vez. Mensagem fora da fila, ou de outra empresa, não aparece no resultado.
   */
  waitingReasons(input: { scope: InboxScope; messageIds: readonly string[]; now: Date }): Promise<Map<string, string>>;
  recordOutboundDispatch(input: {
    scope: InboxScope;
    id: string;
    messageId: string;
    channel: ChannelKind;
    providerMessageId: string;
    status: ChannelDeliveryStatus;
    occurredAt: Date;
    /** F0-D8b: só correlaciona se a mensagem ainda não tem provider_message_id (reenvio idempotente). */
    onlyIfUncorrelated?: boolean;
  }): Promise<boolean>;
  /** F0-D8e: `effects` restringe o que é reclamado (ex.: só inbound_received durante a pausa). */
  claimOutbox(input: { scope: InboxScope; workerId: string; limit: number; leaseMs: number; maxAttempts: number; now: Date; effects?: readonly ChannelOutboxRecord['effect'][] }): Promise<ChannelOutboxLease[]>;
  /**
   * F0-D8f: só a liquidação de leases ESGOTADOS (processing, lease vencido, última tentativa) dos
   * efeitos pedidos — o mesmo desfecho do passo de esgotamento do claim (com id do provedor
   * conclui; sem id: dead_letter incerto ou falho), sem reclamar nada e sem despachar. Usada
   * durante a pausa da rota interna, quando o claim não pede outbound_send. Devolve quantas linhas
   * liquidou.
   */
  settleExhaustedOutbox(input: { scope: InboxScope; limit: number; maxAttempts: number; now: Date; effects: readonly ChannelOutboxRecord['effect'][] }): Promise<number>;
  completeOutbox(input: { scope: InboxScope; id: string; leaseToken: string; now: Date }): Promise<boolean>;
  renewOutbox(input: { scope: InboxScope; id: string; leaseToken: string; leaseMs: number; now: Date }): Promise<boolean>;
  /** `permanent` (F0-D8b) leva direto a dead_letter, sem esperar as tentativas. */
  failClaimedOutbox(input: { scope: InboxScope; id: string; leaseToken: string; maxAttempts: number; reasonCode: string; now: Date; permanent?: boolean }): Promise<ChannelOutboxRecord | undefined>;
}
