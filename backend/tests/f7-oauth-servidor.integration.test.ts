import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { OAuthError, OAuthService, PostgresOAuthRepository } from '../api/src/oauth-server/index.js';
import { s256Challenge } from '../api/src/oauth-server/pkce.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { OAuthTokenResponse } from '../api/src/oauth-server/index.js';

/*
 * F7-A5 (REQ-F7-031, REQ-F7-065) no Postgres real (banco descartável dz23_f7_a5), pelo caminho do serviço (DatabaseService,
 * papel dz23_app): uso único sob concorrência, queda da família, nada em claro, isolamento por empresa, estado que só anda
 * para a frente e up → down → up. Depende da junção das chaves `dz23.oauth_code_hash` e `dz23.oauth_token_hash` em
 * RLS_LOOKUP_KEYS (evidencias/F07/A5/README.md). Dados SINTETICO; o afterAll apaga só o inquilino deste teste.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const upSql = readFileSync(new URL('20270101000300_f7_oauth_servidor.sql', scripts), 'utf8');
const downSql = readFileSync(new URL('down/20270101000300_f7_oauth_servidor.sql', scripts), 'utf8');
/** A F7-K2 guarda o que cada autorização pode: na volta, sai antes; na ida, entra depois. */
const k2 = (path: string) => readFileSync(new URL(`${path}20270101001200_f7_conexoes_permissoes.sql`, scripts), 'utf8');
/** E a F7-K4, que aponta para as conexões, com o prazo de guarda da F7-FIX-K4. */
const k4 = (path: '' | 'down/') => (path ? ['20270101001250_f7_resolver_duvida_antiga', '20270101001220_f7_guarda_pedidos', '20270101001210_f7_acoes_conexao'] : ['20270101001210_f7_acoes_conexao', '20270101001220_f7_guarda_pedidos', '20270101001250_f7_resolver_duvida_antiga']).map((name) => readFileSync(new URL(`${path}${name}.sql`, scripts), 'utf8')).join('\n');
const CONNECTIONS = ['connection_reads', 'connection_daily_usage', 'connection_permissions', 'connection_company_settings'];
const TABLES = ['oauth_audit_events', 'oauth_tokens', 'oauth_codes', 'oauth_grants', 'oauth_clients'];

const ISSUER = 'https://api.sintetico.exemplo';
const MCP = `${ISSUER}/mcp`;
const CIMD = 'https://app.sintetico.exemplo/oauth/cliente.json';
const REDIRECT = 'https://app.sintetico.exemplo/retorno';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

// Dezenas de transações por teste: com a máquina cheia, 20 s não bastam. Impasse o Postgres acusa em 1 s, como erro.
// A limpeza e o down pedem a tabela inteira: outra suíte escrevendo no mesmo banco os faz esperar (FIX-F7-W1, investigação da falha solta).
vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

type PgError = { code?: string; message?: string };

