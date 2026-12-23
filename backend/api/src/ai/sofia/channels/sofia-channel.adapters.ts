import type { ConfigService } from '../../../config/config.service.js';
import { parseMetaWhatsAppCredentials, type IntegrationConnectionService } from '../../../integration-connections/index.js';
import { MetaWhatsAppClient } from '../../../whatsapp/index.js';
import { markSofiaAutomatedWhatsAppText } from './sofia-channel-loop-guard.js';
import type {
  SofiaChannelAdapter,
  SofiaChannelDeliveryResult,
  SofiaChannelInboundEvent,
  SofiaChannelOutboundMessage,
  SofiaExternalChannelProvider,
} from './sofia-channel.types.js';

export class NoopSofiaChannelAdapter implements SofiaChannelAdapter {
  constructor(readonly provider: SofiaExternalChannelProvider) {}

  async send(): Promise<SofiaChannelDeliveryResult> {
    return { status: 'skipped', reasonCode: 'SOFIA_CHANNEL_INLINE_RESPONSE' };
  }
}

export class MetaWhatsAppChannelAdapter implements SofiaChannelAdapter {
  readonly provider = 'meta_whatsapp' as const;

  constructor(
    private readonly config: ConfigService,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly integrationConnections?: IntegrationConnectionService,
  ) {}

  async send(input: SofiaChannelOutboundMessage, event: SofiaChannelInboundEvent): Promise<SofiaChannelDeliveryResult> {
    const to = event.contactWaId ?? event.messages[0]?.from;
    const scope = input.scope ?? (event.resolvedRoute?.companyId
      ? { tenantId: event.resolvedRoute.tenantId, companyId: event.resolvedRoute.companyId }
      : undefined);
    const managed = scope
      ? await this.integrationConnections?.resolveRuntimeCredentialSet(scope, 'meta_whatsapp')
      : undefined;
    const managedCredentials = managed ? parseMetaWhatsAppCredentials(managed.credentials) : undefined;
    // F7-B1 (R-F7-01): a credencial do ambiente é do número de suporte da DZ23 e só fala por ele. Empresa sem conexão não envia.
    const supportNumber = this.config.get('WHATSAPP_PHONE_NUMBER_ID');
    const support = input.credentials !== 'empresa' && supportNumber && (event.channelKey ?? supportNumber) === supportNumber
      ? { phoneNumberId: supportNumber, accessToken: this.config.get('WHATSAPP_ACCESS_TOKEN') }
      : undefined;
    const phoneNumberId = managedCredentials?.phoneNumberId ?? support?.phoneNumberId;
    const accessToken = managedCredentials?.accessToken ?? support?.accessToken;

    if (!to || !phoneNumberId || !accessToken) {
      return { status: 'skipped', reasonCode: 'SOFIA_META_WHATSAPP_NOT_CONFIGURED' };
    }

    const apiVersion = this.config.get('WHATSAPP_API_VERSION');
    const client = new MetaWhatsAppClient({
      accessToken,
      phoneNumberId,
      fetch: withTimeout(this.fetchImpl, sendTimeoutMs(this.config), 'SOFIA_META_WHATSAPP_SEND_TIMEOUT'),
      ...(apiVersion ? { apiVersion } : {}),
    });

    const protectedText = markSofiaAutomatedWhatsAppText(input.text);
    const callback = input.idempotencyKey ? { callbackData: input.idempotencyKey } : {};
    const template = input.template;
    const result = template
      ? await client.sendTemplateMessage({ to, name: template.name, languageCode: template.language, ...(template.params.length > 0 ? { components: [{ type: 'body',
          parameters: template.params.map((text, index) => ({ type: 'text', ...(template.parameterNames ? { parameter_name: template.parameterNames[index] } : {}), text })) }] } : {}) })
      : input.mediaUrl && input.messageType === 'image'
      ? await client.sendImageMessage({ to, mediaLink: input.mediaUrl, ...(input.text ? { caption: protectedText } : {}), ...callback })
      : input.mediaUrl && input.messageType === 'document'
        ? await client.sendDocumentMessage({ to, mediaLink: input.mediaUrl, ...(input.text ? { caption: protectedText } : {}), ...(input.mediaFilename ? { filename: input.mediaFilename } : {}), ...callback })
        : await client.sendTextMessage({ to, text: protectedText, ...callback });

    return { status: 'sent', messageId: result.messageId };
  }
}

export class EvolutionWhatsAppChannelAdapter implements SofiaChannelAdapter {
  readonly provider = 'evolution' as const;

