import { describe, expect, it } from 'vitest';
import {
  capabilityStatusFromRecord,
  isCapabilityInstalled,
  workspaceCapabilityStatuses,
} from '../api/src/workspace-records/workspace-capability-lifecycle.js';

describe('workspace capability lifecycle', () => {
  it('declares every product status explicitly', () => {
    expect(workspaceCapabilityStatuses).toEqual([
      'AVAILABLE', 'INSTALLED', 'CONFIGURATION_REQUIRED', 'CONFIGURED',
      'CONNECTION_REQUIRED', 'CONNECTED', 'DEGRADED', 'FAILED', 'OPERATIONAL',
    ]);
  });

  it('keeps legacy module rows readable without overstating operational readiness', () => {
    expect(capabilityStatusFromRecord({ enabled: true })).toBe('INSTALLED');
    expect(capabilityStatusFromRecord({ enabled: false })).toBe('AVAILABLE');
    expect(isCapabilityInstalled(capabilityStatusFromRecord({ enabled: true }))).toBe(true);
    expect(capabilityStatusFromRecord({ enabled: true, status: 'DEGRADED' })).toBe('DEGRADED');
  });

  it('does not confuse catalog availability with installation', () => {
    expect(isCapabilityInstalled('AVAILABLE')).toBe(false);
    expect(isCapabilityInstalled('FAILED')).toBe(true);
  });
});
