import { createHash, randomUUID } from 'node:crypto';

import { metadataKeys, redactAiMemoryContent, redactAiMemoryMetadata } from '../audit/ai-memory.redaction.js';
import { belongsToMemoryOwner, memoryOwner } from '../documents/memory-owner.js';
import { safeSegment } from '../policies/collection-policy.js';
import { validateAiMemoryPolicy } from '../policies/memory-policy.js';
import {
  assertTenantContextMatchesInput,
  createTenantContext,
  tenantRuntimeScope,
} from '../../../tenant/index.js';

import type { AiMemoryAuditPayload, AiMemoryAuditRepository } from '../audit/ai-memory-audit.types.js';
import type { AuditRequestContext } from '../../../security/index.js';
import type { TenantContext } from '../../../tenant/index.js';
import type { EmbeddingProvider } from '../embeddings/embedding-provider.js';
import type { AiMemorySearchResult } from '../documents/ai-memory.types.js';
import type { QdrantMemoryService } from '../qdrant/qdrant-memory.service.js';

export type SearchMemoryInput = {
  tenantId: string;
  companyId?: string;
  userId?: string;
  requestId?: string;
  module: string;
  query: string;
  topK?: number;
  scoreThreshold?: number;
  auditContext?: AuditRequestContext;
  tenantContext?: TenantContext;
};

export class SearchMemoryUseCase {
  constructor(
    private readonly memory: QdrantMemoryService,
    private readonly embeddings: EmbeddingProvider,
    private readonly audit?: AiMemoryAuditRepository,
  ) {}

  async execute(input: SearchMemoryInput): Promise<AiMemorySearchResult[]> {
    const tenantContext = input.tenantContext ?? createUseCaseTenantContext(input.tenantId, input.companyId);
    assertTenantContextMatchesInput(tenantContext, input);
    const tenantScope = tenantRuntimeScope(tenantContext);
    const tenantId = safeSegment('tenantId', tenantScope.tenantId);
    const module = safeSegment('module', input.module);
    const effectiveInput = {
      ...input,
      tenantId: tenantScope.tenantId,
      ...(tenantScope.companyId ? { companyId: tenantScope.companyId } : {}),
      tenantContext,
    };
    const auditContext = {
      ...auditFields(effectiveInput),
      queryHash: hashQuery(effectiveInput.query),
    };
    await this.recordAudit(tenantContext, 'memory_search_requested', 'success', {
      tenantId,
      module,
      metadataKeys: [],
      ...(typeof effectiveInput.topK === 'number' ? { topK: effectiveInput.topK } : {}),
      ...(typeof effectiveInput.scoreThreshold === 'number' ? { scoreThreshold: effectiveInput.scoreThreshold } : {}),
      contentPreview: redactAiMemoryContent(effectiveInput.query).slice(0, 160),
      ...auditContext,
    });

    const policy = validateAiMemoryPolicy({ module });
    if (!policy.allowed) {
      await this.recordAudit(tenantContext, 'memory_search_failed', 'failed', {
        tenantId,
        module,
        metadataKeys: [],
        code: policy.code,
        reason: policy.reason,
        ...auditContext,
      });
      throw new Error(policy.code);
    }

    const config = this.memory.getConfig();
    const vector = await this.embeddings.embedText(redactAiMemoryContent(effectiveInput.query));
    const results = await this.memory.search(tenantId, module, vector, effectiveInput.topK ?? config.defaultTopK, effectiveInput.companyId);
    const owner = memoryOwner(tenantId, effectiveInput.companyId);
    const threshold = effectiveInput.scoreThreshold ?? config.scoreThreshold;

    const filtered = results
      // O índice já filtra; confere de novo aqui. Item sem etiqueta de empresa não volta.
      .filter((result) => result.score >= threshold && belongsToMemoryOwner(result.metadata, owner))
      .map((result) => ({
        ...result,
        content: redactAiMemoryContent(result.content),
        metadata: redactAiMemoryMetadata(result.metadata),
      }));

    await this.recordAudit(tenantContext, 'memory_search_completed', 'success', {
      tenantId,
      module,
      allowedModule: policy.module,
      sensitivity: policy.sensitivity,
      metadataKeys: [...new Set(filtered.flatMap((result) => metadataKeys(result.metadata)))].sort(),
      resultCount: filtered.length,
      topK: effectiveInput.topK ?? config.defaultTopK,
      scoreThreshold: threshold,
      ...auditContext,
    });

    return filtered;
  }

  private async recordAudit(
    tenantContext: TenantContext | undefined,
    action: 'memory_search_requested' | 'memory_search_completed' | 'memory_search_failed',
    status: 'success' | 'failed',
    payload: AiMemoryAuditPayload,
  ): Promise<void> {
    if (!this.audit) {
      return;
    }

    await this.audit.record(tenantContext, {
      id: randomUUID(),
      action,
      status,
      payload,
      occurredAt: new Date().toISOString(),
    });
  }
}

function hashQuery(query: string): string {
  return createHash('sha256').update(query).digest('hex');
}

function auditFields(
  input: Pick<SearchMemoryInput, 'auditContext' | 'companyId' | 'requestId' | 'userId'>,
): Partial<AiMemoryAuditPayload> {
  const companyId = input.companyId ?? input.auditContext?.companyId;
  const userId = input.userId ?? input.auditContext?.actorId;
  const requestId = input.requestId ?? input.auditContext?.requestId;

  return {
    ...(companyId ? { companyId } : {}),
    ...(userId ? { userId } : {}),
    ...(requestId ? { requestId } : {}),
    ...(input.auditContext?.actorRole ? { actorRole: input.auditContext.actorRole } : {}),
    ...(input.auditContext?.ip ? { ip: input.auditContext.ip } : {}),
    ...(input.auditContext?.userAgent ? { userAgent: input.auditContext.userAgent } : {}),
  };
}

function createUseCaseTenantContext(tenantId: string, companyId?: string): TenantContext {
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
