import {
  IndexMemoryDocumentUseCase,
  SearchMemoryUseCase,
  redactAiMemoryMetadata,
} from '../../memory/index.js';
import {
  InMemorySofiaForgetAuditRepository,
  InMemorySofiaForgetIdempotencyRepository,
  RequestSofiaForgetUseCase,
} from '../forget/index.js';
import { isValidSofiaScore, validateSofiaRemember, validateSofiaSearch } from '../policies/sofia-memory-policy.js';
import {
  assertTenantContextMatchesInput,
  createTenantContext,
  tenantRuntimeScope,
} from '../../../tenant/index.js';

import type {
  AiMemoryAuditService,
  EmbeddingProvider,
  QdrantMemoryService,
} from '../../memory/index.js';
import type {
  SofiaForgetAuditRepository,
  SofiaForgetIdempotencyRepository,
  SofiaForgetRequest,
  SofiaForgetResult,
} from '../forget/index.js';
import type {
  SofiaMemoryHealth,
  SofiaMemoryInput,
  SofiaMemoryResult,
  SofiaMemorySearchInput,
  SofiaMemorySource,
} from './sofia-memory.types.js';
import type { TenantContext } from '../../../tenant/index.js';

export class SofiaMemoryEngine {
  constructor(
    private readonly memory: QdrantMemoryService,
    private readonly embeddings: EmbeddingProvider,
    private readonly audit: AiMemoryAuditService,
    private readonly forgetAudit: SofiaForgetAuditRepository = new InMemorySofiaForgetAuditRepository(),
    private readonly forgetIdempotency: SofiaForgetIdempotencyRepository = new InMemorySofiaForgetIdempotencyRepository(),
  ) {}

  async remember(input: SofiaMemoryInput): Promise<SofiaMemoryResult> {
    let tenantContext = input.tenantContext;
    let effectiveInput = input;

    if (tenantContext) {
      assertTenantContextMatchesInput(tenantContext, input);
      effectiveInput = applyTenantRuntime(input, tenantContext);
    }

    const policy = validateSofiaRemember(effectiveInput);

    if (!policy.allowed) {
      throw new SofiaMemoryPolicyError(policy.code, policy.reason);
    }

    tenantContext ??= createSofiaTenantContext(effectiveInput.tenantId, effectiveInput.companyId);
    assertTenantContextMatchesInput(tenantContext, effectiveInput);
    effectiveInput = applyTenantRuntime(effectiveInput, tenantContext);
    const repository = await this.audit.getRepository();
    const useCase = new IndexMemoryDocumentUseCase(this.memory, this.embeddings, repository);
    const result = await useCase.execute({
      tenantId: effectiveInput.tenantId,
      ...(effectiveInput.companyId ? { companyId: effectiveInput.companyId } : {}),
      ...(effectiveInput.userId ? { userId: effectiveInput.userId } : {}),
      ...(effectiveInput.requestId ? { requestId: effectiveInput.requestId } : {}),
      module: policy.module,
      content: policy.content ?? effectiveInput.content,
      metadata: policy.metadata,
      ...(effectiveInput.sensitivity ? { sensitivity: effectiveInput.sensitivity } : {}),
      ...(typeof effectiveInput.explicitAllowRestricted === 'boolean' ? { allowRestricted: effectiveInput.explicitAllowRestricted } : {}),
      ...(effectiveInput.id ? { id: effectiveInput.id } : {}),
      tenantContext,
    });

    return {
      memoryDocumentId: result.memoryDocumentId,
      collectionName: result.collectionName,
      source: sourceFromInput(effectiveInput, policy.module, result.memoryDocumentId, result.collectionName),
      metadata: redactAiMemoryMetadata(policy.metadata),
    };
  }

