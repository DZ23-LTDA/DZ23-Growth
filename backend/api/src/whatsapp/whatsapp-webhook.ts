import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import type {
  NormalizedWhatsAppInboundEvent,
  NormalizedWhatsAppMessage,
  NormalizedWhatsAppStatus,
  NormalizedWhatsAppSystemEvent,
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
        contacts?: MetaWebhookContact[];
        messages?: MetaWebhookMessage[];
        statuses?: MetaWebhookStatus[];
      };
      field?: string;
    }>;
  }>;
};

type MetaWebhookContact = {
  wa_id?: string;
  user_id?: string;
  profile?: { name?: string; username?: string };
};

type MetaWebhookStatus = {
  id?: string;
  recipient_id?: string;
  recipient_user_id?: string;
  status?: string;
  timestamp?: string;
  biz_opaque_callback_data?: string;
  errors?: Array<{ code?: number | string }>;
};

type MetaWebhookMessage = {
  id?: string;
  /** Telefone. Pode não vir: de quem adotou nome de usuário só vem `from_user_id` (BSUID). */
  from?: string;
  from_user_id?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  audio?: MetaWebhookMedia & { voice?: boolean };
  image?: MetaWebhookMedia;
  document?: MetaWebhookMedia & { filename?: string };
  system?: { type?: string; wa_id?: string; user_id?: string; previous_user_id?: string };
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

      const contacts = value.contacts ?? [];
      const base = {
        provider: 'meta_whatsapp' as const,
        channel: 'whatsapp' as const,
        ...(payload.object ? { object: payload.object } : {}),
        ...(value.metadata?.phone_number_id ? { channelKey: value.metadata.phone_number_id } : {}),
        ...(value.metadata?.phone_number_id ? { phoneNumberId: value.metadata.phone_number_id } : {}),
        ...(value.metadata?.display_phone_number ? { displayPhoneNumber: value.metadata.display_phone_number } : {}),
        ...(entry.id ? { businessAccountId: entry.id } : {}),
        rawEventHash,
      };

      // F7-A2: um evento por pessoa. `contactWaId` vale para o evento inteiro (e a resposta sai para
      // ele), então mensagens de pessoas diferentes não podem dividir o mesmo evento.
      const bySender = new Map<string, NormalizedWhatsAppInboundEvent>();
      const systemEvents: NormalizedWhatsAppInboundEvent[] = [];
      let invalidMessages = 0;
      const senders = new Set((value.messages ?? []).filter((message) => !normalizeSystemEvent(message)).map((message) => normalizeMessage(message)?.from).filter(Boolean));
      for (const message of value.messages ?? []) {
        const systemEvent = normalizeSystemEvent(message);
        if (systemEvent) {
          systemEvents.push({ ...base, messages: [], statuses: [], systemEvent });
          continue;
        }
        const normalized = normalizeMessage(message);
        if (!normalized) {
          invalidMessages += 1;
          continue;
        }
        const current = bySender.get(normalized.from);
        if (current) {
          current.messages.push(normalized);
          continue;
        }
        bySender.set(normalized.from, {
          ...base,
          ...contactFields(contactOf(contacts, message, senders.size === 1)),
          ...(normalized.senderUserId ? { senderUserId: normalized.senderUserId } : {}),
          messages: [normalized],
          statuses: [],
        });
      }

      const statuses = (value.statuses ?? []).map(normalizeStatus);
      const main = [...bySender.values()];
      if (main.length === 0 && (systemEvents.length === 0 || statuses.length > 0 || invalidMessages > 0)) {
        main.push({ ...base, ...contactFields(contacts[0]), messages: [], statuses: [] });
      }
      if (main[0]) {
        main[0].statuses = statuses;
        if (invalidMessages > 0) main[0].invalidMessages = invalidMessages;
      }
      events.push(...main, ...systemEvents);
    }
  }

  return events;
}

function identity(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 200 ? value.trim() : undefined;
}

/**
 * O contato da mensagem. Um contato só, de quem escreve uma pessoa só, é ele mesmo que o número venha escrito de outro jeito
 * (celular sem o nono dígito). Com duas pessoas no aviso, a que não está na lista fica sem contato: herdar o telefone da outra
 * juntaria as duas num cadastro só.
 */
function contactOf(contacts: MetaWebhookContact[], message: MetaWebhookMessage, onlySender: boolean): MetaWebhookContact | undefined {
  return contacts.find((contact) => (message.from !== undefined && contact.wa_id === message.from)
    || (message.from_user_id !== undefined && contact.user_id === message.from_user_id))
    ?? (contacts.length === 1 && onlySender ? contacts[0] : undefined);
}

function contactFields(contact: MetaWebhookContact | undefined) {
  return {
    ...(contact?.wa_id ? { contactWaId: contact.wa_id } : {}),
    ...(contact?.profile?.name ? { contactName: contact.profile.name } : {}),
    ...(contact?.user_id ? { senderUserId: contact.user_id } : {}),
    ...(contact?.profile?.username ? { username: contact.profile.username } : {}),
  };
}

function normalizeStatus(status: MetaWebhookStatus): NormalizedWhatsAppStatus {
  const errorCode = String(status.errors?.[0]?.code ?? '');
  return {
    ...(status.id ? { messageId: status.id } : {}),
    ...(status.recipient_id ? { recipientId: status.recipient_id } : {}),
    ...(status.recipient_user_id ? { recipientUserId: status.recipient_user_id } : {}),
    ...(status.status ? { status: status.status } : {}),
    ...(status.timestamp ? { timestamp: status.timestamp } : {}),
    ...(/^\d{1,10}$/u.test(errorCode) ? { errorCode } : {}),
    ...(status.biz_opaque_callback_data ? { callbackData: status.biz_opaque_callback_data } : {}),
  };
}

function normalizeSystemEvent(message: MetaWebhookMessage): NormalizedWhatsAppSystemEvent | undefined {
  const type = message.system?.type;
  if (message.type !== 'system' || !message.id || (type !== 'user_changed_number' && type !== 'user_changed_user_id')) return undefined;
  const waId = identity(message.system?.wa_id);
  const userId = identity(message.system?.user_id);
  const previousUserId = identity(message.system?.previous_user_id);
  return {
    eventId: message.id,
    type,
    ...(message.timestamp ? { timestamp: message.timestamp } : {}),
    ...(waId ? { waId } : {}),
    ...(userId ? { userId } : {}),
    ...(previousUserId ? { previousUserId } : {}),
  };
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
  const senderUserId = identity(message.from_user_id);
  const from = identity(message.from) ?? senderUserId;
  if (!message.id || !from) {
    return undefined;
  }

  const type = messageType(message.type);
  return {
    messageId: message.id,
    from,
    ...(senderUserId ? { senderUserId } : {}),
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
