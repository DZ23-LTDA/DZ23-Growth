import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { expect, it } from 'vitest';

import { Argon2PasswordVerifier } from '../api/src/auth/index.js';
import {
  PostgresTotpRepository,
  TotpService,
  base32Decode,
  bindTotpService,
  hotp,
  normalizeRecoveryCode,
} from '../api/src/auth/totp/index.js';
import { registerPublicAuthTotpRoutes } from '../api/src/plugins/public-auth-totp.js';
import { buildTestApp } from './helpers/app.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F1-E3 contra o Postgres real: segredo cifrado em `user_totp` (nunca em claro), códigos de
 * recuperação só como hash e consumidos uma vez, desafio só com hash do token, 5 erros matam o
 * desafio, login com código emite a sessão, RLS por usuário (dz23.credential_user_id).
 * Usuário, inquilino e empresa sintéticos, ids novos a cada execução.
 */

const databaseUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase([
  'TENANT_DATABASE_INTEGRATION_URL',
  'TENANT_MIGRATION_DATABASE_INTEGRATION_URL',
]);

const user = randomUUID();
const otherUser = randomUUID();
const tenant = randomUUID();
const company = randomUUID();
const password = 'senha-sintetica-do-teste-e3';
const email = `${user}@example.com`;
const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0 Safari/537.36';

