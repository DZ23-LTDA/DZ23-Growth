export type WhatsAppMessageType = 'text' | 'audio' | 'image' | 'document' | 'unknown';

export type MetaWhatsAppClientConfig = {
  accessToken?: string;
  phoneNumberId?: string;
  apiVersion?: string;
  graphApiBaseUrl?: string;
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
};

export type MetaWhatsAppSendTextInput = {
  /** Telefone, ou o BSUID de quem não mostra o número (F7-A2): o cliente escolhe `to` ou `recipient`. */
  to: string;
  text: string;
  previewUrl?: boolean;
  /** F0-D8c: chave estável da linha de envio, devolvida pela Meta nos status (não deduplica). */
  callbackData?: string;
};

export type MetaWhatsAppMediaMessageInput = {
  to: string;
  mediaId?: string;
  mediaLink?: string;
  caption?: string;
  filename?: string;
  /** F0-D8c: chave estável da linha de envio, devolvida pela Meta nos status (não deduplica). */
  callbackData?: string;
};

export type MetaWhatsAppSendTemplateInput = {
  to: string;
  name: string;
  languageCode: string;
  components?: Array<Record<string, unknown>>;
};

export type MetaWhatsAppMessageResult = {
  messageId: string;
  whatsappBusinessAccountId?: string;
  contactWaId?: string;
  /** F7-A2: BSUID devolvido quando o envio foi por BSUID. */
  contactUserId?: string;
  providerStatus: 'accepted';
};

export type NormalizedWhatsAppMessage = {
  messageId: string;
  /** Telefone de quem escreveu; sem telefone (F7-A2), o BSUID. */
  from: string;
  /** F7-A2: BSUID de quem escreveu, quando o provedor manda. */
  senderUserId?: string;
  timestamp?: string;
  type: WhatsAppMessageType;
  text?: string;
  media?: {
    id?: string;
    mimeType?: string;
    sha256?: string;
    caption?: string;
    filename?: string;
    voice?: boolean;
    url?: string;
  };
};

/** F7-A2: retorno de entrega. `errorCode` é só o código do provedor, nunca o texto dele. */
export type NormalizedWhatsAppStatus = {
  messageId?: string;
  recipientId?: string;
  recipientUserId?: string;
  status?: string;
  timestamp?: string;
  errorCode?: string;
  /** Chave da linha de envio (`biz_opaque_callback_data`), devolvida pela Meta. */
  callbackData?: string;
};

/** F7-A2: troca de número ou de BSUID. O texto livre da Meta (`system.body`) traz telefones e fica de fora. */
export type NormalizedWhatsAppSystemEvent = {
  eventId: string;
  type: 'user_changed_number' | 'user_changed_user_id';
  timestamp?: string;
  waId?: string;
  userId?: string;
  previousUserId?: string;
};

export type NormalizedWhatsAppInboundEvent = {
  provider: 'meta_whatsapp';
  channel: 'whatsapp';
  object?: string;
  channelKey?: string;
  phoneNumberId?: string;
  displayPhoneNumber?: string;
  businessAccountId?: string;
  contactWaId?: string;
  contactName?: string;
  /** F7-A2: BSUID e nome de usuário de quem escreveu. */
  senderUserId?: string;
  username?: string;
  messages: NormalizedWhatsAppMessage[];
  statuses: NormalizedWhatsAppStatus[];
  systemEvent?: NormalizedWhatsAppSystemEvent;
  /** F7-A2: mensagens sem id ou sem nenhuma identidade, contadas para não sumirem em silêncio. */
  invalidMessages?: number;
  rawEventHash: string;
};

export type WhatsAppAuditRecord = {
  action: 'webhook_received' | 'webhook_rejected' | 'message_normalized' | 'message_dispatched' | 'outbound_sent' | 'delivery_status' | 'contact_identity_changed';
  status: 'success' | 'denied' | 'failed' | 'skipped';
  requestId?: string;
  provider: 'meta_whatsapp';
  messageCount?: number;
  messageTypes?: WhatsAppMessageType[];
  phoneNumberId?: string;
  reasonCode?: string;
  rawEventHash?: string;
  latencyMs?: number;
};

export type WhatsAppAuditRecorder = {
  record(event: WhatsAppAuditRecord): Promise<void>;
};

export type SofiaWhatsAppDispatchResult = {
  status: 'queued' | 'skipped' | 'failed';
  reasonCode?: string;
  dispatchedMessages: number;
  provider?: 'native';
  handoffQueued?: number;
  duplicateMessages?: number;
};

export type SofiaWhatsAppPipeline = {
  dispatch(event: NormalizedWhatsAppInboundEvent): Promise<SofiaWhatsAppDispatchResult>;
};
