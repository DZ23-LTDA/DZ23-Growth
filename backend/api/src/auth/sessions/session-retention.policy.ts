import type { SessionAuditRetentionPolicy, SessionRetentionPolicy } from './session.types.js';

export const defaultSessionRetentionPolicy: SessionRetentionPolicy = {
  expiredSessionRetentionDays: 30,
  revokedSessionRetentionDays: 90,
  minimumRetentionDays: 7,
};

export const defaultSessionAuditRetentionPolicy: SessionAuditRetentionPolicy = {
  defaultRetentionDays: 180,
  criticalEventRetentionDays: 730,
  minimumCriticalRetentionDays: 365,
};

export function validateSessionRetentionPolicy(policy: SessionRetentionPolicy): SessionRetentionPolicy {
  if (policy.expiredSessionRetentionDays < policy.minimumRetentionDays) {
    throw new Error('SESSION_RETENTION_TOO_SHORT');
  }

  if (policy.revokedSessionRetentionDays < policy.minimumRetentionDays) {
    throw new Error('SESSION_RETENTION_TOO_SHORT');
  }

  return policy;
}

export function validateSessionAuditRetentionPolicy(
  policy: SessionAuditRetentionPolicy,
): SessionAuditRetentionPolicy {
  if (policy.criticalEventRetentionDays < policy.minimumCriticalRetentionDays) {
    throw new Error('SESSION_AUDIT_CRITICAL_RETENTION_TOO_SHORT');
  }

  if (policy.defaultRetentionDays < 1) {
    throw new Error('SESSION_AUDIT_RETENTION_TOO_SHORT');
  }

  return policy;
}
