import { describe, expect, it } from 'vitest';

import { JwtTokenIssuer } from '../api/src/auth/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

describe('authenticated profile routes', () => {
  it('requires authentication', async () => {
    const context = await buildTestApp();
    try {
      expect((await context.app.inject({ method: 'GET', url: '/api/profile' })).statusCode).toBe(401);
      expect((await context.app.inject({ method: 'PATCH', url: '/api/profile', payload: { displayName: 'Visitante', locale: 'pt-BR', timezone: 'America/Sao_Paulo' } })).statusCode).toBe(401);
    } finally { await context.close(); }
  });

  it('persists editable profile fields without allowing email or role changes', async () => {
    const context = await buildTestApp();
    try {
      const session = await context.sessions.createSession({ userId: 'user-1', tenantId: 'tenant_1', companyIds: ['company-1'], role: 'manager', metadata: {}, expiresAt: '2099-08-01T00:00:00.000Z' });
      const token = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueAccessToken({ session, allowedRoles: ['manager'] });
      const headers = { authorization: `Bearer ${token}` };
      const updated = await context.app.inject({ method: 'PATCH', url: '/api/profile', headers, payload: { displayName: 'Maria Operações', phone: '+55 61 99999-0000', locale: 'pt-BR', timezone: 'America/Sao_Paulo' } });
      expect(updated.statusCode).toBe(200);
      expect(updated.json()).toMatchObject({ success: true, data: { name: 'Maria Operações', email: 'user-1@dz23.com.br', phone: '+55 61 99999-0000', language: 'pt-BR', timezone: 'America/Sao_Paulo' } });
      expect((await context.app.inject({ method: 'GET', url: '/api/profile', headers })).json()).toMatchObject({ data: { name: 'Maria Operações' } });
    } finally { await context.close(); }
  });

  it('accepts the no-avatar payload sent by the production profile form', async () => {
    const context = await buildTestApp();
    try {
      const session = await context.sessions.createSession({ userId: 'user-1', tenantId: 'tenant_1', companyIds: ['company-1'], role: 'manager', metadata: {}, expiresAt: '2099-08-01T00:00:00.000Z' });
      const token = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueAccessToken({ session, allowedRoles: ['manager'] });
      const response = await context.app.inject({
        method: 'PATCH',
        url: '/api/profile',
        headers: { authorization: `Bearer ${token}` },
        payload: { displayName: 'Maria Operações', avatarDataUrl: null, locale: 'pt-BR', timezone: 'America/Sao_Paulo' },
      });

      expect(response.statusCode, response.body).toBe(200);
    } finally { await context.close(); }
  });

  it('rejects executable or oversized avatar payloads', async () => {
    const context = await buildTestApp();
    try {
      const session = await context.sessions.createSession({ userId: 'user-1', tenantId: 'tenant_1', companyIds: ['company-1'], role: 'manager', metadata: {}, expiresAt: '2099-08-01T00:00:00.000Z' });
      const token = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueAccessToken({ session, allowedRoles: ['manager'] });
      const response = await context.app.inject({ method: 'PATCH', url: '/api/profile', headers: { authorization: `Bearer ${token}` }, payload: { displayName: 'Maria', avatarDataUrl: 'data:image/svg+xml;base64,PHN2Zz4=', locale: 'pt-BR', timezone: 'America/Sao_Paulo' } });
      expect(response.statusCode).toBe(400);
    } finally { await context.close(); }
  });
});
