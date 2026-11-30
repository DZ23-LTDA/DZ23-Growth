import { createHash } from 'node:crypto';

import { BoundedRotationVerifierAdapter, hashRotationVerifierAccount } from './rotation-verifier.runtime.js';

import type { RotationVerifierContext, RotationVerifierProbeEvidence } from './rotation-verifier.contracts.js';

type StripeWebhookEvidenceRow = {
  stripe_event_id: string;
  event_type: string;
  payload_hash: string;
  processed_at: Date | string;
  created_at: Date | string;
};

export interface StripeWebhookEvidenceClient {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}

type StripeAccountResponse = { id?: unknown; object?: unknown; livemode?: unknown; country?: unknown };

const stripeAccountUrl = 'https://api.stripe.com/v1/account';
const sha256Pattern = /^[0-9a-f]{64}$/u;

export class StripeRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'stripe-provider';
  readonly scope = 'stripe' as const;
  readonly componentKeys: readonly ('STRIPE_SECRET_KEY' | 'STRIPE_WEBHOOK_SECRET')[];
  readonly providerAccountHash = hashRotationVerifierAccount('stripe-account-pending');

  constructor(
    private readonly secretKey: string,
    private readonly webhookSecretConfigured: boolean,
    private readonly webhookEvidence: StripeWebhookEvidenceClient | undefined,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    super();
    if (!/^(?:sk|rk)_(?:test|live)_[A-Za-z0-9_]{12,}$/u.test(secretKey)) throw new Error('STRIPE_SECRET_KEY_INVALID');
    if (webhookSecretConfigured && !webhookEvidence) throw new Error('STRIPE_WEBHOOK_EVIDENCE_CLIENT_REQUIRED');
    this.componentKeys = webhookSecretConfigured
      ? ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']
      : ['STRIPE_SECRET_KEY'];
  }

  protected async probe(signal: AbortSignal, context: RotationVerifierContext): Promise<RotationVerifierProbeEvidence> {
    const response = await this.fetcher(stripeAccountUrl, {
      method: 'GET',
      headers: { authorization: `Bearer ${this.secretKey}`, accept: 'application/json' },
      redirect: 'error',
      signal,
    });
    if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      throw new Error('STRIPE_ACCOUNT_PROBE_REJECTED');
    }
    const body = await boundedJson(response);
    if (body.object !== 'account' || typeof body.id !== 'string' || !/^acct_[A-Za-z0-9]{8,}$/u.test(body.id)
      || typeof body.livemode !== 'boolean') {
      throw new Error('STRIPE_ACCOUNT_PROBE_INVALID');
    }

    const proof: Record<string, unknown> = { accountId: body.id, livemode: body.livemode, country: typeof body.country === 'string' ? body.country : null };
    if (this.webhookSecretConfigured) proof.webhook = await this.latestWebhookProof(context);
    return {
      code: this.webhookSecretConfigured ? 'STRIPE_API_AND_WEBHOOK_VERIFIED' : 'STRIPE_API_CREDENTIAL_VERIFIED',
      providerAccountHash: hashRotationVerifierAccount(body.id),
      evidenceMaterialHash: createHash('sha256').update(JSON.stringify(proof)).digest('hex'),
    };
  }

  private async latestWebhookProof(context: RotationVerifierContext): Promise<Record<string, string>> {
    const result = await this.webhookEvidence!.query<StripeWebhookEvidenceRow>(
      `SELECT stripe_event_id, event_type, payload_hash, processed_at, created_at
       FROM webhook_events
       WHERE status = 'processed' AND deleted_at IS NULL
         AND created_at >= $1 AND created_at <= $2 AND processed_at IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`,
      [context.attestedAt.toISOString(), context.checkedAt.toISOString()],
    );
    const row = result.rows[0];
    if (!row || !sha256Pattern.test(row.payload_hash) || !row.stripe_event_id || !row.event_type) {
      throw new Error('STRIPE_WEBHOOK_EVIDENCE_MISSING');
    }
    const createdAt = new Date(row.created_at);
    const processedAt = new Date(row.processed_at);
    if (!Number.isFinite(createdAt.getTime()) || !Number.isFinite(processedAt.getTime())
      || createdAt < context.attestedAt || createdAt > context.checkedAt || processedAt < createdAt) {
      throw new Error('STRIPE_WEBHOOK_EVIDENCE_INVALID');
    }
    return {
      eventIdHash: createHash('sha256').update(row.stripe_event_id).digest('hex'),
      eventType: row.event_type,
      payloadHash: row.payload_hash,
      createdAt: createdAt.toISOString(),
      processedAt: processedAt.toISOString(),
    };
  }
}

async function boundedJson(response: Response): Promise<StripeAccountResponse> {
  const declaredLength = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > 65_536) throw new Error('STRIPE_ACCOUNT_RESPONSE_TOO_LARGE');
  const raw = await response.text();
  if (Buffer.byteLength(raw) > 65_536) throw new Error('STRIPE_ACCOUNT_RESPONSE_TOO_LARGE');
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('STRIPE_ACCOUNT_PROBE_INVALID');
  return parsed as StripeAccountResponse;
}
