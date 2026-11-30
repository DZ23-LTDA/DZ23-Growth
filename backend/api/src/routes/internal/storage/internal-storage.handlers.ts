import { createInternalUploadUseCaseForRequest } from '../../../composition/index.js';
import { applyInternalRoutePolicy, internalSuccess } from '../internal-route.helpers.js';
import { internalStorageUploadPolicy } from './internal-storage.policies.js';
import { internalStorageUploadSchema } from './internal-storage.schemas.js';

import type { FastifyRequest } from 'fastify';
import type {
  InternalUploadCompositionDependencies,
  RequestScopedInternalUploadUseCase,
} from '../../../composition/index.js';
import type { SuccessResponse } from '../../../core/responses.js';
import type { InternalUploadResult } from '../../../storage/index.js';

export type InternalStorageUploadHandlerDependencies = {
  useCaseDependencies: InternalUploadCompositionDependencies;
  loadUploadBuffer(objectBodyRef: string): Promise<Buffer | Uint8Array>;
  createUseCaseForRequest?: (
    request: FastifyRequest,
    dependencies: InternalUploadCompositionDependencies,
  ) => RequestScopedInternalUploadUseCase;
};

export async function handleInternalStorageUpload(
  request: FastifyRequest,
  dependencies: InternalStorageUploadHandlerDependencies,
): Promise<SuccessResponse<InternalUploadResult>> {
  const body = internalStorageUploadSchema.parse(request.body);
  applyInternalRoutePolicy(request, internalStorageUploadPolicy);
  const buffer = await dependencies.loadUploadBuffer(body.objectBodyRef);
  const useCase = (dependencies.createUseCaseForRequest ?? createInternalUploadUseCaseForRequest)(
    request,
    dependencies.useCaseDependencies,
  );
  const result = await useCase.execute({
    tenantId: useCase.tenantContext.identity.tenantId,
    companyId: useCase.tenantContext.identity.companyId ?? body.companyId,
    module: body.module,
    filename: body.filename,
    mimeType: body.mimeType,
    sizeBytes: body.sizeBytes,
    buffer,
    ...(body.metadata ? { metadata: body.metadata } : {}),
  });

  return internalSuccess(request, result);
}
