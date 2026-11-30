import { DryRunSofiaForgetUseCase } from '../../api/src/ai/sofia/index.js';

import type {
  SofiaForgetPermission,
  SofiaForgetRequest,
  SofiaForgetScope,
} from '../../api/src/ai/sofia/index.js';

const permissionByScope: Record<SofiaForgetScope, SofiaForgetPermission> = {
  memory_document: 'sofia:forget:memory_document',
  customer: 'sofia:forget:customer',
  conversation: 'sofia:forget:conversation',
  company: 'sofia:forget:company',
  tenant: 'sofia:forget:tenant',
  module: 'sofia:forget:module',
};

export function authorizedForgetRequest(overrides: Partial<SofiaForgetRequest> = {}): SofiaForgetRequest {
  const baseAuthorization = {
    userId: 'user-1',
    tenantId: 'tenant_1',
    permissions: ['sofia:forget:memory_document'] satisfies SofiaForgetPermission[],
  };
  const base: SofiaForgetRequest = {
    tenantId: 'tenant_1',
    scope: 'memory_document',
    documentId: 'memory-1',
    idempotencyKey: 'forget-key-1',
    authorization: baseAuthorization,
  };
  const authorization = Object.prototype.hasOwnProperty.call(overrides, 'authorization')
    ? overrides.authorization
    : {
        ...baseAuthorization,
        permissions: [permissionByScope[overrides.scope ?? base.scope]],
      };
  const request: SofiaForgetRequest = {
    ...base,
    ...overrides,
    ...(authorization ? { authorization } : { authorization: undefined }),
  };
  const dryRun = new DryRunSofiaForgetUseCase().execute(request);

  return {
    ...request,
    dryRun: overrides.dryRun ?? dryRun,
  };
}
