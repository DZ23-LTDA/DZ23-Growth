import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { createPostgresPosQuotesFacade } from '../api/src/pos/pos-quotes.facade.js';
import { membershipRoleToActorRole } from '../api/src/security/rbac/membership-actor-role.js';
import { InMemoryWorkspaceModuleAccessService, WorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { seedPosQuote } from './helpers/pos-quotes-domain.js';
import { cobrancaComPlano, cobrancaComPlanoPara } from './helpers/entitlements.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { BillingService } from '../api/src/billing/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceModuleAccess, WorkspaceModuleScope } from '../api/src/workspace-records/index.js';

/*
 * F1-FIX13 no Postgres real (banco descartável dz23_f1_fix13; a API conecta como dz23_app, com RLS
 * ativo). Perfis lidos do banco: os 8 perfis prontos provisionados na empresa e gravados no vínculo
 * de cada membro (company_memberships.access_profile_id). Prova, pela API inteira:
 *   - estoque: comprador lê e grava movimento (saldo muda no banco); financeiro, contador, vendedor
 *     e atendente recebem 403 ACCESS_ACTION_DENIED e nenhum movimento é gravado (F5-A1: financeiro,
 *     contador e vendedor passaram a VER o estoque; gravar continua 403; atendente segue sem estoque);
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
// F2-F2: o orçamento do PDV é documento de venda e só aceita item do catálogo.
const PRODUTO = randomUUID();
// F5-L1: o depósito da empresa (o razão v2 exige depósito).
const LOCATION = randomUUID();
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
      // F5-L1: o razão v2 (rota nova do movimento) no Postgres — padrão do plugin quando o backend não vem preenchido.
      { moduleAccess, billing: cobrancaComPlano('business', tenantId, companyId), inventoryV2: { backend: undefined } } as unknown as Parameters<typeof buildTestApp>[1],
    );
    // F2-F2: os orçamentos do PDV no domínio de vendas do Postgres real (dz23_app, RLS).
    context.app.posQuotes = createPostgresPosQuotesFacade(context.app.database) as unknown as typeof context.app.posQuotes;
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
    // F5-B1: o razão é só-inserção (gatilho recusa DELETE até do dono); os gatilhos saem só nesta transação (como na F3).
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE inventory_stock_movements DISABLE TRIGGER USER');
      // FIX-F5-O3 (B8): o DELETE do razão roda só no escopo da empresa (abaixo); o de antes, sem escopo, não via linha nenhuma (RLS).
      // F5-B2: o estoque passa pelo razão (depósito e saldo por depósito); o razão tem RLS por empresa para todo papel:
      // a limpeza roda no escopo da empresa e tira também o saldo do depósito e o depósito (a linha da empresa vem depois).
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      await admin.query('DELETE FROM inventory_stock_movements WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM inventory_location_balances WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM inventory_locations WHERE tenant_id = $1', [tenantId]);
      await admin.query('ALTER TABLE inventory_stock_movements ENABLE TRIGGER USER');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM workspace_records WHERE tenant_id = $1', [tenantId]);
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    await admin.query('DELETE FROM document_sequences WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM inventory_item_stock WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM catalog_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM parties WHERE tenant_id = $1', [tenantId]);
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
    await admin.query("INSERT INTO catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'produto', 'Produto', $4, 10.00, 'dono')", [PRODUTO, tenantId, companyId, `PROD-${run}`]);
    // F5-L1: o depósito principal da empresa, no escopo dela (depósitos têm RLS por empresa).
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      await admin.query(`INSERT INTO inventory_locations (id, tenant_id, company_id, code, name, is_default_for_sales, created_by)
        VALUES ($1, $2, $3, 'PRINCIPAL', 'Depósito principal SINTETICO', true, 'dono')`, [LOCATION, tenantId, companyId]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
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

  // F5-A1: financeiro, contador e vendedor passaram a ver o estoque (só ver: gravar continua 403); atendente segue sem estoque.
  it('estoque: comprador lê e grava (saldo no banco); financeiro, contador e vendedor só leem; atendente recebe 403; ninguém mais grava', async () => {
    // F2-I3: o produto é do catálogo novo (/api/products responde 410); o saldo fica em inventory_item_stock.
    const productId = randomUUID();
    await admin.query("INSERT INTO catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'produto', 'Produto FIX13', $4, 10, 'dono')", [productId, tenantId, companyId, `FIX13-${run}`]);

    // F5-L1 (antigo → novo): gravar pela rota antiga responde 410 RESOURCE_MOVED (depois do perfil) e não grava; o comprador grava
    // pelo razão v2, no depósito da empresa. A decisão pelo perfil é a mesma nas duas rotas: sem "criar" no estoque → 403 antes.
    const legacyEntry = await call('comprador', 'POST', '/api/inventory/movements', { productId, type: 'entrada', quantity: 4 });
    expect(legacyEntry.statusCode, legacyEntry.body).toBe(410);
    expect(legacyEntry.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: '/api/inventory/v2/movements' } });
    expect(await movementCount()).toBe(0);
    const entry = await call('comprador', 'POST', '/api/inventory/v2/movements', {
      idempotencyKey: `fix13-entrada-${run}`, kind: 'entry', productId, locationId: LOCATION, qtyMilli: 4_000, valueCents: 4_000, reason: 'Entrada FIX13',
    });
    expect(entry.statusCode, entry.body).toBe(201);
    const list = await call('comprador', 'GET', '/api/inventory/movements');
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().data).toEqual([expect.objectContaining({ productId, type: 'entrada', previousStock: 0, resultingStock: 4 })]);
    expect(await movementCount()).toBe(1);

    for (const key of ['financeiro', 'contador', 'vendedor', 'atendente'] as const) {
      const read = await call(key, 'GET', '/api/inventory/movements');
      if (key === 'atendente') {
        expect(read.statusCode, `${key}: ${read.body}`).toBe(403);
        expect(read.json().error.code).toBe('ACCESS_ACTION_DENIED');
        expect(read.body).not.toContain(productId);
      } else {
        expect(read.statusCode, `${key}: ${read.body}`).toBe(200);
        expect(read.json().data).toEqual([expect.objectContaining({ productId, type: 'entrada', resultingStock: 4 })]);
      }
      const write = await call(key, 'POST', '/api/inventory/movements', { productId, type: 'saida', quantity: 1 });
      expect(write.statusCode, `${key}: ${write.body}`).toBe(403);
      expect(write.json().error.code).toBe('ACCESS_ACTION_DENIED');
      const writeV2 = await call(key, 'POST', '/api/inventory/v2/movements', {
        idempotencyKey: `fix13-saida-${key}-${run}`, kind: 'output', productId, locationId: LOCATION, qtyMilli: 1_000, reason: 'Saída FIX13',
      });
      expect(writeV2.statusCode, `${key} v2: ${writeV2.body}`).toBe(403);
      expect(writeV2.json().error.code).toBe('ACCESS_ACTION_DENIED');
    }
    expect(await movementCount()).toBe(1);
    const stock = await asApp<{ stock: string }>('SELECT stock::text AS stock FROM inventory_item_stock WHERE product_id = $1', [productId]);
    expect(stock).toEqual([{ stock: '4.000' }]);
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
    // F5-A1: o vendedor passou a vender no caixa (pos: ver e criar, só os seus); quem não tem o PDV no perfil é o atendente.
    const open = await call('atendente', 'POST', '/api/pos/registers/open', { operator: 'Atendente', initialAmount: 0 });
    expect(open.statusCode, open.body).toBe(403);
    expect(open.json().error.code).toBe('ACCESS_ACTION_DENIED');
    // F5-L1: a rota nova do turno decide pelo mesmo perfil, antes do corpo e do banco.
    const openV2 = await call('atendente', 'POST', '/api/pos/v2/shifts', { idempotencyKey: `fix13-turno-${run}`, terminalId: randomUUID(), initialAmountCents: 0, operator: 'Atendente' });
    expect(openV2.statusCode, openV2.body).toBe(403);
    expect(openV2.json().error.code).toBe('ACCESS_ACTION_DENIED');
    const allowed = await call('dono', 'GET', '/api/pos/register/current');
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(allowed.json().data).toBeNull();
  }, 120_000);

  it('RLS: como dz23_app SEM o escopo da empresa nada aparece (nem movimento nem registro)', async () => {
    await appClient.query('BEGIN');
    try {
      const movements = await appClient.query('SELECT id FROM inventory_stock_movements WHERE tenant_id = $1', [tenantId]);
      const records = await appClient.query('SELECT id FROM inventory_item_stock WHERE tenant_id = $1', [tenantId]);
      expect(movements.rows).toEqual([]);
      expect(records.rows).toEqual([]);
    } finally {
      await appClient.query('ROLLBACK');
    }
    // Com o escopo, os mesmos dados aparecem (o vazio acima é da RLS, não de banco vazio).
    expect((await asApp<{ id: string }>('SELECT id::text FROM inventory_item_stock WHERE tenant_id = $1', [tenantId])).length).toBeGreaterThan(0);
    expect((await asApp<{ id: string }>('SELECT id::text FROM inventory_stock_movements WHERE tenant_id = $1', [tenantId])).length).toBeGreaterThan(0);
  }, 120_000);

  it('PDV avançado (F1-FIX15 item 1): vendedor não altera nem vê o orçamento de outro vendedor', async () => {
    // F2-F2: o orçamento é `sales_documents` orcamento/pdv (dono do domínio), não mais workspace_records.
    const input = { validUntil: '2099-12-31', items: [{ productId: PRODUTO, name: 'Produto', quantity: 1, unitPrice: 10 }], total: 10, idempotencyKey: `orcamento-${run}` };
    // F7-LOTE-IA: a rota antiga que criava responde 410 e nada é gravado.
    const legacy = await call('vendedor', 'POST', '/api/pos/advanced/quotes', input);
    expect(legacy.statusCode, legacy.body).toBe(410);
    expect(legacy.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: '/api/sales/documents' } });
    expect(await asApp("SELECT id FROM sales_documents WHERE tenant_id = $1 AND kind = 'orcamento'", [tenantId])).toEqual([]);
    const { id: quoteId } = await seedPosQuote(context.app, { tenantId, companyId }, users.vendedor, input);
    const stored = async () => asApp<{ status: string; owner: string }>(
      "SELECT status, owner_id AS owner FROM sales_documents WHERE id = $1 AND kind = 'orcamento' AND origin = 'pdv'", [quoteId],
    );
    expect(await stored()).toEqual([{ status: 'enviado', owner: users.vendedor }]);
    expect((await asApp<{ n: string }>("SELECT count(*) AS n FROM workspace_records WHERE resource = 'pos-quotes'", []))[0]!.n).toBe('0');

    const foreign = await call('vendedor2', 'PATCH', `/api/pos/advanced/quotes/${quoteId}`, { status: 'cancelado' });
    expect(foreign.statusCode, foreign.body).toBe(403);
    expect(foreign.json().error.code).toBe('ACCESS_OWN_ONLY');
    expect(await stored()).toEqual([{ status: 'enviado', owner: users.vendedor }]);
    const otherList = await call('vendedor2', 'GET', '/api/pos/advanced');
    expect(otherList.statusCode, otherList.body).toBe(200);
    expect(otherList.body).not.toContain(quoteId);

    const own = await call('vendedor', 'PATCH', `/api/pos/advanced/quotes/${quoteId}`, { status: 'cancelado' });
    expect(own.statusCode, own.body).toBe(200);
    expect(await stored()).toEqual([{ status: 'recusado', owner: users.vendedor }]);
    const ownList = await call('vendedor', 'GET', '/api/pos/advanced');
    expect(ownList.json().data.quotes.map((item: { id: string }) => item.id)).toEqual([quoteId]);
  }, 120_000);
});

/*
 * F1-FIX16 item 1 no Postgres real (banco descartável; a API conecta como dz23_app, com RLS ativo).
 * O serviço de módulos é o real (estado salvo em workspace_records + licença), como em produção:
 *   - o dono desliga o PDV pela API de módulos; abrir caixa dá 409 WORKSPACE_MODULE_NOT_INSTALLED
 *     e nenhum caixa é gravado; o comprador (sem o PDV no perfil; F5-A1: o contador passou a ver o
 *     caixa) recebe 403 do perfil antes;
 *   - religado, o dono abre o caixa (linha gravada em pos_cash_registers); F5-L1: pela rota nova do turno (POST /api/pos/v2/shifts,
 *     com terminal), e a antiga responde 410 RESOURCE_MOVED com o caminho novo, sem gravar;
 *   - plano sem o PDV (`modules.business` desligado): 403 BILLING_FEATURE_DISABLED, nada gravado.
 */
