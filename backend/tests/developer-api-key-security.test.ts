import { describe, expect, it } from 'vitest';

import {
  DeveloperApiKeyService,
  InMemoryDeveloperApiKeyRepository,
} from '../api/src/developer/index.js';
import type { DeveloperApiKeyError } from '../api/src/developer/index.js';

function setup() {
  const repository = new InMemoryDeveloperApiKeyRepository();
  const service = new DeveloperApiKeyService({ create: async () => repository });
  return { repository, service };
}

async function createKey(
  service: DeveloperApiKeyService,
  overrides: Partial<Parameters<DeveloperApiKeyService['create']>[0]> = {},
) {
  return service.create({
    tenantId: 'tenant-a',
    companyId: 'company-a',
    actorId: 'manager-a',
    requestId: 'request-create',
    name: 'Public Sofia A',
    environment: 'sandbox',
    permissions: ['modules:read'],
    ipAllowlist: [],
    ...overrides,
  });
}

describe('Developer API key security boundary', () => {
  it('stores only a digest and audits every lifecycle mutation', async () => {
    const { repository, service } = setup();
    const created = await createKey(service);

    expect(repository.records[0]?.tokenDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(JSON.stringify(repository.records)).not.toContain(created.oneTimeToken);

    await service.update({ tenantId: 'tenant-a', companyId: 'company-a', id: created.record.id, actorId: 'manager-a', requestId: 'request-update', patch: { name: 'Renamed key' } });
    await service.toggle({ tenantId: 'tenant-a', companyId: 'company-a', id: created.record.id, actorId: 'manager-a', requestId: 'request-toggle', });
    const rotated = await service.rotate({ tenantId: 'tenant-a', companyId: 'company-a', id: created.record.id, actorId: 'manager-a', requestId: 'request-rotate' });
    await service.revoke({ tenantId: 'tenant-a', companyId: 'company-a', id: created.record.id, actorId: 'manager-a', requestId: 'request-revoke' });

    expect(rotated?.oneTimeToken).not.toBe(created.oneTimeToken);
    expect(repository.audit.map((event) => event.action)).toEqual([
      'key.created', 'key.updated', 'key.toggled', 'key.rotated', 'key.revoked',
    ]);
    expect(repository.audit.every((event) => event.tenantId === 'tenant-a' && event.companyId === 'company-a')).toBe(true);
  });

  it.each([
    { label: 'expired', overrides: { expiresAt: new Date(Date.now() - 1_000) }, permission: 'modules:read' as const, ip: '203.0.113.10', code: 'DEVELOPER_API_KEY_EXPIRED' },
    { label: 'permission denied', overrides: { permissions: ['contacts:read' as const] }, permission: 'modules:read' as const, ip: '203.0.113.10', code: 'DEVELOPER_API_KEY_PERMISSION_DENIED' },
    { label: 'IP denied', overrides: { ipAllowlist: ['198.51.100.10'] }, permission: 'modules:read' as const, ip: '203.0.113.10', code: 'DEVELOPER_API_KEY_IP_DENIED' },
  ])('denies and audits $label credentials', async ({ overrides, permission, ip, code }) => {
    const { repository, service } = setup();
    const created = await createKey(service, overrides);

    await expect(service.authenticate({ token: created.oneTimeToken, sourceIp: ip, permission, requestId: `request-${code}` }))
      .rejects.toMatchObject<Partial<DeveloperApiKeyError>>({ code, statusCode: 403 });
    expect(repository.audit.at(-1)).toMatchObject({ action: 'key.denied', outcome: 'denied', reasonCode: code });
  });

  it('revokes immediately, allows CIDR matches, and audits unknown-key denials without storing the presented token', async () => {
    const { repository, service } = setup();
    const created = await createKey(service, { ipAllowlist: ['203.0.113.0/24'] });

    await expect(service.authenticate({ token: created.oneTimeToken, sourceIp: '203.0.113.42', permission: 'modules:read', requestId: 'request-valid' }))
      .resolves.toMatchObject({ tenantId: 'tenant-a', companyId: 'company-a', apiKeyId: created.record.id });
    await service.revoke({ tenantId: 'tenant-a', companyId: 'company-a', id: created.record.id, actorId: 'manager-a', requestId: 'request-revoke' });
    await expect(service.authenticate({ token: created.oneTimeToken, sourceIp: '203.0.113.42', permission: 'modules:read', requestId: 'request-revoked' }))
      .rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_REVOKED', statusCode: 403 });

    const unknown = 'dz23_test_unknown-value-that-must-not-be-persisted';
    await expect(service.authenticate({ token: unknown, sourceIp: '203.0.113.42', permission: 'modules:read', requestId: 'request-unknown' }))
      .rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_INVALID', statusCode: 401 });
    expect(JSON.stringify(repository.audit)).not.toContain(unknown);
    expect(repository.audit.at(-1)).toMatchObject({ action: 'key.denied', outcome: 'denied', reasonCode: 'DEVELOPER_API_KEY_INVALID' });
    expect(repository.audit.at(-1)).not.toHaveProperty('tenantId');
  });

  it('rejects unsupported IPv6 CIDR entries instead of silently denying every request', async () => {
    const { service } = setup();

    await expect(createKey(service, { ipAllowlist: ['2001:db8::/32'] }))
      .rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_IP_ALLOWLIST_INVALID', statusCode: 400 });
  });

  it('records key and route scopes for a denied cross-company channel attempt', async () => {
    const { repository, service } = setup();
    const created = await createKey(service);
    const principal = await service.authenticate({ token: created.oneTimeToken, sourceIp: '203.0.113.42', permission: 'modules:read', requestId: 'request-auth' });

    await expect(service.denyChannelScope({ principal, requestId: 'request-cross-scope', sourceIp: '203.0.113.42', channelKey: 'company-b-channel', routeScope: { tenantId: 'tenant-b', companyId: 'company-b' } }))
      .rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_CHANNEL_SCOPE_DENIED', statusCode: 403 });
    expect(repository.audit.at(-1)).toMatchObject({
      tenantId: 'tenant-a', companyId: 'company-a',
      routeTenantId: 'tenant-b', routeCompanyId: 'company-b',
      reasonCode: 'DEVELOPER_API_KEY_CHANNEL_SCOPE_DENIED',
    });
  });

  it('sem conseguir conferir quem criou a chave, recusa com 503 e pede nova tentativa', async () => {
    const { service } = setup();
    const { oneTimeToken: token } = await createKey(service);
    service.setCreatorCheck(async () => { throw new Error('falha de teste'); });
    await expect(service.authenticate({ token, sourceIp: '10.0.0.1', permission: 'modules:read', requestId: 'request-check' }))
      .rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_CHECK_UNAVAILABLE', statusCode: 503 });
  });
});
