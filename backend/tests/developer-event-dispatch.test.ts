import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';

async function token(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Partial<JwtClaimsPayload> = { tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer(issuer).setAudience(audience).setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode(secret));
}

describe('developer event dispatcher', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('dispatches only matching webhooks from the authenticated company and never exposes the secret', async () => {
    const fetcher = vi.fn(async () => new Response('{"accepted":true}', { status: 202 }));
    vi.stubGlobal('fetch', fetcher);
    const context = await buildTestApp({}, { billing: cobrancaComPlano('business') });
    const records: Array<Record<string, unknown>> = [];
    context.app.workspaceRecords.create = vi.fn(async (input) => {
      const record = { ...input.data, id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, resource: input.resource };
      records.push(record);
      return record;
    });
    context.app.workspaceRecords.list = vi.fn(async (input) => {
      const items = records.filter((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && (!input.recordTypes?.length || input.recordTypes.includes(String(item.recordType))));
      return { items, total: items.length, page: input.page, pageSize: input.pageSize };
    });
    context.app.workspaceRecords.update = vi.fn(async (input) => {
      const record = records.find((item) => item.id === input.id && item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource);
      if (!record) return undefined;
      Object.assign(record, input.data);
      return record;
    });
    context.app.workspaceRecords.delete = vi.fn(async (input) => {
      const index = records.findIndex((item) => item.id === input.id && item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource);
      if (index < 0) return false;
      records.splice(index, 1);
      return true;
    });
    const headersA = { authorization: `Bearer ${await token()}` };
    const createdA = await context.app.inject({ method: 'POST', url: '/api/developer/webhooks', headers: headersA, payload: { name: 'Webhook A', url: 'https://93.184.216.34/hook-a', events: ['contact.created'], active: true, environment: 'sandbox', retryPolicy: 'none', timeoutMs: 2000, headers: {} } });
    await context.app.workspaceRecords.create({ tenantId: 'tenant-b', companyId: 'company-b', resource: 'modules', actorId: 'manager-b', data: { recordType: 'developer_webhook', name: 'Webhook B', url: 'https://93.184.216.35/hook-b', events: ['contact.created'], active: true, environment: 'sandbox', retryPolicy: 'none', timeoutMs: 2000, headers: {} } });
    expect(createdA.statusCode, createdA.body).toBe(200);
    const oneTimeSecret = createdA.json().data.oneTimeSecret as string;

    const dispatched = await context.app.inject({ method: 'POST', url: '/api/developer/events/dispatch', headers: headersA, payload: { event: 'contact.created', environment: 'sandbox' } });
    const logs = await context.app.inject({ method: 'GET', url: '/api/developer/logs', headers: headersA });
    const cleared = await context.app.inject({ method: 'DELETE', url: '/api/developer/logs', headers: headersA });
    const afterClear = await context.app.inject({ method: 'GET', url: '/api/developer/logs', headers: headersA });
    await context.close();

    expect(dispatched.statusCode, dispatched.body).toBe(200);
    expect(dispatched.json()).toMatchObject({ success: true, data: { matched: 1, deliveries: [expect.objectContaining({ ok: true, status: 202, attempts: 1 })] } });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(logs.json()).toMatchObject({ success: true, data: [expect.objectContaining({ type: 'webhook', status: 202, environment: 'sandbox' })] });
    expect(cleared.json()).toMatchObject({ success: true, data: { deleted: 1 } });
    expect(afterClear.json()).toMatchObject({ success: true, data: [] });
    expect(records).toContainEqual(expect.objectContaining({ recordType: 'developer_audit_event', action: 'logs.cleared', status: 1, tenantId: 'tenant_1', companyId: 'company-1' }));
    expect(context.app.workspaceRecords.list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant_1', companyId: 'company-1', recordTypes: ['developer_webhook_delivery'] }));
    expect(String(fetcher.mock.calls[0]?.[0])).toContain('/hook-a');
    expect(JSON.stringify(dispatched.json())).not.toContain(oneTimeSecret);
    expect(JSON.stringify(dispatched.json())).not.toContain('tenant_1');
  });
});
