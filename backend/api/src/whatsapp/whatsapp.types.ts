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
  providerStatus: 'accepted';
};

export type NormalizedWhatsAppMessage = {
  messageId: string;
  from: string;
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
  messages: NormalizedWhatsAppMessage[];
  statuses: Array<{
    messageId?: string;
    recipientId?: string;
    status?: string;
    timestamp?: string;
  }>;
  rawEventHash: string;
};

export type WhatsAppAuditRecord = {
  action: 'webhook_received' | 'webhook_rejected' | 'message_normalized' | 'message_dispatched' | 'outbound_sent';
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
