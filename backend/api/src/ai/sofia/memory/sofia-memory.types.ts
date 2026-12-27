import type { AiMemoryMetadata } from '../../memory/index.js';
import type { AiMemoryModule, AiMemorySensitivity } from '../../memory/policies/memory-policy.js';
import type { TenantContext } from '../../../tenant/index.js';

export type SofiaMemoryScope =
  | 'tenant'
  | 'company'
  | 'customer'
  | 'conversation'
  | 'document'
  | 'module';

export type SofiaMemorySource = {
  type: 'ai-memory';
  tenantId: string;
  companyId?: string;
  module: AiMemoryModule;
  scope: SofiaMemoryScope;
  memoryDocumentId?: string;
  collectionName?: string;
};

export type SofiaMemoryInput = {
  tenantId: string;
  companyId?: string;
  userId?: string;
  requestId?: string;
  module: string;
  scope: SofiaMemoryScope;
  content: string;
  metadata?: AiMemoryMetadata;
  sensitivity?: AiMemorySensitivity;
  explicitAllowRestricted?: boolean;
  id?: string;
  tenantContext?: TenantContext;
};

export type SofiaMemorySearchInput = {
  tenantId: string;
  companyId?: string;
  userId?: string;
  requestId?: string;
  module: string;
  scope?: SofiaMemoryScope;
  query: string;
  topK?: number;
  scoreThreshold?: number;
  tenantContext?: TenantContext;
};

export type SofiaMemoryResult = {
  memoryDocumentId: string;
  collectionName?: string;
  content?: string;
  score?: number;
  source: SofiaMemorySource;
  metadata: AiMemoryMetadata;
  /** A chave com que o item foi gravado (a mensagem que o gerou). */
  documentKey?: string;
};

export type SofiaContextItem = {
  content: string;
  score: number;
  source: SofiaMemorySource;
  metadata: AiMemoryMetadata;
  /** Só para conferir de quem é; não segue para a resposta. */
  documentKey?: string;
};

export type SofiaMemoryHealth = {
  status: 'connected' | 'disconnected' | 'degraded';
  aiMemoryStatus: string;
  auditStatus: string;
  checkedAt: string;
  error?: string;
};
