export const rotationVerifierScopes = [
  'core', 'stripe', 'meta-whatsapp', 'evolution', 'ai-providers',
  'oauth', 'email', 'qdrant', 'observability', 'web-push',
] as const;

export type RotationVerifierScope = typeof rotationVerifierScopes[number];
export type RotationVerifierStatus = 'verified' | 'failed' | 'timeout' | 'cancelled';

export interface RotationVerifierContext {
  runIdHash: string;
  expectedVersionHash: string;
  expectedSourceCommit: string;
  attestedAt: Date;
  checkedAt: Date;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface RotationVerifierProbeEvidence {
  code: string;
  providerAccountHash?: string;
  evidenceMaterialHash?: string;
}

export interface RotationVerifierResult {
  adapterId: string;
  scope: RotationVerifierScope;
  status: RotationVerifierStatus;
  code: string;
  evidenceHash: string;
  checkedAt: string;
  durationMs: number;
  componentKeys: readonly string[];
  providerAccountHash: string;
}

export interface RotationVerifierAdapter {
  readonly id: string;
  readonly scope: RotationVerifierScope;
  readonly componentKeys: readonly string[];
  readonly providerAccountHash: string;
  verify(context: RotationVerifierContext): Promise<RotationVerifierResult>;
}

export interface RotationVerifierScopeDefinition {
  scope: RotationVerifierScope;
  requiredAdapterIds: readonly string[];
}
