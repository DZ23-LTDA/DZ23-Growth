import { desc, eq } from 'drizzle-orm';

import { secretRotationAttestations, secretRotationProviderVerificationComponents, secretRotationProviderVerifications } from './rotation-attestation.schema.js';

import type { DatabaseService } from '../../database/index.js';
import type { RotationAttestationRecord, RotationAttestationRepository, RotationAttestationScope } from './rotation-attestation.types.js';

export class DrizzleRotationAttestationRepository implements RotationAttestationRepository {
  constructor(private readonly database: DatabaseService) {}

  async insert(record: RotationAttestationRecord): Promise<void> {
    await this.database.getClient().insert(secretRotationAttestations).values(record).execute();
  }

  async findLatest(scope: RotationAttestationScope): Promise<RotationAttestationRecord | undefined> {
    const rows = await this.database.getClient().select().from(secretRotationAttestations)
      .where(eq(secretRotationAttestations.scope, scope))
      .orderBy(desc(secretRotationAttestations.attestedAt)).limit(1).execute();
    const record = rows[0];
    if (!record) return undefined;
    const verifications = await this.database.getClient().select().from(secretRotationProviderVerifications)
      .where(eq(secretRotationProviderVerifications.attestationId, record.id)).limit(1).execute();
    const verification = verifications[0];
    const components = verification
      ? await this.database.getClient().select({
          componentKey: secretRotationProviderVerificationComponents.componentKey,
          providerAccountHash: secretRotationProviderVerificationComponents.providerAccountHash,
          evidenceSha256: secretRotationProviderVerificationComponents.evidenceSha256,
          outcome: secretRotationProviderVerificationComponents.outcome,
        }).from(secretRotationProviderVerificationComponents)
          .where(eq(secretRotationProviderVerificationComponents.verificationId, verification.id)).execute()
      : [];
    return {
      ...record,
      scope: record.scope as RotationAttestationScope,
      validationState: record.validationState as RotationAttestationRecord['validationState'],
      ...(verification ? { providerVerification: {
        id: verification.id,
        verifierId: verification.verifierId,
        verificationMethod: verification.verificationMethod as 'provider_api' | 'provider_webhook',
        providerEventSha256: verification.providerEventSha256,
        receiptSha256: verification.receiptSha256,
        receiptSignature: verification.receiptSignature,
        signatureAlgorithm: verification.signatureAlgorithm as 'ECDSA_SHA_256',
        signingKeyId: verification.signingKeyId,
        runId: verification.runId,
        sourceCommit: verification.sourceCommit,
        imageDigest: verification.imageDigest,
        verifiedAt: verification.verifiedAt,
        components: components.map((component) => ({ ...component, outcome: component.outcome as 'verified' })),
      } } : {}),
    };
  }
}
