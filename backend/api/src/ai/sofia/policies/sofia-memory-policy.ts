import { isAiMemoryModule, redactAiMemoryContent, redactAiMemoryMetadata } from '../../memory/index.js';

import type { AiMemoryMetadata } from '../../memory/index.js';
import type { AiMemoryModule } from '../../memory/policies/memory-policy.js';
import type { SofiaMemoryInput, SofiaMemoryScope, SofiaMemorySearchInput } from '../memory/sofia-memory.types.js';

const companyRequiredScopes = new Set<SofiaMemoryScope>(['company', 'customer', 'conversation', 'document']);

export type SofiaMemoryPolicyCode =
  | 'SOFIA_MEMORY_TENANT_REQUIRED'
  | 'SOFIA_MEMORY_COMPANY_REQUIRED'
  | 'SOFIA_MEMORY_CONTENT_REQUIRED'
  | 'SOFIA_MEMORY_QUERY_REQUIRED'
  | 'SOFIA_MEMORY_MODULE_NOT_ALLOWED'
  | 'SOFIA_MEMORY_RESTRICTED_DENIED'
  | 'SOFIA_MEMORY_INVALID_SCORE';

export type SofiaMemoryPolicyResult =
  | {
      allowed: true;
      module: AiMemoryModule;
      content?: string;
      query?: string;
      metadata: AiMemoryMetadata;
    }
  | {
      allowed: false;
      code: SofiaMemoryPolicyCode;
      reason: string;
    };

export function validateSofiaRemember(input: SofiaMemoryInput): SofiaMemoryPolicyResult {
  const tenantId = input.tenantId.trim();

  if (!tenantId) {
    return denied('SOFIA_MEMORY_TENANT_REQUIRED', 'Sofia memory requires tenantId.');
  }

  if (companyRequiredScopes.has(input.scope) && !input.companyId?.trim()) {
    return denied('SOFIA_MEMORY_COMPANY_REQUIRED', 'Sofia memory scope requires companyId.');
  }

  if (!input.content.trim()) {
    return denied('SOFIA_MEMORY_CONTENT_REQUIRED', 'Sofia memory content cannot be empty.');
  }

  if (!isAiMemoryModule(input.module)) {
    return denied('SOFIA_MEMORY_MODULE_NOT_ALLOWED', 'Sofia memory module is not allowed.');
  }

  if (input.sensitivity === 'restricted' && input.explicitAllowRestricted !== true) {
    return denied('SOFIA_MEMORY_RESTRICTED_DENIED', 'Restricted Sofia memory requires explicit authorization.');
  }

  return {
    allowed: true,
    module: input.module,
    content: redactAiMemoryContent(input.content),
    metadata: redactAiMemoryMetadata(input.metadata),
  };
}

export function validateSofiaSearch(input: SofiaMemorySearchInput): SofiaMemoryPolicyResult {
  const tenantId = input.tenantId.trim();

  if (!tenantId) {
    return denied('SOFIA_MEMORY_TENANT_REQUIRED', 'Sofia memory search requires tenantId.');
  }

  if (input.scope && companyRequiredScopes.has(input.scope) && !input.companyId?.trim()) {
    return denied('SOFIA_MEMORY_COMPANY_REQUIRED', 'Sofia memory search scope requires companyId.');
  }

  if (!input.query.trim()) {
    return denied('SOFIA_MEMORY_QUERY_REQUIRED', 'Sofia memory search query cannot be empty.');
  }

  if (!isAiMemoryModule(input.module)) {
    return denied('SOFIA_MEMORY_MODULE_NOT_ALLOWED', 'Sofia memory module is not allowed.');
  }

  return {
    allowed: true,
    module: input.module,
    query: redactAiMemoryContent(input.query),
    metadata: {},
  };
}

export function isValidSofiaScore(score: number): boolean {
  return Number.isFinite(score) && score >= 0 && score <= 1;
}

function denied(code: SofiaMemoryPolicyCode, reason: string): SofiaMemoryPolicyResult {
  return {
    allowed: false,
    code,
    reason,
  };
}
