import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { Argon2PasswordVerifier } from '../api/src/auth/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * Permissões finas e o acesso já aberto, pela rota HTTP e com o Postgres real: mudar as permissões de alguém encerra a
 * sessão, a renovação e as chaves de API dessa pessoa; o resto da empresa segue como estava.
 */
const databaseUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const PASSWORD = 'Primeira#Senha2026';
const browser = { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0' };
const tenantId = randomUUID();
const companyId = randomUUID();
const people = { dona: randomUUID(), gestora: randomUUID(), caixa: randomUUID(), outra: randomUUID() };
type Person = keyof typeof people;
type Session = { accessToken: string; sessionId: string; refresh: string };
type Profile = { name: string; grants: Array<{ resource: string; actions: string[]; ownOnly: boolean }>; scopes: { bankAccountIds: 'all'; costCenterIds: 'all' } };

const all = { bankAccountIds: 'all', costCenterIds: 'all' } as const;
const caixa: Profile = { name: 'Caixa', grants: [{ resource: 'pos', actions: ['view', 'create'], ownOnly: false }, { resource: 'customers', actions: ['view'], ownOnly: false }], scopes: all };
const gestao: Profile = { name: 'Gestão', grants: [{ resource: 'users', actions: ['view', 'edit'], ownOnly: false }, { resource: 'pos', actions: ['view', 'create'], ownOnly: false }], scopes: all };

describeWithDatabase('perfil de acesso alterado e as sessões abertas', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let db: Pool;
  let caixaId: string;
  let gestaoId: string;

  let address = 0;
  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, session?: Session, payload?: Record<string, unknown>, headers: Record<string, string> = {}) => {
    address += 1;
    return context.app.inject({
      method, url, remoteAddress: `10.7.${Math.floor(address / 250)}.${(address % 250) + 1}`,
      headers: { ...browser, ...headers, ...(session ? { authorization: `Bearer ${session.accessToken}` } : {}) },
      ...(payload ? { payload } : {}),
    });
  };

  async function signedIn(person: Person): Promise<Session> {
    const response = await call('POST', '/api/auth/login', undefined, { email: `${people[person]}@example.com`, password: PASSWORD });
    expect(response.statusCode, response.body).toBe(200);
    const data = response.json().data as { accessToken: string; sessionId: string };
    return { ...data, refresh: /dz23_rt=([^;]+)/u.exec(String(response.headers['set-cookie']))?.[1] ?? '' };
  }
  const me = async (session: Session) => (await call('GET', '/api/auth/me', session)).statusCode;
  const refresh = async (session: Session) => (await call('POST', '/api/auth/refresh', undefined, { sessionId: session.sessionId }, {
    origin: context.config.get('APP_PUBLIC_URL')!, cookie: `dz23_rt=${session.refresh}`,
  })).statusCode;
  const newKey = async (person: Person) => (await context.app.developerApiKeys.create({
    tenantId, companyId, actorId: people[person], requestId: 'teste', name: `Chave de ${person}`, environment: 'sandbox', permissions: ['modules:read'], ipAllowlist: [],
  })).oneTimeToken;
  const useKey = (token: string) => context.app.developerApiKeys.authenticate({ token, sourceIp: '127.0.0.1', permission: 'modules:read', requestId: 'teste' })
    .then(() => 'aceita', (error: { code?: string }) => error.code);
  const assign = (session: Session, person: Person, profileId: string) => call('PUT', `/api/access/members/${people[person]}`, session, { profileId });
  const edit = (session: Session, id: string, profile: Profile) => call('PUT', `/api/access/profiles/${id}`, session, profile);
  const preset = async (key: string) => (await db.query<{ id: string }>('SELECT id::text FROM access_profiles WHERE company_id = $1 AND is_system AND preset_key = $2', [companyId, key])).rows[0]!.id;

  beforeAll(async () => {
    context = await buildTestApp({
      DATABASE_URL: databaseUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000', RATE_LIMIT_MAX: '1000',
    }, { billing: cobrancaComPlano('enterprise', tenantId, companyId) });
    db = new Pool({ connectionString: migrationDatabaseUrl, max: 2 });
    await db.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino', 'active')", [tenantId, `perfil-${tenantId}`]);
    await db.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa', 'active')", [companyId, tenantId, `perfil-${companyId}`]);
    await context.database.withTenantScope({ tenantId, companyId }, async (transaction) => {
      const { sql } = await import('drizzle-orm');
      await transaction.execute(sql`SELECT dz23_private.provision_company_access_presets(${tenantId}, ${companyId})`);
    });
    const passwordHash = await new Argon2PasswordVerifier().hashPassword(PASSWORD);
    for (const [person, id] of Object.entries(people)) {
      await db.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [id, `${id}@example.com`, person]);
      await db.query(
        "INSERT INTO user_credentials (id, user_id, password_hash, password_algorithm, password_version, status) VALUES ($1, $2, $3, 'argon2id', 1, 'active')",
        [randomUUID(), id, passwordHash],
      );
      await db.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, id]);
      await db.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenantId, companyId, id, person === 'dona' ? 'company_owner' : 'operator', await preset(person === 'dona' ? 'dono' : 'atendente')],
      );
    }
    const dona = await signedIn('dona');
    const created = [await call('POST', '/api/access/profiles', dona, caixa), await call('POST', '/api/access/profiles', dona, gestao)];
    for (const response of created) expect(response.statusCode, response.body).toBe(201);
    [caixaId, gestaoId] = created.map((response) => response.json().data.id as string) as [string, string];
  }, 60_000);

  afterAll(async () => {
    await db?.end();
    await context?.close();
  });

  it('trocar a pessoa de perfil encerra a sessão, a renovação e as chaves de API dela', async () => {
    const [dona, alvo, outra] = [await signedIn('dona'), await signedIn('caixa'), await signedIn('outra')];
    const [chave, chaveDaDona] = [await newKey('caixa'), await newKey('dona')];
    expect([await me(alvo), await useKey(chave)]).toEqual([200, 'aceita']);

    const changed = await assign(dona, 'caixa', caixaId);
    expect(changed.statusCode, changed.body).toBe(200);

    const reasons = await db.query('SELECT DISTINCT reason_code FROM auth_session_audit_events WHERE session_id = $1 AND action = $2', [alvo.sessionId, 'session_revoked']);
    expect(reasons.rows).toEqual([{ reason_code: 'ACCESS_PROFILE_CHANGED' }]);
    expect([await me(alvo), await refresh(alvo), await useKey(chave)]).toEqual([401, 401, 'DEVELOPER_API_KEY_REVOKED']);
    expect([await me(dona), await me(outra), await useKey(chaveDaDona)]).toEqual([200, 200, 'aceita']);

    // Confirmar o perfil que a pessoa já tem não muda nada.
    const again = await signedIn('caixa');
    expect((await assign(dona, 'caixa', caixaId)).statusCode).toBe(200);
    expect(await me(again)).toBe(200);
  });

  it('editar as permissões do perfil atinge quem usa o perfil, e só essas pessoas', async () => {
    const dona = await signedIn('dona');
    expect((await assign(dona, 'caixa', caixaId)).statusCode).toBe(200);
    const [alvo, outra, chave] = [await signedIn('caixa'), await signedIn('outra'), await newKey('caixa')];

    const semClientes: Profile = { ...caixa, grants: [caixa.grants[0]!] };
    expect((await edit(dona, caixaId, semClientes)).statusCode).toBe(200);
    expect([await me(alvo), await refresh(alvo), await useKey(chave)]).toEqual([401, 401, 'DEVELOPER_API_KEY_REVOKED']);
    expect([await me(outra), await me(dona)]).toEqual([200, 200]);

    const back = await signedIn('caixa');
    expect((await edit(dona, caixaId, { ...semClientes, grants: [{ ...semClientes.grants[0]!, ownOnly: true }] })).statusCode).toBe(200);
    expect(await me(back)).toBe(401);
  });

  it('mudar só o nome, ou mandar as mesmas permissões em outra ordem, não encerra nada', async () => {
    const dona = await signedIn('dona');
    expect((await edit(dona, caixaId, caixa)).statusCode).toBe(200);
    expect((await assign(dona, 'caixa', caixaId)).statusCode).toBe(200);
    const [alvo, chave] = [await signedIn('caixa'), await newKey('caixa')];
    const renamed = await edit(dona, caixaId, { ...caixa, name: 'Caixa da loja', grants: [...caixa.grants].reverse().map((grant) => ({ ...grant, actions: [...grant.actions].reverse() })) });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json().data.name).toBe('Caixa da loja');
    expect([await me(alvo), await useKey(chave)]).toEqual([200, 'aceita']);
    expect(await refresh(alvo)).toBe(200);
  });

  it('quem edita o próprio perfil continua na sessão do pedido; as outras sessões dela e das colegas caem', async () => {
    const dona = await signedIn('dona');
    for (const person of ['gestora', 'outra'] as const) expect((await assign(dona, person, gestaoId)).statusCode).toBe(200);
    const [atual, celular, colega] = [await signedIn('gestora'), await signedIn('gestora'), await signedIn('outra')];
    const chave = await newKey('gestora');

    const changed = await edit(atual, gestaoId, { ...gestao, grants: [gestao.grants[0]!] });
    expect(changed.statusCode, changed.body).toBe(200);
    expect([await me(atual), await refresh(atual)]).toEqual([200, 200]);
    expect([await me(celular), await refresh(celular), await me(colega), await useKey(chave)]).toEqual([401, 401, 401, 'DEVELOPER_API_KEY_REVOKED']);
  });

  it('perfil com gente não sai; sem gente sai e ninguém perde a sessão', async () => {
    const dona = await signedIn('dona');
    expect((await assign(dona, 'caixa', caixaId)).statusCode).toBe(200);
    const alvo = await signedIn('caixa');
    expect((await call('DELETE', `/api/access/profiles/${caixaId}`, dona)).statusCode).toBe(409);
    expect(await me(alvo)).toBe(200);

    expect((await assign(dona, 'caixa', await preset('vendedor'))).statusCode).toBe(200);
    expect(await me(alvo)).toBe(401);
    const depois = await signedIn('caixa');
    expect((await call('DELETE', `/api/access/profiles/${caixaId}`, dona)).statusCode).toBe(200);
    expect(await me(depois)).toBe(200);
  });

  it('duas mudanças ao mesmo tempo na mesma pessoa terminam as duas', async () => {
    const dona = await signedIn('dona');
    const alvo = await signedIn('outra');
    const [first, second] = [await preset('vendedor'), await preset('operador_caixa')];
    const responses = await Promise.all([assign(dona, 'outra', first), assign(dona, 'outra', second), assign(dona, 'outra', first), assign(dona, 'outra', second)]);
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200, 200]);
    expect(await me(alvo)).toBe(401);
  });
});
