import { describe, expect, it } from 'vitest';

import { assertTenantWideReadAllowed } from '../api/src/database/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';

// F0-B7 (auditoria DeepSeek da C4b): papel vazio ('' ou só espaços) não passa como "sem papel"
// na leitura do inquilino inteiro; só papel de inquilino/plataforma (ou contexto de sistema sem
// papel nenhum) lê tudo.
function contextWithRole(role: string | undefined) {
  return createTenantContext({
    identity: { tenantId: 'tenant-1', companyId: 'company-x', actorId: 'actor-1', ...(role === undefined ? {} : { actorRole: role as never }) },
    scope: 'company',
    source: 'authenticated_actor',
    policy: { allowedCompanyIds: ['company-x'] },
  });
}

describe('leitura do inquilino inteiro com papel vazio (F0-B7)', () => {
  it.each(['', '   '])('papel %j é recusado', (role) => {
    expect(() => assertTenantWideReadAllowed(contextWithRole(role))).toThrowError(expect.objectContaining({ code: 'TENANT_WIDE_READ_ROLE_REQUIRED' }));
  });

  it('papel de inquilino continua lendo', () => {
    expect(() => assertTenantWideReadAllowed(contextWithRole('tenant_owner'))).not.toThrow();
  });
});
