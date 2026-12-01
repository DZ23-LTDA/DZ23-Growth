import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { membershipRoleToActorRole } from '../api/src/security/rbac/membership-actor-role.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F1-FIX13 no Postgres real (banco descartável dz23_f1_fix13; a API conecta como dz23_app, com RLS
 * ativo). Perfis lidos do banco: os 8 perfis prontos provisionados na empresa e gravados no vínculo
 * de cada membro (company_memberships.access_profile_id). Prova, pela API inteira:
 *   - estoque: comprador lê e grava movimento (saldo muda no banco); financeiro, contador, vendedor
 *     e atendente recebem 403 ACCESS_ACTION_DENIED e nenhum movimento é gravado;
 *   - atendimento: vendedor e atendente leem conversas; financeiro, contador e comprador recebem 403;
 *   - PDV: comprador não vê o caixa (403); o dono vê (200, consulta real ao banco).
 *
 * F1-FIX15 (auditoria do FIX12+13):
 *   - item 1: orçamento do PDV avançado nasce com o dono; outro vendedor ("só os seus") não o
 *     altera (403 ACCESS_OWN_ONLY, banco sem mudança) nem o vê; o dono altera (banco muda);
 *   - item 3: caso negativo da RLS (como dz23_app SEM o escopo, nada aparece); o token traz o papel
 *     do vínculo; erro da limpeza não é engolido.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyId = randomUUID();
const users = {
  dono: randomUUID(), financeiro: randomUUID(), contador: randomUUID(), vendedor: randomUUID(), vendedor2: randomUUID(), comprador: randomUUID(), atendente: randomUUID(),
};
type UserKey = keyof typeof users;
// Papel da empresa (RBAC grosso) e perfil pronto gravado no vínculo (o que decide aqui).
const memberships: Record<UserKey, { role: string; preset: string }> = {
  dono: { role: 'company_owner', preset: 'dono' },
  financeiro: { role: 'financial', preset: 'financeiro' },
  contador: { role: 'accountant', preset: 'contador' },
  vendedor: { role: 'sales', preset: 'vendedor' },
  vendedor2: { role: 'sales', preset: 'vendedor' },
  comprador: { role: 'operator', preset: 'comprador' },
  atendente: { role: 'operator', preset: 'atendente' },
};

