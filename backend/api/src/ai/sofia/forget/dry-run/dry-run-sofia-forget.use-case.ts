import { sanitizeSofiaForgetAuditPayload } from '../sofia-forget.audit.js';
import { retentionDaysForSensitivity } from '../../retention/index.js';

import type { SofiaForgetDryRunInput, SofiaForgetDryRunResult } from './sofia-forget-dry-run.types.js';

const estimatedRecordsByScope: Record<SofiaForgetDryRunInput['scope'], number> = {
  memory_document: 1,
  customer: 25,
  conversation: 50,
  company: 500,
  tenant: 1000,
  module: 100,
};

export class DryRunSofiaForgetUseCase {
  execute(input: SofiaForgetDryRunInput): SofiaForgetDryRunResult {
    const warnings = [
      'dry-run only; no physical delete will be executed',
      ...(input.scope === 'tenant' ? ['tenant-wide forget requires explicit approval'] : []),
      ...(input.physicalDeleteRequested ? ['physical delete requested but blocked'] : []),
    ];
    const retentionDays = retentionDaysForSensitivity(input.sensitivity);

    return {
      valid: true,
      affectedScope: input.scope,
      estimatedRecords: estimatedRecordsByScope[input.scope],
      requiresApproval: input.scope === 'tenant' || input.physicalDeleteRequested === true,
      physicalDeleteAllowed: false,
      warnings,
      auditPreview: sanitizeSofiaForgetAuditPayload({
        tenantId: input.tenantId,
        scope: input.scope,
        retentionDays,
        physicalDeleteExecuted: false,
        metadataKeys: input.metadataKeys ?? [],
        ...(input.documentId ? { documentId: input.documentId } : {}),
        ...(input.companyId ? { companyId: input.companyId } : {}),
        ...(input.customerId ? { customerId: input.customerId } : {}),
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        ...(input.module ? { module: input.module } : {}),
        ...(input.sensitivity ? { sensitivity: input.sensitivity } : {}),
        ...(typeof input.explicitAllowTenantWide === 'boolean' ? { explicitAllowTenantWide: input.explicitAllowTenantWide } : {}),
        ...(typeof input.physicalDeleteRequested === 'boolean' ? { physicalDeleteRequested: input.physicalDeleteRequested } : {}),
        ...(input.authorization?.userId ? { requestedBy: input.authorization.userId } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
      }),
    };
  }
}
