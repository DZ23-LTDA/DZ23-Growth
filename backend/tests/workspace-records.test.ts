import { describe, expect, it } from 'vitest';

import {
  parseWorkspaceRecordResource,
  resolveWorkspaceRecordScope,
  sanitizeWorkspaceRecordData,
  validateWorkspaceDomainRecord,
  WorkspaceRecordValidationError,
} from '../api/src/workspace-records/index.js';
import { requiredWorkspaceModuleForResource } from '../api/src/routes/workspace-records/workspace-records.handlers.js';
import { workspaceRecordBulkMutationSchema } from '../api/src/routes/workspace-records/workspace-records.schemas.js';

import type { MembershipContext } from '../api/src/membership/index.js';

describe('Workspace Records', () => {
  it('accepts only frontend REST resources that are explicitly supported', () => {
    expect(parseWorkspaceRecordResource('contacts')).toBe('contacts');
    expect(parseWorkspaceRecordResource('purchases')).toBe('purchases');
    expect(parseWorkspaceRecordResource('financial-documents')).toBe('financial-documents');
    expect(parseWorkspaceRecordResource('health-score-settings')).toBe('health-score-settings');

    expect(() => parseWorkspaceRecordResource('auth')).toThrow(WorkspaceRecordValidationError);
    expect(() => parseWorkspaceRecordResource('billing')).toThrow(WorkspaceRecordValidationError);
    expect(() => parseWorkspaceRecordResource('payroll')).toThrow(WorkspaceRecordValidationError);
  });

  it('validates shared health score settings and rejects unsafe thresholds', () => {
    const valid = {
      recordType: 'health_score_settings',
      weights: { engajamento: 0.3, financeiro: 0.3, suporte: 0.2, recencia: 0.2 },
      thresholds: { critical: 25, atRisk: 50, neutral: 70, healthy: 85 },
      overrides: { contact_1: 72 },
    };

    expect(validateWorkspaceDomainRecord('health-score-settings', valid, 'create')).toEqual(valid);
    expect(() => validateWorkspaceDomainRecord('health-score-settings', {
      ...valid,
      thresholds: { critical: 50, atRisk: 40, neutral: 70, healthy: 85 },
    }, 'create')).toThrow(WorkspaceRecordValidationError);
    expect(() => validateWorkspaceDomainRecord('health-score-settings', {
      ...valid,
      overrides: { contact_1: 101 },
    }, 'create')).toThrow();
  });

  it('requires the reports module for health score settings', () => {
    expect(requiredWorkspaceModuleForResource('health-score-settings')).toBe('reports');
    expect(requiredWorkspaceModuleForResource('contacts')).toBeUndefined();
  });

  it('resolves tenant/company scope from membership instead of trusting body data', () => {
    expect(resolveWorkspaceRecordScope(membershipContext())).toEqual({ tenantId: 'tenant_1', companyId: 'company_1' });
    expect(resolveWorkspaceRecordScope(membershipContext(), 'company_1')).toEqual({ tenantId: 'tenant_1', companyId: 'company_1' });
    // Sessão sem empresa ativa (só inquilino): a empresa pedida precisa estar entre as do vínculo.
    const { companyId: _active, ...tenantOnly } = membershipContext();
    expect(resolveWorkspaceRecordScope(tenantOnly, 'company_2')).toEqual({ tenantId: 'tenant_1', companyId: 'company_2' });
  });

  it('F1-C3 (risco 1): ?companyId= de outra empresa do mesmo inquilino, diferente da sessão, é 403', () => {
    let error: unknown;
    try {
      resolveWorkspaceRecordScope(membershipContext(), 'company_2');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(WorkspaceRecordValidationError);
    expect(error).toMatchObject({ code: 'WORKSPACE_RECORD_COMPANY_DENIED', statusCode: 403 });
  });

  it('blocks company access outside authenticated membership', () => {
    expect(() => resolveWorkspaceRecordScope(membershipContext(), 'company_3')).toThrow(
      WorkspaceRecordValidationError,
    );
  });

  it('strips reserved scope fields and rejects secret-like fields recursively', () => {
    expect(sanitizeWorkspaceRecordData({
      id: 'client_1',
      tenantId: 'tenant_attempt',
      companyId: 'company_attempt',
      name: 'Maria',
    })).toEqual({
      id: 'client_1',
      name: 'Maria',
    });

    expect(() => sanitizeWorkspaceRecordData({
      name: 'Unsafe',
      integrations: {
        refreshToken: 'must-not-be-stored',
      },
    })).toThrow(WorkspaceRecordValidationError);
  });

  it('accepts bounded unique task bulk mutations and rejects duplicate or oversized identifiers', () => {
    const ids = [
      '10000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000002',
    ];
    expect(workspaceRecordBulkMutationSchema.parse({ operation: 'delete', ids })).toEqual({ operation: 'delete', ids });
    expect(() => workspaceRecordBulkMutationSchema.parse({ operation: 'delete', ids: [ids[0], ids[0]] })).toThrow();
    expect(() => workspaceRecordBulkMutationSchema.parse({ operation: 'complete', ids: Array.from({ length: 101 }, (_, index) => `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`) })).toThrow();
  });
});

function membershipContext(): MembershipContext {
  return {
    actorId: 'user_1',
    tenantId: 'tenant_1',
    companyId: 'company_1',
    tenantMembership: {
      tenantId: 'tenant_1',
      actorId: 'user_1',
      role: 'tenant_admin',
      status: 'active',
    },
    companyMembership: {
      tenantId: 'tenant_1',
      companyId: 'company_1',
      actorId: 'user_1',
      role: 'company_admin',
      status: 'active',
    },
    tenantRole: 'tenant_admin',
    companyRole: 'company_admin',
    status: 'active',
    allowedCompanyIds: ['company_1', 'company_2'],
    roles: ['tenant_admin', 'company_admin'],
  };
}
