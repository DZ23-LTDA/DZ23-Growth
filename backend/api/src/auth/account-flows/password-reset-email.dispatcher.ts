import { platformSender } from '../../email/sender-policy.js';
import { securityNoticeText } from '../account-changes/security-notice.js';

import type { ConfigService } from '../../config/config.service.js';
import type { OutboxEmailDispatcher, SecurityNoticeDelivery } from './password-reset-outbox.worker.js';

const WHEN = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' });

type EmailDelivery = { status: 'sent' | 'skipped' | 'failed'; reasonCode?: string };

/** Entrega reset e aviso de segurança por Resend sem registrar token ou destinatário no log. */
export class ResendPasswordResetEmailDispatcher implements OutboxEmailDispatcher {
  constructor(private readonly config: ConfigService) {}

  async dispatch(input: { to: string; token: string }): Promise<EmailDelivery> {
    const resetUrl = `${this.publicUrl()}/auth/reset?token=${encodeURIComponent(input.token)}`;
    return this.send(input.to, 'Redefinição de senha DZ23', [
      'Recebemos um pedido para redefinir sua senha no DZ23.',
      '',
      `Use este link para continuar: ${resetUrl}`,
      '',
      'Se você não fez este pedido, ignore este e-mail.',
    ]);
  }

  /** Aviso de que um dado de acesso mudou: o que foi, quando, em que aparelho e o caminho de quem não reconhece. */
  async dispatchSecurityNotice(input: SecurityNoticeDelivery): Promise<EmailDelivery> {
    return this.send(input.to, 'Mudança nos dados de acesso da sua conta DZ23', [
      securityNoticeText(input.event) ?? 'Um dado de acesso da sua conta DZ23 mudou ou houve um pedido de revisão do segundo fator.',
      '',
      `Quando: ${WHEN.format(input.at)} (horário de Brasília)`,
      ...(input.device ? [`Aparelho usado: ${input.device}`] : []),
      '',
      `Foi você? Não precisa fazer nada. Os detalhes estão em Configurações > Segurança: ${this.publicUrl()}/dashboard/configuracoes?section=seguranca`,
      '',
      `Não fui eu: crie uma senha nova agora em ${this.publicUrl()}/auth/forgot`,
      'Isso encerra todas as sessões, suspende as chaves de acesso até você revisar cada uma e desliga as chaves de API até o dono da empresa confirmar.',
    ]);
  }

  private publicUrl(): string {
    return this.config.get('APP_PUBLIC_URL').replace(/\/+$/, '');
  }

  private async send(to: string, subject: string, lines: string[]): Promise<EmailDelivery> {
    const apiKey = this.config.get('RESEND_API_KEY');
    if (!apiKey) {
      return { status: 'skipped', reasonCode: 'EMAIL_PROVIDER_NOT_CONFIGURED' };
    }

    const from = platformSender(this.config);
    if (!from) return { status: 'failed', reasonCode: 'EMAIL_SENDER_NOT_ALLOWED' };

    try {
      const response = await fetch('https://api.resend.com/emails', {
        signal: AbortSignal.timeout(10_000),
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to,
          subject,
          text: lines.join('\n'),
        }),
      });

      return response.ok
        ? { status: 'sent' }
        : { status: 'failed', reasonCode: 'EMAIL_PROVIDER_FAILED' };
    } catch {
      return { status: 'failed', reasonCode: 'EMAIL_PROVIDER_TIMEOUT_OR_NETWORK' };
    }
  }
}
