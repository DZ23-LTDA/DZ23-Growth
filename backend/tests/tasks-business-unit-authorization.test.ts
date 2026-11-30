import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceRecordData } from '../api/src/workspace-records/index.js';

const allowedUnitId = '22222222-2222-4222-8222-222222222222';
const deniedUnitId = '33333333-3333-4333-8333-333333333333';
const allowedTaskId = '10000000-0000-4000-8000-000000000001';
const legacyTaskId = '10000000-0000-4000-8000-000000000002';
const deniedTaskId = '10000000-0000-4000-8000-000000000003';

const records: Record<string, WorkspaceRecordData> = {
  [allowedTaskId]: { id: allowedTaskId, title: 'Allowed', businessUnitId: allowedUnitId },
  [legacyTaskId]: { id: legacyTaskId, title: 'Legacy' },
  [deniedTaskId]: { id: deniedTaskId, title: 'Denied', businessUnitId: deniedUnitId },
};

describe('/api/tasks business-unit authorization', () => {
  const closeCallbacks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (closeCallbacks.length) await closeCallbacks.pop()?.();
  });

  it('creates in an active unit, preserves company-wide legacy creation, and denies another unit', async () => {
    const context = await unitScopedApp();
    const create = vi.spyOn(context.app.workspaceRecords, 'create').mockImplementation(async (input) => ({ id: allowedTaskId, ...input.data }));
    const authorization = `Bearer ${await managerToken()}`;

    const allowed = await context.app.inject({ method: 'POST', url: '/api/tasks', headers: { authorization }, payload: { title: 'Allowed', businessUnitId: allowedUnitId } });
    const legacy = await context.app.inject({ method: 'POST', url: '/api/tasks', headers: { authorization }, payload: { title: 'Company-wide' } });
    const denied = await context.app.inject({ method: 'POST', url: '/api/tasks', headers: { authorization }, payload: { title: 'Denied', businessUnitId: deniedUnitId } });

    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('AUTH_PERMISSION_DENIED');
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0]?.[0].data.businessUnitId).toBe(allowedUnitId);
  });

  it('lists legacy and active-unit tasks through the repository scope contract', async () => {
    const context = await unitScopedApp();
    const list = vi.spyOn(context.app.workspaceRecords, 'list').mockImplementation(async (input) => {
      const visible = Object.values(records).filter((record) => !record.businessUnitId || input.businessUnitIds?.includes(String(record.businessUnitId)));
      return { items: visible, page: input.page, pageSize: input.pageSize, total: visible.length };
    });

    const response = await context.app.inject({ method: 'GET', url: '/api/tasks', headers: { authorization: `Bearer ${await managerToken()}` } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data.items.map((item: WorkspaceRecordData) => item.id)).toEqual([allowedTaskId, legacyTaskId]);
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ businessUnitIds: [allowedUnitId] }));
  });

  it('allows read, update and delete for legacy or active-unit records and denies inaccessible records', async () => {
    const context = await unitScopedApp();
    vi.spyOn(context.app.workspaceRecords, 'get').mockImplementation(async (input) => records[input.id]);
    const update = vi.spyOn(context.app.workspaceRecords, 'update').mockImplementation(async (input) => ({ ...records[input.id], ...input.data }));
    const remove = vi.spyOn(context.app.workspaceRecords, 'delete').mockResolvedValue(true);
    const headers = { authorization: `Bearer ${await managerToken()}` };

    expect((await context.app.inject({ method: 'GET', url: `/api/tasks/${allowedTaskId}`, headers })).statusCode).toBe(200);
    expect((await context.app.inject({ method: 'GET', url: `/api/tasks/${legacyTaskId}`, headers })).statusCode).toBe(200);
    expect((await context.app.inject({ method: 'GET', url: `/api/tasks/${deniedTaskId}`, headers })).statusCode).toBe(403);
    expect((await context.app.inject({ method: 'PATCH', url: `/api/tasks/${allowedTaskId}`, headers, payload: { title: 'Updated' } })).statusCode).toBe(200);
    expect((await context.app.inject({ method: 'PATCH', url: `/api/tasks/${allowedTaskId}`, headers, payload: { businessUnitId: deniedUnitId } })).statusCode).toBe(409);
    expect((await context.app.inject({ method: 'DELETE', url: `/api/tasks/${deniedTaskId}`, headers })).statusCode).toBe(403);
    expect((await context.app.inject({ method: 'DELETE', url: `/api/tasks/${legacyTaskId}`, headers })).statusCode).toBe(200);
    expect(update).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('validates every bulk target before mutation and carries the unit scope into the atomic repository call', async () => {
    const context = await unitScopedApp();
    vi.spyOn(context.app.workspaceRecords, 'get').mockImplementation(async (input) => records[input.id]);
    const updateMany = vi.spyOn(context.app.workspaceRecords, 'updateMany').mockResolvedValue(2);
    const deleteMany = vi.spyOn(context.app.workspaceRecords, 'deleteMany').mockResolvedValue(2);
    const headers = { authorization: `Bearer ${await managerToken()}` };

    const mixed = await context.app.inject({ method: 'POST', url: '/api/tasks/bulk', headers, payload: { operation: 'delete', ids: [allowedTaskId, deniedTaskId] } });
    expect(mixed.statusCode).toBe(403);
    expect(deleteMany).not.toHaveBeenCalled();

    const visible = await context.app.inject({ method: 'POST', url: '/api/tasks/bulk', headers, payload: { operation: 'complete', ids: [allowedTaskId, legacyTaskId] } });
    expect(visible.statusCode, visible.body).toBe(200);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ businessUnitIds: [allowedUnitId] }));
  });

  it('registers explicit Route Policy for every task route and method', async () => {
    const context = await unitScopedApp();
    const policies = context.app.routePolicyRegistry.list().filter((item) => item.path.startsWith('/api/tasks'));
    expect(policies.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
      'DELETE /api/tasks/:id', 'GET /api/tasks', 'GET /api/tasks/:id', 'HEAD /api/tasks',
      'HEAD /api/tasks/:id', 'PATCH /api/tasks/:id', 'POST /api/tasks', 'POST /api/tasks/bulk',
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
