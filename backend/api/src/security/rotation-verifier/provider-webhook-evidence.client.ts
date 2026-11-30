import { createHash } from 'node:crypto';

import type { RotationVerifierContext } from './rotation-verifier.contracts.js';

type EvidenceRow = {
  credential_key: string;
  authentication_method: string;
  payload_hash: string;
  request_id_hash: string;
  verified_at: Date | string;
};

export interface ProviderWebhookEvidenceClient {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }>;
}
const sha256Pattern = /^[0-9a-f]{64}$/u;

export async function requireProviderWebhookEvidence(
  client: ProviderWebhookEvidenceClient,
  scope: 'meta-whatsapp' | 'evolution',
  credentialKeys: readonly string[],
  context: RotationVerifierContext,
): Promise<Array<Record<string, string>>> {
  if (credentialKeys.length === 0) return [];
  const result = await client.query<EvidenceRow>(
    `SELECT credential_key, authentication_method, payload_hash, request_id_hash, verified_at
       FROM provider_webhook_evidence
      WHERE scope = $1 AND credential_source = 'runtime_env'
        AND credential_key = ANY($2::text[])
        AND verified_at >= $3 AND verified_at <= $4
      ORDER BY verified_at DESC`,
    [scope, [...credentialKeys], context.attestedAt.toISOString(), context.checkedAt.toISOString()],
  );
  const evidence = credentialKeys.map((credentialKey) => {
    const row = result.rows.find((candidate) => candidate.credential_key === credentialKey);
    if (!row || !sha256Pattern.test(row.payload_hash) || !sha256Pattern.test(row.request_id_hash)) {
      throw new Error(`PROVIDER_WEBHOOK_EVIDENCE_MISSING_${credentialKey}`);
    }
    const verifiedAt = new Date(row.verified_at);
    if (!Number.isFinite(verifiedAt.getTime()) || verifiedAt < context.attestedAt || verifiedAt > context.checkedAt) {
      throw new Error(`PROVIDER_WEBHOOK_EVIDENCE_INVALID_${credentialKey}`);
    }
    return {
      credentialKey,
      authenticationMethod: row.authentication_method,
      payloadHash: row.payload_hash,
      requestIdHash: row.request_id_hash,
      verifiedAt: verifiedAt.toISOString(),
    };
  });
  return evidence;
}

export function hashProviderWebhookEvidence(evidence: readonly Record<string, string>[]): string {
  return createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
}
