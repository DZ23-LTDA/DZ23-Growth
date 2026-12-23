import type { InboxChannel, InboxScope } from '../inbox/index.js';

export type ChannelHealthState =
  | 'never_configured'
  | 'configured'
  | 'disconnected'
  | 'degraded'
  | 'healthy';

export type ChannelKind = InboxChannel;
export type ChannelMessageKind = 'text' | 'audio' | 'image' | 'document';
export type ChannelDeliveryStatus = 'accepted' | 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | 'uncertain';

/** F7-A2: identidades da pessoa no canal; o contato pode não ter telefone (BSUID). */
export type ChannelIdentity = { kind: 'telefone' | 'bsuid' | 'usuario'; value: string };

export type ChannelAddress = {
  externalId: string;
  identities?: ChannelIdentity[];
  displayName?: string;
  email?: string;
  phone?: string;
};

export type ChannelMedia = {
  externalId?: string;
  url?: string;
  mimeType?: string;
  fileName?: string;
  sha256?: string;
  sizeBytes?: number;
};

export type ChannelInboundMessage = {
  providerMessageId: string;
  providerConversationId?: string;
  idempotencyKey: string;
  sender: ChannelAddress;
  kind: ChannelMessageKind;
  body: string;
  media?: ChannelMedia;
  occurredAt: Date;
};

export type ChannelProviderHealth = {
  state: ChannelHealthState;
  reasonCode?: string;
  lastSyncAt?: Date;
  lastEventAt?: Date;
  lastDeliveryAt?: Date;
};

export interface ChannelProvider {
  readonly channel: ChannelKind;
  health(scope: InboxScope): Promise<ChannelProviderHealth>;
  send(input: {
    scope: InboxScope;
    recipient: ChannelAddress;
    idempotencyKey: string;
    kind: ChannelMessageKind;
    body: string;
    media?: ChannelMedia;
    /** F7-B1: modelo aprovado; `parameterNames` quando as variáveis são por nome. */
    template?: { name: string; language: string; params: string[]; parameterNames: string[] | null };
    /** F7-B1: última conferência da política. Quem envia chama logo antes do provedor; se recusar, lança e nada sai. */
    confirm?: () => Promise<void>;
  }): Promise<{ providerMessageId: string; status: ChannelDeliveryStatus }>;
}

export type OmnichannelIngestResult = {
  duplicate: boolean;
  contactId: string;
  conversationId: string;
  messageId: string;
  outboxId?: string;
};

export class OmnichannelError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'OmnichannelError';
  }
}
