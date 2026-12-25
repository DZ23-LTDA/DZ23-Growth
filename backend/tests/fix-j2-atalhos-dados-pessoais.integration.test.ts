import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

/**
 * FIX-J2 (LGPD) no Postgres real, pelas rotas: os atalhos do menu são dado pessoal. Entram na exportação da própria pessoa, em cada
 * empresa dela, e são apagados quando ela sai da empresa. Duas pessoas, duas empresas. Dados SINTETICOS.
 */
const databaseUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const jwtSecret = 'placeholder-jwt-secret-at-least-32-chars';
const tenantId = randomUUID();
const [A, B] = [randomUUID(), randomUUID()];
/** `entra` = a empresa da sessão (uma por vez): a leitora entra pela B, de onde não sai. */
const dona = { id: randomUUID(), entra: A, tenantRole: 'tenant_owner', companyRole: 'company_owner' };
const leitora = { id: randomUUID(), entra: B, tenantRole: 'viewer', companyRole: 'viewer' };
const people = [dona, leitora];
type Shortcuts = { companyId: string; favorites: Array<{ path: string }>; recents: Array<{ path: string }>; preferences: Record<string, unknown> };

const atalho = (path: string) => ({ id: path, kind: 'page', label: `Tela ${path} SINTETICO`, path });

describeWithDatabase('FIX-J2: atalhos do menu na exportação e na saída da empresa (PostgreSQL)', () => {
  const admin = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });
  let context: Awaited<ReturnType<typeof buildTestApp>>;

  const auth = async (person: typeof dona) => ({ authorization: `Bearer ${await new SignJWT({
    tenantId, role: person.tenantRole, allowedRoles: [person.tenantRole], allowedCompanyIds: [{ tenantId, companyId: person.entra }],
  } as JwtClaimsPayload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(person.id).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode(jwtSecret))}` });
  const save = (person: typeof dona, companyId: string, path: string) => context.app.workspaceRecords.saveLayout({
    tenantId, companyId, userId: person.id, canWriteCompany: false, patch: { favorites: [atalho(path)], recents: [atalho(`${path}/recente`)], preferences: { recentsLimit: 4 } },
  });
  const read = async (person: typeof dona, companyId: string) => (await context.app.workspaceRecords.readLayout({ tenantId, companyId, userId: person.id })).favorites.map((item) => item.path);
  async function status(value: string) {
    const response = await context.app.inject({ method: 'PATCH', url: `/api/users/${leitora.id}/membership`, headers: await auth(dona), payload: { companyId: A, status: value } });
    expect(response.statusCode, response.body).toBe(200);
  }
  /** Só preparação: pela rota, reativar ocupa vaga e exige assinatura, que não é o assunto aqui. */
  const reativar = () => admin.query("UPDATE company_memberships SET status = 'active' WHERE company_id::text = $1 AND user_id::text = $2", [A, leitora.id]);
  async function exported(person: typeof dona) {
    const response = await context.app.inject({ method: 'GET', url: '/api/privacy/export', headers: await auth(person) });
    expect(response.statusCode, response.body).toBe(200);
    return { body: response.body, shortcuts: (response.json() as { data: { menuShortcuts?: Shortcuts[] } }).data.menuShortcuts };
  }
  const stored = async (companyId: string) => (await admin.query<{ id: string; data: Record<string, unknown>; created_by: string | null; updated_by: string | null; deleted_at: Date | null }>(
    'SELECT id::text, data, created_by, updated_by, deleted_at FROM public.workspace_records WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyId])).rows;

  beforeAll(async () => {
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Empresa SINTETICO', 'active')", [tenantId, `tenant-${tenantId}`]);
    for (const id of [A, B]) await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO', 'active')", [id, tenantId, `company-${id}`]);
    for (const person of people) {
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'Pessoa SINTETICO', 'active')", [person.id, `${person.id}@example.com`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'active')", [randomUUID(), tenantId, person.id, person.tenantRole]);
      for (const id of [A, B]) await admin.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, 'active')", [randomUUID(), tenantId, id, person.id, person.companyRole]);
    }
    context = await buildTestApp({ DATABASE_URL: databaseUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' });
    await save(dona, A, '/dona-a');
    await save(leitora, A, '/leitora-a');
    await save(leitora, B, '/leitora-b');
  }, 60_000);

  afterAll(async () => {
    await context?.close();
    for (const table of ['workspace_activity_events', 'workspace_records', 'privacy_audit_events', 'company_memberships', 'tenant_memberships', 'access_profiles', 'companies']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [people.map((person) => person.id)]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('a exportação traz os atalhos da própria pessoa em cada empresa, e nada da outra', async () => {
    const hers = await exported(leitora);
    const summary = (hers.shortcuts ?? []).map((item) => [item.companyId, item.favorites[0]?.path, item.recents[0]?.path, item.preferences.recentsLimit]);
    expect(summary).toHaveLength(2);
    expect(summary).toEqual(expect.arrayContaining([[A, '/leitora-a', '/leitora-a/recente', 4], [B, '/leitora-b', '/leitora-b/recente', 4]]));
    expect(hers.body).not.toContain('/dona-a');
    expect((await exported(dona)).shortcuts?.map((item) => item.favorites[0]?.path)).toEqual(['/dona-a']);
  });

  it('suspensa é pausa: os atalhos ficam guardados', async () => {
    await status('suspended');
    expect(await read(leitora, A)).toEqual(['/leitora-a']);
  });

  it.each(['disabled', 'revoked'])('ao sair da empresa (%s), os dela são apagados de verdade; ficam os dela na outra empresa e os da outra pessoa', async (value) => {
    await reativar();
    await save(leitora, A, '/leitora-a');
    await status(value);
    const rows = await stored(A);
    expect(JSON.stringify(rows)).not.toContain('/leitora-a');
    expect(JSON.stringify(rows)).not.toContain(leitora.id);
    expect(await read(leitora, A)).toEqual([]);
    expect(await read(leitora, B)).toEqual(['/leitora-b']);
    expect(await read(dona, A)).toEqual(['/dona-a']);
  });

  it('depois da saída, a exportação dela só traz a empresa onde ficou, e a linha do tempo não ganhou o conteúdo apagado', async () => {
    expect((await exported(leitora)).shortcuts?.map((item) => item.companyId)).toEqual([B]);
    const events = await admin.query('SELECT snapshot FROM public.workspace_activity_events WHERE tenant_id = $1', [tenantId]);
    expect(events.rowCount).toBeGreaterThan(0);
    expect(JSON.stringify(events.rows)).not.toContain('/leitora-a');
  });

  it('registro antigo da empresa: saem os atalhos de quem saiu e fica o cadastro inicial', async () => {
    await admin.query("INSERT INTO workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'modules', $4::jsonb, $5, $5)", [
      randomUUID(), tenantId, A, JSON.stringify({ recordType: 'workspace_layout', layout: { favorites: [atalho('/antigo')], recents: [], preferences: { recentsLimit: 5, initialOnboarding: { skill: 'Loja SINTETICO' } } } }), leitora.id]);
    await reativar();
    expect(await read(leitora, A)).toEqual(['/antigo']);
    await status('disabled');
    const [company] = (await stored(A)).filter((row) => row.data.recordType === 'workspace_layout');
    expect(company).toMatchObject({ deleted_at: null, data: { atalhosDe: null, layout: { favorites: [], preferences: { initialOnboarding: { skill: 'Loja SINTETICO' } } } } });
    expect(await read(leitora, A)).toEqual([]);
  });
});