  async search(input: SofiaMemorySearchInput): Promise<SofiaMemoryResult[]> {
    let tenantContext = input.tenantContext;
    let effectiveInput = input;

    if (tenantContext) {
      assertTenantContextMatchesInput(tenantContext, input);
      effectiveInput = applyTenantRuntime(input, tenantContext);
    }

    const policy = validateSofiaSearch(effectiveInput);

    if (!policy.allowed) {
      throw new SofiaMemoryPolicyError(policy.code, policy.reason);
    }

    tenantContext ??= createSofiaTenantContext(effectiveInput.tenantId, effectiveInput.companyId);
    assertTenantContextMatchesInput(tenantContext, effectiveInput);
    effectiveInput = applyTenantRuntime(effectiveInput, tenantContext);
    const repository = await this.audit.getRepository();
    const useCase = new SearchMemoryUseCase(this.memory, this.embeddings, repository);
    const results = await useCase.execute({
      tenantId: effectiveInput.tenantId,
      ...(effectiveInput.companyId ? { companyId: effectiveInput.companyId } : {}),
      ...(effectiveInput.userId ? { userId: effectiveInput.userId } : {}),
      ...(effectiveInput.requestId ? { requestId: effectiveInput.requestId } : {}),
      module: policy.module,
      query: policy.query ?? effectiveInput.query,
      ...(typeof effectiveInput.topK === 'number' ? { topK: effectiveInput.topK } : {}),
      ...(typeof effectiveInput.scoreThreshold === 'number' ? { scoreThreshold: effectiveInput.scoreThreshold } : {}),
      tenantContext,
    });

    return results
      .filter((result) => isValidSofiaScore(result.score))
      .map((result) => ({
        memoryDocumentId: result.id,
        content: result.content,
        score: result.score,
        source: sourceFromInput(effectiveInput, policy.module, result.id),
        metadata: redactAiMemoryMetadata(result.metadata),
        documentKey: result.documentKey ?? result.id,
      }));
  }

  async forget(input: string | SofiaForgetRequest): Promise<SofiaForgetResult> {
    const request = typeof input === 'string'
      ? {
          tenantId: 'unknown',
          scope: 'memory_document' as const,
          documentId: input,
        }
      : input;
    const useCase = new RequestSofiaForgetUseCase(this.forgetAudit, undefined, this.forgetIdempotency);

    return useCase.execute(request);
  }

  async health(): Promise<SofiaMemoryHealth> {
    const checkedAt = new Date().toISOString();

    try {
      const [aiMemory, audit] = await Promise.all([
        this.memory.health(),
        this.audit.health(),
      ]);
      const status = aiMemory.status === 'connected'
        ? audit.status === 'unavailable' ? 'degraded' : 'connected'
        : 'disconnected';

      return {
        status,
        aiMemoryStatus: aiMemory.status,
        auditStatus: audit.status,
        checkedAt,
        ...(aiMemory.error ? { error: aiMemory.error } : {}),
      };
    } catch {
      return {
        status: 'disconnected',
        aiMemoryStatus: 'unknown',
        auditStatus: 'unknown',
        checkedAt,
        error: 'SOFIA_MEMORY_HEALTH_UNAVAILABLE',
      };
    }
  }
}

function createSofiaTenantContext(tenantId: string, companyId?: string): TenantContext {
  return createTenantContext({
    identity: {
      tenantId,
      ...(companyId ? { companyId } : {}),
    },
    scope: companyId ? 'company' : 'tenant',
    source: 'request_context',
    policy: {
      allowedCompanyIds: companyId ? [companyId] : [],
    },
  });
}

function applyTenantRuntime<TInput extends SofiaMemoryInput | SofiaMemorySearchInput>(
  input: TInput,
  tenantContext: TenantContext,
): TInput {
  const tenantScope = tenantRuntimeScope(tenantContext);

  return {
    ...input,
    tenantId: tenantScope.tenantId,
    ...(tenantScope.companyId ? { companyId: tenantScope.companyId } : {}),
    tenantContext,
  };
}

export class SofiaMemoryPolicyError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SofiaMemoryPolicyError';
  }
}

function sourceFromInput(
  input: SofiaMemoryInput | SofiaMemorySearchInput,
  module: SofiaMemorySource['module'],
  memoryDocumentId?: string,
  collectionName?: string,
): SofiaMemorySource {
  return {
    type: 'ai-memory',
    tenantId: input.tenantId,
    ...(input.companyId ? { companyId: input.companyId } : {}),
    module,
    scope: input.scope ?? 'module',
    ...(memoryDocumentId ? { memoryDocumentId } : {}),
    ...(collectionName ? { collectionName } : {}),
  };
}
