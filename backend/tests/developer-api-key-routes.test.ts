import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { confirmedToken } from './helpers/identity-confirmation.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';

async function token(payload: Partial<JwtClaimsPayload> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    ...payload,
  }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode(secret));
}

describe('Developer API key routes', () => {
  it('accepts a least-privilege key for a gym gate', async () => {
    const context = await buildTestApp({}, { billing: cobrancaComPlano('business') });
    const response = await context.app.inject({
      method: 'POST', url: '/api/developer/api-keys', headers: { authorization: `Bearer ${await confirmedToken(context.app, await token())}` },
      payload: { name: 'Catraca recepção', environment: 'production', permissions: ['gym:checkin'], ipAllowlist: [] },
    });
    await context.close();

    expect(response.statusCode).toBe(200);
    expect(response.json().data.apiKey.permissions).toEqual(['gym:checkin']);
    expect(response.json().data.oneTimeToken).toMatch(/^dz23_/u);
  });

  it('creates, lists, rotates and revokes a scoped hash-only key', async () => {
    const context = await buildTestApp({}, { billing: cobrancaComPlano('business') });
    const headers = { authorization: `Bearer ${await confirmedToken(context.app, await token())}` };
    const created = await context.app.inject({
      method: 'POST', url: '/api/developer/api-keys', headers,
      payload: { name: 'Sofia public API', environment: 'sandbox', permissions: ['modules:read'], ipAllowlist: ['203.0.113.0/24'] },
    });
    const createdBody = created.json().data;
    const id = createdBody.apiKey.id as string;
    const firstToken = createdBody.oneTimeToken as string;
    const listed = await context.app.inject({ method: 'GET', url: '/api/developer/api-keys', headers });
    const rotated = await context.app.inject({ method: 'POST', url: `/api/developer/api-keys/${id}/rotate`, headers });
    const revoked = await context.app.inject({ method: 'DELETE', url: `/api/developer/api-keys/${id}`, headers });
    const afterRevoke = await context.app.inject({ method: 'GET', url: '/api/developer/api-keys', headers });
    await context.close();

    expect(created.statusCode).toBe(200);
    expect(JSON.stringify(createdBody.apiKey)).not.toContain(firstToken);
    expect(JSON.stringify(createdBody.apiKey)).not.toContain('tokenDigest');
    expect(listed.json().data).toEqual([expect.objectContaining({ id, active: true, permissions: ['modules:read'] })]);
    expect(rotated.json().data.oneTimeToken).not.toBe(firstToken);
    expect(revoked.json()).toMatchObject({ success: true, data: { deleted: true, id } });
    expect(afterRevoke.json().data).toEqual([expect.objectContaining({ id, active: false })]);
  });

  it('chave de integração não cria, não troca e não remove chave nem certificado; sessão sem confirmação também não', async () => {
    const context = await buildTestApp({}, { billing: cobrancaComPlano('business') });
    const created = await context.app.inject({
      method: 'POST', url: '/api/developer/api-keys', headers: { authorization: `Bearer ${await confirmedToken(context.app, await token())}` },
      payload: { name: 'Integração', environment: 'sandbox', permissions: ['modules:read'], ipAllowlist: [] },
    });
    const { apiKey, oneTimeToken } = created.json().data as { apiKey: { id: string }; oneTimeToken: string };
    const sensitive = [
      ['POST', '/api/developer/api-keys'], ['PATCH', `/api/developer/api-keys/${apiKey.id}`], ['POST', `/api/developer/api-keys/${apiKey.id}/toggle`],
      ['POST', `/api/developer/api-keys/${apiKey.id}/rotate`], ['DELETE', `/api/developer/api-keys/${apiKey.id}`],
      ['POST', '/api/fiscal/v2/certificates'], ['DELETE', '/api/fiscal/v2/certificates/11111111-1111-4111-8111-111111111111'], ['POST', '/api/fiscal/certificate'],
    ] as const;
    const refusals: Record<string, number[]> = {};
    for (const [name, headers] of Object.entries({
      bearer: { authorization: `Bearer ${oneTimeToken}` }, header: { 'x-api-key': oneTimeToken }, session: { authorization: `Bearer ${await token()}` },
    })) {
      refusals[name] = [];
      for (const [method, url] of sensitive) refusals[name].push((await context.app.inject({ method, url, headers, payload: {} })).statusCode);
    }
    const listed = await context.app.inject({ method: 'GET', url: '/api/developer/api-keys', headers: { authorization: `Bearer ${await token()}` } });
    await context.close();

    expect(refusals).toEqual({ bearer: sensitive.map(() => 401), header: sensitive.map(() => 401), session: sensitive.map(() => 403) });
    expect(listed.json().data).toEqual([expect.objectContaining({ id: apiKey.id, active: true, name: 'Integração' })]);
  });

  it('does not list a key belonging to another tenant/company', async () => {
    const context = await buildTestApp({}, { billing: cobrancaComPlano('business') });
    await context.app.developerApiKeys.create({ tenantId: 'tenant-b', companyId: 'company-b', actorId: 'manager-b', requestId: 'seed-b', name: 'Company B key', environment: 'sandbox', permissions: ['modules:read'], ipAllowlist: [] });
    const response = await context.app.inject({ method: 'GET', url: '/api/developer/api-keys', headers: { authorization: `Bearer ${await token()}` } });
    await context.close();

    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual([]);
  });
});