describeWithDatabase('verificação em duas etapas contra o PostgreSQL (F1-E3)', () => {
  it('ativa, exige o código no login, consome recuperação uma vez e isola por usuário', async () => {
    const context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    });
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });
    const appPool = new Pool({ connectionString: databaseUrl, max: 1 });
    let current = Date.now();
    const clock = { now: () => new Date(current) };
    const advance = (seconds: number) => { current += seconds * 1000; };
    const codeNow = (secret: Buffer) => hotp(secret, Math.floor(current / 30_000));

    try {
      await cleanup(fixtures);
      await seed(fixtures);
      if (!context.app.hasRoute({ method: 'POST', url: '/api/auth/login/totp' })) {
        await registerPublicAuthTotpRoutes(context.app, context.config);
      }
      bindTotpService(context.app, new TotpService({
        repository: new PostgresTotpRepository(context.database),
        secret: context.config.get('JWT_SECRET'),
        clock,
      }));

      const login = () => context.app.inject({
        method: 'POST', url: '/api/auth/login', headers: { 'user-agent': userAgent }, payload: { email, password },
      });
      const loginTotp = (challengeId: string, code: string) => context.app.inject({
        method: 'POST', url: '/api/auth/login/totp', headers: { 'user-agent': userAgent }, payload: { challengeId, code },
      });

      const first = await login();
      expect(first.statusCode, first.body).toBe(200);
      const accessToken = first.json().data.accessToken as string;
      const authed = (url: string, payload?: Record<string, unknown>) => context.app.inject({
        method: 'POST', url, headers: { authorization: `Bearer ${accessToken}`, 'user-agent': userAgent }, ...(payload ? { payload } : {}),
      });

      const setup = await authed('/api/auth/totp/setup', { currentPassword: password });
      expect(setup.statusCode, setup.body).toBe(200);
      const secretBase32 = new URL(setup.json().data.otpauthUrl as string).searchParams.get('secret')!;
      const secret = base32Decode(secretBase32);

      const pending = await fixtures.query<{ secret_encrypted: Buffer; confirmed_at: Date | null }>(
        'SELECT secret_encrypted, confirmed_at FROM public.user_totp WHERE user_id = $1::uuid', [user],
      );
      expect(pending.rows).toHaveLength(1);
      expect(pending.rows[0]!.confirmed_at).toBeNull();
      const atRest = pending.rows[0]!.secret_encrypted;
      expect(atRest.toString('utf8')).not.toContain(secretBase32);
      expect(atRest.includes(secret)).toBe(false);
      expect(JSON.parse(atRest.toString('utf8'))).toMatchObject({ algorithm: 'AES-256-GCM', keyId: 'auth-totp-v1' });

      const confirm = await authed('/api/auth/totp/confirm', { code: codeNow(secret) });
      expect(confirm.statusCode, confirm.body).toBe(200);
      const recoveryCodes = confirm.json().data.recoveryCodes as string[];
      expect(recoveryCodes).toHaveLength(10);
      const stored = await fixtures.query<{ recovery_codes_hash: string[]; confirmed_at: Date | null }>(
        'SELECT recovery_codes_hash, confirmed_at FROM public.user_totp WHERE user_id = $1::uuid', [user],
      );
      expect(stored.rows[0]!.confirmed_at).not.toBeNull();
      expect(stored.rows[0]!.recovery_codes_hash).toHaveLength(10);
      for (const hash of stored.rows[0]!.recovery_codes_hash) expect(hash).toMatch(/^[0-9a-f]{64}$/u);
      const storedText = stored.rows[0]!.recovery_codes_hash.join(',');
      for (const code of recoveryCodes) expect(storedText).not.toContain(normalizeRecoveryCode(code)!);
      advance(30);

      // Senha certa: só o desafio, sem cookie; no banco só o hash do token.
      const challenged = await login();
      expect(challenged.statusCode, challenged.body).toBe(200);
      expect(challenged.headers['set-cookie']).toBeUndefined();
      expect(challenged.json().data.status).toBe('totp_required');
      const challengeId = challenged.json().data.challengeId as string;
      const token = challengeId.split('.').pop()!;
      const challengeRows = await fixtures.query<{ token_hash: string; login_context: Record<string, unknown> }>(
        'SELECT token_hash, login_context FROM public.user_totp_challenges WHERE user_id = $1::uuid', [user],
      );
      expect(challengeRows.rows).toHaveLength(1);
      expect(challengeRows.rows[0]!.token_hash).not.toContain(token);
      expect(JSON.stringify(challengeRows.rows)).not.toContain(token);
      expect(challengeRows.rows[0]!.login_context).toMatchObject({ tenantId: tenant, companyIds: [company] });

      for (let attempt = 1; attempt <= 5; attempt += 1) await loginTotp(challengeId, '000000');
      const dead = await loginTotp(challengeId, codeNow(secret));
      expect(dead.statusCode).toBe(401);
      expect(dead.json()).toMatchObject({ code: 'TOTP_CHALLENGE_INVALID' });

      // 5 erros contaram para a trava do usuário; um login certo zera.
      const good = await loginTotp((await login()).json().data.challengeId as string, codeNow(secret));
      expect(good.statusCode, good.body).toBe(200);
      expect(good.headers['set-cookie']).toBeDefined();
      const meResponse = await context.app.inject({
        method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${good.json().data.accessToken as string}` },
      });
      expect(meResponse.statusCode, meResponse.body).toBe(200);
      advance(30);

      const recovery = recoveryCodes[4]!;
      const viaRecovery = await loginTotp((await login()).json().data.challengeId as string, recovery);
      expect(viaRecovery.statusCode, viaRecovery.body).toBe(200);
      const reused = await loginTotp((await login()).json().data.challengeId as string, recovery);
      expect(reused.statusCode).toBe(400);
      expect(reused.json()).toMatchObject({ code: 'TOTP_CODE_INVALID' });
      const afterRecovery = await fixtures.query<{ remaining: number }>(
        'SELECT cardinality(recovery_codes_hash) AS remaining FROM public.user_totp WHERE user_id = $1::uuid', [user],
      );
      expect(Number(afterRecovery.rows[0]!.remaining)).toBe(9);

      // RLS: o app sem escopo, ou com o escopo de outro usuário, não vê nada.
      const visible = async (scopeUserId: string | null) => {
        const client = await appPool.connect();
        try {
          await client.query('BEGIN');
          if (scopeUserId) await client.query("SELECT set_config('dz23.credential_user_id', $1, true)", [scopeUserId]);
          const totpRows = await client.query('SELECT count(*)::int AS n FROM public.user_totp');
          const challengeCount = await client.query('SELECT count(*)::int AS n FROM public.user_totp_challenges');
          const updated = await client.query('UPDATE public.user_totp SET failed_attempts = 0 WHERE user_id = $1::uuid', [user]);
          await client.query('ROLLBACK');
          return { totp: totpRows.rows[0].n as number, challenges: challengeCount.rows[0].n as number, updated: updated.rowCount };
        } finally {
          client.release();
        }
      };
      expect(await visible(null)).toEqual({ totp: 0, challenges: 0, updated: 0 });
      expect(await visible(otherUser)).toEqual({ totp: 0, challenges: 0, updated: 0 });
      const own = await visible(user);
      expect(own.totp).toBe(1);
      expect(own.updated).toBe(1);

      // Desligar com código do aplicativo apaga o registro e os desafios.
      advance(30);
      const disabled = await authed('/api/auth/totp/disable', { code: codeNow(secret) });
      expect(disabled.statusCode, disabled.body).toBe(200);
      const gone = await fixtures.query(
        'SELECT (SELECT count(*) FROM public.user_totp WHERE user_id = $1::uuid)::int AS totp, (SELECT count(*) FROM public.user_totp_challenges WHERE user_id = $1::uuid)::int AS challenges',
        [user],
      );
      expect(gone.rows[0]).toEqual({ totp: 0, challenges: 0 });
      const plain = await login();
      expect(plain.json().data.accessToken).toEqual(expect.any(String));
    } finally {
      await cleanup(fixtures).catch(() => undefined);
      await fixtures.end();
      await appPool.end();
      await context.close();
    }
  }, 60_000);
});

async function seed(database: Pool): Promise<void> {
  const verifier = new Argon2PasswordVerifier({ memoryCost: 8192, timeCost: 1 });
  await database.query('INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, \'active\')', [user, email, 'Dono E3']);
  await database.query('INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, \'active\')', [otherUser, `${otherUser}@example.com`, 'Outro E3']);
  await database.query(
    'INSERT INTO user_credentials (id, user_id, password_hash, password_algorithm, password_version, status) VALUES ($1, $2, $3, \'argon2id\', 1, \'active\')',
    [randomUUID(), user, await verifier.hashPassword(password)],
  );
  await database.query('INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, $3, \'active\')', [tenant, `e3-${tenant}`, 'Inquilino E3']);
  await database.query(
    'INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, \'active\')',
    [company, tenant, `e3-${company}`, 'Empresa Teste E3'],
  );
  await database.query(
    'INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, \'manager\', \'active\')',
    [randomUUID(), tenant, user],
  );
  await database.query(
    'INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, \'manager\', \'active\')',
    [randomUUID(), tenant, company, user],
  );
}

async function cleanup(database: Pool): Promise<void> {
  const users = [user, otherUser];
  await database.query('DELETE FROM public.user_totp_challenges WHERE user_id::text = ANY($1::text[])', [users]);
  await database.query('DELETE FROM public.user_totp WHERE user_id::text = ANY($1::text[])', [users]);
  await database.query('DELETE FROM auth_session_audit_events WHERE user_id::text = ANY($1::text[])', [users]);
  await database.query('DELETE FROM auth_sessions WHERE user_id::text = ANY($1::text[])', [users]);
  await database.query('DELETE FROM user_credentials WHERE user_id::text = ANY($1::text[])', [users]);
  await database.query('DELETE FROM company_memberships WHERE tenant_id = $1 OR user_id = ANY($2::text[])', [tenant, users]);
  await database.query('DELETE FROM tenant_memberships WHERE tenant_id = $1 OR user_id = ANY($2::text[])', [tenant, users]);
  await database.query('DELETE FROM companies WHERE tenant_id = $1', [tenant]);
  await database.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [users]);
  await database.query('DELETE FROM tenants WHERE id::text = $1', [tenant]);
}