describeWithDatabase('F1-FIX13: estoque, atendimento e PDV decidem pelo perfil, no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const appClient = new Client({ connectionString: appUrl });
  let context: Awaited<ReturnType<typeof buildTestApp>>;

  beforeAll(async () => {
    await admin.connect();
    await appClient.connect();
    await cleanup();
    await seed();
    const moduleAccess = new InMemoryWorkspaceModuleAccessService();
    moduleAccess.enable({ tenantId, companyId }, 'inventory');
    moduleAccess.enable({ tenantId, companyId }, 'pos');
    context = await buildTestApp(
      { DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' },
      { moduleAccess, billing: cobrancaComPlano('business', tenantId, companyId) },
    );
  }, 120_000);

  afterAll(async () => {
    // F1-FIX15: falha da limpeza aparece (não é engolida); as conexões fecham mesmo assim.
    let cleanupError: unknown;
    try {
      await context?.close();
      await cleanup();
    } catch (error) {
      cleanupError = error;
    } finally {
      await appClient.end();
      await admin.end();
    }
    if (cleanupError) throw cleanupError;
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM inventory_stock_movements WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM workspace_records WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [Object.values(users)]);
  }

  async function seed(): Promise<void> {
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino FIX13', 'active')", [tenantId, `fix13-${run}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa FIX13', 'active')", [companyId, tenantId, `fix13-${run}`]);
    // Os perfis prontos são gravados pela função do banco, como dz23_app no escopo da empresa (RLS).
    await appClient.query('BEGIN');
    await appClient.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
    await appClient.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, companyId]);
    await appClient.query('COMMIT');
    for (const key of Object.keys(users) as UserKey[]) {
      const { role, preset } = memberships[key];
      const profile = await admin.query<{ id: string }>(
        'SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, companyId, preset],
      );
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[key], `fix13-${key}-${run}@exemplo.test`, `FIX13 ${key}`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, users[key]]);
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenantId, companyId, users[key], role, profile.rows[0]!.id],
      );
    }
  }

  /** Papel do token = papel do RBAC que o vínculo da empresa dá (coerente com o membership). */
  async function token(key: UserKey): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    const role = membershipRoleToActorRole(memberships[key].role)!;
    return new SignJWT({
      tenantId, role, allowedRoles: [role], allowedCompanyIds: [{ tenantId, companyId }],
    } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject(users[key]).setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }

  async function call(key: UserKey, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Record<string, unknown>) {
    return context.app.inject({
      method, url,
      headers: { authorization: `Bearer ${await token(key)}`, 'idempotency-key': `fix13-${randomUUID()}` },
      ...(payload ? { payload } : {}),
    });
  }

  /** Leitura como dz23_app no escopo da empresa (RLS ativo: sem o escopo, nada aparece). */
  async function asApp<T extends Record<string, unknown>>(text: string, values: unknown[]): Promise<T[]> {
    await appClient.query('BEGIN');
    try {
      await appClient.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      const { rows } = await appClient.query<T>(text, values);
      await appClient.query('COMMIT');
      return rows;
    } catch (error) {
      await appClient.query('ROLLBACK');
      throw error;
    }
  }

  async function movementCount(): Promise<number> {
    const rows = await asApp<{ total: string }>('SELECT count(*)::text AS total FROM inventory_stock_movements WHERE tenant_id = $1', [tenantId]);
    return Number(rows[0]!.total);
  }

  it('estoque: comprador lê e grava (saldo no banco); os outros perfis recebem 403 sem gravar', async () => {
    const product = await call('comprador', 'POST', '/api/products', { name: 'Produto FIX13', price: 10, stock: 0, active: true });
    expect(product.statusCode, product.body).toBe(200);
    const productId = product.json().data.id as string;

    const entry = await call('comprador', 'POST', '/api/inventory/movements', { productId, type: 'entrada', quantity: 4 });
    expect(entry.statusCode, entry.body).toBe(200);
    const list = await call('comprador', 'GET', '/api/inventory/movements');
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().data).toEqual([expect.objectContaining({ productId, type: 'entrada', previousStock: 0, resultingStock: 4 })]);
    expect(await movementCount()).toBe(1);

    for (const key of ['financeiro', 'contador', 'vendedor', 'atendente'] as const) {
      const read = await call(key, 'GET', '/api/inventory/movements');
      expect(read.statusCode, `${key}: ${read.body}`).toBe(403);
      expect(read.json().error.code).toBe('ACCESS_ACTION_DENIED');
      expect(read.body).not.toContain(productId);
      const write = await call(key, 'POST', '/api/inventory/movements', { productId, type: 'saida', quantity: 1 });
      expect(write.statusCode, `${key}: ${write.body}`).toBe(403);
      expect(write.json().error.code).toBe('ACCESS_ACTION_DENIED');
    }
    expect(await movementCount()).toBe(1);
    const stock = await asApp<{ stock: string }>("SELECT data->>'stock' AS stock FROM workspace_records WHERE id = $1", [productId]);
    expect(stock).toEqual([{ stock: '4' }]);
  }, 120_000);

  it('atendimento: vendedor e atendente leem conversas; financeiro, contador e comprador recebem 403', async () => {
    for (const key of ['dono', 'vendedor', 'atendente'] as const) {
      const response = await call(key, 'GET', '/api/inbox/conversations');
      expect(response.statusCode, `${key}: ${response.body}`).toBe(200);
    }
    for (const key of ['financeiro', 'contador', 'comprador'] as const) {
      for (const url of ['/api/inbox/conversations', '/api/inbox/quality', '/api/inbox/queues']) {
        const response = await call(key, 'GET', url);
        expect(response.statusCode, `${key} ${url}: ${response.body}`).toBe(403);
        expect(response.json().error.code).toBe('ACCESS_ACTION_DENIED');
      }
      const created = await call(key, 'POST', '/api/inbox/conversations', { queueId: randomUUID(), customerName: 'X', channel: 'web_chat' });
      expect(created.statusCode, `${key}: ${created.body}`).toBe(403);
      expect(created.json().error.code).toBe('ACCESS_ACTION_DENIED');
    }
  }, 120_000);

  it('PDV: comprador não vê o caixa (403); o dono vê (200, consulta real)', async () => {
    const denied = await call('comprador', 'GET', '/api/pos/register/current');
    expect(denied.statusCode, denied.body).toBe(403);
    expect(denied.json().error.code).toBe('ACCESS_ACTION_DENIED');
    const open = await call('vendedor', 'POST', '/api/pos/registers/open', { operator: 'Vendedor', initialAmount: 0 });
    expect(open.statusCode, open.body).toBe(403);
    expect(open.json().error.code).toBe('ACCESS_ACTION_DENIED');
    const allowed = await call('dono', 'GET', '/api/pos/register/current');
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(allowed.json().data).toBeNull();
  }, 120_000);

  it('RLS: como dz23_app SEM o escopo da empresa nada aparece (nem movimento nem registro)', async () => {
    await appClient.query('BEGIN');
    try {
      const movements = await appClient.query('SELECT id FROM inventory_stock_movements WHERE tenant_id = $1', [tenantId]);
      const records = await appClient.query('SELECT id FROM workspace_records WHERE tenant_id = $1', [tenantId]);
      expect(movements.rows).toEqual([]);
      expect(records.rows).toEqual([]);
    } finally {
      await appClient.query('ROLLBACK');
    }
    // Com o escopo, os mesmos dados aparecem (o vazio acima é da RLS, não de banco vazio).
    expect((await asApp<{ id: string }>('SELECT id::text FROM workspace_records WHERE tenant_id = $1', [tenantId])).length).toBeGreaterThan(0);
    expect((await asApp<{ id: string }>('SELECT id::text FROM inventory_stock_movements WHERE tenant_id = $1', [tenantId])).length).toBeGreaterThan(0);
  }, 120_000);

  it('PDV avançado (F1-FIX15 item 1): vendedor não altera nem vê o orçamento de outro vendedor', async () => {
    const created = await call('vendedor', 'POST', '/api/pos/advanced/quotes', {
      validUntil: '2026-12-31', items: [{ productId: 'produto-1', name: 'Produto', quantity: 1, unitPrice: 10 }], total: 10, idempotencyKey: `orcamento-${run}`,
    });
    expect(created.statusCode, created.body).toBe(200);
    const quoteId = created.json().data.id as string;
    const stored = async () => asApp<{ status: string; owner: string }>(
      "SELECT data->>'status' AS status, data->>'ownerId' AS owner FROM workspace_records WHERE id = $1", [quoteId],
    );
    expect(await stored()).toEqual([{ status: 'aberto', owner: users.vendedor }]);

    const foreign = await call('vendedor2', 'PATCH', `/api/pos/advanced/quotes/${quoteId}`, { status: 'cancelado' });
    expect(foreign.statusCode, foreign.body).toBe(403);
    expect(foreign.json().error.code).toBe('ACCESS_OWN_ONLY');
    expect(await stored()).toEqual([{ status: 'aberto', owner: users.vendedor }]);
    const otherList = await call('vendedor2', 'GET', '/api/pos/advanced');
    expect(otherList.statusCode, otherList.body).toBe(200);
    expect(otherList.body).not.toContain(quoteId);

    const own = await call('vendedor', 'PATCH', `/api/pos/advanced/quotes/${quoteId}`, { status: 'convertido' });
    expect(own.statusCode, own.body).toBe(200);
    expect(await stored()).toEqual([{ status: 'convertido', owner: users.vendedor }]);
    const ownList = await call('vendedor', 'GET', '/api/pos/advanced');
    expect(ownList.json().data.quotes.map((item: { id: string }) => item.id)).toEqual([quoteId]);
  }, 120_000);
});
