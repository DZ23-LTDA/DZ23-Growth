import type { SofiaForgetAuditPayload, SofiaForgetRequest, SofiaForgetScope } from '../sofia-forget.types.js';

export type SofiaForgetDryRunInput = SofiaForgetRequest;

export type SofiaForgetDryRunResult = {
  valid: boolean;
  affectedScope: SofiaForgetScope;
  estimatedRecords: number;
  requiresApproval: boolean;
  physicalDeleteAllowed: false;
  warnings: string[];
  auditPreview: SofiaForgetAuditPayload;
};
