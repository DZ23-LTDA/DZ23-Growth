import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { Argon2PasswordVerifier } from '../api/src/auth/index.js';
import { buildTestApp } from './helpers/app.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * Renovação do acesso contra o Postgres real: o mesmo pedido ao mesmo tempo gera uma renovação só, e a renovação
 * antiga não vale depois de sair, trocar a senha ou trocar de empresa. Os demais casos estão em
 * auth-renovacao-resposta-perdida.test.ts.
 */
const databaseUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase([
  'TENANT_DATABASE_INTEGRATION_URL',
  'TENANT_MIGRATION_DATABASE_INTEGRATION_URL',
]);

const SENHA = 'Primeira#Senha2026';
const SENHA_NOVA = 'Segunda#Senha2026';
const navegador = { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0' };
const PEDIDO = 'pedido_do_navegador_da_pessoa_0001';

type Sessao = { sessionId: string; accessToken: string; cookie: string; ip: string };

describeWithDatabase('renovação do acesso contra o PostgreSQL', () => {
  let contexto: Awaited<ReturnType<typeof buildTestApp>>;
  let db: Pool;
  let endereco = 0;

  beforeAll(async () => {
    contexto = await buildTestApp({ DATABASE_URL: databaseUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000', RATE_LIMIT_MAX: '1000' });
    db = new Pool({ connectionString: migrationDatabaseUrl, max: 2 });
  }, 60_000);
  afterAll(async () => {
    await db?.end();
    await contexto?.close();
  });

  const post = (url: string, payload: Record<string, unknown>, ip: string, headers: Record<string, string> = {}) =>
    contexto.app.inject({ method: 'POST', url, payload, remoteAddress: ip, headers: { ...navegador, ...headers } });
  const cookieDe = (resposta: { headers: Record<string, unknown> }) => /dz23_rt=([^;]*)/u.exec(String(resposta.headers['set-cookie'] ?? ''))?.[1] ?? '';

  /** Pessoa nova com vínculo em duas empresas de inquilinos diferentes. */
  async function pessoa() {
    const id = randomUUID();
    const email = `${id}@example.com`;
    await db.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'Pessoa Renovação', 'active')", [id, email]);
    await db.query(
      "INSERT INTO user_credentials (id, user_id, password_hash, password_algorithm, password_version, status) VALUES ($1, $2, $3, 'argon2id', 1, 'active')",
      [randomUUID(), id, await new Argon2PasswordVerifier().hashPassword(SENHA)],
    );
    const empresas = [randomUUID(), randomUUID()];
    const tenantId = randomUUID();
    const tenantSlug = `ren-${tenantId}`;
    for (const [indice, companyId] of empresas.entries()) {
      const inquilino = indice === 0 ? tenantId : randomUUID();
      await db.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino', 'active')", [inquilino, `ren-${inquilino}`]);
      await db.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa', 'active')", [companyId, inquilino, `ren-${companyId}`]);
      await db.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), inquilino, id]);
      await db.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), inquilino, companyId, id]);
    }
    return { id, email, empresas, tenantSlug };
  }

  async function entrar({ email, tenantSlug }: { email: string; tenantSlug: string }): Promise<Sessao> {
    endereco += 1;
    const ip = `10.31.0.${endereco}`;
    const resposta = await post('/api/auth/login', { email, tenantSlug, password: SENHA }, ip);
    expect(resposta.statusCode, resposta.body).toBe(200);
    const dados = resposta.json().data as { accessToken: string; sessionId: string };
    return { ...dados, cookie: cookieDe(resposta), ip };
  }

  async function renovar(sessao: Sessao, cookie: string, attemptId = PEDIDO, sessionId = sessao.sessionId) {
    const resposta = await post('/api/auth/refresh', { sessionId, attemptId }, sessao.ip, { cookie: `dz23_rt=${cookie}` });
    return { status: resposta.statusCode, codigo: resposta.json().code as string | undefined, cookie: cookieDe(resposta) };
  }

  const linha = async (sessionId: string) =>
    (await db.query<{ status: string; refresh_token_version: number }>('SELECT status, refresh_token_version FROM auth_sessions WHERE id = $1', [sessionId])).rows[0]!;

  it('o mesmo pedido oito vezes ao mesmo tempo: uma renovação só no banco, a mesma resposta para todos', async () => {
    const sessao = await entrar(await pessoa());
    const antes = await linha(sessao.sessionId);
    const respostas = await Promise.all(Array.from({ length: 8 }, () => renovar(sessao, sessao.cookie)));
    expect(respostas.map((item) => item.status)).toEqual(Array(8).fill(200));
    expect(new Set(respostas.map((item) => item.cookie)).size).toBe(1);
    expect(await linha(sessao.sessionId)).toEqual({ status: 'active', refresh_token_version: antes.refresh_token_version + 1 });
  }, 60_000);

  it('pedidos diferentes com a mesma renovação ao mesmo tempo: no máximo um passa e a sessão é encerrada', async () => {
    const sessao = await entrar(await pessoa());
    const respostas = await Promise.all([1, 2, 3, 4].map((numero) => renovar(sessao, sessao.cookie, `pedido_de_uma_copia_do_cookie_000${numero}`)));
    expect(respostas.filter((item) => item.status === 200).length).toBeLessThanOrEqual(1);
    expect((await linha(sessao.sessionId)).status).toBe('revoked');
  }, 60_000);

  it('depois de sair: a renovação copiada é recusada', async () => {
    const sessao = await entrar(await pessoa());
    const atual = await renovar(sessao, sessao.cookie);
    expect((await post('/api/auth/logout', { sessionId: sessao.sessionId }, sessao.ip, { cookie: `dz23_rt=${atual.cookie}` })).statusCode).toBe(200);
    for (const cookie of [sessao.cookie, atual.cookie]) expect(await renovar(sessao, cookie)).toMatchObject({ status: 401, codigo: 'AUTH_REFRESH_SESSION_REVOKED', cookie: '' });
  }, 60_000);

  it('depois de trocar a senha: a renovação de antes é recusada nesta sessão, que é encerrada, e nas outras', async () => {
    const quem = await pessoa();
    const [sessao, outroAparelho] = [await entrar(quem), await entrar(quem)];
    const troca = await post('/api/auth/password/change', { currentPassword: SENHA, newPassword: SENHA_NOVA }, sessao.ip, {
      authorization: `Bearer ${sessao.accessToken}`, cookie: `dz23_rt=${sessao.cookie}`,
    });
    expect(troca.statusCode, troca.body).toBe(200);
    expect((await linha(sessao.sessionId)).status).toBe('active');
    expect(await renovar(outroAparelho, outroAparelho.cookie)).toMatchObject({ status: 401, codigo: 'AUTH_REFRESH_SESSION_REVOKED' });
    expect(await renovar(sessao, sessao.cookie)).toMatchObject({ status: 401, codigo: 'AUTH_REFRESH_REUSED', cookie: '' });
    expect((await linha(sessao.sessionId)).status).toBe('revoked');
  }, 60_000);

  it('com a empresa trocada: a renovação da empresa anterior não vale nem para a sessão antiga nem para a nova', async () => {
    const quem = await pessoa();
    const sessao = await entrar(quem);
    const destino = quem.empresas[1];
    const troca = await post('/api/auth/session/company', { companyId: destino }, sessao.ip, { authorization: `Bearer ${sessao.accessToken}`, cookie: `dz23_rt=${sessao.cookie}` });
    expect(troca.statusCode, troca.body).toBe(200);
    const nova = (troca.json().data as { sessionId: string }).sessionId;
    expect(await renovar(sessao, sessao.cookie)).toMatchObject({ status: 401, codigo: 'AUTH_REFRESH_SESSION_REVOKED' });
    expect(await renovar(sessao, sessao.cookie, PEDIDO, nova)).toMatchObject({ status: 401, codigo: 'AUTH_REFRESH_INVALID' });
    expect((await linha(nova)).status).toBe('active');
    expect((await renovar(sessao, cookieDe(troca), PEDIDO, nova)).status).toBe(200);
  }, 60_000);
});
