import { createHash } from 'node:crypto';

import type { BillingRepository } from '../repositories/index.js';
import { verifyStripeSignature } from './stripe-webhook.service.js';

export type StripeConnectWebhookInput = {
  rawBody: string | Buffer;
  signatureHeader: string | undefined;
  receivedAt?: Date;
};

export type StripeConnectWebhookResult = {
  processed: boolean;
  duplicate: boolean;
  eventId?: string;
  eventType?: string;
  connectedAccountId?: string;
  status: 'processed' | 'duplicate';
  reasonCode?: 'STRIPE_CONNECT_EVENT_ACCEPTED' | 'STRIPE_CONNECT_EVENT_ALREADY_RECEIVED';
};

/**
 * Secure ingress for Stripe Connect events.
 *
 * Connect events have a different lifecycle from the DZ23 SaaS subscription
 * events. Until the marketplace ledger/transfer handlers are implemented,
 * this service verifies and durably records the event without claiming that a
 * payout, refund, dispute or onboarding state was applied.
 */
export class StripeConnectWebhookService {
  constructor(
    private readonly repository: BillingRepository,
    private readonly webhookSecret?: string,
  ) {}

  async process(input: StripeConnectWebhookInput): Promise<StripeConnectWebhookResult> {
    const rawBody = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(input.rawBody);
    const verification = verifyStripeSignature({
      payload: rawBody,
      signatureHeader: input.signatureHeader,
      secret: this.webhookSecret,
    });

    if (!verification.valid) {
      throw new StripeConnectWebhookError(verification.code, 'Stripe Connect webhook signature is invalid.', 400);
    }

    const parsed = parseConnectPayload(rawBody);
    const eventKey = `stripe_connect:${parsed.id}`;
    const existing = await this.repository.getWebhookEvent(eventKey);

    if (existing) {
      await this.repository.recordBillingEvent({
        id: crypto.randomUUID(),
        tenantId: 'platform',
        eventType: 'webhook_duplicate',
        status: 'processed',
        metadata: {
          provider: 'stripe_connect',
          stripeEventId: parsed.id,
          eventType: parsed.type,
          connectedAccountId: parsed.connectedAccountId,
        },
        createdAt: new Date().toISOString(),
      });
      return {
        processed: existing.status === 'processed',
        duplicate: true,
        eventId: parsed.id,
        eventType: parsed.type,
        ...(parsed.connectedAccountId ? { connectedAccountId: parsed.connectedAccountId } : {}),
        status: 'duplicate',
        reasonCode: 'STRIPE_CONNECT_EVENT_ALREADY_RECEIVED',
      };
    }

    const now = new Date().toISOString();
    await this.repository.recordWebhookEvent({
      id: crypto.randomUUID(),
      stripeEventId: eventKey,
      eventType: parsed.type,
      status: 'processed',
      payloadHash: createHash('sha256').update(rawBody).digest('hex'),
      processedAt: now,
      createdAt: input.receivedAt?.toISOString() ?? now,
    });
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: 'platform',
      eventType: 'webhook_processed',
      status: 'processed',
      metadata: {
        provider: 'stripe_connect',
        stripeEventId: parsed.id,
        eventType: parsed.type,
        connectedAccountId: parsed.connectedAccountId,
        stateApplied: false,
      },
      createdAt: now,
    });

    return {
      processed: true,
      duplicate: false,
      eventId: parsed.id,
      eventType: parsed.type,
      ...(parsed.connectedAccountId ? { connectedAccountId: parsed.connectedAccountId } : {}),
      status: 'processed',
      reasonCode: 'STRIPE_CONNECT_EVENT_ACCEPTED',
    };
  }
}

export class StripeConnectWebhookError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = 'StripeConnectWebhookError';
  }
}

function parseConnectPayload(rawBody: Buffer): { id: string; type: string; connectedAccountId?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new StripeConnectWebhookError('STRIPE_CONNECT_WEBHOOK_INVALID_PAYLOAD', 'Stripe Connect webhook payload is invalid.', 400);
  }

  if (!isRecord(parsed) || typeof parsed.id !== 'string' || typeof parsed.type !== 'string') {
    throw new StripeConnectWebhookError('STRIPE_CONNECT_WEBHOOK_INVALID_PAYLOAD', 'Stripe Connect webhook payload is invalid.', 400);
  }

  const account = parsed.account;
  return {
    id: parsed.id,
    type: parsed.type,
    ...(typeof account === 'string' ? { connectedAccountId: account } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
