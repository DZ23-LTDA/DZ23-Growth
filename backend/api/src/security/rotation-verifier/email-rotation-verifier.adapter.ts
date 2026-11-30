import { createHash } from 'node:crypto';

import { BoundedRotationVerifierAdapter, hashRotationVerifierAccount } from './rotation-verifier.runtime.js';

import type { RotationVerifierContext, RotationVerifierProbeEvidence } from './rotation-verifier.contracts.js';

export type SmtpCredentialVerifier = (input: {
  host: string;
  username: string;
  password: string;
  signal: AbortSignal;
}) => Promise<{ peerIdentity: string }>;

type ResendErrorResponse = { name?: unknown; statusCode?: unknown };

const resendEmailsUrl = 'https://api.resend.com/emails';
const authenticatedValidationErrors = new Set(['missing_required_field', 'validation_error']);

export class EmailRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'email-provider';
  readonly scope = 'email' as const;
  readonly componentKeys: readonly ('RESEND_API_KEY' | 'SMTP_PASSWORD')[];
  readonly providerAccountHash: string;

  constructor(
    private readonly config: Readonly<{
      resendApiKey?: string | undefined;
      smtpHost?: string | undefined;
      smtpUsername?: string | undefined;
      smtpPassword?: string | undefined;
    }>,
    private readonly smtpVerifier: SmtpCredentialVerifier,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    super();
    const components: Array<'RESEND_API_KEY' | 'SMTP_PASSWORD'> = [];
    if (config.resendApiKey?.trim()) {
      assertCredential(config.resendApiKey, 'RESEND_API_KEY');
      components.push('RESEND_API_KEY');
    }
    if (config.smtpPassword?.trim()) {
      assertCredential(config.smtpPassword, 'SMTP_PASSWORD');
      if (!config.smtpHost?.trim() || !config.smtpUsername?.trim()) throw new Error('SMTP_CONFIGURATION_REQUIRED');
      components.push('SMTP_PASSWORD');
    }
    if (components.length === 0) throw new Error('EMAIL_PROVIDER_CREDENTIALS_REQUIRED');
    this.componentKeys = components;
    this.providerAccountHash = hashRotationVerifierAccount(`email:${config.smtpHost ?? 'resend-api'}:${config.smtpUsername ?? 'api'}`);
  }

  protected async probe(signal: AbortSignal, _context: RotationVerifierContext): Promise<RotationVerifierProbeEvidence> {
    const evidence: Array<Record<string, unknown>> = [];
    if (this.config.resendApiKey?.trim()) evidence.push(await this.probeResend(signal, this.config.resendApiKey.trim()));
    if (this.config.smtpPassword?.trim()) {
      const result = await this.smtpVerifier({
        host: this.config.smtpHost!.trim(),
        username: this.config.smtpUsername!.trim(),
        password: this.config.smtpPassword.trim(),
        signal,
      });
      evidence.push({ componentKey: 'SMTP_PASSWORD', peerIdentityHash: createHash('sha256').update(result.peerIdentity).digest('hex') });
    }
    return {
      code: this.componentKeys.length === 2 ? 'EMAIL_API_AND_SMTP_VERIFIED' : 'EMAIL_PROVIDER_CREDENTIAL_VERIFIED',
      evidenceMaterialHash: createHash('sha256').update(JSON.stringify(evidence)).digest('hex'),
    };
  }

  private async probeResend(signal: AbortSignal, apiKey: string): Promise<Record<string, unknown>> {
    const response = await this.fetcher(resendEmailsUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'user-agent': 'dz23-rotation-verifier/1.0',
      },
      body: '{}',
      redirect: 'error',
      signal,
    });
    const body = await boundedJson(response);
    if (![400, 422].includes(response.status)
      || typeof body.name !== 'string'
      || !authenticatedValidationErrors.has(body.name)) {
      throw new Error('RESEND_CREDENTIAL_PROBE_REJECTED');
    }
    return {
      componentKey: 'RESEND_API_KEY',
      status: response.status,
      responseCodeHash: createHash('sha256').update(body.name).digest('hex'),
    };
  }
}

function assertCredential(value: string, key: string): void {
  if (!/^\S{8,4096}$/u.test(value.trim())) throw new Error(`EMAIL_PROVIDER_CREDENTIAL_INVALID_${key}`);
}

async function boundedJson(response: Response): Promise<ResendErrorResponse> {
  const declaredLength = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > 16_384) throw new Error('EMAIL_PROVIDER_RESPONSE_TOO_LARGE');
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!contentType.includes('application/json')) throw new Error('EMAIL_PROVIDER_RESPONSE_INVALID');
  const raw = await response.text();
  if (Buffer.byteLength(raw, 'utf8') > 16_384) throw new Error('EMAIL_PROVIDER_RESPONSE_TOO_LARGE');
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('EMAIL_PROVIDER_RESPONSE_INVALID');
  return parsed as ResendErrorResponse;
}
