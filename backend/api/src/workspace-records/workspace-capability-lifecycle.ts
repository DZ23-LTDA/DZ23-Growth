export const workspaceCapabilityStatuses = [
  'AVAILABLE',
  'INSTALLED',
  'CONFIGURATION_REQUIRED',
  'CONFIGURED',
  'CONNECTION_REQUIRED',
  'CONNECTED',
  'DEGRADED',
  'FAILED',
  'OPERATIONAL',
] as const;

export type WorkspaceCapabilityStatus = (typeof workspaceCapabilityStatuses)[number];

export type WorkspaceCapabilityState = {
  moduleId: string;
  status: WorkspaceCapabilityStatus;
  installedAt?: string;
  configuredAt?: string;
  connectedAt?: string;
  operationalAt?: string;
  lastValidatedAt?: string;
  failureCode?: string;
};

const installedStatuses = new Set<WorkspaceCapabilityStatus>([
  'INSTALLED',
  'CONFIGURATION_REQUIRED',
  'CONFIGURED',
  'CONNECTION_REQUIRED',
  'CONNECTED',
  'DEGRADED',
  'FAILED',
  'OPERATIONAL',
]);

export function isWorkspaceCapabilityStatus(value: unknown): value is WorkspaceCapabilityStatus {
  return typeof value === 'string' && workspaceCapabilityStatuses.includes(value as WorkspaceCapabilityStatus);
}

/**
 * Compatibility boundary for the legacy `enabled` flag. New writes must carry
 * a lifecycle status; old rows remain readable until the data migration is
 * proven in every environment.
 */
export function capabilityStatusFromRecord(value: Record<string, unknown>): WorkspaceCapabilityStatus {
  if (isWorkspaceCapabilityStatus(value.status)) return value.status;
  return value.enabled === true ? 'INSTALLED' : 'AVAILABLE';
}

export function isCapabilityInstalled(status: WorkspaceCapabilityStatus): boolean {
  return installedStatuses.has(status);
}
