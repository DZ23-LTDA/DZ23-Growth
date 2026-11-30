import type { ConfigService } from '../../config/config.service.js';
import type { OutboxEmailDispatcher } from './password-reset-outbox.worker.js';

/** Entrega reset por Resend sem registrar token ou destinatário no log. */
export class ResendPasswordResetEmailDispatcher implements OutboxEmailDispatcher {
  constructor(private readonly config: ConfigService) {}

  async dispatch(input: { to: string; token: string }): Promise<{
    status: 'sent' | 'skipped' | 'failed';
    reasonCode?: string;
  }> {
    const apiKey = this.config.get('RESEND_API_KEY');
    if (!apiKey) {
      return { status: 'skipped', reasonCode: 'EMAIL_PROVIDER_NOT_CONFIGURED' };
    }

    const from = this.config.get('SMTP_FROM') ?? 'DZ23 <no-reply@dz23.com.br>';
    const publicUrl = this.config.get('APP_PUBLIC_URL').replace(/\/+$/, '');
    const resetUrl = `${publicUrl}/auth/reset?token=${encodeURIComponent(input.token)}`;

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
          to: input.to,
          subject: 'Redefinição de senha DZ23',
          text: [
            'Recebemos um pedido para redefinir sua senha no DZ23.',
            '',
            `Use este link para continuar: ${resetUrl}`,
            '',
            'Se você não fez este pedido, ignore este e-mail.',
          ].join('\n'),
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
