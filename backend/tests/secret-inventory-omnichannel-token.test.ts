import { describe, expect, it } from 'vitest';

import { secretRotationScopeRules } from '../scripts/secret-rotation-check.js';
import { createSecretRuntimeInventory } from '../scripts/secret-runtime-inventory.js';

// F0-B7 (pendência da D8b): o token próprio do worker do omnichannel entra no inventário e na
// rotação de segredos do escopo core; é exigido só quando o envio é pelo worker dedicado.
function coreEntry(env: NodeJS.ProcessEnv, key: string) {
  const core = createSecretRuntimeInventory(env).scopes.find((scope) => scope.scope === 'core');
  return core?.env.find((entry) => entry.key === key);
}

describe('OMNICHANNEL_WORKER_SERVICE_TOKEN no inventário de segredos (F0-B7)', () => {
  it('faz parte do escopo core da rotação', () => {
    const core = secretRotationScopeRules.find((rule) => rule.scope === 'core');
    expect(core?.envKeys).toContain('OMNICHANNEL_WORKER_SERVICE_TOKEN');
  });

  it('é exigido no runtime quando o envio é pelo worker dedicado', () => {
    const entry = coreEntry({ JWT_SECRET: 'x'.repeat(40), OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'dedicated' }, 'OMNICHANNEL_WORKER_SERVICE_TOKEN');
    expect(entry).toEqual({ key: 'OMNICHANNEL_WORKER_SERVICE_TOKEN', present: false, requiredForActiveRuntime: true });
  });

  it('não é exigido no modo api (a API envia)', () => {
    const entry = coreEntry({ JWT_SECRET: 'x'.repeat(40), OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'api' }, 'OMNICHANNEL_WORKER_SERVICE_TOKEN');
    expect(entry?.requiredForActiveRuntime).toBe(false);
  });
});
