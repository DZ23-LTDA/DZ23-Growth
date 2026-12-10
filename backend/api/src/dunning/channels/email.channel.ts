/**
 * F3-E7: e-mail da régua.
 *
 *   - `ConnectionEmailChannel`: pela conexão da EMPRESA (`resend` ou `smtp` em `integration_connections`), com o
 *     `EmailIntegrationConsumer` que já existe (destino conferido, SMTP com IP fixado contra SSRF, trilha da
 *     operação na conexão). A Resend recebe `idempotency-key` (a chave do despacho): repetir não duplica.
 *   - `ResendCompatibleEmailChannel`: só no modo simulador, falando com o `mensagens-simulador` no mesmo
 *     formato da Resend (`POST /emails`, `Authorization: Bearer re_…`, `idempotency-key`).
 *
 * O corpo do e-mail nunca vai para log nem para erro.
 */
import { IntegrationConnectionError } from '../../integration-connections/integration-connection.errors.js';
import { MessageChannelError, normalizeEmail, trimBaseUrl } from './channel.port.js';
import { channelNetworkFailure } from './sms.channel.js';

import type { EmailIntegrationConsumer } from '../../integration-connections/email-integration.consumer.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { ProviderHealth } from '../../integrations/provider-health.types.js';
import type { MessageChannel, OutgoingMessage } from './channel.port.js';

const MAX_SUBJECT = 200;
const MAX_TEXT = 20_000;

function checked(message: OutgoingMessage): { to: string; subject: string; text: string } {
  const to = normalizeEmail(message.to);
  if (!to) throw new MessageChannelError('EMAIL_RECIPIENT_INVALID', 'not_attempted');
  const subject = (message.subject ?? '').replace(/[\r\n]+/gu, ' ').trim().slice(0, MAX_SUBJECT);
  const text = message.body.trim();
  if (!subject || !text || text.length > MAX_TEXT) throw new MessageChannelError('EMAIL_CONTENT_INVALID', 'not_attempted');
  return { to, subject, text };
}

export class ResendCompatibleEmailChannel implements MessageChannel {
  readonly channel = 'email' as const;
  readonly provider: 'simulador' | 'resend';
  private readonly base: string;
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: { baseUrl: string; apiKey: string; from: string; provider: 'simulador' | 'resend'; fetch?: typeof fetch; timeoutMs?: number }) {
    this.provider = options.provider;
    this.base = trimBaseUrl(options.baseUrl);
    this.fetcher = options.fetch ?? fetch;
  }

  async send(_scope: FinanceScope, message: OutgoingMessage): Promise<{ providerMessageId: string }> {
    const { to, subject, text } = checked(message);
    let response: Response;
    try {
      response = await this.fetcher(`${this.base}/emails`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.options.apiKey}`, 'idempotency-key': message.idempotencyKey.slice(0, 256) },
        body: JSON.stringify({ from: this.options.from, to: [to], subject, text }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 8_000),
      });
    } catch (error) {
      throw channelNetworkFailure(error, 'EMAIL');
    }
    const raw = await response.text().catch(() => '');
    if (response.status === 401 || response.status === 403) throw new MessageChannelError('EMAIL_PROVIDER_AUTH', 'rejected');
    if (response.status >= 400 && response.status < 500) throw new MessageChannelError('EMAIL_PROVIDER_REJECTED', 'rejected');
    if (!response.ok) throw new MessageChannelError('EMAIL_PROVIDER_UNAVAILABLE', 'uncertain');
    let id: unknown;
    try {
      id = (JSON.parse(raw.slice(0, 64 * 1024)) as { id?: unknown }).id;
    } catch {
      id = undefined;
    }
    if (typeof id !== 'string' || id === '' || id.length > 200) throw new MessageChannelError('EMAIL_PROVIDER_RESPONSE_INVALID', 'uncertain');
    return { providerMessageId: id };
  }

  async healthCheck(): Promise<ProviderHealth> {
    return { status: 'ok', checkedAt: new Date().toISOString(), latencyMs: null, message: 'Simulador de e-mail ligado (nenhuma mensagem real sai).' };
  }
}

/** Erro do consumidor de e-mail → resultado da régua (4xx da conexão = recusado; o resto = dúvida). */
function connectionFailure(error: unknown): MessageChannelError {
  if (error instanceof MessageChannelError) return error;
  if (error instanceof IntegrationConnectionError) {
    const status = (error as { statusCode?: number }).statusCode ?? 502;
    const code = String((error as { code?: unknown }).code ?? 'EMAIL_PROVIDER_FAILED').replace(/[^A-Z0-9_]/gu, '').slice(0, 80) || 'EMAIL_PROVIDER_FAILED';
    if (code === 'INTEGRATION_CONNECTION_REQUIRED' || code.endsWith('_CREDENTIAL_INVALID')) return new MessageChannelError(code, 'not_attempted');
    if (status >= 400 && status < 500) return new MessageChannelError(code, 'rejected');
    return new MessageChannelError(code, 'uncertain');
  }
  return new MessageChannelError('EMAIL_PROVIDER_FAILED', 'uncertain');
}

export class ConnectionEmailChannel implements MessageChannel {
  readonly channel = 'email' as const;
  readonly provider: 'resend' | 'smtp';

  constructor(private readonly options: { consumer: Pick<EmailIntegrationConsumer, 'sendResendEmail' | 'sendSmtpEmail'>; providerId: 'resend' | 'smtp'; actorId: string }) {
    this.provider = options.providerId;
  }

  async send(scope: FinanceScope, message: OutgoingMessage): Promise<{ providerMessageId: string }> {
    const { to, subject, text } = checked(message);
    const context = { tenantId: scope.tenantId, companyId: scope.companyId, actorId: this.options.actorId };
    const input = { to, subject, text, idempotencyKey: message.idempotencyKey };
    try {
      const result = this.options.providerId === 'resend'
        ? await this.options.consumer.sendResendEmail(context, input)
        : await this.options.consumer.sendSmtpEmail(context, input);
      return { providerMessageId: result.id };
    } catch (error) {
      throw connectionFailure(error);
    }
  }

  /** Sem rede: o estado da conexão é lido pelo cartão de e-mail da F1 (último teste da conexão). */
  async healthCheck(): Promise<ProviderHealth> {
    return { status: 'ok', checkedAt: new Date().toISOString(), latencyMs: null, message: `E-mail pela conexão ${this.options.providerId} da empresa.` };
  }
}
