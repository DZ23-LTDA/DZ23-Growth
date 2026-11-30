import type { ConfigService } from '../../config/config.service.js';
import type { ProvisioningEmailSender } from './provisioning.types.js';

export class ResendProvisioningEmailSender implements ProvisioningEmailSender {
  constructor(private readonly config: ConfigService) {}

  async sendFirstAccess(input: {
    to: string;
    name: string;
    companyName: string;
    setupUrl: string;
  }): Promise<{ status: 'sent' | 'skipped' | 'failed'; reasonCode?: string }> {
    const apiKey = this.config.get('RESEND_API_KEY');
    const from = this.config.get('SMTP_FROM') ?? 'DZ23 <no-reply@dz23.com.br>';

    if (!apiKey) {
      return { status: 'skipped', reasonCode: 'EMAIL_PROVIDER_NOT_CONFIGURED' };
    }

    const response = await fetch('https://api.resend.com/emails', {
      // Node's fetch has no default timeout. This call runs inside the
      // provisioning transaction, which holds a pg_advisory_xact_lock and a
      // pool connection: a provider that accepts the socket and never answers
      // would pin all three indefinitely, while the payment webhook that
      // triggered it retries and stacks more of them onto the same pool.
      signal: AbortSignal.timeout(10_000),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: input.to,
        subject: 'Seu acesso ao DZ23 esta pronto',
        text: [
          `Ola, ${input.name}.`,
          '',
          `Seu workspace ${input.companyName} foi criado com seguranca.`,
          'Defina sua senha no link abaixo para fazer o primeiro login:',
          input.setupUrl,
          '',
          'Se voce nao reconhece esta contratacao, ignore este e-mail.',
        ].join('\n'),
      }),
    });

    return response.ok
      ? { status: 'sent' }
      : { status: 'failed', reasonCode: 'EMAIL_PROVIDER_FAILED' };
  }
}

export class NullProvisioningEmailSender implements ProvisioningEmailSender {
  async sendFirstAccess(): Promise<{ status: 'skipped'; reasonCode: string }> {
    return { status: 'skipped', reasonCode: 'EMAIL_PROVIDER_NOT_CONFIGURED' };
  }
}
