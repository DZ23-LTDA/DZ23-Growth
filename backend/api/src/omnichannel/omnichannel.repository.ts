import type { InboxAuditEvent, InboxConversation, InboxConversationRecipient, InboxMessage, InboxScope } from '../inbox/index.js';
import type { ChannelDeliveryStatus, ChannelInboundMessage, ChannelKind } from './omnichannel.types.js';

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

/** O que aconteceu quando a equipe disse que o número mudou de dono. */
export interface NumberChange {
  /** Conversas que viraram histórico do dono anterior. */
  conversations: number;
  /** Mensagens que ainda não tinham saído e não saem mais. */
  unsentMessages: number;
  /** Cadastros do dono anterior que ainda têm o número. */
  partiesWithNumber: Array<{ id: string; name: string }>;
  /** Até quando dá para desfazer. */
  undoUntil: string;
}
/** A troca desfeita: quantas conversas voltaram para o número. */
export interface NumberChangeUndone { conversations: number }
export interface NumberChangeSummary {
  id: string;
  /** A conversa em que a equipe registrou a troca. */
  conversationId: string;
  changedBy: string;
  changedAt: string;
  /** Desde quando havia conversa com o dono anterior; vai até `changedAt`. */
  periodFrom: string;
  undoUntil: string;
  conversations: number;
  /** false: parte do histórico já foi apagada. */
  canUndo: boolean;
}

export interface OmnichannelRepository extends OutboundMessageEnqueuer {
  /** Separa do número tudo o que era do dono anterior; a próxima mensagem abre uma conversa nova. */
  numberChanged(input: { scope: InboxScope; conversationId: string; actorId: string; now: Date }): Promise<NumberChange>;
  /** Desfaz a troca em até 30 dias. */
  undoNumberChange(input: { scope: InboxScope; conversationId: string; actorId: string; now: Date }): Promise<NumberChangeUndone>;
  listNumberChanges(input: { scope: InboxScope; now: Date }): Promise<{ recent: number; items: NumberChangeSummary[] }>;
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
  updateDelivery(input: {
    scope: InboxScope;
    channel: ChannelKind;
    providerMessageId: string;
    status: ChannelDeliveryStatus;
    occurredAt: Date;
  }): Promise<boolean>;
  loadOutboundDispatch(input: { scope: InboxScope; id: string; messageId: string }): Promise<OutboundDispatch | undefined>;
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
