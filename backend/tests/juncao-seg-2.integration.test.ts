import { randomUUID } from 'node:crypto';

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { accountChangesFor } from '../api/src/auth/index.js';
import { DeveloperApiKeyService } from '../api/src/developer/index.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { PASSWORD, passkeyScenario } from './helpers/passkey-scenario.js';
import { VirtualAuthenticator } from './helpers/virtual-authenticator.js';

import type { Person } from './helpers/passkey-scenario.js';

/*
 * JUNCAO-SEG-2: as garantias que dependem dos dois assuntos juntos, a mudança de acesso numa vez só por pessoa (SEG-13) e a chave de acesso
 * (R-CHAVE). Pela rota HTTP, contra o PostgreSQL real.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const NEW_PASSWORD = 'Terceira#Senha2026';

describeWithDatabase('mudança de acesso e chave de acesso na mesma vez', () => {
  // Leitura parada por mais de dois segundos é interrompida pelo próprio banco.
  const scenario = passkeyScenario({ DATABASE_STATEMENT_TIMEOUT: '2000' });
  const { call, ok, person, signIn, withPassword, withPasskey, asSession, enroll, enter, loginOptions, sessions, createApiKey, keyHolder } = scenario;

  beforeAll(scenario.start, 60_000);
  afterAll(scenario.stop);
  afterEach(() => { vi.restoreAllMocks(); });

  async function link(user: Person): Promise<string> {
    const token = randomUUID().replace(/-/gu, '').repeat(2);
    await scenario.context.app.accountFlows.seedPasswordResetForTest({ token, userId: user.id });
    return token;
  }
  const reset = (token: string) => call('POST', '/api/auth/password/reset/confirm', { token, password: NEW_PASSWORD });
  const login = (user: Person, password: string) => call('POST', '/api/auth/login', { email: user.email, password, tenantSlug: user.tenants[0]!.slug });
  const passkeys = async (user: Person) => (await scenario.db.query('SELECT suspended_at IS NULL AS active FROM user_passkeys WHERE user_id = $1', [user.id])).rows.map((row) => row.active as boolean);
  const apiKeys = async (user: Person) => (await scenario.db.query('SELECT active FROM developer_api_keys WHERE tenant_id = $1', [user.tenants[0]!.id])).rows.map((row) => row.active as boolean);

  it('redefinir a senha suspende chaves de acesso e chaves de API juntas: se uma etapa falha, nada muda', async () => {
    const { user, session, key } = await keyHolder();
    const strong = asSession((await withPasskey(session, key)).data);
    expect((await createApiKey(strong)).status).toBe(200);
    const token = await link(user);

    vi.spyOn(DeveloperApiKeyService.prototype, 'suspendAllCreatedBy').mockRejectedValueOnce(new Error('falha de teste'));
    expect((await reset(token)).status).toBeGreaterThanOrEqual(500);
    expect([await passkeys(user), await apiKeys(user)]).toEqual([[true], [true]]);
    expect((await call('GET', '/api/auth/me', undefined, strong)).status).toBe(200);
    expect((await enter(user, key)).status).toBe(200);
    expect((await login(user, PASSWORD)).status).toBe(200);

    expect((await reset(token)).status).toBe(200);
    expect([await passkeys(user), await apiKeys(user), await sessions(user)]).toEqual([[false], [false], 0]);
    expect((await enter(user, key)).status).toBe(401);
  }, 60_000);

  it('chave de API e chave de acesso pedidas antes e concluídas depois da redefinição não nascem', async () => {
    const { user, session, key } = await keyHolder();
    const strong = asSession((await withPasskey(session, key)).data);
    const other = new VirtualAuthenticator(scenario.site);
    const options = await ok('POST', '/api/auth/passkeys/registration/options', undefined, strong);
    const token = await link(user);
    const holder = await scenario.db.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`dz23:account:${user.id}`]);
      const waiting = async (total: number) => vi.waitFor(async () => {
        const { rows } = await scenario.db.query(
          `SELECT count(DISTINCT waiter.pid)::int AS total FROM pg_locks waiter
             JOIN pg_locks held ON held.locktype = 'advisory' AND held.granted AND held.database = waiter.database
              AND held.classid = waiter.classid AND held.objid = waiter.objid AND held.objsubid = waiter.objsubid
            WHERE waiter.locktype = 'advisory' AND NOT waiter.granted AND held.pid = $1`, [(holder as unknown as { processID: number }).processID]);
        expect(rows[0].total).toBe(total);
      }, { timeout: 1_500, interval: 20 });
      // A redefinição é a primeira da fila; as duas credenciais já passaram pela porta com a sessão ainda aberta.
      const changed = reset(token);
      await waiting(1);
      const born = [
        createApiKey(strong),
        call('POST', '/api/auth/passkeys/registration/verify', { name: 'Outro', response: other.register(options as never) }, strong),
      ];
      await waiting(3);
      await holder.query('COMMIT');
      expect((await changed).status).toBe(200);
      for (const answer of await Promise.all(born)) expect(answer.status, answer.body).toBeGreaterThanOrEqual(400);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    expect([await passkeys(user), await apiKeys(user), await sessions(user)]).toEqual([[false], [], 0]);
  }, 60_000);

  it('código de recuperação da conta usado depois do pedido de revisão: quem usou controla o acesso, e a liberação é recusada', async () => {
    const { user, session, key } = await keyHolder();
    const strong = asSession((await withPasskey(session, key)).data);
    const { recoveryCodes } = await ok('POST', '/api/auth/recovery-codes', undefined, strong) as { recoveryCodes: string[] };
    const accounts = accountChangesFor(scenario.context.app);
    const admin = await person();
    const release = (id: string) => accounts.resolveSecondFactorRequest({
      id, platformActorId: admin.id, decision: 'release', reason: 'Falei com a pessoa e conferi o cadastro', identityCheck: 'phone_call',
    });
    const open = async () => (await scenario.db.query("SELECT id FROM auth_second_factor_requests WHERE user_id = $1 AND status = 'open'", [user.id])).rows.map((row) => row.id as string);
    // Se a hora do uso não pôde cancelar o pedido na entrada, ela ainda vale na decisão.
    const uses = vi.spyOn(accounts.constructor.prototype as { cancelSecondFactorRequest: () => Promise<void> }, 'cancelSecondFactorRequest').mockResolvedValue(undefined);

    await accounts.requestSecondFactorReview({ userId: user.id, origin: 'password_reset' });
    const [asked] = await open();
    expect((await call('POST', '/api/auth/step-up/code', { code: recoveryCodes[0]! }, session)).status).toBe(200);
    await expect(release(asked!)).rejects.toMatchObject({ reason: 'request_answered' });
    expect([await open(), await passkeys(user)]).toEqual([[], [true]]);

    // O pedido feito depois do último código vale.
    await accounts.requestSecondFactorReview({ userId: user.id, origin: 'password_reset' });
    await release((await open())[0]!);
    expect([await passkeys(user), await sessions(user)]).toEqual([[], 0]);
    uses.mockRestore();
  }, 60_000);

  it('entrada pela chave com o banco parado no meio: pede para tentar de novo, sem sessão; depois a pessoa entra', async () => {
    const user = await person();
    const { key } = await enroll(await withPassword(await signIn(user)));
    const before = await sessions(user);
    const response = key.answer(await loginOptions(user));
    const holder = await scenario.db.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE public.user_credentials IN ACCESS EXCLUSIVE MODE');
      const answer = await call('POST', '/api/auth/passkeys/authentication/verify', { email: user.email, response });
      expect(answer.status, answer.body).toBe(503);
      expect([answer.code, answer.cookie]).toEqual(['AUTH_TEMPORARILY_UNAVAILABLE', undefined]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await sessions(user)).toBe(before);
    expect((await enter(user, key)).status).toBe(200);
  }, 60_000);
});
