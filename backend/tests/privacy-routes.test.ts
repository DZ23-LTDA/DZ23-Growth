import { describe, expect, it } from 'vitest';

import { JwtTokenIssuer } from '../api/src/auth/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

describe('privacy self-service routes', () => {
  it('keeps every privacy operation behind authentication', async () => {
    const context = await buildTestApp();
    try {
      const responses = await Promise.all([
        context.app.inject({ method: 'GET', url: '/api/privacy/export' }),
        context.app.inject({ method: 'GET', url: '/api/privacy/retention-policy' }),
        context.app.inject({ method: 'GET', url: '/api/privacy/erasure-requests' }),
        context.app.inject({ method: 'POST', url: '/api/privacy/erasure-requests', payload: { confirm: true } }),
      ]);
      expect(responses.map((response) => response.statusCode)).toEqual([401, 401, 401, 401]);
    } finally { await context.close(); }
  });

  it('returns the effective retention policy to an authenticated tenant member', async () => {
    const context = await buildTestApp();
    try {
      const session = await context.sessions.createSession({ userId: 'user-1', tenantId: 'tenant_1', companyIds: ['company-1'], role: 'manager', metadata: {}, expiresAt: '2099-08-01T00:00:00.000Z' });
      const token = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueAccessToken({ session, allowedRoles: ['manager'] });
      const response = await context.app.inject({ method: 'GET', url: '/api/privacy/retention-policy', headers: { authorization: `Bearer ${token}` } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ success: true, data: { version: '2026-07-27', reviewSlaDays: 15, categories: expect.arrayContaining([expect.objectContaining({ category: 'revoked_sessions', retentionDays: 90 }), expect.objectContaining({ category: 'sofia_memory_restricted', retentionDays: 90 })]) } });
    } finally { await context.close(); }
  });
});
