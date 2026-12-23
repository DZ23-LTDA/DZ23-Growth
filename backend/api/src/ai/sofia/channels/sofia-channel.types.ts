import type {
  NormalizedWhatsAppInboundEvent,
  NormalizedWhatsAppMessage,
  WhatsAppMessageType,
} from '../../../whatsapp/index.js';
import type { SofiaChannelRoute } from '../orchestrator/index.js';

export type SofiaExternalChannelProvider =
  | 'meta_whatsapp'
  | 'evolution'
  | 'web_chat'
  | 'public_api';

export type SofiaExternalChannel = 'whatsapp' | 'web' | 'api';

export type SofiaChannelMessage = NormalizedWhatsAppMessage;

export type SofiaChannelInboundEvent = Omit<NormalizedWhatsAppInboundEvent, 'provider' | 'channel'> & {
  provider: SofiaExternalChannelProvider;
  channel: SofiaExternalChannel;
  resolvedRoute?: SofiaChannelRoute;
  conversationHistory?: Array<{
    role: 'user' | 'assistant';
    content: string;
  }>;
};

export type SofiaChannelOutboundMessage = {
  to: string;
  text: string;
  mediaUrl?: string;
  mediaMimeType?: string;
  mediaFilename?: string;
  // F0-B7 (auditoria da B6): a Sofia não envia áudio (sem síntese de voz na v1); 'audio' saiu do tipo de saída.
  messageType: 'text' | 'image' | 'document';
  /**
   * F0-D8c: chave estável por linha de envio (correlation_id da fila). A Meta recebe em
   * `biz_opaque_callback_data` (correlação, sem deduplicação); a Evolution não aceita nada
   * equivalente. A garantia de envio único vem do estado incerto da fila.
   */
  idempotencyKey?: string;
  /** F7-B1: modelo aprovado (só na Meta); `parameterNames` quando as variáveis são por nome. */
  template?: { name: string; language: string; params: string[]; parameterNames: string[] | null };
  /** F7-B1 (R-F7-01): `empresa` = só a conexão da empresa de `scope`; a credencial do ambiente nunca serve. */
  credentials?: 'empresa';
  scope?: { tenantId: string; companyId: string };
};

export type SofiaChannelDeliveryResult = {
  status: 'sent' | 'skipped' | 'failed';
  messageId?: string;
  reasonCode?: string;
};

export type SofiaChannelAdapter = {
  readonly provider: SofiaExternalChannelProvider;
  send(input: SofiaChannelOutboundMessage, event: SofiaChannelInboundEvent): Promise<SofiaChannelDeliveryResult>;
};

export type SofiaChannelProcessResult = {
  status: 'queued' | 'skipped' | 'failed';
  reasonCode?: string;
  provider: 'native';
  channelProvider: SofiaExternalChannelProvider;
  dispatchedMessages: number;
  handoffQueued?: number;
  duplicateMessages?: number;
  replies: Array<{
    messageId: string;
    text: string;
    delivery: SofiaChannelDeliveryResult;
  }>;
};

export type SofiaChannelNormalizeInput = {
  provider: SofiaExternalChannelProvider;
  channel: SofiaExternalChannel;
  channelKey: string;
  contactId: string;
  contactName?: string | undefined;
  messageId: string;
  type?: WhatsAppMessageType | undefined;
  text?: string | undefined;
  timestamp?: string | undefined;
  media?: {
    id?: string | undefined;
    mimeType?: string | undefined;
    sha256?: string | undefined;
    caption?: string | undefined;
    filename?: string | undefined;
    voice?: boolean | undefined;
    url?: string | undefined;
  };
  rawPayload?: unknown;
  conversationHistory?: Array<{
    role: 'user' | 'assistant';
    content: string;
  }>;
};
