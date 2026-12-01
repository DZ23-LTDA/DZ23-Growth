import { describe, expect, it, vi } from 'vitest';

import {
  InMemoryAuthSessionAuditRepository,
  InMemorySessionRepository,
  SessionsService,
  hashSessionToken,
} from '../api/src/auth/index.js';

/*
 * F1-FIX7 item 6 (MÉDIO): na troca de sessão, `session_revoked`/`session_created` são gravados
 * DEPOIS do COMMIT (a trilha `session.company.switch` já foi gravada dentro da transação). Se a
 * auditoria da sessão falhar, a troca já aconteceu: o cliente precisa receber os tokens novos. O
 * erro vai para o log em vez de derrubar a resposta.
 */
const refreshToken = 'dz23_rt_fix7_refresh_token';

class FailingAudit extends InMemoryAuthSessionAuditRepository {
  failing = false;
  override async record(input: Parameters<InMemoryAuthSessionAuditRepository['record']>[0]) {
    if (this.failing) throw new Error('auditoria da sessão fora do ar');
    return super.record(input);
  }
}

async function activeSession(sessions: SessionsService) {
  const session = await sessions.createSession({
    userId: 'user-1', tenantId: 'tenant_1', companyIds: ['company-1', 'company-2'], role: 'manager',
    expiresAt: '2099-08-01T00:00:00.000Z',
  });
  await sessions.markRefreshRotated({ sessionId: session.id, refreshTokenHash: hashSessionToken(refreshToken), refreshTokenVersion: 1 });
  return session;
}

describe('F1-FIX7 item 6: auditoria da sessão depois do COMMIT não derruba a troca', () => {
  it('auditoria falha: a troca devolve a sessão e os tokens novos, e o erro vai para o log', async () => {
    const audit = new FailingAudit();
    const logger = { error: vi.fn() };
    const sessions = new SessionsService(new InMemorySessionRepository(), audit, logger);
    const current = await activeSession(sessions);
    audit.failing = true;

    const result = await sessions.switchSession(
      {
        revoke: { sessionId: current.id, expectedRefreshTokenHash: hashSessionToken(refreshToken) },
        create: { userId: 'user-1', tenantId: 'tenant_1', companyIds: ['company-1', 'company-2'], role: 'manager', expiresAt: '2099-08-01T00:00:00.000Z' },
      },
      async () => ({ value: 'tokens-novos', refreshTokenHash: hashSessionToken('dz23_rt_novo'), refreshTokenVersion: 1 }),
      { reasonCode: 'SESSION_COMPANY_SWITCH' },
    );

    expect(result?.value).toBe('tokens-novos');
    expect(result?.revoked.status).toBe('revoked');
    expect((await sessions.getSessionById(result!.session.id))?.status).toBe('active');
    expect(logger.error).toHaveBeenCalled();
    const [bindings] = logger.error.mock.calls[0]!;
    expect(bindings).toMatchObject({ action: 'session_revoked' });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(refreshToken);
  });

  it('auditoria funcionando: grava saída e entrada como antes', async () => {
    const audit = new InMemoryAuthSessionAuditRepository();
    const sessions = new SessionsService(new InMemorySessionRepository(), audit, { error: vi.fn() });
    const current = await activeSession(sessions);
    const result = await sessions.switchSession(
      {
        revoke: { sessionId: current.id, expectedRefreshTokenHash: hashSessionToken(refreshToken) },
        create: { userId: 'user-1', tenantId: 'tenant_1', companyIds: ['company-1'], role: 'manager', expiresAt: '2099-08-01T00:00:00.000Z' },
      },
      async () => ({ value: 'ok', refreshTokenHash: hashSessionToken('dz23_rt_ok'), refreshTokenVersion: 1 }),
    );
    const revoked = await audit.listBySession(current.id);
    const created = await audit.listBySession(result!.session.id);
    expect(revoked.map((event) => event.action)).toContain('session_revoked');
    expect(created.map((event) => event.action)).toContain('session_created');
  });
});
