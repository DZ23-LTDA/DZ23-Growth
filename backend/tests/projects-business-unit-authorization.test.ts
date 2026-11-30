import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceRecordData } from '../api/src/workspace-records/index.js';

const allowedUnitId = '22222222-2222-4222-8222-222222222222';
const deniedUnitId = '33333333-3333-4333-8333-333333333333';
const allowedProjectId = '40000000-0000-4000-8000-000000000001';
const legacyProjectId = '40000000-0000-4000-8000-000000000002';
const deniedProjectId = '40000000-0000-4000-8000-000000000003';

const records: Record<string, WorkspaceRecordData> = {
  [allowedProjectId]: project(allowedProjectId, 'Projeto da unidade', allowedUnitId),
  [legacyProjectId]: project(legacyProjectId, 'Projeto legado'),
  [deniedProjectId]: project(deniedProjectId, 'Projeto de outra unidade', deniedUnitId),
};

describe('/api/projects business-unit authorization', () => {
  const closeCallbacks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (closeCallbacks.length) await closeCallbacks.pop()?.();
  });

  it('creates in an active unit, preserves no-unit creation and denies another unit', async () => {
    const context = await unitScopedApp();
    const create = vi.spyOn(context.app.workspaceRecords, 'create').mockImplementation(async (input) => ({ id: allowedProjectId, ...input.data }));
    const headers = { authorization: `Bearer ${await managerToken()}` };

    const allowed = await context.app.inject({ method: 'POST', url: '/api/projects', headers, payload: projectPayload('Novo projeto', allowedUnitId) });
    const legacy = await context.app.inject({ method: 'POST', url: '/api/projects', headers, payload: projectPayload('Projeto sem unidade') });
    const denied = await context.app.inject({ method: 'POST', url: '/api/projects', headers, payload: projectPayload('Projeto negado', deniedUnitId) });

    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('AUTH_PERMISSION_DENIED');
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0]?.[0].data.businessUnitId).toBe(allowedUnitId);
  });

  it('lists only legacy and active-unit projects through the repository scope contract', async () => {
    const context = await unitScopedApp();
    const list = vi.spyOn(context.app.workspaceRecords, 'list').mockImplementation(async (input) => {
      const visible = Object.values(records).filter((record) => !record.businessUnitId || input.businessUnitIds?.includes(String(record.businessUnitId)));
      return { items: visible, page: input.page, pageSize: input.pageSize, total: visible.length };
    });

    const response = await context.app.inject({ method: 'GET', url: '/api/projects', headers: { authorization: `Bearer ${await managerToken()}` } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data.items.map((item: WorkspaceRecordData) => item.id)).toEqual([allowedProjectId, legacyProjectId]);
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ businessUnitIds: [allowedUnitId] }));
  });

  it('enforces unit access and immutable assignment on read, update and delete', async () => {
    const context = await unitScopedApp();
    vi.spyOn(context.app.workspaceRecords, 'get').mockImplementation(async (input) => records[input.id]);
    const update = vi.spyOn(context.app.workspaceRecords, 'update').mockImplementation(async (input) => ({ ...records[input.id], ...input.data }));
    const remove = vi.spyOn(context.app.workspaceRecords, 'delete').mockResolvedValue(true);
    const headers = { authorization: `Bearer ${await managerToken()}` };

    expect((await context.app.inject({ method: 'GET', url: `/api/projects/${allowedProjectId}`, headers })).statusCode).toBe(200);
    expect((await context.app.inject({ method: 'GET', url: `/api/projects/${legacyProjectId}`, headers })).statusCode).toBe(200);
    expect((await context.app.inject({ method: 'GET', url: `/api/projects/${deniedProjectId}`, headers })).statusCode).toBe(403);
    expect((await context.app.inject({ method: 'PATCH', url: `/api/projects/${allowedProjectId}`, headers, payload: { progress: 25 } })).statusCode).toBe(200);
    const reassigned = await context.app.inject({ method: 'PATCH', url: `/api/projects/${allowedProjectId}`, headers, payload: { businessUnitId: deniedUnitId } });
    expect(reassigned.statusCode).toBe(409);
    expect(reassigned.json().error.code).toBe('PROJECT_BUSINESS_UNIT_IMMUTABLE');
    expect((await context.app.inject({ method: 'DELETE', url: `/api/projects/${deniedProjectId}`, headers })).statusCode).toBe(403);
    expect((await context.app.inject({ method: 'DELETE', url: `/api/projects/${legacyProjectId}`, headers })).statusCode).toBe(200);
    expect(update).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed project data through the canonical strict contract', async () => {
    const context = await unitScopedApp();
    const create = vi.spyOn(context.app.workspaceRecords, 'create');
    const response = await context.app.inject({
      method: 'POST', url: '/api/projects', headers: { authorization: `Bearer ${await managerToken()}` },
      payload: { name: 'Projeto inválido', status: 'ativo', progress: 101, unknown: true },
    });

    expect(response.statusCode).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it('registers explicit Route Policy for every project method', async () => {
    const context = await unitScopedApp();
    const policies = context.app.routePolicyRegistry.list().filter((item) => item.path.startsWith('/api/projects'));
    expect(policies.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
      'DELETE /api/projects/:id', 'GET /api/projects', 'GET /api/projects/:id',
      'HEAD /api/projects', 'HEAD /api/projects/:id', 'PATCH /api/projects/:id', 'POST /api/projects',
    ]);
  });

  async function unitScopedApp() {
    const context = await buildTestApp({}, {
      membershipFallbackData: {
        tenantMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', role: 'manager', status: 'active' }],
        companyMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' }],
        businessUnitMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', businessUnitId: allowedUnitId, status: 'ACTIVE' }],
      },
    });
    closeCallbacks.push(context.close);
    return context;
  }
});

function project(id: string, name: string, businessUnitId?: string): WorkspaceRecordData {
  return { id, ...projectPayload(name, businessUnitId) };
}

function projectPayload(name: string, businessUnitId?: string): WorkspaceRecordData {
  return {
    name, description: 'Implantação operacional', status: 'ativo', priority: 'media', progress: 0,
    startDate: '2026-09-06', dueDate: '2026-10-06', budget: 10_000,
    ...(businessUnitId ? { businessUnitId } : {}),
  };
}

async function managerToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'], allowedBusinessUnitIds: [allowedUnitId],
    allowedCompanyIds: [{ tenantId: 'tenant_1', companyId: 'company-1' }],
  } satisfies JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}
