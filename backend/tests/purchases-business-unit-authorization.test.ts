import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceRecordData } from '../api/src/workspace-records/index.js';

const allowedUnitId = '22222222-2222-4222-8222-222222222222';
const deniedUnitId = '33333333-3333-4333-8333-333333333333';
const allowedPurchaseId = '70000000-0000-4000-8000-000000000001';
const legacyPurchaseId = '70000000-0000-4000-8000-000000000002';
const deniedPurchaseId = '70000000-0000-4000-8000-000000000003';

const records: Record<string, WorkspaceRecordData> = {
  [allowedPurchaseId]: purchase(allowedPurchaseId, 'Compra da unidade', allowedUnitId),
  [legacyPurchaseId]: purchase(legacyPurchaseId, 'Compra legada'),
  [deniedPurchaseId]: purchase(deniedPurchaseId, 'Compra de outra unidade', deniedUnitId),
};

describe('/api/purchases business-unit authorization', () => {
  const closeCallbacks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (closeCallbacks.length) await closeCallbacks.pop()?.();
  });

  it('creates in an active unit, preserves legacy creation and denies another unit', async () => {
    const context = await unitScopedApp();
    const create = vi.spyOn(context.app.workspaceRecords, 'create').mockImplementation(async (input) => ({ id: allowedPurchaseId, ...input.data }));
    const headers = { authorization: `Bearer ${await managerToken()}` };

    const allowed = await context.app.inject({ method: 'POST', url: '/api/purchases', headers, payload: purchasePayload('Compra nova', allowedUnitId) });
    const legacy = await context.app.inject({ method: 'POST', url: '/api/purchases', headers, payload: purchasePayload('Compra sem unidade') });
    const denied = await context.app.inject({ method: 'POST', url: '/api/purchases', headers, payload: purchasePayload('Compra negada', deniedUnitId) });

    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('AUTH_PERMISSION_DENIED');
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0]?.[0].data.businessUnitId).toBe(allowedUnitId);
  });

  it('lists only legacy and active-unit purchases through the repository scope contract', async () => {
    const context = await unitScopedApp();
    const list = vi.spyOn(context.app.workspaceRecords, 'list').mockImplementation(async (input) => {
      const visible = Object.values(records).filter((record) => !record.businessUnitId || input.businessUnitIds?.includes(String(record.businessUnitId)));
      return { items: visible, page: input.page, pageSize: input.pageSize, total: visible.length };
    });

    const response = await context.app.inject({ method: 'GET', url: '/api/purchases', headers: { authorization: `Bearer ${await managerToken()}` } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data.items.map((item: WorkspaceRecordData) => item.id)).toEqual([allowedPurchaseId, legacyPurchaseId]);
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ businessUnitIds: [allowedUnitId] }));
  });

  it('enforces unit access and immutable assignment on read, update and delete', async () => {
    const context = await unitScopedApp();
    vi.spyOn(context.app.workspaceRecords, 'get').mockImplementation(async (input) => records[input.id]);
    const update = vi.spyOn(context.app.workspaceRecords, 'update').mockImplementation(async (input) => ({ ...records[input.id], ...input.data }));
    const remove = vi.spyOn(context.app.workspaceRecords, 'delete').mockResolvedValue(true);
    const headers = { authorization: `Bearer ${await managerToken()}` };

    expect((await context.app.inject({ method: 'GET', url: `/api/purchases/${allowedPurchaseId}`, headers })).statusCode).toBe(200);
    expect((await context.app.inject({ method: 'GET', url: `/api/purchases/${legacyPurchaseId}`, headers })).statusCode).toBe(200);
    expect((await context.app.inject({ method: 'GET', url: `/api/purchases/${deniedPurchaseId}`, headers })).statusCode).toBe(403);
    expect((await context.app.inject({ method: 'PATCH', url: `/api/purchases/${allowedPurchaseId}`, headers, payload: { notes: 'Atualizada' } })).statusCode).toBe(200);
    const reassigned = await context.app.inject({ method: 'PATCH', url: `/api/purchases/${allowedPurchaseId}`, headers, payload: { businessUnitId: deniedUnitId } });
    expect(reassigned.statusCode).toBe(409);
    expect(reassigned.json().error.code).toBe('PURCHASE_BUSINESS_UNIT_IMMUTABLE');
    expect((await context.app.inject({ method: 'DELETE', url: `/api/purchases/${deniedPurchaseId}`, headers })).statusCode).toBe(403);
    expect((await context.app.inject({ method: 'DELETE', url: `/api/purchases/${legacyPurchaseId}`, headers })).statusCode).toBe(200);
    expect(update).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('registers explicit Route Policy for every purchase method', async () => {
    const context = await unitScopedApp();
    const policies = context.app.routePolicyRegistry.list().filter((item) => item.path.startsWith('/api/purchases'));
    expect(policies.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
      'DELETE /api/purchases/:id', 'GET /api/purchases', 'GET /api/purchases/:id',
      'HEAD /api/purchases', 'HEAD /api/purchases/:id', 'PATCH /api/purchases/:id', 'POST /api/purchases',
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

function purchase(id: string, name: string, businessUnitId?: string): WorkspaceRecordData {
  return { id, ...purchasePayload(name, businessUnitId) };
}

function purchasePayload(name: string, businessUnitId?: string): WorkspaceRecordData {
  return {
    name,
    supplier: 'Fornecedor real',
    status: 'recebido',
    receivedAt: '2026-09-06T12:00:00.000Z',
    total: 1_250,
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
