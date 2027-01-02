import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerPublicPasskeyRoutes } from '../api/src/plugins/public-passkeys.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance } from 'fastify';
import type { AuditTrailInsertRow } from '../api/src/audit-trail/index.js';

/*
 * F1-FIX5 item 2.8: entrar com chave de acesso (passkey) grava `auth.login` na trilha da empresa,
 * pelo mesmo `auditLoginOrRevoke` do login com senha e com o Google. Se a trilha falhar, a sessão
 * recém-criada é revogada e o login é recusado (falha fechada).
 */
const tenantId = 'tenant-passkey';
const companyId = 'company-passkey';
const userId = '6f1c2f1e-5a49-4c1c-9a3e-111111111111';
const sessionId = '6f1c2f1e-5a49-4c1c-9a3e-222222222222';

class FailableStore extends InMemoryAuditTrailStore {
  fail = false;
  override async insert(row: AuditTrailInsertRow): Promise<void> {
    if (this.fail) throw new Error('AUDIT_STORE_DOWN');
    await super.insert(row);
  }
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildPasskeyApp() {
  const config = ConfigService.fromEnv(validEnv());
  const store = new FailableStore();
  const revoked: string[] = [];
  const proven: string[] = [];
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorate('config', config);
  app.decorate('database', {
    health: async () => ({ status: 'connected' }),
    getClient: () => ({
      execute: async (query: { queryChunks?: unknown[] }) => {
        const text = JSON.stringify(query.queryChunks ?? query);
        if (text.includes('list_login_tenants')) return { rows: [{ tenant_id: tenantId, slug: 'empresa', name: 'Empresa', role: 'operator' }] };
        if (text.includes('list_login_companies')) return { rows: [{ company_id: companyId, role: 'accountant' }] };
        return { rows: [] };
      },
    }),
  } as unknown as FastifyInstance['database']);
  const user = { id: userId, email: 'ana@exemplo.test', status: 'active', profile: { displayName: 'Ana' } };
  app.decorate('users', {
    getUserByEmail: async () => user, getUserById: async () => user,
    validateUserActive: async () => ({ valid: true, context: { userId, status: 'active', profile: user.profile } }),
  } as unknown as FastifyInstance['users']);
  // Quem só entra com chave de acesso não tem senha.
  app.decorate('credentials', { getByUserId: async () => null } as unknown as FastifyInstance['credentials']);
  app.decorate('membership', {
    resolveMembership: async () => ({
      success: true,
      context: {
        actorId: userId, tenantId, companyId, tenantRole: 'operator', companyRole: 'accountant', roles: ['operator', 'accountant'], status: 'active',
        allowedCompanyIds: [companyId], allowedBusinessUnitIds: [],
      },
    }),
  } as unknown as FastifyInstance['membership']);
  app.decorate('sessions', {
    createSession: async (input: Record<string, unknown>) => ({
      id: sessionId, sessionId, ...input, status: 'active', refreshTokenVersion: 0, metadata: {},
      createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    }),
    markRefreshRotated: async () => undefined,
    revokeSession: async (input: { sessionId: string }) => { revoked.push(input.sessionId); },
  } as unknown as FastifyInstance['sessions']);
  app.decorate('secondFactorPolicy', { markSession: async (id: string) => { proven.push(id); } } as unknown as FastifyInstance['secondFactorPolicy']);
  app.decorate('authAttempts', { recordAttempt: async () => undefined, markSuccess: async () => undefined } as unknown as FastifyInstance['authAttempts']);
  app.decorate('authSessionAudit', { record: async () => undefined } as unknown as FastifyInstance['authSessionAudit']);
  app.decorate('auditTrail', new AuditTrailService({ repository: store, nodeEnv: 'test' }));
  await app.register(cookie);
  await registerErrorHandlerPlugin(app);
  await registerPublicPasskeyRoutes(app, config);
  const passkey = { id: 'passkey-1' };
  Object.assign(app.passkeys, { verifyLogin: async () => ({ ...passkey, userVerified: true }), listActive: async () => [passkey] });
  await app.ready();
  return { app, store, revoked, proven };
}

async function loginWithPasskey(app: FastifyInstance) {
  return app.inject({ method: 'POST', url: '/api/auth/passkeys/authentication/verify', payload: { email: 'ana@exemplo.test', response: {} } });
}

describe('F1-FIX5 item 2.8: login por passkey na trilha de auditoria', () => {
  it('grava auth.login na empresa do login, com o método passkey', async () => {
    const { app, store, proven } = await buildPasskeyApp();
    const response = await loginWithPasskey(app);
    expect(response.statusCode, response.body).toBe(200);
    expect(proven, 'a chave que conferiu a pessoa prova a sessão com os dois fatores').toEqual([sessionId]);
    const logins = store.rows.filter((row) => row.action === 'auth.login');
    expect(logins).toHaveLength(1);
    expect(logins[0]).toMatchObject({
      tenantId, companyId, actorId: userId, actorKind: 'contador', resource: 'session', recordId: sessionId,
      summary: 'Entrou no sistema com chave de acesso',
    });
    expect(logins[0]!.changes).toEqual({ method: [null, 'passkey'] });
  });

  it('se a trilha falhar, a sessão nova é revogada e o login é recusado', async () => {
    const { app, store, revoked } = await buildPasskeyApp();
    store.fail = true;
    const response = await loginWithPasskey(app);
    expect(response.statusCode).toBeGreaterThanOrEqual(500);
    expect([...new Set(revoked)]).toEqual([sessionId]);
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('chave retirada entre a conferência e a sessão: o login é recusado e a sessão nova, encerrada', async () => {
    const { app, revoked } = await buildPasskeyApp();
    Object.assign(app.passkeys, { listActive: async () => [] });
    const response = await loginWithPasskey(app);
    expect(response.statusCode, response.body).toBe(401);
    expect([...new Set(revoked)]).toEqual([sessionId]);
    expect(response.headers['set-cookie']).toBeUndefined();
  });
});
