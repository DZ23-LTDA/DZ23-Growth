import { createAuditContextFromRequest } from '../audit/index.js';
import {
  applyTenantContextToInput,
  createTenantContextFromRequest,
} from '../tenant/index.js';
import { RequestSofiaForgetUseCase } from '../../ai/sofia/index.js';

import type { FastifyRequest } from 'fastify';
import type {
  SofiaForgetAuditRepository,
  SofiaForgetExecutor,
  SofiaForgetIdempotencyRepository,
  SofiaForgetRequest,
  SofiaForgetResult,
} from '../../ai/sofia/index.js';
import type { AuthorizeSofiaForgetUseCase } from '../../ai/sofia/index.js';
import type { AuditRequestContext } from '../../security/index.js';
import type { TenantContext } from '../../tenant/index.js';

export type SofiaForgetUseCaseExecutable = {
  execute(input: SofiaForgetRequest): Promise<SofiaForgetResult>;
};

export type RequestScopedSofiaForgetUseCase = {
  readonly auditContext: AuditRequestContext;
  readonly tenantContext: TenantContext;
  execute(input: Omit<SofiaForgetRequest, 'auditContext' | 'tenantContext'>): Promise<SofiaForgetResult>;
};

export type SofiaForgetCompositionDependencies =
  | { useCase: SofiaForgetUseCaseExecutable }
  | {
      auditRepository: SofiaForgetAuditRepository;
      authorization?: AuthorizeSofiaForgetUseCase;
      idempotencyRepository?: SofiaForgetIdempotencyRepository;
      executor?: SofiaForgetExecutor;
    };

export function createSofiaForgetUseCaseForRequest(
  request: FastifyRequest,
  dependencies: SofiaForgetCompositionDependencies,
): RequestScopedSofiaForgetUseCase {
  const tenantContext = createTenantContextFromRequest(request);
  const auditContext = createAuditContextFromRequest(request, tenantContext);
  const useCase = 'useCase' in dependencies
    ? dependencies.useCase
    : new RequestSofiaForgetUseCase(
        dependencies.auditRepository,
        dependencies.authorization,
        dependencies.idempotencyRepository,
        dependencies.executor,
      );

  return {
    auditContext,
    tenantContext,
    execute(input) {
      return useCase.execute({
        ...applyTenantContextToInput(tenantContext, input),
        auditContext,
        tenantContext,
      });
    },
  };
}