/** O serviço de módulos real, criado depois do app (precisa dos registros do banco e da cobrança). */
class LazyRealModuleAccessFix16 implements WorkspaceModuleAccess {
  real?: WorkspaceModuleAccessService;
  async assertEnabled(scope: WorkspaceModuleScope, moduleId: string): Promise<void> {
    return this.real!.assertEnabled(scope, moduleId);
  }
}

describeWithDatabase('F1-FIX16: PDV confere módulo e licença, no PostgreSQL', () => {
  const run16 = randomUUID().slice(0, 8);
  const tenantId = randomUUID();
  const companyId = randomUUID();
  const users = { dono: randomUUID(), comprador: randomUUID() };
  // F5-L1: o turno v2 abre num terminal da empresa (terminal_id é obrigatório desde o corte).
  const terminal16 = randomUUID();
  const openShiftBody = () => ({ idempotencyKey: `fix16-turno-${randomUUID()}`, terminalId: terminal16, initialAmountCents: 0, operator: 'Caixa' });
  type UserKey16 = keyof typeof users;
  const memberships: Record<UserKey16, { role: string; preset: string }> = {
    dono: { role: 'company_owner', preset: 'dono' },
    comprador: { role: 'operator', preset: 'comprador' },
  };

  const admin = new Client({ connectionString: migrationUrl });
  const appClient = new Client({ connectionString: appUrl });
  const contexts: Awaited<ReturnType<typeof buildTestApp>>[] = [];

  async function appWith(billing: BillingService) {
    const moduleAccess = new LazyRealModuleAccessFix16();
    const context = await buildTestApp(
      { DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' },
      // F5-L1: o turno v2 no Postgres — padrão do plugin quando o backend não vem preenchido.
      { moduleAccess, billing, posV2: { backend: undefined } } as unknown as Parameters<typeof buildTestApp>[1],
    );
    moduleAccess.real = new WorkspaceModuleAccessService(context.app.workspaceRecords, context.app.billing.features);
    contexts.push(context);
    return context;
  }

  beforeAll(async () => {
    await admin.connect();
    await appClient.connect();
    await cleanup();
    await seed();
  }, 120_000);

  afterAll(async () => {
    let cleanupError: unknown;
    try {
      for (const context of contexts) await context.close();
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
    // F5-L1: o turno v2 grava o turno, o evento (só-inserção) e o terminal; as tabelas do PDV têm RLS por empresa também para o
    // migrador. A limpeza roda no escopo da empresa, com os gatilhos de só-inserção desligados só nesta transação.
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', '', true)",
        [tenantId, companyId]);
      for (const table of ['pos_shift_closing_lines', 'pos_shift_events']) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of ['pos_shift_closing_lines', 'pos_shift_events', 'pos_cash_movements', 'pos_cash_registers', 'pos_terminals']) {
        await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      }
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of ['pos_shift_closing_lines', 'pos_shift_events']) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM workspace_records WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [Object.values(users)]);
  }

  async function seed(): Promise<void> {
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino FIX16', 'active')", [tenantId, `fix16-${run16}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa FIX16', 'active')", [companyId, tenantId, `fix16-${run16}`]);
    await appClient.query('BEGIN');
    await appClient.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
    await appClient.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, companyId]);
    await appClient.query('COMMIT');
    for (const key of Object.keys(users) as UserKey16[]) {
      const { role, preset } = memberships[key];
      const profile = await admin.query<{ id: string }>(
        'SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, companyId, preset],
      );
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[key], `fix16-${key}-${run16}@exemplo.test`, `FIX16 ${key}`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, users[key]]);
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenantId, companyId, users[key], role, profile.rows[0]!.id],
      );
    }
    // F5-L1: o terminal do PDV da empresa (sem unidade), no escopo dela.
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      await admin.query(`INSERT INTO pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by)
        VALUES ($1, $2, $3, 'Caixa FIX16 SINTETICO', 'FIX16', 'dono', 'dono')`, [terminal16, tenantId, companyId]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  async function token(key: UserKey16): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    const role = membershipRoleToActorRole(memberships[key].role)!;
    return new SignJWT({
      tenantId, role, allowedRoles: [role], allowedCompanyIds: [{ tenantId, companyId }],
    } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject(users[key]).setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }

  async function call(context: Awaited<ReturnType<typeof buildTestApp>>, key: UserKey16, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Record<string, unknown>) {
    return context.app.inject({
      method, url,
      headers: { authorization: `Bearer ${await token(key)}`, 'idempotency-key': `fix16-${randomUUID()}` },
      ...(payload ? { payload } : {}),
    });
  }

  async function registerCount(): Promise<number> {
    await appClient.query('BEGIN');
    try {
      await appClient.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      const { rows } = await appClient.query<{ total: string }>('SELECT count(*)::text AS total FROM pos_cash_registers WHERE tenant_id = $1', [tenantId]);
      await appClient.query('COMMIT');
      return Number(rows[0]!.total);
    } catch (error) {
      await appClient.query('ROLLBACK');
      throw error;
    }
  }

  it('módulo desligado pela empresa: 409 sem gravar caixa; perfil sem PDV: 403 do perfil antes; religado: abre o caixa', async () => {
    const context = await appWith(cobrancaComPlanoPara('business', [{ tenantId, companyId }]));
    const off = await call(context, 'dono', 'POST', '/api/modules', { recordType: 'module_state', moduleId: 'pos', enabled: false, settings: {} });
    expect(off.statusCode, off.body).toBe(200);
    const stateId = off.json().data.id as string;

    for (const [method, url, payload] of [
      ['POST', '/api/pos/registers/open', { operator: 'Caixa', initialAmount: 0 }],
      // F5-L1: a rota nova do turno confere o mesmo módulo e o mesmo perfil, antes do corpo.
      ['POST', '/api/pos/v2/shifts', openShiftBody()],
      ['GET', '/api/pos/register/current', undefined],
      ['POST', '/api/pos/cash-movements', { type: 'suprimento', amount: 5, operator: 'Caixa' }],
      ['POST', '/api/pos/advanced/quotes', { validUntil: '2026-12-31', items: [{ productId: 'produto-1', name: 'Produto', quantity: 1, unitPrice: 10 }], total: 10, idempotencyKey: `orcamento-${run16}` }],
    ] as const) {
      const denied = await call(context, 'dono', method, url, payload);
      expect(denied.statusCode, `${method} ${url}: ${denied.body}`).toBe(409);
      expect(denied.json().error.code).toBe('WORKSPACE_MODULE_NOT_INSTALLED');
      const profile = await call(context, 'comprador', method, url, payload);
      expect(profile.statusCode, `comprador ${method} ${url}: ${profile.body}`).toBe(403);
      expect(profile.json().error.code).toBe('ACCESS_ACTION_DENIED');
    }
    expect(await registerCount()).toBe(0);

    const on = await call(context, 'dono', 'PATCH', `/api/modules/${stateId}`, { recordType: 'module_state', moduleId: 'pos', enabled: true, settings: {} });
    expect(on.statusCode, on.body).toBe(200);
    // F5-L1 (antigo → novo): religado, abrir pela rota antiga responde 410 RESOURCE_MOVED com o caminho novo (nada gravado); o turno
    // abre no terminal pela rota nova (linha gravada em pos_cash_registers).
    const legacyOpened = await call(context, 'dono', 'POST', '/api/pos/registers/open', { operator: 'Caixa', initialAmount: 0 });
    expect(legacyOpened.statusCode, legacyOpened.body).toBe(410);
    expect(legacyOpened.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: '/api/pos/v2/shifts' } });
    expect(await registerCount()).toBe(0);
    const opened = await call(context, 'dono', 'POST', '/api/pos/v2/shifts', openShiftBody());
    expect(opened.statusCode, opened.body).toBe(201);
    expect(await registerCount()).toBe(1);
  }, 120_000);

  it('plano sem o PDV: 403 BILLING_FEATURE_DISABLED, nada gravado', async () => {
    const context = await appWith(cobrancaComPlanoPara('business', [{ tenantId, companyId }], ['modules.business']));
    const before = await registerCount();
    for (const [method, url, payload] of [
      ['POST', '/api/pos/registers/open', { operator: 'Caixa', initialAmount: 0 }],
      ['POST', '/api/pos/v2/shifts', openShiftBody()],
      ['GET', '/api/pos/register/current', undefined],
      ['GET', '/api/pos/advanced', undefined],
    ] as const) {
      const denied = await call(context, 'dono', method, url, payload);
      expect(denied.statusCode, `${method} ${url}: ${denied.body}`).toBe(403);
      expect(denied.json().error.code).toBe('BILLING_FEATURE_DISABLED');
    }
    expect(await registerCount()).toBe(before);
  }, 120_000);
});
