import { createHash } from 'node:crypto';

import type { WhatsAppMessageType } from '../../../whatsapp/index.js';
import type {
  SofiaChannelInboundEvent,
  SofiaChannelNormalizeInput,
} from './sofia-channel.types.js';

export function normalizeSofiaChannelEvent(input: SofiaChannelNormalizeInput): SofiaChannelInboundEvent {
  const rawEventHash = hashPayload(input.rawPayload ?? {
    provider: input.provider,
    channelKey: input.channelKey,
    messageId: input.messageId,
    contactId: input.contactId,
  });
  const type = normalizeMessageType(input.type);
  const media = normalizeMedia(input.media);

  return {
    provider: input.provider,
    channel: input.channel,
    channelKey: input.channelKey,
    ...(input.provider === 'meta_whatsapp' ? { phoneNumberId: input.channelKey } : {}),
    ...(input.contactId ? { contactWaId: input.contactId } : {}),
    ...(input.contactName ? { contactName: input.contactName } : {}),
    messages: [{
      messageId: input.messageId,
      from: input.contactId,
      ...(input.timestamp ? { timestamp: input.timestamp } : {}),
      type,
      ...(type === 'text' && input.text ? { text: input.text } : {}),
      ...(type !== 'text' && media ? { media } : {}),
    }],
    statuses: [],
    rawEventHash,
    ...(input.conversationHistory?.length ? { conversationHistory: input.conversationHistory } : {}),
  };
}

function normalizeMedia(media: SofiaChannelNormalizeInput['media']) {
  if (!media) {
    return undefined;
  }

  return {
    ...(media.id ? { id: media.id } : {}),
    ...(media.mimeType ? { mimeType: media.mimeType } : {}),
    ...(media.sha256 ? { sha256: media.sha256 } : {}),
    ...(media.caption ? { caption: media.caption } : {}),
    ...(media.filename ? { filename: media.filename } : {}),
    ...(typeof media.voice === 'boolean' ? { voice: media.voice } : {}),
    ...(media.url ? { url: media.url } : {}),
  };
}

function normalizeMessageType(type: WhatsAppMessageType | undefined): WhatsAppMessageType {
  if (type === 'text' || type === 'audio' || type === 'image' || type === 'document') {
    return type;
  }

  return 'text';
}

function hashPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}
