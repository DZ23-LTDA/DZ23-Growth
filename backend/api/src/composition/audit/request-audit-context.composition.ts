import {
  buildRequestSecurityContext,
  toAuditContext,
} from '../../security/index.js';

import type { FastifyRequest } from 'fastify';
import type { AuditRequestContext } from '../../security/index.js';
import type { TenantContext } from '../../tenant/index.js';

export function createAuditContextFromRequest(
  request: FastifyRequest,
  tenantContext?: TenantContext,
): AuditRequestContext {
  const auditContext = toAuditContext(buildRequestSecurityContext(request));

  if (!tenantContext) {
    return auditContext;
  }

  return {
    ...auditContext,
    tenantContext: {
      tenantId: tenantContext.identity.tenantId,
      ...(tenantContext.identity.companyId ? { companyId: tenantContext.identity.companyId } : {}),
      scope: tenantContext.scope,
      source: tenantContext.source,
    },
  };
}
