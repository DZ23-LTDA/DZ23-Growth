import { describe, expect, it } from 'vitest';

import {
  isProfileOnboardingResponsibleRole,
  profileOnboardingRole,
} from '../api/src/routes/auth/public-auth.handlers.js';

describe('profile onboarding responsibility', () => {
  it.each([
    'tenant_owner',
    'tenant_admin',
    'company_owner',
    'company_admin',
  ])('allows responsible owner or administrator role %s', (role) => {
    expect(isProfileOnboardingResponsibleRole(role)).toBe(true);
  });

  it.each([
    'manager',
    'operator',
    'viewer',
    'platform_owner',
    'system',
  ])('never redirects invited or platform role %s into customer onboarding', (role) => {
    expect(isProfileOnboardingResponsibleRole(role)).toBe(false);
  });

  it('keeps tenant administrators responsible even with a lower company role', () => {
    expect(profileOnboardingRole('tenant_admin', 'manager')).toBe('tenant_admin');
  });

  it('never turns platform or system operators into customer onboarding owners', () => {
    expect(profileOnboardingRole('platform_owner', 'company_owner')).toBe('platform_owner');
    expect(profileOnboardingRole('system', 'company_admin')).toBe('system');
  });
});
