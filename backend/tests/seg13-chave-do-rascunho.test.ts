import { describe, expect, it } from 'vitest';

import { JwtTokenIssuer, hashSessionToken } from '../api/src/auth/index.js';
import { draftKeyOf } from '../api/src/auth/sessions/draft-key.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

/* SEG-13: a chave que abre o que a pessoa preenchia no navegador só sai do servidor para a sessão aberta dela, na empresa em que está. */
const owner = { tenantId: 'tenant_1', companyId: 'company-1', userId: 'user-1' };

async function signedIn(userId = owner.userId) {
  const context = await buildTestApp();
  const session = await context.sessions.createSession({
    userId, tenantId: owner.tenantId, companyIds: [owner.companyId], role: 'manager',
    metadata: { deviceName: 'Caixa 1', ipHash: hashSessionToken('203.0.113.10'), userAgentHash: hashSessionToken('teste') },
    expiresAt: '2099-08-01T00:00:00.000Z',
  });
  const token = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueAccessToken({ session, allowedRoles: ['manager'] });
  const ask = (authorization?: string) => context.app.inject({ method: 'GET', url: '/api/auth/draft-key', headers: authorization ? { authorization } : {} });
  return { context, session, token, ask };
}

describe('SEG-13 chave do rascunho', () => {
  it('a mesma pessoa na mesma empresa recebe sempre a mesma chave, sem cache, e a resposta diz de quem é', async () => {
    const { context, token, ask } = await signedIn();
    const first = await ask(`Bearer ${token}`);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.json().data).toEqual({ companyId: 'company-1', userId: 'user-1', key: draftKeyOf(context.config.get('JWT_SECRET'), owner) });
    expect(Buffer.from(first.json().data.key, 'base64')).toHaveLength(32);
    expect((await ask(`Bearer ${token}`)).json().data.key).toBe(first.json().data.key);
    await context.close();
  });

  it('sem entrar, ou com a sessão encerrada, o servidor não entrega', async () => {
    const { context, session, token, ask } = await signedIn();
    expect((await ask()).statusCode).toBe(401);
    await context.sessions.revokeSession({ sessionId: session.id });
    const ended = await ask(`Bearer ${token}`);
    expect(ended.statusCode).toBe(401);
    expect(ended.body).not.toContain('"key"');
    await context.close();
  });

  it('muda com a pessoa, a empresa, o inquilino e o segredo, e as partes não se confundem', () => {
    const secret = 'segredo-sintetico-de-teste-com-32-caracteres';
    const keys = [
      draftKeyOf(secret, owner), draftKeyOf(`${secret}-outro`, owner), draftKeyOf(secret, { ...owner, userId: 'user-2' }),
      draftKeyOf(secret, { ...owner, companyId: 'company-2' }), draftKeyOf(secret, { ...owner, tenantId: 'tenant_2' }),
      draftKeyOf(secret, { tenantId: 'a', companyId: 'bc', userId: 'd' }), draftKeyOf(secret, { tenantId: 'ab', companyId: 'c', userId: 'd' }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});
