import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

const ids = [
  '10000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000002',
];

describe('POST /api/tasks/bulk', () => {
  const closeCallbacks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (closeCallbacks.length) await closeCallbacks.pop()?.();
  });

  it('deletes all selected tasks through one tenant-scoped repository call', async () => {
    const context = await buildTestApp();
    closeCallbacks.push(context.close);
    vi.spyOn(context.app.workspaceRecords, 'get').mockImplementation(async (input) => ({ id: input.id }));
    const deleteMany = vi.spyOn(context.app.workspaceRecords, 'deleteMany').mockResolvedValue(2);

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/tasks/bulk',
      headers: { authorization: `Bearer ${await managerToken()}` },
      payload: { operation: 'delete', ids },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data).toEqual({ operation: 'delete', requested: 2, affected: 2 });
    expect(deleteMany).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant_1', companyId: 'company-1', resource: 'tasks', ids, actorId: 'manager-1',
    }));
  });

  it('completes selected tasks in one call and rejects duplicate identifiers', async () => {
    const context = await buildTestApp();
    closeCallbacks.push(context.close);
    vi.spyOn(context.app.workspaceRecords, 'get').mockImplementation(async (input) => ({ id: input.id }));
    const updateMany = vi.spyOn(context.app.workspaceRecords, 'updateMany').mockResolvedValue(2);
    const authorization = `Bearer ${await managerToken()}`;

    const completed = await context.app.inject({
      method: 'POST', url: '/api/tasks/bulk', headers: { authorization },
      payload: { operation: 'complete', ids },
    });
    const duplicate = await context.app.inject({
      method: 'POST', url: '/api/tasks/bulk', headers: { authorization },
      payload: { operation: 'delete', ids: [ids[0], ids[0]] },
    });

    expect(completed.statusCode, completed.body).toBe(200);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant_1', companyId: 'company-1', resource: 'tasks', ids,
      data: { status: 'Concluída' }, actorId: 'manager-1',
    }));
    expect(duplicate.statusCode).toBe(400);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });
});

async function managerToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'],
    allowedCompanyIds: [{ tenantId: 'tenant_1', companyId: 'company-1' }],
  } satisfies JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject('manager-1')
    .setIssuedAt(now)
    .setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}
