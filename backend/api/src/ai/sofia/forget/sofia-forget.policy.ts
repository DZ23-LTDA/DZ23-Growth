import { isAiMemoryModule } from '../../memory/index.js';
import { retentionDaysForSensitivity } from '../retention/sofia-retention.types.js';

import type { SofiaForgetRequest, SofiaForgetScope } from './sofia-forget.types.js';

export type SofiaForgetPolicyCode =
  | 'SOFIA_FORGET_TENANT_REQUIRED'
  | 'SOFIA_FORGET_TENANT_WIDE_DENIED'
  | 'SOFIA_FORGET_COMPANY_REQUIRED'
  | 'SOFIA_FORGET_CUSTOMER_IDENTIFIER_REQUIRED'
  | 'SOFIA_FORGET_DOCUMENT_ID_REQUIRED'
  | 'SOFIA_FORGET_CONVERSATION_ID_REQUIRED'
  | 'SOFIA_FORGET_MODULE_REQUIRED'
  | 'SOFIA_FORGET_MODULE_NOT_ALLOWED'
  | 'SOFIA_FORGET_PHYSICAL_DELETE_UNSUPPORTED';

export type SofiaForgetPolicyResult =
  | {
      allowed: true;
      retentionDays: number;
    }
  | {
      allowed: false;
      code: SofiaForgetPolicyCode;
      reason: string;
      retentionDays: number;
    };

const safeCustomerMetadataKeys = new Set(['customerId', 'customer_id', 'clientId', 'client_id']);

export function validateSofiaForgetRequest(input: SofiaForgetRequest): SofiaForgetPolicyResult {
  const retentionDays = retentionDaysForSensitivity(input.sensitivity);

  if (!input.tenantId.trim()) {
    return denied('SOFIA_FORGET_TENANT_REQUIRED', 'Sofia forget requires tenantId.', retentionDays);
  }

  if (input.physicalDeleteRequested) {
    return denied(
      'SOFIA_FORGET_PHYSICAL_DELETE_UNSUPPORTED',
      'Physical Sofia memory delete is not enabled in this block.',
      retentionDays,
    );
  }

  if (input.scope === 'tenant' && input.explicitAllowTenantWide !== true) {
    return denied(
      'SOFIA_FORGET_TENANT_WIDE_DENIED',
      'Tenant-wide Sofia forget requires explicit authorization.',
      retentionDays,
    );
  }

  if (requiresCompanyId(input.scope) && !input.companyId?.trim()) {
    return denied('SOFIA_FORGET_COMPANY_REQUIRED', 'Sofia forget scope requires companyId.', retentionDays);
  }

  if (input.scope === 'customer' && !input.customerId?.trim() && !hasSafeCustomerMetadataKey(input.metadataKeys)) {
    return denied(
      'SOFIA_FORGET_CUSTOMER_IDENTIFIER_REQUIRED',
      'Customer Sofia forget requires customerId or a safe customer metadata key.',
      retentionDays,
    );
  }

  if (input.scope === 'memory_document' && !input.documentId?.trim()) {
    return denied('SOFIA_FORGET_DOCUMENT_ID_REQUIRED', 'Memory document Sofia forget requires documentId.', retentionDays);
  }

  if (input.scope === 'conversation' && !input.conversationId?.trim()) {
    return denied(
      'SOFIA_FORGET_CONVERSATION_ID_REQUIRED',
      'Conversation Sofia forget requires conversationId.',
      retentionDays,
    );
  }

  if (input.scope === 'module' && !input.module?.trim()) {
    return denied('SOFIA_FORGET_MODULE_REQUIRED', 'Module Sofia forget requires module.', retentionDays);
  }

  if (input.module && !isAiMemoryModule(input.module)) {
    return denied('SOFIA_FORGET_MODULE_NOT_ALLOWED', 'Sofia forget module is not allowed.', retentionDays);
  }

  return {
    allowed: true,
    retentionDays,
  };
}

function denied(code: SofiaForgetPolicyCode, reason: string, retentionDays: number): SofiaForgetPolicyResult {
  return {
    allowed: false,
    code,
    reason,
    retentionDays,
  };
}

function requiresCompanyId(scope: SofiaForgetScope): boolean {
  return scope === 'company' || scope === 'customer' || scope === 'conversation';
}

function hasSafeCustomerMetadataKey(metadataKeys: string[] = []): boolean {
  return metadataKeys.some((key) => safeCustomerMetadataKeys.has(key));
}
