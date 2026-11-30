import { z } from 'zod';

import { rotationAttestationScopes } from './rotation-attestation.types.js';

const ninetyDaysMs = 90 * 24 * 60 * 60 * 1_000;
const sha256 = z.string().trim().toLowerCase().regex(/^[0-9a-f]{64}$/u);
const evidenceRef = z.string().trim().min(3).max(500).superRefine((value, context) => {
  try {
    const parsed = new URL(value);
    const allowed = new Set(['https:', 'audit:', 'ticket:', 'vault:', 's3:', 'oci:']);
    if (!allowed.has(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'ROTATION_EVIDENCE_REFERENCE_UNSAFE' });
    }
  } catch {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'ROTATION_EVIDENCE_REFERENCE_INVALID' });
  }
});

export const rotationScopeSchema = z.enum(rotationAttestationScopes);
export const rotationActorIdSchema = z.string().uuid();
export const rotationAttestationBodySchema = z.object({
  rotatedAt: z.coerce.date(),
  expiresAt: z.coerce.date(),
  evidenceRef,
  evidenceSha256: sha256,
  revocationEvidenceRef: evidenceRef,
  revocationEvidenceSha256: sha256,
  validationState: z.literal('operator_attested'),
  validationEvidenceRef: evidenceRef,
  validationEvidenceSha256: sha256,
}).strict().superRefine((value, context) => {
  const refs = [value.evidenceRef, value.revocationEvidenceRef, value.validationEvidenceRef];
  const hashes = [value.evidenceSha256, value.revocationEvidenceSha256, value.validationEvidenceSha256];
  if (new Set(refs).size !== refs.length || new Set(hashes).size !== hashes.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'ROTATION_ATTESTATION_EVIDENCE_MUST_BE_DISTINCT' });
  }
});

export type RotationAttestationBody = z.infer<typeof rotationAttestationBodySchema>;

export function assertRotationAttestationTimeline(input: RotationAttestationBody, attestedAt: Date): void {
  if (input.rotatedAt.getTime() > attestedAt.getTime()) throw new Error('ROTATION_ATTESTATION_FUTURE_EVIDENCE');
  if (attestedAt.getTime() - input.rotatedAt.getTime() > ninetyDaysMs) throw new Error('ROTATION_ATTESTATION_ROTATION_TOO_OLD');
  const validityMs = input.expiresAt.getTime() - attestedAt.getTime();
  if (validityMs <= 0 || validityMs > ninetyDaysMs) throw new Error('ROTATION_ATTESTATION_VALIDITY_INVALID');
}
