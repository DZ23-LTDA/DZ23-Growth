import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import type {
  NormalizedWhatsAppInboundEvent,
  NormalizedWhatsAppMessage,
  WhatsAppMessageType,
} from './whatsapp.types.js';

type MetaWebhookPayload = {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      value?: {
        messaging_product?: string;
        metadata?: {
          display_phone_number?: string;
          phone_number_id?: string;
        };
        contacts?: Array<{
          wa_id?: string;
          profile?: { name?: string };
        }>;
        messages?: MetaWebhookMessage[];
        statuses?: Array<{
          id?: string;
          recipient_id?: string;
          status?: string;
          timestamp?: string;
        }>;
      };
      field?: string;
    }>;
  }>;
};

type MetaWebhookMessage = {
  id?: string;
  from?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  audio?: MetaWebhookMedia & { voice?: boolean };
  image?: MetaWebhookMedia;
  document?: MetaWebhookMedia & { filename?: string };
};

type MetaWebhookMedia = {
  id?: string;
  mime_type?: string;
  sha256?: string;
  caption?: string;
};

export function verifyMetaWhatsAppSignature(rawBody: Buffer, signatureHeader: string | undefined, appSecret: string): boolean {
  if (!signatureHeader?.startsWith('sha256=')) {
    return false;
  }

  const expected = createHmac('sha256', appSecret).update(rawBody).digest('hex');
  const actual = signatureHeader.slice('sha256='.length);

  try {
    return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
  } catch {
    return false;
  }
}

export function normalizeMetaWhatsAppWebhook(rawBody: Buffer): NormalizedWhatsAppInboundEvent[] {
  const payload = parsePayload(rawBody);
  const rawEventHash = createHash('sha256').update(rawBody).digest('hex');
  const events: NormalizedWhatsAppInboundEvent[] = [];

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value) {
        continue;
      }

      const contact = value.contacts?.[0];
      const messages = (value.messages ?? []).map(normalizeMessage).filter(Boolean) as NormalizedWhatsAppMessage[];
      const statuses = (value.statuses ?? []).map((status) => ({
        ...(status.id ? { messageId: status.id } : {}),
        ...(status.recipient_id ? { recipientId: status.recipient_id } : {}),
        ...(status.status ? { status: status.status } : {}),
        ...(status.timestamp ? { timestamp: status.timestamp } : {}),
      }));

      events.push({
        provider: 'meta_whatsapp',
        channel: 'whatsapp',
        ...(payload.object ? { object: payload.object } : {}),
        ...(value.metadata?.phone_number_id ? { channelKey: value.metadata.phone_number_id } : {}),
        ...(value.metadata?.phone_number_id ? { phoneNumberId: value.metadata.phone_number_id } : {}),
        ...(value.metadata?.display_phone_number ? { displayPhoneNumber: value.metadata.display_phone_number } : {}),
        ...(entry.id ? { businessAccountId: entry.id } : {}),
        ...(contact?.wa_id ? { contactWaId: contact.wa_id } : {}),
        ...(contact?.profile?.name ? { contactName: contact.profile.name } : {}),
        messages,
        statuses,
        rawEventHash,
      });
    }
  }

  return events;
}

function parsePayload(rawBody: Buffer): MetaWebhookPayload {
  try {
    return JSON.parse(rawBody.toString('utf8')) as MetaWebhookPayload;
  } catch {
    throw new WhatsAppWebhookValidationError(
      'WHATSAPP_WEBHOOK_INVALID_JSON',
      'WhatsApp webhook payload is invalid.',
      400,
    );
  }
}

function normalizeMessage(message: MetaWebhookMessage): NormalizedWhatsAppMessage | undefined {
  if (!message.id || !message.from) {
    return undefined;
  }

  const type = messageType(message.type);
  return {
    messageId: message.id,
    from: message.from,
    ...(message.timestamp ? { timestamp: message.timestamp } : {}),
    type,
    ...(type === 'text' && message.text?.body ? { text: message.text.body } : {}),
    ...(type !== 'text' && type !== 'unknown' ? { media: mediaForMessage(type, message) } : {}),
  };
}

function messageType(type: string | undefined): WhatsAppMessageType {
  if (type === 'text' || type === 'audio' || type === 'image' || type === 'document') {
    return type;
  }

  return 'unknown';
}

function mediaForMessage(type: Exclude<WhatsAppMessageType, 'text' | 'unknown'>, message: MetaWebhookMessage) {
  const media = message[type];

  return {
    ...(media?.id ? { id: media.id } : {}),
    ...(media?.mime_type ? { mimeType: media.mime_type } : {}),
    ...(media?.sha256 ? { sha256: media.sha256 } : {}),
    ...(media?.caption ? { caption: media.caption } : {}),
    ...(type === 'document' && message.document?.filename ? { filename: message.document.filename } : {}),
    ...(type === 'audio' && typeof message.audio?.voice === 'boolean' ? { voice: message.audio.voice } : {}),
  };
}

export class WhatsAppWebhookValidationError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'WhatsAppWebhookValidationError';
  }
}
