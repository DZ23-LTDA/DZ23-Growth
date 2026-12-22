import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILE_KEYS } from '../api/src/access-control/access.types.js';
import { InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresMissionsRepository } from '../api/src/onboarding-missions/missions.repository.js';
import { postgresServiceOrderBackend } from '../api/src/service-orders/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlanoPara } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-H2 (REQ-F5-101, REQ-F5-103) no Postgres REAL (banco descartável dz23_f5_h2; a API inteira conecta como dz23_app, com RLS
 * forçado; perfis LIDOS DO BANCO — os 11 prontos provisionados por dz23_private.provision_company_access_presets). Empresas A e
 * B no mesmo inquilino e duas unidades da A (U1, U2). Dados SINTETICOS:
 *   1. PDV "só os seus" pelo DONO DO TURNO (quem abriu, ADR-0008 §2.2 / H13): o operador vê o próprio turno e as vendas dos
 *      turnos que abriu; turno alheio → 404 POS_SHIFT_NOT_FOUND igual ao inexistente (também ao iniciar o fechamento); turno
 *      atual de outro terminal → nenhum; venda alheia → o mesmo 404 da inexistente; vendedor não lista venda do PDV de outro
 *      operador; reabrir e cancelar sem a ação → 403 ANTES de revelar; o dono vê tudo; a empresa B não vê nada da A;
 *   2. OS: técnico com OS alheia → 404 igual à inexistente (detalhe, eventos, edição); técnico não abre nem cancela (403);
 *   3. unidade de negócio: depósito de outra unidade é invisível (lista) e dá 404 na escrita; membro sem unidade só vê o
 *      depósito sem unidade (lista vazia de unidades = só registros sem unidade); o dono vê todos; B não vê os da A;
 *   4. comprador e estoquista não aprovam pedido nem devolvem compra (403 antes de revelar, com id real e inexistente);
 *   5. papel dz23_app sem UPDATE/DELETE no razão de estoque (repete a prova da B1 na varredura de privilégios);
 *   6. perfil personalizado "tudo só os seus" gravado no banco: dado e configuração da empresa inteira recusam (403 ACCESS_OWN_ONLY;
 *      os furos que a matriz achou: conciliação de cartões, alçada, custo de compra, entrada por XML, regra de aceite da OS);
 *      cadastro de trabalho (terminais, regra de aceite, modelos de checklist) continua visível; lista por dono vem vazia.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type UserKey = PresetProfileKey | 'colegaCaixa' | 'colegaTecnico' | 'estoquistaU1' | 'donoB' | 'soOsSeus';
const USER_KEYS: readonly UserKey[] = [...PRESET_PROFILE_KEYS, 'colegaCaixa', 'colegaTecnico', 'estoquistaU1', 'donoB', 'soOsSeus'];
const PRESET_OF: Record<UserKey, PresetProfileKey> = {
  ...Object.fromEntries(PRESET_PROFILE_KEYS.map((key) => [key, key])) as Record<PresetProfileKey, PresetProfileKey>,
  colegaCaixa: 'operador_caixa', colegaTecnico: 'tecnico', estoquistaU1: 'estoquista', donoB: 'dono',
  // Perfil PERSONALIZADO gravado no banco (troca o vínculo abaixo): todo recurso da F5, todas as ações, só os seus.
  soOsSeus: 'somente_leitura',
};
const COMPANY_ROLE = (key: UserKey): string => (PRESET_OF[key] === 'dono' ? 'company_owner' : PRESET_OF[key] === 'vendedor' ? 'sales' : 'operator');
const users = Object.fromEntries(USER_KEYS.map((key) => [key, randomUUID()])) as Record<UserKey, string>;
const MISSING = '44444444-4444-4444-8444-444444444444';

