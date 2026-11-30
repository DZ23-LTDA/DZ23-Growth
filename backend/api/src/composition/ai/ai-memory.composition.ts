import { createAuditContextFromRequest } from '../audit/index.js';
import {
  applyTenantContextToInput,
  createTenantContextFromRequest,
} from '../tenant/index.js';
import {
  IndexMemoryDocumentUseCase,
  SearchMemoryUseCase,
} from '../../ai/memory/index.js';

import type { FastifyRequest } from 'fastify';
import type {
  AiMemoryAuditRepository,
  AiMemorySearchResult,
  EmbeddingProvider,
  IndexMemoryDocumentInput,
  IndexMemoryDocumentResult,
  QdrantMemoryService,
  SearchMemoryInput,
} from '../../ai/memory/index.js';
import type { AuditRequestContext } from '../../security/index.js';
import type { TenantContext } from '../../tenant/index.js';

export type IndexMemoryUseCaseExecutable = {
  execute(input: IndexMemoryDocumentInput): Promise<IndexMemoryDocumentResult>;
};

export type SearchMemoryUseCaseExecutable = {
  execute(input: SearchMemoryInput): Promise<AiMemorySearchResult[]>;
};

export type RequestScopedIndexMemoryUseCase = {
  readonly auditContext: AuditRequestContext;
  readonly tenantContext: TenantContext;
  execute(input: Omit<IndexMemoryDocumentInput, 'auditContext' | 'tenantContext'>): Promise<IndexMemoryDocumentResult>;
};

export type RequestScopedSearchMemoryUseCase = {
  readonly auditContext: AuditRequestContext;
  readonly tenantContext: TenantContext;
  execute(input: Omit<SearchMemoryInput, 'auditContext' | 'tenantContext'>): Promise<AiMemorySearchResult[]>;
};

export type IndexMemoryCompositionDependencies =
  | { useCase: IndexMemoryUseCaseExecutable }
  | {
      memory: QdrantMemoryService;
      embeddings: EmbeddingProvider;
      auditRepository?: AiMemoryAuditRepository;
    };

export type SearchMemoryCompositionDependencies =
  | { useCase: SearchMemoryUseCaseExecutable }
  | {
      memory: QdrantMemoryService;
      embeddings: EmbeddingProvider;
      auditRepository?: AiMemoryAuditRepository;
    };

export function createIndexMemoryUseCaseForRequest(
  request: FastifyRequest,
  dependencies: IndexMemoryCompositionDependencies,
): RequestScopedIndexMemoryUseCase {
  const tenantContext = createTenantContextFromRequest(request);
  const auditContext = createAuditContextFromRequest(request, tenantContext);
  const useCase = 'useCase' in dependencies
    ? dependencies.useCase
    : new IndexMemoryDocumentUseCase(
        dependencies.memory,
        dependencies.embeddings,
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

export function createSearchMemoryUseCaseForRequest(
  request: FastifyRequest,
  dependencies: SearchMemoryCompositionDependencies,
): RequestScopedSearchMemoryUseCase {
  const tenantContext = createTenantContextFromRequest(request);
  const auditContext = createAuditContextFromRequest(request, tenantContext);
  const useCase = 'useCase' in dependencies
    ? dependencies.useCase
    : new SearchMemoryUseCase(
        dependencies.memory,
        dependencies.embeddings,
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
