import { randomUUID } from 'node:crypto';

import { providerWebhookEvidence } from './provider-webhook-evidence.schema.js';

import type { DatabaseService } from '../../database/index.js';

export const providerWebhookEvidenceScopes = ['meta-whatsapp', 'evolution'] as const;
export type ProviderWebhookEvidenceScope = typeof providerWebhookEvidenceScopes[number];
export type ProviderWebhookCredentialSource = 'runtime_env' | 'managed_connection';

export interface ProviderWebhookEvidenceInput {
  scope: ProviderWebhookEvidenceScope;
  credentialKey: string;
  credentialSource: ProviderWebhookCredentialSource;
  authenticationMethod: 'challenge_token' | 'hmac_sha256' | 'shared_secret_header' | 'signed_dispatch';
  payloadHash: string;
  requestIdHash: string;
  verifiedAt: Date;
}
export interface ProviderWebhookEvidenceRecorder {
  record(input: ProviderWebhookEvidenceInput): Promise<void>;
}

export class DrizzleProviderWebhookEvidenceRecorder implements ProviderWebhookEvidenceRecorder {
  constructor(private readonly database: DatabaseService) {}

  async record(input: ProviderWebhookEvidenceInput): Promise<void> {
    await this.database.getClient().insert(providerWebhookEvidence).values({
      id: randomUUID(),
      ...input,
    }).onConflictDoNothing();
  }
}

export class InMemoryProviderWebhookEvidenceRecorder implements ProviderWebhookEvidenceRecorder {
  readonly records: ProviderWebhookEvidenceInput[] = [];

  async record(input: ProviderWebhookEvidenceInput): Promise<void> {
    if (this.records.some((record) => record.scope === input.scope
      && record.credentialKey === input.credentialKey
      && record.payloadHash === input.payloadHash)) return;
    this.records.push({ ...input });
  }
}
