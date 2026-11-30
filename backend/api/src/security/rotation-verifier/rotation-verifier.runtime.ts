import { createHash, createHmac } from 'node:crypto';

import type { RotationVerifierAdapter, RotationVerifierContext, RotationVerifierProbeEvidence, RotationVerifierResult, RotationVerifierScope } from './rotation-verifier.contracts.js';

const sha256Pattern = /^[0-9a-f]{64}$/u;

export abstract class BoundedRotationVerifierAdapter implements RotationVerifierAdapter {
  abstract readonly id: string;
  abstract readonly scope: RotationVerifierScope;
  abstract readonly componentKeys: readonly string[];
  abstract readonly providerAccountHash: string;
  protected abstract probe(signal: AbortSignal, context: RotationVerifierContext): Promise<string | RotationVerifierProbeEvidence>;

  async verify(context: RotationVerifierContext): Promise<RotationVerifierResult> {
    assertContext(context);
    const startedAt = Date.now();
    const controller = new AbortController();
    const onAbort = () => controller.abort(context.signal?.reason);
    context.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('ROTATION_VERIFIER_TIMEOUT')), context.timeoutMs);
    try {
      if (context.signal?.aborted) return result(this, context, 'cancelled', 'ROTATION_VERIFIER_CANCELLED', startedAt);
      const evidence = await Promise.race([this.probe(controller.signal, context), rejectWhenAborted(controller.signal)]);
      if (controller.signal.aborted) {
        return result(this, context, context.signal?.aborted ? 'cancelled' : 'timeout', context.signal?.aborted ? 'ROTATION_VERIFIER_CANCELLED' : 'ROTATION_VERIFIER_TIMEOUT', startedAt);
      }
      const normalized = typeof evidence === 'string' ? { code: evidence } : evidence;
      return result(this, context, 'verified', normalized.code, startedAt, normalized);
    } catch {
      const aborted = controller.signal.aborted;
      return result(this, context, aborted ? (context.signal?.aborted ? 'cancelled' : 'timeout') : 'failed', aborted ? (context.signal?.aborted ? 'ROTATION_VERIFIER_CANCELLED' : 'ROTATION_VERIFIER_TIMEOUT') : `${this.id.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}_FAILED`, startedAt);
    } finally {
      clearTimeout(timer);
      context.signal?.removeEventListener('abort', onAbort);
    }
  }
}

function rejectWhenAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('ROTATION_VERIFIER_ABORTED'));
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason ?? new Error('ROTATION_VERIFIER_ABORTED')), { once: true });
  });
}

function assertContext(context: RotationVerifierContext): void {
  if (!sha256Pattern.test(context.runIdHash) || !sha256Pattern.test(context.expectedVersionHash)) throw new Error('ROTATION_VERIFIER_CONTEXT_HASH_INVALID');
  if (!/^[0-9a-f]{7,40}$/u.test(context.expectedSourceCommit)) throw new Error('ROTATION_VERIFIER_SOURCE_COMMIT_INVALID');
  if (!Number.isInteger(context.timeoutMs) || context.timeoutMs < 100 || context.timeoutMs > 30_000) throw new Error('ROTATION_VERIFIER_TIMEOUT_INVALID');
  if (!Number.isFinite(context.attestedAt.getTime()) || context.attestedAt > context.checkedAt) throw new Error('ROTATION_VERIFIER_ATTESTED_AT_INVALID');
  if (!Number.isFinite(context.checkedAt.getTime())) throw new Error('ROTATION_VERIFIER_CHECKED_AT_INVALID');
}

function result(adapter: RotationVerifierAdapter, context: RotationVerifierContext, status: RotationVerifierResult['status'], code: string, startedAt: number, evidence?: RotationVerifierProbeEvidence): RotationVerifierResult {
  const durationMs = Math.max(0, Date.now() - startedAt);
  const evidenceHash = createHash('sha256').update(JSON.stringify({ adapterId: adapter.id, scope: adapter.scope, status, code, runIdHash: context.runIdHash, expectedVersionHash: context.expectedVersionHash, expectedSourceCommit: context.expectedSourceCommit, attestedAt: context.attestedAt.toISOString(), checkedAt: context.checkedAt.toISOString(), evidenceMaterialHash: evidence?.evidenceMaterialHash ?? null })).digest('hex');
  return {
    adapterId: adapter.id, scope: adapter.scope, status, code, evidenceHash,
    checkedAt: context.checkedAt.toISOString(), durationMs,
    componentKeys: adapter.componentKeys,
    providerAccountHash: evidence?.providerAccountHash ?? adapter.providerAccountHash,
  };
}

export function hashRotationVerifierAccount(identity: string): string {
  const normalized = identity.trim().toLowerCase();
  if (!normalized) throw new Error('ROTATION_VERIFIER_ACCOUNT_IDENTITY_REQUIRED');
  // Provider account values are stable identifiers, not user passwords. A
  // domain-separated HMAC keeps those identifiers out of receipts while
  // preventing this pseudonym from being confused with password storage.
  return createHmac('sha256', 'dz23:rotation-verifier:account-pseudonym:v1')
    .update(normalized)
    .digest('hex');
}
