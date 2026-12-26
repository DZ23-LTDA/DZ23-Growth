import { platformSender } from '../../email/sender-policy.js';

import type { TrialCodeSender } from '../trial-claims/trial-claim.service.js';
import type { ConfigService } from '../../config/config.service.js';
import type { ProvisioningEmailSender } from './provisioning.types.js';

type EmailDelivery = { status: 'sent' | 'skipped' | 'failed'; reasonCode?: string };

export class ResendProvisioningEmailSender implements ProvisioningEmailSender, TrialCodeSender {
  constructor(private readonly config: ConfigService) {}

  async sendFirstAccess(input: {
    to: string;
    name: string;
    companyName: string;
    setupUrl: string;
  }): Promise<EmailDelivery> {
    return this.send(input.to, 'Seu acesso ao DZ23 esta pronto', [
      `Ola, ${input.name}.`,
      '',
      `Seu workspace ${input.companyName} foi criado com seguranca.`,
      'Defina sua senha no link abaixo para fazer o primeiro login:',
      input.setupUrl,
      '',
      'Se voce nao reconhece esta contratacao, ignore este e-mail.',
    ]);
  }

  /** Nada do que a pessoa digitou entra no texto (este e-mail vai para um endereço ainda não confirmado). */
  async sendTrialCode(input: { to: string; code: string }): Promise<EmailDelivery> {
    return this.send(input.to, 'Codigo para comecar o teste do DZ23', [
      `Seu codigo: ${input.code}`,
      '',
      'Ele vale por 15 minutos e so pode ser usado uma vez.',
      'Se voce nao pediu, ignore este e-mail. Nunca passe o codigo para outra pessoa.',
    ]);
  }

  private async send(to: string, subject: string, lines: string[]): Promise<EmailDelivery> {
    const apiKey = this.config.get('RESEND_API_KEY');
    if (!apiKey) {
      return { status: 'skipped', reasonCode: 'EMAIL_PROVIDER_NOT_CONFIGURED' };
    }
    const from = platformSender(this.config);
    if (!from) {
      return { status: 'failed', reasonCode: 'EMAIL_SENDER_NOT_ALLOWED' };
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
        to,
        subject,
        text: lines.join('\n'),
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