  constructor(
    private readonly config: ConfigService,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(input: SofiaChannelOutboundMessage, event: SofiaChannelInboundEvent): Promise<SofiaChannelDeliveryResult> {
    const baseUrl = this.config.get('EVOLUTION_URL')?.replace(/\/+$/u, '');
    const apiKey = this.config.get('EVOLUTION_API_KEY');
    const instance = event.channelKey || this.config.get('EVOLUTION_INSTANCE_DEFAULT');
    const to = normalizeEvolutionRecipient(event.contactWaId ?? event.messages[0]?.from);
    if (!baseUrl || !apiKey || !instance) {
      return { status: 'skipped', reasonCode: 'SOFIA_EVOLUTION_NOT_CONFIGURED' };
    }
    if (!to) {
      return { status: 'skipped', reasonCode: 'SOFIA_EVOLUTION_RECIPIENT_UNSUPPORTED' };
    }

    const protectedText = markSofiaAutomatedWhatsAppText(input.text);
    // F0-D8c: a API da Evolution (sendText/sendMedia) não aceita chave de idempotência nem
    // campo equivalente; input.idempotencyKey não vai no corpo. A garantia de envio único é do
    // estado incerto da fila (DEC-52).
    const response = input.mediaUrl && (input.messageType === 'image' || input.messageType === 'document')
        ? await this.sendMedia({
            baseUrl,
            apiKey,
            instance,
            to,
            mediaUrl: input.mediaUrl,
            mediaType: input.messageType,
            ...(input.mediaMimeType ? { mimeType: input.mediaMimeType } : {}),
            ...(input.mediaFilename ? { filename: input.mediaFilename } : {}),
            ...(input.text ? { caption: protectedText } : {}),
          })
      : await fetchWithTimeout(this.fetchImpl, `${baseUrl}/message/sendText/${encodeURIComponent(instance)}`, {
        method: 'POST',
        headers: {
          apikey: apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          number: to,
          text: protectedText,
        }),
      }, sendTimeoutMs(this.config));

    if (!response.ok) {
      return { status: 'failed', reasonCode: `SOFIA_EVOLUTION_SEND_FAILED_HTTP_${response.status}` };
    }

    const body = await response.json().catch(() => ({})) as EvolutionSendTextResponse;
    const messageId = body.key?.id ?? body.messageId ?? body.id;
    // Only the provider can mint this id. It used to fall back to a synthesised
    // `provider:channel:timestamp`, so a 2xx with an unexpected body was recorded
    // as a successful send carrying an identifier that exists nowhere on the
    // provider's side — reconciliation, deduplication and status tracing all
    // then pointed at a ghost, and the failure was indistinguishable from
    // success in the records.
    if (!messageId) {
      return { status: 'failed', reasonCode: 'SOFIA_EVOLUTION_PROVIDER_MESSAGE_ID_MISSING' };
    }

    return { status: 'sent', messageId };
  }

  private async sendMedia(input: {
    baseUrl: string;
    apiKey: string;
    instance: string;
    to: string;
    mediaUrl: string;
    mediaType: 'image' | 'document';
    mimeType?: string;
    filename?: string;
    caption?: string;
  }): Promise<Response> {
    return fetchWithTimeout(this.fetchImpl, `${input.baseUrl}/message/sendMedia/${encodeURIComponent(input.instance)}`, {
      method: 'POST',
      headers: {
        apikey: input.apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        number: input.to,
        mediatype: input.mediaType,
        media: input.mediaUrl,
        ...(input.mimeType ? { mimetype: input.mimeType } : {}),
        ...(input.filename ? { fileName: input.filename } : {}),
        ...(input.caption ? { caption: input.caption } : {}),
      }),
    }, sendTimeoutMs(this.config));
  }
}

type EvolutionSendTextResponse = {
  key?: {
    id?: string;
  };
  messageId?: string;
  id?: string;
};

export function createSofiaChannelAdapter(
  provider: SofiaExternalChannelProvider,
  config: ConfigService,
  fetchImpl: typeof fetch = fetch,
  integrationConnections?: IntegrationConnectionService,
): SofiaChannelAdapter {
  if (provider === 'meta_whatsapp') return new MetaWhatsAppChannelAdapter(config, fetchImpl, integrationConnections);
  if (provider === 'evolution') return new EvolutionWhatsAppChannelAdapter(config, fetchImpl);
  return new NoopSofiaChannelAdapter(provider);
}

function sendTimeoutMs(config: ConfigService): number {
  return config.get('SOFIA_CHANNEL_SEND_TIMEOUT_MS');
}

function normalizeEvolutionRecipient(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }

  const trimmed = value.trim();
  const [jidUser, jidDomain] = trimmed.split('@');
  if (jidDomain && jidDomain.toLowerCase() !== 's.whatsapp.net') {
    return undefined;
  }

  const digits = jidUser?.replace(/\D/gu, '');
  return digits && digits.length >= 8 ? digits : undefined;
}

function withTimeout(fetchImpl: typeof fetch, timeoutMs: number, reasonCode: string): typeof fetch {
  return async (input, init = {}) => fetchWithTimeout(fetchImpl, input, init, timeoutMs, reasonCode);
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1] = {},
  timeoutMs: number,
  reasonCode = 'SOFIA_CHANNEL_SEND_TIMEOUT',
): ReturnType<typeof fetch> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error(reasonCode)), timeoutMs);
  try {
    return await fetchImpl(input, {
      ...init,
      // Combined, not chosen. With `init.signal ?? controller.signal` the caller's
      // signal silently discarded the timeout — and the outbound WhatsApp path
      // always passes one, so agent-initiated sends had no timeout at all.
      signal: init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}
