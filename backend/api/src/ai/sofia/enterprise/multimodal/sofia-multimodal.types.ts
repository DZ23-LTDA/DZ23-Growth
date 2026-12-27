import type { SofiaChannelInboundEvent, SofiaChannelMessage } from '../../channels/index.js';

export type SofiaMediaProvider =
  | 'meta_whatsapp'
  | 'evolution'
  | 'app'
  | 'web'
  | 'api'
  | 'http';

export type SofiaMediaInput = {
  event: SofiaChannelInboundEvent;
  message: SofiaChannelMessage;
};

export type SofiaFetchedMedia = {
  bytes: Uint8Array;
  mimeType: string;
  filename: string;
  sourceProvider: SofiaMediaProvider;
  mediaId?: string;
};

export type SofiaStoredMedia = {
  objectKey: string;
  mimeType: string;
  filename: string;
  signedUrl?: string;
};

export type SofiaMultimodalArtifacts = {
  inputMedia?: SofiaStoredMedia;
};

export type SofiaMultimodalAnalysis = {
  text: string;
  modality: 'text' | 'audio' | 'image' | 'document';
  provider: string;
  artifacts: SofiaMultimodalArtifacts;
};

export type SofiaMediaFetcher = {
  fetch(input: SofiaMediaInput): Promise<SofiaFetchedMedia | undefined>;
};

/** De qual conversa (canal e contato) e de qual mensagem é o arquivo. */
export type SofiaMediaOrigin = {
  tenantId: string;
  companyId: string;
  provider: string;
  messageId: string;
  contactWaId: string;
};

export type SofiaMediaStore = {
  storeInbound(input: Omit<SofiaMediaOrigin, 'companyId'> & {
    companyId?: string;
    media: SofiaFetchedMedia;
  }): Promise<SofiaStoredMedia | undefined>;
};
