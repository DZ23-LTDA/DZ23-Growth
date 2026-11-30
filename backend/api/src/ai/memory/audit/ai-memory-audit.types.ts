import type { AiMemoryModule, AiMemorySensitivity } from '../policies/memory-policy.js';
import type { AuditRequestContext } from '../../../security/index.js';
import type { TenantContext } from '../../../tenant/index.js';

export type AiMemoryAuditAction =
  | 'memory_index_requested'
  | 'memory_index_allowed'
  | 'memory_index_denied'
  | 'memory_index_stored'
  | 'memory_index_failed'
  | 'memory_search_requested'
  | 'memory_search_completed'
  | 'memory_search_failed';

export type AiMemoryAuditStatus = 'success' | 'denied' | 'failed';

export type AiMemoryAuditPayload = {
  tenantId: string;
  companyId?: string;
  userId?: string;
  requestId?: string;
  actorRole?: AuditRequestContext['actorRole'];
  ip?: string;
  userAgent?: string;
  module: string;
  allowedModule?: AiMemoryModule;
  sensitivity?: AiMemorySensitivity;
  memoryDocumentId?: string;
  collectionName?: string;
  sourceObjectKey?: string;
  queryHash?: string;
  contentPreview?: string;
  metadataKeys: string[];
  resultCount?: number;
  topK?: number;
  scoreThreshold?: number;
  code?: string;
  reason?: string;
};

export type AiMemoryAuditEvent = {
  id: string;
  action: AiMemoryAuditAction;
  status: AiMemoryAuditStatus;
  payload: AiMemoryAuditPayload;
  occurredAt: string;
};

export interface AiMemoryAuditRepository {
  record(tenantContext: TenantContext | undefined, event?: AiMemoryAuditEvent): Promise<void>;
  listByTenant(tenantContext: TenantContext | undefined, tenantId?: string): Promise<AiMemoryAuditEvent[]>;
  listByMemoryDocumentId(tenantContext: TenantContext | undefined, memoryDocumentId?: string): Promise<AiMemoryAuditEvent[]>;
  listBySourceObjectKey(tenantContext: TenantContext | undefined, sourceObjectKey?: string): Promise<AiMemoryAuditEvent[]>;
}
