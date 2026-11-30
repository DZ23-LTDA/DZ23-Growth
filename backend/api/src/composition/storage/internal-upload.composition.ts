import { createAuditContextFromRequest } from '../audit/index.js';
import {
  applyTenantContextToInput,
  createTenantContextFromRequest,
} from '../tenant/index.js';
import { InternalUploadUseCase, ObjectKeyBuilder } from '../../storage/index.js';

import type { FastifyRequest } from 'fastify';
import type {
  InternalUploadInput,
  InternalUploadResult,
  StorageAuditRepository,
  StorageService,
} from '../../storage/index.js';
import type { AuditRequestContext } from '../../security/index.js';
import type { TenantContext } from '../../tenant/index.js';

export type InternalUploadUseCaseExecutable = {
  execute(input: InternalUploadInput): Promise<InternalUploadResult>;
};

export type RequestScopedInternalUploadUseCase = {
  readonly auditContext: AuditRequestContext;
  readonly tenantContext: TenantContext;
  execute(input: Omit<InternalUploadInput, 'auditContext' | 'tenantContext'>): Promise<InternalUploadResult>;
};

export type InternalUploadCompositionDependencies =
  | { useCase: InternalUploadUseCaseExecutable }
  | {
      storage: StorageService;
      objectKeyBuilder?: ObjectKeyBuilder;
      auditRepository?: StorageAuditRepository;
    };

export function createInternalUploadUseCaseForRequest(
  request: FastifyRequest,
  dependencies: InternalUploadCompositionDependencies,
): RequestScopedInternalUploadUseCase {
  const tenantContext = createTenantContextFromRequest(request);
  const auditContext = createAuditContextFromRequest(request, tenantContext);
  const useCase = 'useCase' in dependencies
    ? dependencies.useCase
    : new InternalUploadUseCase(
        dependencies.storage,
        dependencies.objectKeyBuilder ?? new ObjectKeyBuilder(),
        dependencies.auditRepository,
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
