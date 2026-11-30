import {
  createIndexMemoryUseCaseForRequest,
  createSearchMemoryUseCaseForRequest,
} from '../../../composition/index.js';
import { applyInternalRoutePolicy, internalSuccess } from '../internal-route.helpers.js';
import {
  internalAiMemoryIndexPolicy,
  internalAiMemorySearchPolicy,
} from './internal-ai-memory.policies.js';
import {
  internalAiMemoryIndexSchema,
  internalAiMemorySearchSchema,
} from './internal-ai-memory.schemas.js';

import type { FastifyRequest } from 'fastify';
import type {
  IndexMemoryCompositionDependencies,
  RequestScopedIndexMemoryUseCase,
  RequestScopedSearchMemoryUseCase,
  SearchMemoryCompositionDependencies,
} from '../../../composition/index.js';
import type { SuccessResponse } from '../../../core/responses.js';
import type {
  AiMemorySearchResult,
  IndexMemoryDocumentInput,
  IndexMemoryDocumentResult,
  SearchMemoryInput,
} from '../../../ai/memory/index.js';

export type InternalAiMemoryIndexHandlerDependencies = {
  useCaseDependencies: IndexMemoryCompositionDependencies;
  createUseCaseForRequest?: (
    request: FastifyRequest,
    dependencies: IndexMemoryCompositionDependencies,
  ) => RequestScopedIndexMemoryUseCase;
};

export type InternalAiMemorySearchHandlerDependencies = {
  useCaseDependencies: SearchMemoryCompositionDependencies;
  createUseCaseForRequest?: (
    request: FastifyRequest,
    dependencies: SearchMemoryCompositionDependencies,
  ) => RequestScopedSearchMemoryUseCase;
};

export async function handleInternalAiMemoryIndex(
  request: FastifyRequest,
  dependencies: InternalAiMemoryIndexHandlerDependencies,
): Promise<SuccessResponse<IndexMemoryDocumentResult>> {
  const body = internalAiMemoryIndexSchema.parse(request.body);
  applyInternalRoutePolicy(request, internalAiMemoryIndexPolicy);
  const useCase = (dependencies.createUseCaseForRequest ?? createIndexMemoryUseCaseForRequest)(
    request,
    dependencies.useCaseDependencies,
  );
  const result = await useCase.execute(toIndexMemoryInput(body, useCase.tenantContext.identity));

  return internalSuccess(request, result);
}

export async function handleInternalAiMemorySearch(
  request: FastifyRequest,
  dependencies: InternalAiMemorySearchHandlerDependencies,
): Promise<SuccessResponse<AiMemorySearchResult[]>> {
  const body = internalAiMemorySearchSchema.parse(request.body);
  applyInternalRoutePolicy(request, internalAiMemorySearchPolicy);
  const useCase = (dependencies.createUseCaseForRequest ?? createSearchMemoryUseCaseForRequest)(
    request,
    dependencies.useCaseDependencies,
  );
  const result = await useCase.execute(toSearchMemoryInput(body, useCase.tenantContext.identity));

  return internalSuccess(request, result);
}

function toIndexMemoryInput(
  body: ReturnType<typeof internalAiMemoryIndexSchema.parse>,
  tenant: { tenantId: string; companyId?: string },
): Omit<IndexMemoryDocumentInput, 'auditContext' | 'tenantContext'> {
  const companyId = body.companyId ?? tenant.companyId;

  return {
    tenantId: body.tenantId,
    module: body.module,
    content: body.content,
    ...(companyId ? { companyId } : {}),
    ...(body.metadata ? { metadata: body.metadata } : {}),
    ...(body.sensitivity ? { sensitivity: body.sensitivity } : {}),
    ...(typeof body.allowRestricted === 'boolean' ? { allowRestricted: body.allowRestricted } : {}),
    ...(body.id ? { id: body.id } : {}),
  };
}

function toSearchMemoryInput(
  body: ReturnType<typeof internalAiMemorySearchSchema.parse>,
  tenant: { tenantId: string; companyId?: string },
): Omit<SearchMemoryInput, 'auditContext' | 'tenantContext'> {
  const companyId = body.companyId ?? tenant.companyId;

  return {
    tenantId: body.tenantId,
    module: body.module,
    query: body.query,
    ...(companyId ? { companyId } : {}),
    ...(typeof body.topK === 'number' ? { topK: body.topK } : {}),
    ...(typeof body.scoreThreshold === 'number' ? { scoreThreshold: body.scoreThreshold } : {}),
  };
}
