/**
 * F3-E7: WhatsApp da régua pela Meta Cloud API, SÓ com modelo aprovado (fora da janela de 24 h a Meta
 * recusa texto livre: código 131047). Reaproveita o `MetaWhatsAppClient` do omnichannel (mesma conexão
 * `meta_whatsapp` da empresa, credencial cifrada em `integration_connections`):
 *
 *   POST {graph}/{versão}/{phone-number-id}/messages
 *        { messaging_product: 'whatsapp', to, type: 'template',
 *          template: { name, language: { code }, components: [{ type: 'body', parameters: [{ type: 'text', text }…] }] } }
 *        200 { messages: [{ id: 'wamid.…' }] }
 *   GET  {graph}/{versão}/{phone-number-id}?fields=id   saúde sem custo
 *
 * Retorno de entrega: webhook da Meta com `X-Hub-Signature-256: sha256=HMAC-SHA256(app secret, corpo)`;
 * `verifyMetaStatusCallback` confere em tempo constante. A aprovação do modelo na Meta é da dona: sem o
 * nome do modelo na política, a régua pula o canal (`whatsapp_sem_modelo_aprovado`), nunca manda texto livre.
 * A Evolution (API não oficial, sem modelos) NÃO é usada pela régua.
 */
import { createHmac } from 'node:crypto';

import { META_GRAPH_VERSION } from '../../whatsapp/graph-version.js';
import { MetaWhatsAppClient, WhatsAppClientConfigurationError, WhatsAppClientRequestError } from '../../whatsapp/meta-whatsapp.client.js';
import { MessageChannelError, normalizeBrazilPhone, trimBaseUrl } from './channel.port.js';
import { constantTimeEquals } from './sms.channel.js';

import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { ProviderHealth } from '../../integrations/provider-health.types.js';
import type { MessageChannel, OutgoingMessage } from './channel.port.js';
import type { DeliveryReceipt, DeliveryReceiptStatus } from './sms.channel.js';

export const META_GRAPH_BASE_URL = 'https://graph.facebook.com';
export { META_GRAPH_VERSION } from '../../whatsapp/graph-version.js';
const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/u; // JS aceita a repetição até 512 (o Postgres confere com char_length)
const LANGUAGE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/u;

export interface MetaWhatsAppTemplateChannelOptions {
  accessToken: string;
  phoneNumberId: string;
  languageCode: string;
  /** Padrão: graph.facebook.com. O simulador local só no modo simulador. */
  graphApiBaseUrl?: string;
  provider: 'meta_whatsapp' | 'simulador';
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class MetaWhatsAppTemplateChannel implements MessageChannel {
  readonly channel = 'whatsapp' as const;
  readonly provider: 'meta_whatsapp' | 'simulador';
  private readonly client: MetaWhatsAppClient;
  private readonly base: string;
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: MetaWhatsAppTemplateChannelOptions) {
    this.provider = options.provider;
    this.base = trimBaseUrl(options.graphApiBaseUrl ?? META_GRAPH_BASE_URL);
    this.fetcher = options.fetch ?? fetch;
    this.client = new MetaWhatsAppClient({
      accessToken: options.accessToken, phoneNumberId: options.phoneNumberId, apiVersion: META_GRAPH_VERSION, graphApiBaseUrl: this.base,
      requestTimeoutMs: options.timeoutMs ?? 8_000, fetch: this.fetcher,
    });
  }

