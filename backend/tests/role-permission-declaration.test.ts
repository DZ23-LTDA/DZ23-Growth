import { describe, expect, it } from 'vitest';

import { permissionsForRole } from '../api/src/routes/auth/public-auth.handlers.js';
import { RbacPolicyEvaluator, COMPANY_ROLE_PERMISSIONS } from '../api/src/security/rbac/index.js';

import type { Permission } from '../api/src/security/index.js';
import type { AuthenticatedActor } from '../api/src/security/rbac/rbac.types.js';

/**
 * The login tells the browser which permissions the session holds. The RBAC
 * evaluator decides what it may actually do. These were written as two separate
 * lists and drifted: an operator's token declared five read-only permissions
 * while the evaluator accepted eight, workspace:data:write and storage:upload
 * among them. A token that understates its own power is still a token that
 * misleads everything reading it.
 */

const ALL: Permission[] = [
  'platform:admin', 'platform:read', 'user:read:self', 'company:read',
  'billing:read', 'billing:manage', 'workspace:data:read', 'workspace:data:write',
  'storage:upload', 'storage:read', 'storage:delete', 'ai:memory:index',
  'ai:memory:read', 'sofia:memory:index', 'sofia:memory:read',
  'sofia:forget:memory_document', 'sofia:forget:customer', 'sofia:forget:conversation',
];

function actuallyAllowed(role: 'manager' | 'operator' | 'viewer'): Permission[] {
  const evaluator = new RbacPolicyEvaluator();
  const actor: AuthenticatedActor = {
    id: 'user-1', role, tenantId: 'tenant-1', companyId: 'company-1', companyIds: ['company-1'],
  };
  return ALL.filter((permission) =>
    evaluator.evaluate(actor, permission, { tenantId: 'tenant-1', companyId: 'company-1' }).allowed);
}

describe('what the token declares and what the evaluator enforces', () => {
  it.each(['manager', 'operator', 'viewer'] as const)('agrees for %s', (role) => {
    const declared = [...permissionsForRole(role)].sort();
    const enforced = [...actuallyAllowed(role)].sort();

    expect(declared).toEqual(enforced);
  });

  it('gives an accountant and a lawyer the token their actor role really holds', () => {
    // Both map to the operator actor role in authenticate-user.use-case.ts, so a
    // token built from the membership role alone used to come back empty.
    expect([...permissionsForRole('accountant')].sort()).toEqual([...COMPANY_ROLE_PERMISSIONS.operator].sort());
    expect([...permissionsForRole('lawyer')].sort()).toEqual([...COMPANY_ROLE_PERMISSIONS.operator].sort());
  });

  it('compared a real permission set, so an empty list cannot pass', () => {
    expect(actuallyAllowed('operator').length).toBeGreaterThan(4);
    expect(actuallyAllowed('manager').length).toBeGreaterThan(actuallyAllowed('operator').length);
  });

  it('lets a viewer read, and nothing more', () => {
    // The evaluator had no viewer branch, so a role named "somente leitura"
    // could not read anything while its token claimed three permissions.
    const allowed = actuallyAllowed('viewer');

    expect(allowed).toContain('workspace:data:read');
    expect(allowed).toContain('company:read');
    expect(allowed).not.toContain('workspace:data:write');
    expect(allowed).not.toContain('storage:upload');
    expect(allowed).not.toContain('billing:read');
  });
});
