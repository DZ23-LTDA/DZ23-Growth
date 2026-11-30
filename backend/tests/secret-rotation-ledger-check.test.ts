import { describe, expect, it } from 'vitest';

import { evaluateRotationLedger } from '../scripts/secret-rotation-ledger-check.js';

const required = ['core', 'stripe'] as const;
const base = { actorId: null, rotatedAt: null, attestedAt: null, expiresAt: null, evidenceRef: null, revocationEvidenceRef: null, validationState: null, validationEvidenceRef: null } as const;

describe('persistent secret rotation release gate', () => {
  it('passes only when every explicit runtime scope is provider verified', async () => {
    const result = await evaluateRotationLedger(required, async () => [
      { ...base, scope: 'core', status: 'provider_verified' },
      { ...base, scope: 'stripe', status: 'provider_verified' },
    ], new Date('2026-08-03T12:00:00.000Z'));
    expect(result.ok).toBe(true);
    expect(result.requiredScopes).toEqual(['core', 'stripe']);
    expect(JSON.stringify(result)).not.toContain('fingerprint');
  });

  it.each(['missing', 'expired', 'version_changed', 'operator_attested'] as const)('fails closed for %s evidence', async (status) => {
    const result = await evaluateRotationLedger(required, async () => [
      { ...base, scope: 'core', status },
      { ...base, scope: 'stripe', status: 'provider_verified' },
    ]);
    expect(result.ok).toBe(false);
    expect(result.issues).toContainEqual({ code: `SECRET_ROTATION_LEDGER_${status.toUpperCase()}`, scope: 'core' });
  });

  it('fails when the repository omits a required explicit scope', async () => {
    const result = await evaluateRotationLedger(required, async () => [{ ...base, scope: 'core', status: 'provider_verified' }]);
    expect(result.ok).toBe(false);
    expect(result.issues).toContainEqual({ code: 'SECRET_ROTATION_LEDGER_SCOPE_MISSING', scope: 'stripe' });
  });
});
