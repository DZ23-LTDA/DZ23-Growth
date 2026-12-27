import { randomUUID } from 'node:crypto';

import { metadataKeys, redactAiMemoryContent, redactAiMemoryMetadata } from '../audit/ai-memory.redaction.js';
import { memoryOwner } from '../documents/memory-owner.js';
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
import type { AiMemoryMetadata } from '../documents/ai-memory.types.js';
import type { AiMemorySensitivity } from '../policies/memory-policy.js';
import type { QdrantMemoryService } from '../qdrant/qdrant-memory.service.js';

export type IndexMemoryDocumentInput = {
  tenantId: string;
  companyId?: string;
  userId?: string;
  requestId?: string;
  module: string;
  content: string;
  metadata?: AiMemoryMetadata;
  sensitivity?: AiMemorySensitivity;
  allowRestricted?: boolean;
  id?: string;
  auditContext?: AuditRequestContext;
  tenantContext?: TenantContext;
};

export type IndexMemoryDocumentResult = {
  memoryDocumentId: string;
  collectionName: string;
};

export class IndexMemoryDocumentUseCase {
  constructor(
    private readonly memory: QdrantMemoryService,
    private readonly embeddings: EmbeddingProvider,
    private readonly audit?: AiMemoryAuditRepository,
  ) {}

  async execute(input: IndexMemoryDocumentInput): Promise<IndexMemoryDocumentResult> {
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
    const metadata = input.metadata ?? {};
    const sourceObjectKey = getStringMetadata(metadata, 'sourceObjectKey');
    const auditContext = auditFields(effectiveInput, sourceObjectKey);
    await this.recordAudit(tenantContext, 'memory_index_requested', 'success', {
      tenantId,
      module,
      metadataKeys: metadataKeys(metadata),
      contentPreview: redactAiMemoryContent(input.content).slice(0, 160),
      ...auditContext,
    });

    const policy = validateAiMemoryPolicy({
      module,
      metadata,
      ...(input.sensitivity ? { sensitivity: input.sensitivity } : {}),
      ...(typeof input.allowRestricted === 'boolean' ? { allowRestricted: input.allowRestricted } : {}),
    });

    if (!policy.allowed) {
      await this.recordAudit(tenantContext, 'memory_index_denied', 'denied', {
        tenantId,
        module,
        metadataKeys: metadataKeys(metadata),
        code: policy.code,
        reason: policy.reason,
        ...auditContext,
      });
      throw new Error(policy.code);
    }

    const content = policy.policy.redactContentBeforeIndex ? redactAiMemoryContent(input.content) : input.content;
    const sanitizedMetadata = redactAiMemoryMetadata(metadata);
    await this.recordAudit(tenantContext, 'memory_index_allowed', 'success', {
      tenantId,
      module,
      allowedModule: policy.module,
      sensitivity: policy.sensitivity,
      metadataKeys: metadataKeys(sanitizedMetadata),
      contentPreview: redactAiMemoryContent(content).slice(0, 160),
      ...auditContext,
    });

    const id = input.id ?? randomUUID();
    let result: IndexMemoryDocumentResult;

    try {
      const vector = await this.embeddings.embedText(content);
      const exists = await this.memory.collectionExists(tenantId, module);

      if (!exists) {
        await this.memory.createCollection(tenantId, module);
      }

      // Quem gerou o vetor vai gravado junto dele. A dimensão não basta:
      // `text-embedding-3-small` e `ada-002` têm os dois 1536, e trocar de um
      // para o outro misturaria espaços vetoriais diferentes na mesma coleção.
      // O Qdrant aceitaria calado, e a busca compararia coisas incomparáveis.
      const origem = this.embeddings.identificacao;
      await this.memory.upsertDocument({
        id,
        tenantId,
        module,
        content,
        metadata: {
          ...sanitizedMetadata,
          embeddingProvider: origem.provider,
          embeddingModel: origem.model,
          embeddingDimensions: origem.dimensions,
          // Dono do item: sempre do contexto do servidor, por último (não vale o que veio no metadado).
          ...memoryOwner(tenantId, effectiveInput.companyId),
        },
        vector,
      });

      result = {
        memoryDocumentId: id,
        collectionName: this.memory.collectionName(tenantId, module),
      };
    } catch (error) {
      await this.recordAudit(tenantContext, 'memory_index_failed', 'failed', {
        tenantId,
        module,
        allowedModule: policy.module,
        sensitivity: policy.sensitivity,
        memoryDocumentId: id,
        metadataKeys: metadataKeys(sanitizedMetadata),
        code: 'AI_MEMORY_INDEX_FAILED',
        reason: error instanceof Error ? error.message : 'AI memory index failed.',
        ...auditContext,
      });
      throw error;
    }

    await this.recordAudit(tenantContext, 'memory_index_stored', 'success', {
      tenantId,
      module,
      allowedModule: policy.module,
      sensitivity: policy.sensitivity,
      memoryDocumentId: id,
      collectionName: result.collectionName,
      metadataKeys: metadataKeys(sanitizedMetadata),
      ...auditContext,
    });

    return result;
  }

  private async recordAudit(
    tenantContext: TenantContext | undefined,
    action: 'memory_index_requested' | 'memory_index_allowed' | 'memory_index_denied' | 'memory_index_stored' | 'memory_index_failed',
    status: 'success' | 'denied' | 'failed',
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

function getStringMetadata(metadata: AiMemoryMetadata, key: string): string | undefined {
  const value = metadata[key];

  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function auditFields(
  input: Pick<IndexMemoryDocumentInput, 'auditContext' | 'companyId' | 'requestId' | 'userId'>,
  sourceObjectKey?: string,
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
    ...(sourceObjectKey ? { sourceObjectKey } : {}),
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