type Reply = { status: number; code: string; data: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

describeWithDatabase('F5-H2: acesso cruzado da F5 no PostgreSQL (empresa, unidade, "só os seus")', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  const ids: Record<string, string> = {};

  async function token(key: UserKey): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    const company = key === 'donoB' ? B.companyId : A.companyId;
    return new SignJWT({ tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId, companyId: company }] } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject(users[key]).setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }

  async function call(key: UserKey, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown): Promise<Reply> {
    const response = await context.app.inject({
      method, url, headers: { authorization: `Bearer ${await token(key)}`, 'idempotency-key': `h2-${randomUUID()}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    const body = ((): { data?: unknown; error?: { code?: string } | null } => {
      try { return response.json(); } catch { return {}; }
    })();
    return { status: response.statusCode, code: body.error?.code ?? '', data: body.data };
  }

  async function expectReply(key: UserKey, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, expected: { status: number; code?: string }, payload?: unknown): Promise<Reply> {
    const reply = await call(key, method, url, payload);
    expect({ key, method, url, status: reply.status, ...(expected.code === undefined ? {} : { code: reply.code }) }).toEqual({ key, method, url, ...expected });
    return reply;
  }

  const KEY = (label: string) => `h2-${label}-${randomUUID()}`;

  async function newTerminal(code: string): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, $4, $5, 'teste:f5h2', 'teste:f5h2')`, [id, A.tenantId, A.companyId, `Terminal ${code} SINTETICO`, `${code}-${id.slice(0, 6).toUpperCase()}`]);
    return id;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'f5h2', 2);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    B = created.scopes[1]!;
    for (const scope of [A, B]) {
      await admin.query('BEGIN');
      try {
        await adminCompanyScope(admin, scope, true);
        await admin.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [scope.tenantId, scope.companyId]);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
    }
    ids.u1 = await createBusinessUnit(admin, A, `H2U1${randomUUID().slice(0, 4).toUpperCase()}`);
    ids.u2 = await createBusinessUnit(admin, A, `H2U2${randomUUID().slice(0, 4).toUpperCase()}`);
    for (const key of USER_KEYS) {
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[key], `h2-${key}-${users[key].slice(0, 8)}@exemplo.test`, `H2 ${key}`]);
      const company = key === 'donoB' ? B.companyId : A.companyId;
      const profile = (await admin.query<{ id: string }>('SELECT id::text FROM public.access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3',
        [tenantId, company, PRESET_OF[key]])).rows[0]!.id;
      await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, users[key]]);
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenantId, company, users[key], COMPANY_ROLE(key), profile]);
    }
    // Perfil personalizado "tudo só os seus" (F5): todas as ações, own_only, em cada recurso da F5 e em configurações.
    const custom = (await admin.query<{ id: string }>("INSERT INTO public.access_profiles (tenant_id, company_id, name, preset_key, is_system) VALUES ($1, $2, 'Tudo só os seus H2 SINTETICO', NULL, false) RETURNING id::text",
      [tenantId, A.companyId])).rows[0]!.id;
    for (const resource of ['purchases', 'inventory', 'pos', 'calendar', 'service_orders', 'reconciliation', 'settings']) {
      await admin.query("INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, $4, ARRAY['view','create','edit','delete','approve'], true)",
        [custom, tenantId, A.companyId, resource]);
    }
    await admin.query('UPDATE public.company_memberships SET access_profile_id = $1 WHERE tenant_id = $2 AND company_id = $3 AND user_id = $4', [custom, tenantId, A.companyId, users.soOsSeus]);    // Só o estoquistaU1 é da unidade U1; o estoquista (preset) não tem unidade nenhuma.
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.business_unit_memberships (id, tenant_id, company_id, business_unit_id, user_id, role, status, created_by, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'MEMBER', 'ACTIVE', 'teste:f5h2', now(), now())`, [randomUUID(), tenantId, A.companyId, ids.u1, users.estoquistaU1]);
    ids.servico = await createCatalogProduct(admin, A, { name: 'Corte H2', salePrice: '25.50', type: 'servico' });
    ids.terminalCaixa = await newTerminal('H2CX');
    ids.terminalColega = await newTerminal('H2CL');
    ids.terminalVendedor = await newTerminal('H2VD');
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente H2 SINTETICO', 'dono', 'dono', 'dono')`, [ids.cliente = randomUUID(), A.tenantId, A.companyId]);

    context = await buildTestApp(
      { DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000', RATE_LIMIT_MAX: '100000' },
      {
        moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['trace', 'fiscal'])),
        billing: cobrancaComPlanoPara('business', [A, B]),
        // Postgres (padrão dos plugins): o app de teste troca por memória só quando o backend vem preenchido.
        posV2: { backend: undefined }, posV2Sales: { backend: undefined, tefProvider: null, salesSync: async () => true },
        inventoryLocations: { backend: undefined }, inventoryV2: { backend: undefined }, serviceOrders: { backend: postgresServiceOrderBackend(database) },
        // FIX-O7: pedidos de compra e notas recebidas também no Postgres (createdByName, depósitos para quem compra, busca e filtros).
        purchases: { backend: undefined }, fiscalReceived: { backend: undefined },
      } as unknown as Parameters<typeof buildTestApp>[1],
    );
    await context.app.ready();

    // Turnos abertos PELA API: o do operador, o do colega (outro operador de caixa) e o do vendedor.
    for (const [key, terminal, name] of [['operador_caixa', ids.terminalCaixa, 'turnoCaixa'], ['colegaCaixa', ids.terminalColega, 'turnoColega'],
      ['vendedor', ids.terminalVendedor, 'turnoVendedor']] as const) {
      const opened = await expectReply(key, 'POST', '/api/pos/v2/shifts', { status: 201 },
        { idempotencyKey: KEY('abrir'), terminalId: terminal, initialAmountCents: 10_000, operator: `Operador ${key} SINTETICO` });
      ids[name] = opened.data.shift.id;
    }
    for (const [key, terminal, shift, name] of [['operador_caixa', ids.terminalCaixa, ids.turnoCaixa, 'vendaCaixa'],
      ['colegaCaixa', ids.terminalColega, ids.turnoColega, 'vendaColega']] as const) {
      const sold = await call(key, 'POST', '/api/pos/v2/sales', {
        terminalId: terminal, shiftId: shift, deviceId: randomUUID(), clientSaleId: randomUUID(), discountCents: 0, changeCents: 0,
        items: [{ productId: ids.servico, qtyMilli: 1_000, unitPriceCents: 2_550, discountCents: 0 }], payments: [{ method: 'dinheiro', amountCents: 2_550 }],
      });
      expect([sold.status, sold.code], `${key} vendeu`).toEqual([201, '']);
      ids[name] = sold.data.sale.id;
    }
    // OS do colega técnico (aberta pelo dono).
    const os = await expectReply('dono', 'POST', '/api/service-orders', { status: 201 },
      { idempotencyKey: KEY('os'), customerPartyId: ids.cliente, technicianMemberId: users.colegaTecnico, reportedIssue: 'Não liga SINTETICO' });
    ids.osColega = os.data.order.id;
    // Depósitos: um da empresa (sem unidade), um da U1 e um da U2 — pela API, como o dono.
    for (const [name, unit, code] of [['depEmpresa', null, 'H2EMP'], ['depU1', ids.u1, 'H2U1'], ['depU2', ids.u2, 'H2U2']] as const) {
      const location = await expectReply('dono', 'POST', '/api/inventory/v2/locations', { status: 201 },
        { idempotencyKey: KEY('dep'), businessUnitId: unit, name: `Depósito ${code} SINTETICO`, code });
      ids[name] = location.data.location.id;
    }
  }, 240_000);

  afterAll(async () => {
    await context?.close();
    await admin.query('ROLLBACK').catch(() => undefined);
    if (tenantId) {
      await admin.query('BEGIN').catch(() => undefined);
      try {
        const tables = ['service_order_events', 'service_order_checklist_answers', 'service_order_items', 'service_orders'];
        const existing = (await admin.query<{ name: string }>("SELECT name FROM unnest($1::text[]) AS name WHERE to_regclass('public.' || name) IS NOT NULL", [tables])).rows.map((row) => row.name);
        for (const table of existing) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const companyId of [A.companyId, B.companyId]) {
          await adminCompanyScope(admin, { tenantId, companyId }, true);
          for (const table of existing) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyId]);
        }
        for (const table of existing) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await admin.query('COMMIT');
      } catch {
        await admin.query('ROLLBACK').catch(() => undefined);
      }
      for (const table of ['business_unit_memberships', 'access_profile_scopes', 'access_profile_grants', 'company_memberships', 'access_profiles', 'tenant_memberships', 'parties']) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]).catch(() => undefined);
      }
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
      await admin.query('DELETE FROM public.users WHERE id::text = ANY($1::text[])', [Object.values(users)]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('PDV: turno alheio → 404 POS_SHIFT_NOT_FOUND igual ao inexistente (ver, histórico, fechar); turno atual de outro terminal → nenhum; o dono vê; B não vê', async () => {
    await expectReply('operador_caixa', 'GET', `/api/pos/v2/shifts/${ids.turnoCaixa}`, { status: 200 });
    for (const shift of [ids.turnoColega, MISSING]) {
      await expectReply('operador_caixa', 'GET', `/api/pos/v2/shifts/${shift}`, { status: 404, code: 'POS_SHIFT_NOT_FOUND' });
      await expectReply('operador_caixa', 'GET', `/api/pos/v2/shifts/${shift}/history`, { status: 404, code: 'POS_SHIFT_NOT_FOUND' });
      await expectReply('operador_caixa', 'POST', `/api/pos/v2/shifts/${shift}/start-closing`, { status: 404, code: 'POS_SHIFT_NOT_FOUND' }, { idempotencyKey: KEY('fechar') });
    }
    const current = await expectReply('operador_caixa', 'GET', `/api/pos/v2/shifts/current?terminalId=${ids.terminalColega}`, { status: 200 });
    expect(current.data.shift ?? null).toBeNull();
    // Reabrir, forçar e aceitar divergência exigem pos.approve: 403 antes de revelar se o turno existe.
    for (const shift of [ids.turnoColega, MISSING]) {
      await expectReply('operador_caixa', 'POST', `/api/pos/v2/shifts/${shift}/reopen`, { status: 403, code: 'ACCESS_ACTION_DENIED' }, { idempotencyKey: KEY('reabrir'), previewHash: 'a'.repeat(64), reason: 'Motivo SINTETICO' });
      await expectReply('vendedor', 'POST', `/api/pos/v2/shifts/${shift}/force-close`, { status: 403, code: 'ACCESS_ACTION_DENIED' }, {});
    }
    await expectReply('dono', 'GET', `/api/pos/v2/shifts/${ids.turnoColega}`, { status: 200 });
    await expectReply('donoB', 'GET', `/api/pos/v2/shifts/${ids.turnoColega}`, { status: 404, code: 'POS_SHIFT_NOT_FOUND' });
  });

  it('PDV: vendas só dos turnos que a pessoa abriu (dono da venda = quem abriu o turno); vendedor não lista venda de outro operador; cancelar sem pos.delete → 403 antes de revelar', async () => {
    const list = async (key: UserKey) => ((await expectReply(key, 'GET', '/api/pos/v2/sales', { status: 200 })).data.items as Array<{ id: string }>).map((sale) => sale.id);
    expect(await list('operador_caixa')).toEqual([ids.vendaCaixa]);
    expect(await list('colegaCaixa')).toEqual([ids.vendaColega]);
    expect(await list('vendedor')).toEqual([]);
    expect((await list('dono')).sort()).toEqual([ids.vendaCaixa, ids.vendaColega].sort());
    expect(await list('donoB')).toEqual([]);
    await expectReply('operador_caixa', 'GET', `/api/pos/v2/sales/${ids.vendaCaixa}`, { status: 200 });
    const missing = await call('operador_caixa', 'GET', `/api/pos/v2/sales/${MISSING}`);
    expect(missing.status).toBe(404);
    for (const [key, sale] of [['operador_caixa', ids.vendaColega], ['vendedor', ids.vendaCaixa], ['donoB', ids.vendaCaixa]] as const) {
      await expectReply(key, 'GET', `/api/pos/v2/sales/${sale}`, { status: 404, code: missing.code });
    }
    // Filtrar a lista pelo turno alheio não abre nada.
    expect(((await expectReply('operador_caixa', 'GET', `/api/pos/v2/sales?shiftId=${ids.turnoColega}`, { status: 200 })).data.items as unknown[])).toEqual([]);
    // Cancelar venda = pos.delete (ADR-0008 §2.2): o operador e o vendedor recebem 403 com id real e com id inexistente.
    for (const key of ['operador_caixa', 'vendedor'] as const) {
      for (const sale of [ids.vendaCaixa, MISSING]) {
        await expectReply(key, 'GET', `/api/pos/v2/sales/${sale}/cancel-preview`, { status: 403, code: 'ACCESS_ACTION_DENIED' });
        await expectReply(key, 'POST', `/api/pos/v2/sales/${sale}/cancel`, { status: 403, code: 'ACCESS_ACTION_DENIED' }, []);
      }
    }
  });

  it('OS: técnico com OS alheia → 404 igual à inexistente (detalhe, eventos, edição, apontamento); técnico não abre nem cancela; o dono vê; B não vê', async () => {
    const missing = await call('tecnico', 'GET', `/api/service-orders/${MISSING}`);
    expect(missing.status).toBe(404);
    for (const id of [ids.osColega, MISSING]) {
      await expectReply('tecnico', 'GET', `/api/service-orders/${id}`, { status: 404, code: missing.code });
      await expectReply('tecnico', 'GET', `/api/service-orders/${id}/events`, { status: 404, code: missing.code });
      await expectReply('tecnico', 'PATCH', `/api/service-orders/${id}`, { status: 404, code: missing.code }, { expectedVersion: 1, reportedIssue: 'Invasão SINTETICO' });
      await expectReply('tecnico', 'GET', `/api/service-orders/${id}/labor`, { status: 404, code: missing.code });
      await expectReply('tecnico', 'POST', `/api/service-orders/${id}/cancel`, { status: 403, code: 'ACCESS_ACTION_DENIED' }, []);
      await expectReply('tecnico', 'POST', `/api/service-orders/${id}/billing`, { status: 403, code: 'ACCESS_ACTION_DENIED' }, []);
    }
    const mine = (await expectReply('tecnico', 'GET', '/api/service-orders', { status: 200 })).data;
    expect(JSON.stringify(mine)).not.toContain(ids.osColega);
    await expectReply('colegaTecnico', 'GET', `/api/service-orders/${ids.osColega}`, { status: 200 });
    await expectReply('tecnico', 'POST', '/api/service-orders', { status: 403, code: 'ACCESS_ACTION_DENIED' }, []);
    await expectReply('dono', 'GET', `/api/service-orders/${ids.osColega}`, { status: 200 });
    await expectReply('donoB', 'GET', `/api/service-orders/${ids.osColega}`, { status: 404, code: missing.code });
  });

  it('unidade de negócio: depósito de outra unidade invisível e 404 na escrita; sem unidade = só o depósito sem unidade; o dono vê todos; B não vê os da A', async () => {
    const seen = async (key: UserKey) => ((await expectReply(key, 'GET', '/api/inventory/v2/locations', { status: 200 })).data.items as Array<{ id: string }>)
      .map((location) => location.id).filter((id) => [ids.depEmpresa, ids.depU1, ids.depU2].includes(id)).sort();
    expect(await seen('estoquistaU1')).toEqual([ids.depEmpresa, ids.depU1].sort());
    expect(await seen('estoquista')).toEqual([ids.depEmpresa]);
    expect(await seen('dono')).toEqual([ids.depEmpresa, ids.depU1, ids.depU2].sort());
    expect(await seen('donoB')).toEqual([]);
    const missing = await call('estoquistaU1', 'PATCH', `/api/inventory/v2/locations/${MISSING}`, { name: 'Invasão SINTETICO' });
    expect(missing.status).toBe(404);
    await expectReply('estoquistaU1', 'PATCH', `/api/inventory/v2/locations/${ids.depU2}`, { status: 404, code: missing.code }, { name: 'Invasão SINTETICO' });
    await expectReply('estoquista', 'PATCH', `/api/inventory/v2/locations/${ids.depU1}`, { status: 404, code: missing.code }, { name: 'Invasão SINTETICO' });
    await expectReply('donoB', 'PATCH', `/api/inventory/v2/locations/${ids.depEmpresa}`, { status: 404, code: missing.code }, { name: 'Invasão SINTETICO' });
    // Criar depósito em unidade fora do acesso → 403 (antes de gravar).
    const denied = await call('estoquistaU1', 'POST', '/api/inventory/v2/locations', { idempotencyKey: KEY('dep-u2'), businessUnitId: ids.u2, name: 'Fora SINTETICO', code: 'H2FORA' });
    expect(denied.status).toBe(403);
    // Saldo e movimentos do depósito de outra unidade: o dono vê; para quem não é da unidade, somem; gravar nele → 404.
    const productId = await createCatalogProduct(admin, A, { name: 'Peça H2', salePrice: '9.90' });
    await expectReply('dono', 'POST', '/api/inventory/v2/movements', { status: 201 },
      { idempotencyKey: KEY('entrada-u2'), kind: 'entry', productId, locationId: ids.depU2, qtyMilli: 5_000, valueCents: 2_500, reason: 'Entrada SINTETICO H2' });
    const balances = async (key: UserKey) => ((await expectReply(key, 'GET', `/api/inventory/v2/balances?productId=${productId}`, { status: 200 })).data.items as unknown[]).length;
    const movements = async (key: UserKey) => ((await expectReply(key, 'GET', `/api/inventory/v2/movements?productId=${productId}`, { status: 200 })).data.items as unknown[]).length;
    expect([await balances('dono'), await movements('dono')]).toEqual([1, 1]);
    expect([await balances('estoquistaU1'), await movements('estoquistaU1')]).toEqual([0, 0]);
    expect([await balances('estoquista'), await movements('estoquista')]).toEqual([0, 0]);
    const outside = await call('estoquistaU1', 'POST', '/api/inventory/v2/movements',
      { idempotencyKey: KEY('saida-u2'), kind: 'output', productId, locationId: ids.depU2, qtyMilli: 1_000, reason: 'Saída SINTETICO H2' });
    expect(outside.status).toBe(404);
    const missingLocation = await call('estoquistaU1', 'POST', '/api/inventory/v2/movements',
      { idempotencyKey: KEY('saida-x'), kind: 'output', productId, locationId: MISSING, qtyMilli: 1_000, reason: 'Saída SINTETICO H2' });
    expect(outside.code).toBe(missingLocation.code);
  });

  it('compras: comprador e estoquista não aprovam pedido nem devolvem compra (403 antes de revelar, com id inexistente e de outra empresa)', async () => {
    for (const key of ['comprador', 'estoquista', 'tecnico', 'operador_caixa'] as const) {
      for (const id of [MISSING, ids.turnoColega]) {
        await expectReply(key, 'POST', `/api/purchases/orders/${id}/approve`, { status: 403, code: 'ACCESS_ACTION_DENIED' }, []);
        await expectReply(key, 'POST', `/api/purchases/orders/${id}/reject`, { status: 403, code: 'ACCESS_ACTION_DENIED' }, []);
      }
      await expectReply(key, 'POST', '/api/purchases/returns', { status: 403, code: 'ACCESS_ACTION_DENIED' }, []);
    }
    // Quem aprova (financeiro) passa do portão e recebe o 404 do registro inexistente. FIX-O7 (H-01): a asserção antiga
    // (`!(403 && ACCESS_*)`) também passava com 500 ou 400; agora o corpo é válido e a resposta tem de ser o 404 do domínio.
    const approved = await call('financeiro', 'POST', `/api/purchases/orders/${MISSING}/approve`, { previewHash: 'a'.repeat(64), idempotencyKey: KEY('aprovar') });
    expect([approved.status, approved.code]).toEqual([404, 'PURCHASE_ORDER_NOT_FOUND']);
  });

  it('perfil personalizado "tudo só os seus" (banco): dado e configuração da empresa inteira → 403 ACCESS_OWN_ONLY antes do corpo; cadastro de trabalho visível; lista por dono vazia', async () => {
    for (const [method, url, payload] of [
      ['GET', '/api/card-reconciliation/files'], ['GET', '/api/card-reconciliation/matches'], ['GET', '/api/card-reconciliation/pending'],
      ['POST', '/api/card-reconciliation/confirm', []], ['GET', '/api/purchases/approval-rule'], ['PUT', '/api/purchases/approval-rule', []],
      ['GET', '/api/purchases/products/purchase-costs'], ['GET', '/api/purchases/costs/alerts'], ['GET', `/api/purchases/xml-entries/${MISSING}`],
      ['POST', '/api/purchases/xml-entries/preview', []], ['PUT', '/api/service-orders/settings', []], ['POST', '/api/service-orders/checklist-templates', []],
      ['GET', '/api/inventory/v2/locations'], ['GET', '/api/inventory/v2/balances'], ['POST', '/api/pos/v2/terminals', []],
      ['POST', `/api/pos/v2/shifts/${ids.turnoColega}/reopen`, []], ['POST', `/api/pos/v2/devices/${MISSING}/deactivate`, []],
    ] as const) {
      await expectReply('soOsSeus', method, url, { status: 403, code: 'ACCESS_OWN_ONLY' }, payload);
    }
    for (const url of ['/api/pos/v2/terminals', '/api/service-orders/settings', '/api/service-orders/checklist-templates']) await expectReply('soOsSeus', 'GET', url, { status: 200 });
    expect((await expectReply('soOsSeus', 'GET', '/api/pos/v2/sales', { status: 200 })).data.items).toEqual([]);
    await expectReply('soOsSeus', 'GET', `/api/pos/v2/shifts/${ids.turnoColega}`, { status: 404, code: 'POS_SHIFT_NOT_FOUND' });
    const missing = await call('soOsSeus', 'GET', `/api/service-orders/${MISSING}`);
    await expectReply('soOsSeus', 'GET', `/api/service-orders/${ids.osColega}`, { status: 404, code: missing.code });
  });
  /*
   * FIX-O7 lote A (servidor) no Postgres real: técnicos da OS e nome do técnico (P-b); depósitos para quem compra e nome de
   * quem criou o pedido (P-d); configurações do estoque (P-e); busca global e missão pelo pedido de compra da F5 (P-a); filtros
   * da lista de notas recebidas para a entrada (G-05). Nomes vêm de `lookup_user_by_id` (o dz23_app não lê a tabela de pessoas).
   */
  it('FIX-O7: técnicos da OS (só id e nome, só da empresa) e technicianName no detalhe; 403 antes para quem não vê OS', async () => {
    const list = await expectReply('tecnico', 'GET', '/api/service-orders/technicians', { status: 200 });
    const items = list.data.items as Array<{ id: string; name: string }>;
    expect(items.every((item) => Object.keys(item).sort().join(',') === 'id,name')).toBe(true);
    expect(items.find((item) => item.id === users.colegaTecnico)?.name).toBe('H2 colegaTecnico');
    expect(items.map((item) => item.id)).not.toContain(users.donoB);
    expect(JSON.stringify(items)).not.toMatch(/@|exemplo\.test/u);
    await expectReply('comprador', 'GET', '/api/service-orders/technicians', { status: 403, code: 'ACCESS_ACTION_DENIED' });
    expect((await expectReply('dono', 'GET', `/api/service-orders/${ids.osColega}`, { status: 200 })).data.order.technicianName).toBe('H2 colegaTecnico');
    // A empresa B vê só os dela (o dono da B), nunca as pessoas da A.
    const other = (await expectReply('donoB', 'GET', '/api/service-orders/technicians', { status: 200 })).data.items as Array<{ id: string }>;
    expect(other.map((item) => item.id)).toEqual([users.donoB]);
  });

  it('FIX-O7: depósitos para quem compra — unidade (sem unidade = só o sem unidade; U1 = sem unidade + U1; dono = todos); 403 sem compras', async () => {
    const seen = async (key: UserKey) => ((await expectReply(key, 'GET', '/api/purchases/locations', { status: 200 })).data.items as Array<{ id: string; code: string; name: string }>)
      .map((location) => location.id).filter((id) => [ids.depEmpresa, ids.depU1, ids.depU2].includes(id));
    expect(await seen('estoquista')).toEqual([ids.depEmpresa]);
    expect(await seen('estoquistaU1')).toEqual([ids.depEmpresa, ids.depU1]);
    expect((await seen('dono')).sort()).toEqual([ids.depEmpresa, ids.depU1, ids.depU2].sort());
    expect(await seen('comprador')).toEqual([ids.depEmpresa]);
    expect(await seen('donoB')).toEqual([]);
    const body = (await expectReply('comprador', 'GET', '/api/purchases/locations', { status: 200 })).data.items[0];
    expect(Object.keys(body).sort()).toEqual(['businessUnitId', 'code', 'id', 'name']);
    await expectReply('tecnico', 'GET', '/api/purchases/locations', { status: 403, code: 'ACCESS_ACTION_DENIED' });
  });

  it('FIX-O7: configurações do estoque — padrão, gravação com versão, 409 com versão velha, trilha; "só os seus" → 403 ACCESS_OWN_ONLY', async () => {
    const first = (await expectReply('estoquista', 'GET', '/api/inventory/v2/settings', { status: 200 })).data.settings;
    expect(first).toMatchObject({ reserveOnSalesOrder: false, expiryAlertDays: 30 });
    const saved = (await expectReply('estoquista', 'PUT', '/api/inventory/v2/settings', { status: 200 }, { expiryAlertDays: 12, expectedVersion: first.version })).data.settings;
    expect(saved).toMatchObject({ reserveOnSalesOrder: false, expiryAlertDays: 12 });
    expect(saved.version).not.toBe(first.version);
    await expectReply('estoquista', 'PUT', '/api/inventory/v2/settings', { status: 409, code: 'INVENTORY_SETTINGS_CONCURRENT_UPDATE' }, { expiryAlertDays: 13, expectedVersion: first.version });
    const again = (await expectReply('estoquistaU1', 'PUT', '/api/inventory/v2/settings', { status: 200 }, { reserveOnSalesOrder: true, expectedVersion: saved.version })).data.settings;
    expect(again).toMatchObject({ reserveOnSalesOrder: true, expiryAlertDays: 12 });
    expect((await expectReply('dono', 'GET', '/api/inventory/v2/settings', { status: 200 })).data.settings).toEqual(again);
    // A empresa B não vê a gravação da A.
    expect((await expectReply('donoB', 'GET', '/api/inventory/v2/settings', { status: 200 })).data.settings).toMatchObject({ reserveOnSalesOrder: false, expiryAlertDays: 30 });
    await expectReply('soOsSeus', 'GET', '/api/inventory/v2/settings', { status: 403, code: 'ACCESS_OWN_ONLY' });
    await expectReply('soOsSeus', 'PUT', '/api/inventory/v2/settings', { status: 403, code: 'ACCESS_OWN_ONLY' }, []);
    await expectReply('tecnico', 'PUT', '/api/inventory/v2/settings', { status: 403, code: 'ACCESS_ACTION_DENIED' }, { lixo: true });
    // O banco tem o que a API disse; a trilha (o app de teste guarda a trilha em memória) tem as duas gravações, nada da recusada.
    await adminCompanyScope(admin, A);
    const row = (await admin.query<{ reserve: boolean; days: number }>('SELECT reserve_on_sales_order AS reserve, expiry_alert_days AS days FROM public.inventory_settings WHERE tenant_id = $1 AND company_id = $2',
      [A.tenantId, A.companyId])).rows;
    expect(row).toEqual([{ reserve: true, days: 12 }]);
    const store = context.auditTrail;
    if (!(store instanceof InMemoryAuditTrailStore)) throw new Error('o app de teste deveria guardar a trilha em memória');
    const trail = store.rows.filter((event) => event.action === 'inventory.settings.update' && event.companyId === A.companyId);
    expect(trail).toHaveLength(2);
  });

  it('FIX-O7: pedido de compra — createdByName (só o nome) no detalhe e na prévia; busca global pelo pedido novo (empresa, unidade, "só os seus"); missão concluída', async () => {
    const missions = new PostgresMissionsRepository(database);
    const scopeA = { tenantId: A.tenantId, companyId: A.companyId, businessUnitIds: [] as string[] };
    expect((await missions.loadContext(scopeA)).facts.hasPurchase).toBe(false);
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier'], 'Distribuidora Joia H2 SINTETICO', 'dono', 'dono', 'dono')`, [ids.fornecedor = randomUUID(), A.tenantId, A.companyId]);
    const productId = await createCatalogProduct(admin, A, { name: 'Parafuso H2 SINTETICO', salePrice: '1.00' });
    const created = await expectReply('comprador', 'POST', '/api/purchases/orders', { status: 201 },
      { idempotencyKey: KEY('pedido'), supplierPartyId: ids.fornecedor, locationId: ids.depEmpresa, lines: [{ productId, qtyMilli: 1_000, unitPriceCents: 100 }] });
    const order = created.data.order as { id: string; number: string };
    const ofUnit2 = (await expectReply('dono', 'POST', '/api/purchases/orders', { status: 201 },
      { idempotencyKey: KEY('pedido-u2'), supplierPartyId: ids.fornecedor, locationId: ids.depU2, businessUnitId: ids.u2, lines: [{ productId, qtyMilli: 1_000, unitPriceCents: 100 }] })).data.order as { id: string };

    const detail = (await expectReply('financeiro', 'GET', `/api/purchases/orders/${order.id}`, { status: 200 })).data.order;
    expect(detail).toMatchObject({ createdBy: users.comprador, createdByName: 'H2 comprador' });
    await expectReply('comprador', 'POST', `/api/purchases/orders/${order.id}/submit`, { status: 200 }, {});
    const preview = (await expectReply('financeiro', 'GET', `/api/purchases/orders/${order.id}/preview`, { status: 200 })).data;
    expect(preview.order.createdByName).toBe('H2 comprador');
    expect(JSON.stringify({ detail, preview })).not.toMatch(/exemplo\.test|@/u);

    const found = async (key: UserKey, term: string) => ((await expectReply(key, 'GET', `/api/search?q=${encodeURIComponent(term)}&types=purchase`, { status: 200 })).data.results as Array<{ id: string; href: string; title: string; subtitle: string }>);
    const byNumber = await found('dono', order.number);
    expect(byNumber.map((result) => result.id)).toEqual([order.id]);
    expect(byNumber[0]).toMatchObject({ href: `/dashboard/compras?registro=${order.id}`, title: `Compra ${order.number}`, subtitle: 'Distribuidora Joia H2 SINTETICO' });
    expect((await found('dono', order.number.replace('-', ''))).map((result) => result.id)).toEqual([order.id]);
    expect((await found('dono', 'joia h2')).map((result) => result.id).sort()).toEqual([order.id, ofUnit2.id].sort());
    // Unidade: quem não é da U2 não acha o pedido da U2 (sem unidade = só o sem unidade); o dono acha.
    expect((await found('estoquistaU1', 'joia h2')).map((result) => result.id)).toEqual([order.id]);
    expect((await found('estoquista', 'joia h2')).map((result) => result.id)).toEqual([order.id]);
    // "Só os seus": só o que a pessoa criou (nenhum); outra empresa: nada.
    expect(await found('soOsSeus', 'joia h2')).toEqual([]);
    expect(await found('donoB', 'joia h2')).toEqual([]);
    expect((await missions.loadContext(scopeA)).facts.hasPurchase).toBe(true);
    expect((await missions.loadContext({ tenantId: B.tenantId, companyId: B.companyId, businessUnitIds: [] })).facts.hasPurchase).toBe(false);
  });

  it('FIX-O7: notas recebidas para a entrada — model=nfe&providerStatus=autorizada&entered=nao só a apta, com total; entrada de outra empresa não conta', async () => {
    const accessKey = (seq: number) => `352612112223330001${String(seq).padStart(26, '0')}`;
    await adminCompanyScope(admin, A);
    const establishment = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz H2 SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste:fixo7') RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows[0]!.id;
    const received = async (seq: number, model: 'nfe' | 'cte', status: string) => admin.query(`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id,
        provider_id, environment, model, access_key, issuer_cnpj, issuer_name, total_cents, issued_at, provider_status, payload_kind, created_by)
      VALUES ($1, $2, $3, $4, 'open_notas_br', 'simulacao', $5, $6, '11444777000161', 'Fornecedor H2 SINTETICO', 1000, '2026-12-08T12:00:00Z', $7, 'resumo', 'teste:fixo7')`,
    [randomUUID(), A.tenantId, A.companyId, establishment, model, accessKey(seq), status]);
    await received(1, 'nfe', 'autorizada');
    await received(2, 'cte', 'autorizada');
    await received(3, 'nfe', 'autorizada');
    await received(4, 'nfe', 'cancelada');
    await received(5, 'nfe', 'autorizada');
    // A nota 3 já teve entrada (importação de produtos registrada na entrada da F5-C3); a nota 5 só tem entrada na empresa B.
    await admin.query(`INSERT INTO public.purchase_xml_entries (tenant_id, company_id, kind, access_key, fiscal_product_import_id, created_by)
      VALUES ($1, $2, 'importacao_produtos', $3, gen_random_uuid(), 'teste:fixo7')`, [A.tenantId, A.companyId, accessKey(3)]);
    await adminCompanyScope(admin, B);
    await admin.query(`INSERT INTO public.purchase_xml_entries (tenant_id, company_id, kind, access_key, fiscal_product_import_id, created_by)
      VALUES ($1, $2, 'importacao_produtos', $3, gen_random_uuid(), 'teste:fixo7')`, [B.tenantId, B.companyId, accessKey(5)]);

    const keys = (reply: Reply) => (reply.data.items as Array<{ accessKey: string }>).map((item) => item.accessKey).sort();
    const apt = await expectReply('dono', 'GET', '/api/fiscal/v2/received?model=nfe&providerStatus=autorizada&entered=nao&limit=50&offset=0', { status: 200 });
    expect([apt.data.total, keys(apt)]).toEqual([2, [accessKey(1), accessKey(5)]]);
    const entered = await expectReply('dono', 'GET', '/api/fiscal/v2/received?entered=sim', { status: 200 });
    expect([entered.data.total, keys(entered)]).toEqual([1, [accessKey(3)]]);
    const page = await expectReply('dono', 'GET', '/api/fiscal/v2/received?model=nfe&status=autorizada&entered=nao&limit=1&offset=1', { status: 200 });
    expect([page.data.total, page.data.items.length]).toEqual([2, 1]);
    expect((await expectReply('dono', 'GET', '/api/fiscal/v2/received', { status: 200 })).data.total).toBe(5);
    await expectReply('dono', 'GET', '/api/fiscal/v2/received?status=autorizada&providerStatus=cancelada', { status: 400, code: 'VALIDATION_ERROR' });
  });

  it('papel dz23_app sem UPDATE/DELETE no razão de estoque (só-inserção, repetição da prova da B1)', async () => {
    const privileges = await admin.query<{ table: string; select: boolean; insert: boolean; update: boolean; delete: boolean; truncate: boolean }>(`
      SELECT t AS table, has_table_privilege('dz23_app', 'public.' || t, 'SELECT') AS select, has_table_privilege('dz23_app', 'public.' || t, 'INSERT') AS insert,
             has_table_privilege('dz23_app', 'public.' || t, 'UPDATE') AS update, has_table_privilege('dz23_app', 'public.' || t, 'DELETE') AS delete,
             has_table_privilege('dz23_app', 'public.' || t, 'TRUNCATE') AS truncate
        FROM unnest(ARRAY['inventory_stock_movements']) AS t`);
    expect(privileges.rows).toEqual([{ table: 'inventory_stock_movements', select: true, insert: true, update: false, delete: false, truncate: false }]);
    // E na prática, como dz23_app com o escopo da empresa: UPDATE e DELETE recusados.
    const app = new Client({ connectionString: appUrl });
    await app.connect();
    try {
      for (const statement of ['UPDATE public.inventory_stock_movements SET quantity = quantity', 'DELETE FROM public.inventory_stock_movements']) {
        await app.query('BEGIN');
        await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
        const failure = await app.query(statement).then(() => null, (error: { code?: string }) => error);
        await app.query('ROLLBACK');
        expect(failure?.code, statement).toBe('42501');
      }
    } finally {
      await app.end();
    }
  });
});