  async send(_scope: FinanceScope, message: OutgoingMessage): Promise<{ providerMessageId: string }> {
    if (!message.templateName || !TEMPLATE_NAME.test(message.templateName)) throw new MessageChannelError('WHATSAPP_TEMPLATE_REQUIRED', 'not_attempted');
    const languageCode = message.templateLanguage ?? this.options.languageCode;
    if (!LANGUAGE.test(languageCode)) throw new MessageChannelError('WHATSAPP_TEMPLATE_LANGUAGE_INVALID', 'not_attempted');
    const to = normalizeBrazilPhone(message.to);
    if (!to) throw new MessageChannelError('WHATSAPP_RECIPIENT_INVALID', 'not_attempted');
    const parameters = (message.templateParams ?? []).map((text) => ({ type: 'text', text: String(text).slice(0, 1024) || '-' }));
    try {
      const result = await this.client.sendTemplateMessage({
        to, name: message.templateName, languageCode,
        ...(parameters.length > 0 ? { components: [{ type: 'body', parameters }] } : {}),
      });
      return { providerMessageId: result.messageId };
    } catch (error) {
      if (error instanceof WhatsAppClientConfigurationError) throw new MessageChannelError('WHATSAPP_NOT_CONFIGURED', 'not_attempted');
      if (error instanceof WhatsAppClientRequestError) {
        if (error.code === 'WHATSAPP_GRAPH_REQUEST_FAILED' && error.statusCode === 400) throw new MessageChannelError('WHATSAPP_PROVIDER_REJECTED', 'rejected');
        if (error.code === 'WHATSAPP_GRAPH_TIMEOUT') throw new MessageChannelError('WHATSAPP_PROVIDER_TIMEOUT', 'uncertain');
        throw new MessageChannelError('WHATSAPP_PROVIDER_UNAVAILABLE', 'uncertain');
      }
      throw new MessageChannelError('WHATSAPP_PROVIDER_UNAVAILABLE', 'uncertain');
    }
  }

  async healthCheck(_scope?: FinanceScope): Promise<ProviderHealth> {
    const started = Date.now();
    const checkedAt = new Date(started).toISOString();
    try {
      const response = await this.fetcher(`${this.base}/${META_GRAPH_VERSION}/${encodeURIComponent(this.options.phoneNumberId)}?fields=id`, {
        headers: { authorization: `Bearer ${this.options.accessToken}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5_000),
      });
      await response.body?.cancel().catch(() => undefined);
      const latencyMs = Date.now() - started;
      if (response.ok) return { status: 'ok', checkedAt, latencyMs, message: 'O WhatsApp da empresa respondeu.' };
      return { status: 'falha', checkedAt, latencyMs, message: 'A Meta recusou a verificação do número de WhatsApp.' };
    } catch {
      return { status: 'falha', checkedAt, latencyMs: Date.now() - started, message: 'Não foi possível falar com o WhatsApp.' };
    }
  }
}

const META_STATUS: Readonly<Record<string, DeliveryReceiptStatus>> = { sent: 'enviada', delivered: 'entregue', read: 'lida', failed: 'falhou' };

function invalidReceipt(): MessageChannelError {
  return new MessageChannelError('DUNNING_RECEIPT_INVALID', 'rejected', 'DUNNING_RECEIPT_INVALID: retorno de entrega inválido');
}

/**
 * Confere o retorno de entrega da Meta: `X-Hub-Signature-256` = HMAC-SHA256 do corpo BRUTO com o app secret,
 * em tempo constante; devolve os status (`statuses`) do corpo. Lança `DUNNING_RECEIPT_INVALID` sem detalhe.
 */
export function verifyMetaStatusCallback(rawBody: string | Buffer, headers: Readonly<Record<string, string | string[] | undefined>>, appSecret: string): DeliveryReceipt[] {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === 'x-hub-signature-256')?.[1];
  const signature = Array.isArray(entry) ? entry[0] : entry;
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  if (!appSecret || appSecret.length < 16 || typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/u.test(signature) || body.length > 256 * 1024) throw invalidReceipt();
  const expected = `sha256=${createHmac('sha256', appSecret).update(body).digest('hex')}`;
  if (!constantTimeEquals(signature, expected)) throw invalidReceipt();
  let payload: { entry?: Array<{ changes?: Array<{ value?: { statuses?: Array<{ id?: unknown; status?: unknown; timestamp?: unknown }> } }> }> };
  try {
    payload = JSON.parse(body.toString('utf8')) as typeof payload;
  } catch {
    throw invalidReceipt();
  }
  const receipts: DeliveryReceipt[] = [];
  for (const item of payload.entry ?? []) {
    for (const change of item.changes ?? []) {
      for (const status of change.value?.statuses ?? []) {
        const mapped = typeof status.status === 'string' ? META_STATUS[status.status] : undefined;
        if (typeof status.id !== 'string' || status.id === '' || status.id.length > 200 || !mapped) continue;
        const seconds = Number(status.timestamp);
        receipts.push({ providerMessageId: status.id, status: mapped, at: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : new Date().toISOString() });
      }
    }
  }
  return receipts;
}