describeWithDatabase('F7-A5: servidor OAuth no Postgres real', () => {
  const tenantId = randomUUID();
  const A = { tenantId, companyId: randomUUID() };
  const B = { tenantId, companyId: randomUUID() };
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let service: OAuthService;
  const params = {
    response_type: 'code', client_id: CIMD, redirect_uri: REDIRECT, scope: 'sales:read balances:read', state: 'estado-sintetico-unico', resource: MCP, code_challenge: s256Challenge(VERIFIER), code_challenge_method: 'S256',
  };
  const authorize = async (scope = A) => {
    const { requestHash } = await service.startAuthorization(params, scope);
    const { redirectTo } = await service.approve({ ...scope, params, userId: 'pessoa-1', requestHash, requestId: 'req' });
    return new URL(redirectTo).searchParams.get('code')!;
  };
  const exchange = (code: string, requestId = 'req') => service.exchangeCode({ clientId: CIMD, code, codeVerifier: VERIFIER, resource: MCP, requestId });
  const refresh = (refreshToken: string) => service.refresh({ clientId: CIMD, refreshToken, requestId: 'req' });
  const active = async (tokens: OAuthTokenResponse) => (await service.introspect(tokens.access_token, MCP)).active;
  const tokensOf = async (secret: string) => (await admin.query<{ kind: string; used: boolean; revoked: boolean; reason: string | null; grant_revoked: boolean }>(
    `SELECT t.kind, t.used_at IS NOT NULL AS used, t.revoked_at IS NOT NULL AS revoked, t.revoked_reason AS reason, g.revoked_at IS NOT NULL AS grant_revoked
       FROM public.oauth_tokens t JOIN public.oauth_grants g ON g.id = t.family_id
      WHERE t.family_id = (SELECT family_id FROM public.oauth_tokens WHERE token_hash = $1)`, [sha(secret)])).rows;

  const errorOf = async (work: Promise<unknown>): Promise<PgError> => work.then(() => ({ code: 'NO_ERROR' }), (error: unknown) => error as PgError);
  const asApp = async <T>(settings: Record<string, string>, work: () => Promise<T>): Promise<T> => {
    await app.query('BEGIN');
    try {
      for (const [name, value] of Object.entries(settings)) await app.query('SELECT set_config($1, $2, true)', [name, value]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  };
  const company = (scope: typeof A) => ({ 'dz23.tenant_id': scope.tenantId, 'dz23.company_id': scope.companyId });

  /** Vínculo da pessoa com a conta e com a empresa. */
  const member = async (scope: typeof A, userId: string) => {
    await admin.query(`INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'viewer', 'active')`, [randomUUID(), scope.tenantId, scope.companyId, userId]);
    await admin.query(`INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) SELECT $1, $2, $3, 'member', 'active'
      WHERE NOT EXISTS (SELECT 1 FROM public.tenant_memberships WHERE tenant_id = $2 AND user_id = $3)`, [randomUUID(), scope.tenantId, userId]);
  };
  /** Conta e empresas de verdade: sem a linha, o acesso é recusado. */
  const account = async (...scopes: (typeof A)[]) => {
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Conta SINTETICA', 'active')", [scopes[0]!.tenantId, `f7a5-${scopes[0]!.tenantId}`]);
    for (const scope of scopes) {
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICA', 'active')", [scope.companyId, scope.tenantId, `f7a5-${scope.companyId}`]);
      await member(scope, 'pessoa-1');
    }
  };
  const erase = async (id: string) => {
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.oauth_audit_events DISABLE TRIGGER USER');
    for (const table of [...TABLES, 'company_memberships', 'tenant_memberships', 'companies']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [id]);
    await admin.query('ALTER TABLE public.oauth_audit_events ENABLE TRIGGER USER');
    await admin.query('DELETE FROM public.tenants WHERE id = $1', [id]);
    await admin.query('COMMIT');
  };
  const suspend = (table: 'company_memberships' | 'tenant_memberships', userId: string, status: string) =>
    admin.query(`UPDATE public.${table} SET status = $1 WHERE tenant_id = $2 AND user_id = $3`, [status, tenantId, userId]);

  beforeAll(async () => {
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000',
    })));
    service = new OAuthService({
      repository: new PostgresOAuthRepository(database), issuer: ISSUER, resources: [{ uri: MCP, scopes: ['sales:read', 'balances:read'] }],
      clientMetadata: { resolve: async () => ({ clientId: CIMD, name: 'Assistente SINTETICO', redirectUris: [REDIRECT], refreshAllowed: true }) },
    });
    await admin.connect();
    await app.connect();
    await account(A, B);
  });

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    await erase(tenantId);
    await Promise.all([admin.end(), app.end(), database.shutdown()]);
  });

  it('dez trocas simultâneas do mesmo código: um sucesso, dois tokens gravados e a família derrubada', async () => {
    for (let round = 0; round < 5; round += 1) {
      const code = await authorize();
      const results = await Promise.allSettled(Array.from({ length: 10 }, () => exchange(code)));
      const won = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
      expect(won).toHaveLength(1);
      for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject({ error: 'invalid_grant' });
      const rows = await tokensOf(won[0]!.access_token);
      expect(rows.map((row) => row.kind).sort()).toEqual(['acesso', 'renovacao']);
      expect(rows.every((row) => row.revoked && row.grant_revoked && row.reason === 'codigo_reutilizado')).toBe(true);
      expect(await active(won[0]!)).toBe(false);
      await expect(refresh(won[0]!.refresh_token!)).rejects.toMatchObject({ error: 'invalid_grant' });
    }
  });

  it('uma troca só: acesso e renovação valem; o segundo uso, depois, derruba os dois', async () => {
    const code = await authorize();
    const tokens = await exchange(code);
    await expect(service.introspect(tokens.access_token, MCP)).resolves.toMatchObject({ active: true, ...A, userId: 'pessoa-1', clientId: CIMD, scopes: ['sales:read', 'balances:read'] });
    await expect(exchange(code)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await active(tokens)).toBe(false);
  });

  it('dez renovações simultâneas com o mesmo token: no máximo uma vence e nada da família fica de pé', async () => {
    for (let round = 0; round < 5; round += 1) {
      const first = await exchange(await authorize());
      const results = await Promise.allSettled(Array.from({ length: 10 }, () => refresh(first.refresh_token!)));
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const rows = await tokensOf(first.access_token);
      expect(rows).toHaveLength(4);
      expect(rows.every((row) => row.grant_revoked && (row.revoked || row.used))).toBe(true);
    }
  });

  it('renovação antiga depois da rotação: a família inteira cai', async () => {
    const first = await exchange(await authorize());
    const second = await refresh(first.refresh_token!);
    const third = await refresh(second.refresh_token!);
    expect(await active(third)).toBe(true);
    await expect(refresh(first.refresh_token!)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await active(third)).toBe(false);
    await expect(refresh(third.refresh_token!)).rejects.toMatchObject({ error: 'invalid_grant' });
  });

  it('"Desconectar" no meio da renovação ou da troca: nunca sobra token de pé', async () => {
    for (let round = 0; round < 10; round += 1) {
      const tokens = await exchange(await authorize());
      const { grantId } = await service.introspect(tokens.access_token, MCP) as { grantId: string };
      const [renewed] = await Promise.allSettled([refresh(tokens.refresh_token!), service.revokeGrant({ ...A, grantId, requestId: 'req' })]);
      expect(await active(tokens)).toBe(false);
      if (renewed!.status === 'fulfilled') expect(await active(renewed!.value)).toBe(false);
    }
  });

  it.each(['company_memberships', 'tenant_memberships'] as const)('FIX-F7-W1: vínculo desligado em %s: não renova, não troca, e religar não ressuscita', async (table) => {
    const tokens = await exchange(await authorize());
    const pending = await authorize();
    try {
      await suspend(table, 'pessoa-1', 'inactive');
      await expect(refresh(tokens.refresh_token!)).rejects.toMatchObject({ error: 'invalid_grant' });
      await expect(exchange(pending)).rejects.toMatchObject({ error: 'invalid_grant' });
    } finally {
      await suspend(table, 'pessoa-1', 'active');
    }
    expect((await tokensOf(tokens.access_token)).every((row) => row.revoked && row.grant_revoked && row.reason === 'pessoa_sem_acesso')).toBe(true);
    await expect(refresh(tokens.refresh_token!)).rejects.toMatchObject({ error: 'invalid_grant' });
    await expect(exchange(pending)).rejects.toMatchObject({ error: 'invalid_grant' });
  });

  const alone = async (work: (own: typeof A, code: () => Promise<string>, setStatus: (table: 'companies' | 'tenants', status: string) => Promise<unknown>) => Promise<void>) => {
    const own = { tenantId: randomUUID(), companyId: randomUUID() };
    await account(own);
    try {
      await work(own, async () => {
        const { requestHash } = await service.startAuthorization(params, own);
        const { redirectTo } = await service.approve({ ...own, params, userId: 'pessoa-1', requestHash, requestId: 'req' });
        return new URL(redirectTo).searchParams.get('code')!;
      }, (table, status) => admin.query(`UPDATE public.${table} SET status = $1 WHERE id = $2`, [status, table === 'tenants' ? own.tenantId : own.companyId]));
    } finally {
      await erase(own.tenantId);
    }
  };

  it.each([['companies', 'empresa_suspensa'], ['tenants', 'conta_suspensa']] as const)('R-F7-60: suspensa em %s: não renova, não troca nem autoriza; ao reativar, os mesmos tokens valem', async (table, reason) => alone(async (own, code, setStatus) => {
    let tokens = await exchange(await code());
    const pending = await code();
    for (const status of table === 'tenants' ? ['trial', 'past_due', 'active'] : ['active']) {
      await setStatus(table, status);
      tokens = await refresh(tokens.refresh_token!);
    }
    await setStatus(table, 'suspended');
    // Dez ao mesmo tempo: todas recusadas e UM registro.
    const refused = await Promise.allSettled(Array.from({ length: 10 }, () => refresh(tokens.refresh_token!)));
    for (const result of refused) expect(result).toMatchObject({ status: 'rejected', reason: { error: 'temporarily_unavailable' } });
    await expect(exchange(pending)).rejects.toMatchObject({ error: 'temporarily_unavailable' });
    await expect(code()).rejects.toMatchObject({ error: 'temporarily_unavailable' });
    const trail = (await admin.query<{ grants: number; n: number }>('SELECT count(DISTINCT grant_id)::int AS grants, count(*)::int AS n FROM public.oauth_audit_events WHERE tenant_id = $1 AND reason_code = $2', [own.tenantId, reason])).rows[0];
    expect(trail).toEqual({ grants: 2, n: 2 });
    await setStatus(table, 'active');
    expect(await active(tokens)).toBe(true);
    await expect(refresh(tokens.refresh_token!)).resolves.toBeTruthy();
    await expect(exchange(pending)).resolves.toBeTruthy();
  }));

  it.each([['companies', 'archived', 'empresa_encerrada'], ['companies', 'inactive', 'empresa_encerrada'], ['tenants', 'inactive', 'conta_encerrada']] as const)('R-F7-60: %s em %s: a autorização cai e reabrir não a traz de volta', async (table, status, reason) => alone(async (_own, code, setStatus) => {
    const tokens = await exchange(await code());
    await setStatus(table, status);
    await expect(refresh(tokens.refresh_token!)).rejects.toMatchObject({ error: 'invalid_grant' });
    await setStatus(table, 'active');
    expect((await tokensOf(tokens.access_token)).every((row) => row.revoked && row.grant_revoked && row.reason === reason)).toBe(true);
    await expect(refresh(tokens.refresh_token!)).rejects.toMatchObject({ error: 'invalid_grant' });
  }));

  it('FIX-F7-W2D: empresa ou conta sem linha no banco não conta como em uso', async () => {
    const repository = new PostgresOAuthRepository(database);
    expect(await repository.scopeActive(A)).toBe(true);
    for (const scope of [{ ...A, companyId: randomUUID() }, { tenantId: randomUUID(), companyId: A.companyId }, { tenantId: 'sem-linha-sintetico', companyId: 'sem-linha-sintetico' }]) {
      expect(await repository.scopeActive(scope), JSON.stringify(scope)).toBe(false);
      await expect(service.startAuthorization(params, scope)).rejects.toMatchObject({ error: 'temporarily_unavailable' });
    }
  });

  it('FIX-F7-W1: o servidor que renova está 2 s atrasado do que trocou o código: a renovação funciona', async () => {
    const tokens = await exchange(await authorize());
    const late = new OAuthService({
      repository: new PostgresOAuthRepository(database), issuer: ISSUER, resources: [{ uri: MCP, scopes: ['sales:read', 'balances:read'] }], now: () => new Date(Date.now() - 2_000),
      clientMetadata: { resolve: async () => ({ clientId: CIMD, name: 'Assistente SINTETICO', redirectUris: [REDIRECT], refreshAllowed: true }) },
    });
    await expect(late.refresh({ clientId: CIMD, refreshToken: tokens.refresh_token!, requestId: 'req' })).resolves.toMatchObject({ token_type: 'Bearer' });
  });

  it('FIX-F7-W1: desativar o aplicativo é tudo ou nada, mesmo com uma autorização travada no meio', async () => {
    const { client } = await service.registerClient({ ...A, name: 'Tudo ou nada SINTETICO', redirectUris: [REDIRECT], confidential: false, actorId: 'dona-1', requestId: 'req' });
    const own = { ...params, client_id: client.clientId };
    const tokens: OAuthTokenResponse[] = [];
    for (let index = 0; index < 2; index += 1) {
      const { requestHash } = await service.startAuthorization(own, A);
      const { redirectTo } = await service.approve({ ...A, params: own, userId: 'pessoa-1', requestHash, requestId: 'req' });
      tokens.push(await service.exchangeCode({ clientId: client.clientId, code: new URL(redirectTo).searchParams.get('code')!, codeVerifier: VERIFIER, requestId: 'req' }));
    }
    const grants = (await admin.query<{ id: string }>('SELECT id FROM public.oauth_grants WHERE client_ref = $1 ORDER BY id', [client.id])).rows;
    await admin.query('BEGIN');
    await admin.query('SELECT 1 FROM public.oauth_grants WHERE id = $1 FOR UPDATE', [grants[1]!.id]);
    const disabling = service.disableClient({ ...A, id: client.id, actorId: 'dona-1', requestId: 'req' });
    const waiting = async () => (await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_catalog.pg_locks AS l JOIN pg_catalog.pg_stat_activity AS a ON a.pid = l.pid WHERE a.datname = current_database() AND NOT l.granted`)).rows[0]!.n;
    await vi.waitFor(async () => expect(await waiting()).toBeGreaterThan(0), { timeout: 10_000 });
    // Quem olha de fora agora: ou nada mudou, ou tudo mudou. Metade é o acesso que sobraria se o processo caísse aqui.
    const half = await asApp(company(A), async () => (await app.query<{ disabled: boolean; revoked: number }>(
      `SELECT (SELECT disabled_at IS NOT NULL FROM public.oauth_clients WHERE id = $1) AS disabled, (SELECT count(*)::int FROM public.oauth_grants WHERE client_ref = $1 AND revoked_at IS NOT NULL) AS revoked`, [client.id])).rows[0]);
    await admin.query('ROLLBACK');
    expect(half).toEqual({ disabled: false, revoked: 0 });
    expect(await disabling).toBe(true);
    for (const token of tokens) expect(await active(token)).toBe(false);
    expect(await service.disableClient({ ...A, id: 'nao-e-uuid', actorId: 'dona-1', requestId: 'req' })).toBe(false);
  });

  it('nenhuma coluna guarda código, token, segredo, verificador ou state em claro', async () => {
    const { client, clientSecret } = await service.registerClient({ ...A, name: 'Integrador SINTETICO', redirectUris: [REDIRECT], confidential: true, actorId: 'dona-1', requestId: 'req' });
    const code = await authorize();
    const first = await exchange(code);
    const second = await refresh(first.refresh_token!);
    let dump = '';
    for (const table of TABLES) dump += (await admin.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM public.${table} t WHERE tenant_id = $1`, [tenantId])).rows.map((row) => row.row).join('\n');
    for (const secret of [clientSecret!, code, first.access_token, first.refresh_token!, second.access_token, second.refresh_token!]) {
      expect(dump).toContain(sha(secret));
      expect(dump).not.toContain(secret);
      expect(dump).not.toContain(secret.replace(/^dz23_o.._/u, ''));
    }
    expect(dump).not.toMatch(/dz23_o(?:ac|at|rt|cs)_/u);
    expect(dump).not.toContain(VERIFIER);
    expect(dump).not.toContain(params.state);
    expect(client.secretHash).toBe(sha(clientSecret!));
  });

  it('erro do banco no meio desfaz tudo, não leva o código na mensagem e o código continua valendo', async () => {
    const code = await authorize();
    const error = await exchange(code, 'r'.repeat(201)).then(() => undefined, (reason: unknown) => reason as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(OAuthError);
    const visible = [error!.message, error!.stack, String((error!.cause as Error | undefined)?.message), JSON.stringify(error)].join('\n');
    expect(visible).not.toContain(code);
    expect(visible).not.toMatch(/dz23_o(?:ac|at|rt|cs)_/u);
    await expect(exchange(code)).resolves.toBeTruthy();
  });

  it('a empresa B não lê, não muda, não desconecta nem grava na A; sem empresa, nada', async () => {
    const tokens = await exchange(await authorize());
    const { grantId } = await service.introspect(tokens.access_token, MCP) as { grantId: string };
    for (const table of TABLES) {
      expect(await asApp(company(A), async () => (await app.query(`SELECT 1 FROM public.${table}`)).rowCount), table).toBeGreaterThan(0);
      expect(await asApp(company(B), async () => (await app.query(`SELECT 1 FROM public.${table}`)).rowCount), table).toBe(0);
      expect(await asApp({}, async () => (await app.query(`SELECT 1 FROM public.${table}`)).rowCount), table).toBe(0);
    }
    expect(await asApp(company(B), async () => (await app.query('UPDATE public.oauth_grants SET last_used_at = now() WHERE id = $1', [grantId])).rowCount)).toBe(0);
    expect((await errorOf(asApp(company(B), () => app.query(
      `INSERT INTO public.oauth_clients (tenant_id, company_id, kind, client_id, name, redirect_uris, refresh_allowed, created_by) VALUES ($1, $2, 'cimd', 'https://x.exemplo/c', 'SINTETICO', '["https://x.exemplo/r"]', true, 'b')`, [A.tenantId, A.companyId])))).code).toBe('42501');
    expect(await service.revokeGrant({ ...B, grantId, requestId: 'req' })).toBe(false);
    expect(await service.listGrants(B)).toEqual([]);
    // Aplicativo cadastrado à mão na A não existe na B.
    const { client } = await service.registerClient({ ...A, name: 'Só da A SINTETICO', redirectUris: [REDIRECT], confidential: false, actorId: 'dona-1', requestId: 'req' });
    await expect(service.startAuthorization({ ...params, client_id: client.clientId }, A)).resolves.toMatchObject({ client: { kind: 'cadastrado' } });
    await expect(service.startAuthorization({ ...params, client_id: client.clientId }, B)).rejects.toMatchObject({ error: 'invalid_client' });
    expect(await active(tokens)).toBe(true);
  });

  it('a busca pelo resumo mostra só aquela linha, só naquela tabela e só para leitura', async () => {
    const [one, other] = [await exchange(await authorize()), await exchange(await authorize())];
    const byHash = { 'dz23.oauth_token_hash': sha(one.access_token) };
    const seen = await asApp(byHash, async () => (await app.query<{ token_hash: string }>('SELECT token_hash FROM public.oauth_tokens')).rows);
    expect(seen).toEqual([{ token_hash: sha(one.access_token) }]);
    expect(seen).not.toContainEqual({ token_hash: sha(other.access_token) });
    for (const table of TABLES.filter((name) => name !== 'oauth_tokens')) expect(await asApp(byHash, async () => (await app.query(`SELECT 1 FROM public.${table}`)).rowCount), table).toBe(0);
    expect(await asApp(byHash, async () => (await app.query('UPDATE public.oauth_tokens SET revoked_at = now(), revoked_reason = $1', ['pessoa'])).rowCount)).toBe(0);
    expect(await asApp({ 'dz23.oauth_token_hash': '' }, async () => (await app.query('SELECT 1 FROM public.oauth_tokens')).rowCount)).toBe(0);
  });

  it('dz23_app sem DELETE nem TRUNCATE; UPDATE só no estado; a trilha recusa até o dono', async () => {
    await exchange(await authorize());
    for (const table of TABLES) {
      expect((await errorOf(asApp(company(A), () => app.query(`DELETE FROM public.${table}`)))).code, table).toBe('42501');
      expect((await errorOf(asApp(company(A), () => app.query(`TRUNCATE public.${table}`)))).code, table).toBe('42501');
    }
    for (const change of [
      "oauth_tokens SET scopes = '[\"sales:write\"]'", "oauth_tokens SET expires_at = expires_at + interval '1 day'", "oauth_tokens SET user_id = 'outra'", 'oauth_tokens SET token_hash = token_hash', "oauth_grants SET resource = 'https://x.exemplo'",
      "oauth_grants SET scopes = '[]'", 'oauth_codes SET expires_at = now()', 'oauth_codes SET code_challenge = code_challenge', 'oauth_clients SET secret_hash = NULL', "oauth_audit_events SET outcome = 'sucesso'",
    ]) expect((await errorOf(asApp(company(A), () => app.query(`UPDATE public.${change}`)))).code, change).toBe('42501');
    await admin.query('BEGIN');
    expect((await errorOf(admin.query('UPDATE public.oauth_audit_events SET outcome = outcome WHERE tenant_id = $1', [tenantId]))).message).toContain('DZ23_AUDIT_APPEND_ONLY');
    await admin.query('ROLLBACK');
  });

  it('uso e revogação só andam para a frente; só uma renovação de pé por família; resumo tem de ser SHA-256', async () => {
    const tokens = await exchange(await authorize());
    await refresh(tokens.refresh_token!);
    for (const change of ['oauth_tokens SET used_at = NULL WHERE used_at IS NOT NULL', 'oauth_tokens SET revoked_at = NULL, revoked_reason = NULL WHERE revoked_at IS NOT NULL', 'oauth_codes SET used_at = NULL WHERE used_at IS NOT NULL', "oauth_tokens SET used_at = now() + interval '1 hour' WHERE used_at IS NOT NULL"]) {
      expect((await errorOf(asApp(company(A), () => app.query(`UPDATE public.${change}`)))).message, change).toContain('DZ23_OAUTH_STATE_FORWARD_ONLY');
    }
    const copy = (hash: string) => asApp(company(A), () => app.query(
      `INSERT INTO public.oauth_tokens (tenant_id, company_id, family_id, kind, token_hash, user_id, client_id, scopes, resource, expires_at, created_at, created_by)
       SELECT tenant_id, company_id, family_id, kind, $1, user_id, client_id, scopes, resource, expires_at, created_at, created_by FROM public.oauth_tokens WHERE kind = 'renovacao' AND used_at IS NULL AND revoked_at IS NULL LIMIT 1`, [hash]));
    expect((await errorOf(copy(sha('outra-renovacao')))).code).toBe('23505');
    expect((await errorOf(copy(tokens.refresh_token!))).code).toBe('23514');
  });

  it('down recusa fora de transação e com dado; up → down → up numa transação desfeita', async () => {
    const guard = downSql.slice(downSql.indexOf('DO $f7a5_down$'), downSql.lastIndexOf('SET LOCAL search_path'));
    expect((await errorOf(admin.query(guard))).message).toContain('DOWN_NOT_IN_TRANSACTION');
    await admin.query('BEGIN');
    expect((await errorOf(admin.query(downSql))).message).toContain('DZ23_F7_OAUTH_SERVIDOR_DOWN_COM_DADOS');
    await admin.query('ROLLBACK');

    await admin.query('BEGIN');
    try {
      // Falha com "lock timeout" e o nome da tabela, em vez de estourar o tempo do teste sem dizer por quê.
      await admin.query("SET LOCAL lock_timeout = '45s'");
      await admin.query('ALTER TABLE public.oauth_audit_events DISABLE TRIGGER USER');
      for (const table of [...CONNECTIONS, ...TABLES]) await admin.query(`DELETE FROM public.${table}`);
      await admin.query('ALTER TABLE public.oauth_audit_events ENABLE TRIGGER USER');
      const exists = async () => (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_catalog.pg_class WHERE relname LIKE 'oauth\\_%' AND relkind = 'r'")).rows[0]!.n;
      await admin.query(k4('down/'));
      await admin.query(k2('down/'));
      await admin.query(downSql);
      expect(await exists()).toBe(0);
      await admin.query(upSql);
      await admin.query(k2(''));
      await admin.query(k4(''));
      expect(await exists()).toBe(5);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
