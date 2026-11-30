import { rotationVerifierScopes } from './rotation-verifier.contracts.js';

import type { RotationVerifierAdapter, RotationVerifierScope, RotationVerifierScopeDefinition } from './rotation-verifier.contracts.js';

const requiredAdapters: Record<RotationVerifierScope, readonly string[]> = {
  core: ['core-postgres-app', 'core-postgres-scheduler', 'core-redis', 'core-minio', 'core-jwt', 'core-internal-token'],
  stripe: ['stripe-provider'],
  'meta-whatsapp': ['meta-whatsapp-provider'],
  evolution: ['evolution-provider'],
  'ai-providers': ['ai-providers-runtime'],
  oauth: ['oauth-providers'],
  email: ['email-provider'],
  qdrant: ['qdrant-provider'],
  observability: ['observability-providers'],
  'web-push': ['web-push-runtime'],
};

export const rotationVerifierScopeRegistry: readonly RotationVerifierScopeDefinition[] = rotationVerifierScopes.map((scope) => ({ scope, requiredAdapterIds: requiredAdapters[scope] }));

export class RotationVerifierRegistry {
  private readonly adapters = new Map<string, RotationVerifierAdapter>();

  register(adapter: RotationVerifierAdapter): void {
    if (!rotationVerifierScopes.includes(adapter.scope)) throw new Error('ROTATION_VERIFIER_SCOPE_UNSUPPORTED');
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(adapter.id)) throw new Error('ROTATION_VERIFIER_ADAPTER_ID_INVALID');
    if (this.adapters.has(adapter.id)) throw new Error('ROTATION_VERIFIER_ADAPTER_DUPLICATE');
    this.adapters.set(adapter.id, adapter);
  }

  resolve(scope: RotationVerifierScope): readonly RotationVerifierAdapter[] {
    const definition = rotationVerifierScopeRegistry.find((entry) => entry.scope === scope);
    if (!definition) throw new Error('ROTATION_VERIFIER_SCOPE_UNSUPPORTED');
    const adapters = definition.requiredAdapterIds.map((id) => this.adapters.get(id));
    if (adapters.some((adapter) => !adapter)) throw new Error('ROTATION_VERIFIER_SCOPE_INCOMPLETE');
    return adapters as RotationVerifierAdapter[];
  }
}
