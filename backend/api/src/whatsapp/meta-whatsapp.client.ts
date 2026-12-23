import { META_GRAPH_VERSION } from './graph-version.js';

import type {
  MetaWhatsAppClientConfig,
  MetaWhatsAppMediaMessageInput,
  MetaWhatsAppMessageResult,
  MetaWhatsAppSendTemplateInput,
  MetaWhatsAppSendTextInput,
} from './whatsapp.types.js';

type MetaMessagesResponse = {
  messaging_product?: string;
  contacts?: Array<{ wa_id?: string; user_id?: string }>;
  messages?: Array<{ id?: string }>;
};

export class WhatsAppClientConfigurationError extends Error {
  readonly statusCode = 503;

  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'WhatsAppClientConfigurationError';
  }
}

export class WhatsAppClientRequestError extends Error {
  readonly statusCode: number;

  /** `providerCode` (F7-A2): código numérico da Meta, sem o texto dela. */
  constructor(readonly code: string, message: string, statusCode = 502, readonly providerCode?: string) {
    super(message);
    this.name = 'WhatsAppClientRequestError';
    this.statusCode = statusCode;
  }
}

export class MetaWhatsAppClient {
  private readonly apiVersion: string;
  private readonly graphApiBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: MetaWhatsAppClientConfig) {
    this.apiVersion = config.apiVersion ?? META_GRAPH_VERSION;
    this.graphApiBaseUrl = (config.graphApiBaseUrl ?? 'https://graph.facebook.com').replace(/\/+$/u, '');
    this.requestTimeoutMs = config.requestTimeoutMs ?? 8000;
    this.fetchImpl = config.fetch ?? fetch;
  }

  async sendTextMessage(input: MetaWhatsAppSendTextInput): Promise<MetaWhatsAppMessageResult> {
    assertRecipient(input.to);
    if (input.text.trim().length === 0) {
      throw new WhatsAppClientConfigurationError('WHATSAPP_TEXT_REQUIRED', 'WhatsApp text message is required.');
    }

    return this.sendMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      ...recipientOf(input.to),
      type: 'text',
      text: {
        body: input.text,
        preview_url: input.previewUrl ?? false,
      },
      ...callbackData(input.callbackData),
    });
  }

  async sendAudioMessage(input: MetaWhatsAppMediaMessageInput): Promise<MetaWhatsAppMessageResult> {
    return this.sendMediaMessage('audio', input);
  }

  async sendImageMessage(input: MetaWhatsAppMediaMessageInput): Promise<MetaWhatsAppMessageResult> {
    return this.sendMediaMessage('image', input);
  }

  async sendDocumentMessage(input: MetaWhatsAppMediaMessageInput): Promise<MetaWhatsAppMessageResult> {
    return this.sendMediaMessage('document', input);
  }

  async sendTemplateMessage(input: MetaWhatsAppSendTemplateInput): Promise<MetaWhatsAppMessageResult> {
    assertRecipient(input.to);
    if (input.name.trim().length === 0 || input.languageCode.trim().length === 0) {
      throw new WhatsAppClientConfigurationError(
        'WHATSAPP_TEMPLATE_REQUIRED',
        'WhatsApp template name and language are required.',
      );
    }

    // F7-B1: sem `biz_opaque_callback_data`. O registro de mudanças da Meta (14/11/2023) só o declara para mensagem livre; o
    // modelo cujo resultado se perde fica incerto e visível.
    return this.sendMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      ...recipientOf(input.to),
      type: 'template',
      template: {
        name: input.name,
        language: { code: input.languageCode },
        ...(input.components ? { components: input.components } : {}),
      },
    });
  }

  async markMessageAsRead(messageId: string): Promise<{ status: 'accepted'; messageId: string }> {
    if (messageId.trim().length === 0) {
      throw new WhatsAppClientConfigurationError('WHATSAPP_MESSAGE_ID_REQUIRED', 'WhatsApp message id is required.');
    }

    await this.sendMessage({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: messageId,
    });

    return { status: 'accepted', messageId };
  }

  private async sendMediaMessage(
    type: 'audio' | 'image' | 'document',
    input: MetaWhatsAppMediaMessageInput,
  ): Promise<MetaWhatsAppMessageResult> {
    assertRecipient(input.to);
    const media = mediaReference(input);

    return this.sendMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      ...recipientOf(input.to),
      type,
      [type]: {
        ...media,
        ...(input.caption && type !== 'audio' ? { caption: input.caption } : {}),
        ...(input.filename && type === 'document' ? { filename: input.filename } : {}),
      },
      ...callbackData(input.callbackData),
    });
  }

  private async sendMessage(payload: Record<string, unknown>): Promise<MetaWhatsAppMessageResult> {
    const accessToken = this.config.accessToken?.trim();
    const phoneNumberId = this.config.phoneNumberId?.trim();

    if (!accessToken) {
      throw new WhatsAppClientConfigurationError(
        'WHATSAPP_ACCESS_TOKEN_REQUIRED',
        'WhatsApp access token is not configured.',
      );
    }

    if (!phoneNumberId) {
      throw new WhatsAppClientConfigurationError(
        'WHATSAPP_PHONE_NUMBER_ID_REQUIRED',
        'WhatsApp phone number id is not configured.',
      );
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const response = await this.fetchImpl(`${this.graphApiBaseUrl}/${this.apiVersion}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok) {
        const failure = sanitizeGraphError(await response.text());
        throw new WhatsAppClientRequestError(
          'WHATSAPP_GRAPH_REQUEST_FAILED',
          failure.message,
          response.status >= 400 && response.status < 500 ? 400 : 502,
          failure.providerCode,
        );
      }

      return normalizeMessageResult(await response.json() as MetaMessagesResponse);
    } catch (error) {
      if (error instanceof WhatsAppClientConfigurationError || error instanceof WhatsAppClientRequestError) {
        throw error;
      }

      if (error instanceof Error && error.name === 'AbortError') {
        throw new WhatsAppClientRequestError('WHATSAPP_GRAPH_TIMEOUT', 'WhatsApp Graph API request timed out.', 504);
      }

      throw new WhatsAppClientRequestError('WHATSAPP_GRAPH_UNAVAILABLE', 'WhatsApp Graph API is unavailable.');
    } finally {
      clearTimeout(timeout);
    }
  }
}

function mediaReference(input: MetaWhatsAppMediaMessageInput): { id: string } | { link: string } {
  if (input.mediaId?.trim()) {
    return { id: input.mediaId };
  }

  if (input.mediaLink?.trim()) {
    return { link: input.mediaLink };
  }

  throw new WhatsAppClientConfigurationError(
    'WHATSAPP_MEDIA_REFERENCE_REQUIRED',
    'WhatsApp media id or media link is required.',
  );
}

/**
 * F7-A2: BSUID, a identidade de quem não mostra o telefone: país (2 letras), ponto e até 128 letras
 * ou números; `BR.ENT.…` é o do grupo empresarial. A Meta exige o valor inteiro, sem alterar.
 */
const BUSINESS_SCOPED_USER_ID = /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/u;

/** A Meta usa `recipient` para BSUID e `to` para telefone; com os dois, `to` venceria. */
function recipientOf(to: string): { to: string } | { recipient: string } {
  const value = to.trim();
  return BUSINESS_SCOPED_USER_ID.test(value) ? { recipient: value } : { to: normalizeRecipient(value) };
}

function assertRecipient(to: string): void {
  if ('recipient' in recipientOf(to)) return;
  const normalized = normalizeRecipient(to);
  if (!/^\d{8,15}$/u.test(normalized)) {
    throw new WhatsAppClientConfigurationError('WHATSAPP_RECIPIENT_INVALID', 'WhatsApp recipient is invalid.');
  }
}

function normalizeRecipient(to: string): string {
  return to.replace(/[^\d]/gu, '');
}

function normalizeMessageResult(response: MetaMessagesResponse): MetaWhatsAppMessageResult {
  const messageId = response.messages?.[0]?.id;
  if (!messageId) {
    throw new WhatsAppClientRequestError('WHATSAPP_GRAPH_INVALID_RESPONSE', 'WhatsApp Graph API returned an invalid response.');
  }

  return {
    messageId,
    providerStatus: 'accepted',
    ...(response.messaging_product ? { whatsappBusinessAccountId: response.messaging_product } : {}),
    ...(response.contacts?.[0]?.wa_id ? { contactWaId: response.contacts[0].wa_id } : {}),
    ...(response.contacts?.[0]?.user_id ? { contactUserId: response.contacts[0].user_id } : {}),
  };
}

function sanitizeGraphError(body: string): { message: string; providerCode?: string } {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: number; type?: string; message?: string } };
    const code = parsed.error?.code ? ` (${parsed.error.code})` : '';
    const type = parsed.error?.type ? `${parsed.error.type}` : 'WhatsApp Graph API error';
    return {
      message: `${type}${code}`,
      ...(typeof parsed.error?.code === 'number' ? { providerCode: String(parsed.error.code) } : {}),
    };
  } catch {
    return { message: 'WhatsApp Graph API request failed.' };
  }
}

/**
 * F0-D8c: a Cloud API não tem chave de idempotência; `biz_opaque_callback_data` (até 512
 * caracteres) só volta nos webhooks de status, para correlação. A garantia "no máximo uma
 * vez" vem do estado incerto da fila, não da Meta.
 */
function callbackData(value: string | undefined): { biz_opaque_callback_data?: string } {
  const trimmed = value?.trim();
  return trimmed && trimmed.length <= 512 ? { biz_opaque_callback_data: trimmed } : {};
}
