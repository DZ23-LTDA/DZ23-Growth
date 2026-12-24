import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { buildApp } from '../api/src/app.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { createFunctionDispatcher } from '../api/src/function-catalog/dispatcher.js';
import { workspaceModuleFeatureKeys } from '../api/src/workspace-records/workspace-module-catalog.js';
import { validEnv } from './helpers/env.js';
import { cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { companyRows, seedPeopleAndPlan } from './helpers/f7-api-v1-real.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance } from 'fastify';
import type { DispatchPrincipal, DispatchRequest, FunctionDispatcher } from '../api/src/function-catalog/dispatcher.js';
import type { FunctionCard } from '../api/src/function-catalog/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F7-K3 (ADR-0012 e §4.2 do adendo da DEC-70): o app INTEIRO, como o `main.ts` monta, no Postgres real (papel da aplicação, RLS forçado).
 * A resposta do despacho é comparada com a da tela, para a mesma pessoa, byte a byte. Só saem da comparação
 * `requestId`, `timestamp` e a hora em que o relatório foi gerado (`generatedAt`, `dataAsOf`), que mudam a cada pedido. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const MISSING = '44444444-4444-4444-8444-444444444444';
const API = 'http://localhost:3333/api/v1';
const PEOPLE = { query: { role: 'customer' } };
const PERIOD = { from: '2026-12-01', to: '2026-12-31' };

type Input = { params?: Record<string, string>; query?: Record<string, unknown>; body?: unknown };
type Who = 'ana' | 'beto' | 'caio' | 'edu';
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

vi.setConfig({ testTimeout: 180_000, hookTimeout: 240_000 });

describeWithDatabase('F7-K3: o despacho responde igual à tela, com o app inteiro no Postgres real', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const locker = new Client({ connectionString: migrationUrl });
  const ids: Record<string, string> = {};
  const connections: Record<string, string> = {};
  const tokens: Record<string, string> = {};
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let people: Record<Who, string>;
  let database: DatabaseService;
  let app: FastifyInstance;
  let dispatcher: FunctionDispatcher;
  let closeApp: () => Promise<void> = async () => undefined;

  /** Ficha SINTETICA de ação, apontando para a rota real de cadastro. */
  const ACTION: FunctionCard = {
    key: 'cadastros.prova_criar', title: 'Cadastrar pessoa', description: 'Prova SINTETICA.', keywords: [], route: 'POST /api/parties', groups: ['cadastrar'], area: 'cadastros', risk: 'medio',
    input: { body: z.strictObject({ idempotencyKey: z.string().optional(), kind: z.string(), roles: z.array(z.string()), name: z.string() }) }, foreignText: false,
    retry: { kind: 'chave', field: 'idempotencyKey' }, amountCents: 'sem_valor', directory: false, since: 1,
  };

  const session = async (userId: string, scope: EstoqueScope) => {
    const { id } = await app.sessions.createSession({ userId, tenantId: scope.tenantId, companyIds: [scope.companyId], allowedBusinessUnitIds: [], role: 'tenant_owner', metadata: {}, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    return new SignJWT({ tenantId: scope.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [scope], sessionId: id })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(userId).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  };
  const screen = (who: string, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(payload ? { payload } : {}) });
  const create = async (who: string, url: string, payload: Record<string, unknown>): Promise<Json> => {
    const answer = await screen(who, 'POST', url, { idempotencyKey: `k3-${randomUUID()}`, ...payload });
    expect(answer.statusCode, `${url}: ${answer.body}`).toBeLessThan(300);
    return answer.json().data;
  };

  /** A pessoa autorizou o aplicativo, com todas as áreas de consulta e o cadastro. */
  const connect = async (userId: string, scope: EstoqueScope) => {
    const [client, id] = [randomUUID(), randomUUID()];
    const pairs = [...new Set(app.getFunctionCatalog().cards.map((card) => `consultar.${card.area}`)), 'cadastrar.cadastros'].sort();
    await companyRows(admin, scope, `INSERT INTO public.oauth_clients (id, tenant_id, company_id, kind, client_id, name, redirect_uris, refresh_allowed, created_by) VALUES ($1::uuid, $2, $3, 'cimd', 'https://x.exemplo/' || $1::text, 'Assistente SINTETICO', '["https://x.exemplo/r"]', true, $4)`, client, scope.tenantId, scope.companyId, userId);
    await companyRows(admin, scope, `INSERT INTO public.oauth_grants (id, tenant_id, company_id, user_id, client_ref, client_id, scopes, resource, refresh_allowed, created_by) VALUES ($1, $2, $3, $4, $5::uuid, 'https://x.exemplo/' || $5::text, '["grupo:consultar","grupo:cadastrar"]', $6, true, $4)`, id, scope.tenantId, scope.companyId, userId, client, API);
    await companyRows(admin, scope, 'INSERT INTO public.connection_permissions (id, tenant_id, company_id, grant_id, owner_id, allowed, catalog_version, created_by, updated_by) VALUES ($1, $2, $3, $1, $4, $5, 1, $4, $4)', id, scope.tenantId, scope.companyId, userId, pairs);
    return id;
  };
  const pause = (client: Client, id: string, on: boolean) => companyRows(client, A, 'UPDATE public.connection_permissions SET paused_at = CASE WHEN $2 THEN now() END, paused_by = CASE WHEN $2 THEN owner_id END WHERE id = $1', id, on);
  const principal = (who: string): DispatchPrincipal => ({
    tokenId: 'token-SINTETICO', grantId: connections[who]!, clientId: 'https://x.exemplo/app', scopes: ['grupo:consultar', 'grupo:cadastrar'], resource: API, expiresAt: new Date(Date.now() + 600_000),
    actor: { id: who === 'anaB' ? people.ana : people[who as Who] } as never, membershipContext: { ...(who === 'anaB' ? B : A) } as never,
  });
  const card = (key: string) => (key === ACTION.key ? ACTION : app.getFunctionCatalog().get(key)!);
  const dispatch = (who: string, key: string, input: Input = {}, more: Partial<DispatchRequest> = {}) => dispatcher.dispatch({ principal: principal(who), card: card(key), input, signal: new AbortController().signal, ...more });
  const failure = (work: Promise<unknown>) => work.then((value) => { throw new Error(`devia ter falhado: ${JSON.stringify(value).slice(0, 200)}`); }, (error: { code?: string; reason?: string }) => error);

  const steady = (body: string) => body.replace(/"requestId":"[^"]*"/gu, '"requestId":"-"').replace(/"(timestamp|generatedAt|dataAsOf)":"[^"]*"/gu, '"$1":"-"');
  const urlOf = ({ route }: FunctionCard, { params = {}, query = {} }: Input) => {
    const search = new URLSearchParams(Object.entries(query).map(([name, value]) => [name, String(value)]));
    return route.replace('GET ', '').replace(/:(\w+)/gu, (_whole, name: string) => params[name]!) + (search.size > 0 ? `?${search}` : '');
  };

  /** Áreas diferentes, fichas reais do catálogo. */
  const ROUTES = (): [string, Input][] => [
    ['cadastros.pessoas', PEOPLE], ['cadastros.pessoa_ver', { params: { id: ids.cliente! } }], ['cadastros.produto_ver', { params: { id: ids.produto! } }],
    ['vendas.lista', {}], ['vendas.ver', { params: { id: ids.vendaBeto! } }], ['vendas.configuracoes', {}], ['vendas.comissoes', {}],
    ['financeiro.titulos', {}], ['financeiro.contas_bancarias', {}], ['financeiro.saldos', {}], ['financeiro.fluxo_caixa', { query: { ...PERIOD, granularity: 'dia' } }],
    ['estoque.saldos', {}], ['estoque.contagem_ver', { params: { id: ids.contagem! } }], ['compras.pedidos', {}], ['caixa.vendas', {}],
    ['agenda.lista', { query: { from: '2026-12-14T00:00:00.000Z', to: '2026-12-15T00:00:00.000Z' } }], ['os.lista', {}], ['crm.oportunidades', {}],
    ['relatorios.ver', { params: { key: 'vendas' } }], ['cadastros.produtos', {}], ['empresa.pessoas', {}], ['tarefas.lista', {}], ['notas.lista', {}], ['atendimento.conversas', {}],
  ];

  beforeAll(async () => {
    await Promise.all([admin.connect(), locker.connect()]);
    const created = await createTenantWithCompanies(admin, 'f7-k3', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    people = { ...await seedPeopleAndPlan(admin, A, B), edu: randomUUID() };
    for (const feature of new Set(Object.values(workspaceModuleFeatureKeys))) {
      await admin.query("INSERT INTO public.plan_features (id, plan_id, feature_key, enabled) SELECT gen_random_uuid(), p.id, $1::text, true FROM public.plans p WHERE p.code = 'business' AND NOT EXISTS (SELECT 1 FROM public.plan_features f WHERE f.plan_id = p.id AND f.feature_key = $1::text)", [feature]);
    }
    const env = validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '10', DATABASE_CONNECTION_TIMEOUT: '60000', DATABASE_STATEMENT_TIMEOUT: '30000', RATE_LIMIT_MAX: '100000' });
    const config = ConfigService.fromEnv(env);
    database = new DatabaseService(config);
    for (const scope of [A, B]) {
      await companyRows(admin, scope, 'SELECT dz23_private.provision_company_access_presets($1, $2)', scope.tenantId, scope.companyId);
      await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    }
    // Edu: estoquista da unidade 1. Beto e Caio: vendedores, "só os seus".
    ids.unidade1 = await createBusinessUnit(admin, A, `K3U1${randomUUID().slice(0, 4).toUpperCase()}`);
    ids.unidade2 = await createBusinessUnit(admin, A, `K3U2${randomUUID().slice(0, 4).toUpperCase()}`);
    await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1::uuid, 'k3-' || $1::text || '@exemplo.test', 'Edu SINTETICO', 'active')", [people.edu]);
    await companyRows(admin, A, "INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, 'operator', 'active')", A.tenantId, people.edu);
    await companyRows(admin, A, "INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) SELECT gen_random_uuid(), $1, $2, $3, 'operator', 'active', id FROM public.access_profiles WHERE tenant_id = $1 AND company_id = $2 AND preset_key = 'estoquista'", A.tenantId, A.companyId, people.edu);
    await companyRows(admin, A, "INSERT INTO public.business_unit_memberships (id, tenant_id, company_id, business_unit_id, user_id, role, status, created_by, created_at, updated_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'MEMBER', 'ACTIVE', 'teste:k3', now(), now())", A.tenantId, A.companyId, ids.unidade1, people.edu);

    app = await buildApp(config, database);
    closeApp = async () => { await app.close(); };
    await app.ready();
    vi.spyOn(app.storage, 'putObject').mockResolvedValue(undefined as never);
    vi.spyOn(app.storage, 'createSignedDownloadUrl').mockImplementation(async ({ key }) => `https://arquivos.sintetico.exemplo/${key}`);
    dispatcher = createFunctionDispatcher(app, { cardOf: (key) => (key === ACTION.key ? ACTION : app.getFunctionCatalog().get(key)) });
    for (const who of ['ana', 'beto', 'caio', 'edu'] as const) {
      tokens[who] = await session(people[who], A);
      connections[who] = await connect(people[who], A);
    }
    tokens.anaB = await session(people.ana, B);
    connections.anaB = await connect(people.ana, B);

    // Tudo pela tela, como as pessoas fariam.
    ids.produto = await createCatalogProduct(admin, A, { name: 'Peça K3', salePrice: '25.00', costPrice: '11.37' });
    ids.cliente = (await create('ana', '/api/parties', { kind: 'pj', roles: ['customer'], name: 'Cliente da A SINTETICO' })).id;
    ids.clienteBeto = (await create('beto', '/api/parties', { kind: 'pj', roles: ['customer'], name: 'Cliente do Beto SINTETICO' })).id;
    ids.clienteB = (await create('anaB', '/api/parties', { kind: 'pj', roles: ['customer'], name: 'Cliente da B SINTETICO' })).id;
    for (const [name, who, party] of [['vendaBeto', 'beto', ids.clienteBeto], ['vendaCaio', 'caio', null]] as const) {
      const partyId = party ?? (await create('caio', '/api/parties', { kind: 'pj', roles: ['customer'], name: 'Cliente do Caio SINTETICO' })).id;
      ids[name] = (await create(who, '/api/sales/documents', { kind: 'orcamento', partyId, validUntil: '2027-12-20', items: [{ itemId: ids.produto, quantity: '2' }], notes: 'Texto do cliente SINTETICO' })).id;
    }
    ids.vendaB = (await create('anaB', '/api/sales/documents', { kind: 'orcamento', partyId: ids.clienteB, validUntil: '2027-12-20', items: [{ itemId: await createCatalogProduct(admin, B, { name: 'Peça da B' }), quantity: '1' }] })).id;
    ids.conta = (await create('ana', '/api/finance/bank-accounts', { name: 'Banco SINTETICO', kind: 'corrente', openingDate: '2026-11-01', openingBalanceCents: 100_000 })).bankAccount.id;
    for (const owner of [people.beto, people.caio]) {
      await create('ana', '/api/finance/documents', {
        direction: 'receber', partyId: ids.cliente, description: 'Título SINTETICO', competenceDate: '2026-12-01', ownerId: owner, expectedBankAccountId: ids.conta,
        allocations: [{ categoryId: defaultCategoryId(A, 'vendas_produtos'), amountCents: 10_000 }], installments: [{ dueDate: '2026-12-20', amountCents: 10_000 }],
      });
    }
    for (const [name, unit, code] of [['deposito1', ids.unidade1, 'K3D1'], ['deposito2', ids.unidade2, 'K3D2']] as const) {
      ids[name] = (await create('ana', '/api/inventory/v2/locations', { businessUnitId: unit, name: `Depósito ${code} SINTETICO`, code })).location.id;
      await create('ana', '/api/inventory/v2/movements', { kind: 'entry', productId: ids.produto, locationId: ids[name], qtyMilli: 7_531, valueCents: 8_562, reason: 'Entrada SINTETICA' });
    }
    ids.contagem = (await create('ana', '/api/inventory/v2/counts', { locationId: ids.deposito1, blind: true })).count.id;
    ids.contagemAberta = (await create('ana', '/api/inventory/v2/counts', { locationId: ids.deposito2, blind: false })).count.id;
    await create('ana', '/api/service-orders', { customerPartyId: ids.cliente, technicianMemberId: people.beto, reportedIssue: 'Não liga SINTETICO' });
    await create('ana', '/api/appointments', { professionalMemberId: people.beto, customerPartyId: ids.cliente, startsAt: '2026-12-14T12:00:00.000Z', durationMin: 60, type: 'servico', title: 'Instalação SINTETICA' });
    const supplier = (await create('ana', '/api/parties', { kind: 'pj', roles: ['supplier'], name: 'Fornecedor SINTETICO' })).id;
    await create('ana', '/api/purchases/orders', { supplierPartyId: supplier, locationId: ids.deposito1, lines: [{ productId: ids.produto, qtyMilli: 1_000, unitPriceCents: 1_137 }] });
    await create('ana', '/api/tasks', { name: 'Tarefa SINTETICA' });
    await create('beto', '/api/crm/opportunities', { title: 'Oportunidade SINTETICA', partyId: ids.clienteBeto });
  });

  afterAll(async () => {
    await locker.query('ROLLBACK').catch(() => undefined);
    await closeApp().catch(() => undefined);
    await admin.query('ROLLBACK').catch(() => undefined);
    const tables = ['connection_daily_usage', 'connection_permissions', 'connection_company_settings', 'oauth_audit_events', 'oauth_grants', 'oauth_clients', 'service_order_events', 'service_order_items', 'service_orders', 'appointments', 'purchase_order_lines', 'purchase_orders', 'inventory_count_lines', 'inventory_counts', 'business_unit_memberships', 'access_profile_scopes', 'access_profile_grants', 'company_memberships', 'access_profiles', 'tenant_memberships', 'subscriptions', 'billing_customers', 'audit_trail'];
    // Cada tabela na sua transação: o que não sair fica só no banco descartável.
    for (const scope of tenantId ? [A, B] : []) {
      for (const table of tables) {
        await companyRows(admin, scope, `ALTER TABLE public.${table} DISABLE TRIGGER USER`).catch(() => undefined);
        await companyRows(admin, scope, `DELETE FROM public.${table} WHERE tenant_id::text = $1`, tenantId).catch(() => undefined);
        await companyRows(admin, scope, `ALTER TABLE public.${table} ENABLE TRIGGER USER`).catch(() => undefined);
      }
    }
    if (tenantId) {
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
      for (const table of ['crm_opportunities', 'parties']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.users WHERE id::text = ANY($1::text[])', [Object.values(people ?? {})]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await Promise.all([admin.end(), locker.end()]);
  });

  it('24 rotas de áreas diferentes: a mesma resposta da tela, byte a byte, para o dono, o vendedor e o estoquista', async () => {
    const table: string[] = [];
    const different: string[] = [];
    for (const [key, input] of ROUTES()) {
      const statuses: string[] = [];
      for (const who of ['ana', 'beto', 'edu'] as const) {
        const url = urlOf(card(key), input);
        const seen = await screen(who, 'GET', url);
        const answer = await dispatch(who, key, input);
        const same = answer.status === seen.statusCode && steady(JSON.stringify(answer.data)) === steady(seen.body) && answer.notice === undefined;
        if (!same) different.push(`${who} ${url}\n  tela     ${seen.statusCode} ${seen.body.slice(0, 700)}\n  despacho ${answer.status} ${answer.notice ?? ''} ${JSON.stringify(answer.data).slice(0, 700)}`);
        statuses.push(`${seen.statusCode} (${Buffer.byteLength(seen.body)} bytes)`);
      }
      table.push(`${card(key).route} | ${key} | ${statuses.join(' | ')}`);
    }
    console.info(`TABELA ficha | dono | vendedor | estoquista\n${table.join('\n')}`);
    const loose = app.getFunctionCatalog().cards.filter((entry) => entry.gaps?.some((gap) => gap.kind === 'filtros_so_em_texto')).map((entry) => entry.route);
    console.info(`SEM FILTRO NO CONTRATO ${loose.length}: ${loose.join(', ')}`);
    expect(different).toEqual([]);
    // Sem isto a prova passaria com 24 erros iguais.
    expect(table.filter((line) => !/ \| 200 \(\d+ bytes\) \| \d+ \(\d+ bytes\) \| \d+ \(\d+ bytes\)$/u.test(line))).toEqual([]);
    expect(table.filter((line) => line.includes('| 403')).length).toBeGreaterThan(3);
  });

  it('"só os seus", custo escondido, contagem cega e unidade valem como na tela', async () => {
    const listed = JSON.stringify((await dispatch('beto', 'vendas.lista')).data);
    expect([listed.includes(ids.vendaBeto!), listed.includes(ids.vendaCaio!)]).toEqual([true, false]);
    const all = JSON.stringify((await dispatch('ana', 'vendas.lista')).data);
    expect([all.includes(ids.vendaBeto!), all.includes(ids.vendaCaio!)]).toEqual([true, true]);
    const colleague = await dispatch('beto', 'vendas.ver', { params: { id: ids.vendaCaio! } });
    const nobody = await dispatch('beto', 'vendas.ver', { params: { id: MISSING } });
    expect([colleague.status, steady(JSON.stringify(colleague.data))]).toEqual([404, steady(JSON.stringify(nobody.data))]);

    const cost = /costCents|costPrice|11\.37|1137/u;
    expect(JSON.stringify((await dispatch('ana', 'cadastros.produto_ver', { params: { id: ids.produto! } })).data)).toMatch(cost);
    for (const [key, id] of [['cadastros.produto_ver', ids.produto!], ['vendas.ver', ids.vendaBeto!]] as const) expect(JSON.stringify((await dispatch('beto', key, { params: { id } })).data), key).not.toMatch(cost);

    for (const who of ['ana', 'edu']) {
      const blind = await dispatch(who, 'estoque.contagem_ver', { params: { id: ids.contagem! } });
      expect([blind.status, /snapshot|expected|7531/u.test(JSON.stringify(blind.data))], who).toEqual([200, false]);
    }
    expect(JSON.stringify((await dispatch('ana', 'estoque.contagem_ver', { params: { id: ids.contagemAberta! } })).data)).toContain('7531');

    const units = async (who: string) => { const body = JSON.stringify((await dispatch(who, 'estoque.saldos')).data); return [body.includes(ids.deposito1!), body.includes(ids.deposito2!)]; };
    expect(await units('edu')).toEqual([true, false]);
    expect(await units('ana')).toEqual([true, true]);
  });

  it('registro de outra empresa responde igual ao que não existe', async () => {
    const other = await dispatch('ana', 'cadastros.pessoa_ver', { params: { id: ids.clienteB! } });
    const none = await dispatch('ana', 'cadastros.pessoa_ver', { params: { id: MISSING } });
    expect([other.status, steady(JSON.stringify(other.data))]).toEqual([none.status, steady(JSON.stringify(none.data))]);
    expect(none.status).toBe(404);
    expect((await dispatch('anaB', 'cadastros.pessoa_ver', { params: { id: ids.clienteB! } })).status).toBe(200);
  });

  it('id que cairia numa rota irmã de verdade não a alcança', async () => {
    for (const [key, sibling] of [['agenda.ver', 'professionals'], ['os.ver', 'settings'], ['os.ver', 'technicians']] as const) {
      const answer = await dispatch('ana', key, { params: { id: sibling } });
      expect([answer.status, (answer.data as Json).error.code], `${key} ${sibling}`).toEqual([404, 'OAUTH_RECORD_NOT_FOUND']);
    }
  });

  it('200 chamadas misturadas de duas empresas e três pessoas: nenhuma troca', async () => {
    const callers = ['ana', 'anaB', 'beto'] as const;
    const own = { ana: ids.vendaCaio!, anaB: ids.vendaB!, beto: ids.vendaBeto! };
    const expected = Object.fromEntries(await Promise.all(callers.map(async (who) => [who, steady((await screen(who, 'GET', '/api/sales/documents')).body)] as const)));
    expect(new Set(Object.values(expected)).size).toBe(3);
    const answers = await Promise.all(Array.from({ length: 200 }, async (_, index) => { const who = callers[index % 3]!; return { who, body: steady(JSON.stringify((await dispatch(who, 'vendas.lista')).data)) }; }));
    expect(answers.filter(({ who, body }) => body !== expected[who])).toEqual([]);
    expect(answers.filter(({ who, body }) => !body.includes(own[who]) || (who !== 'anaB' && body.includes(ids.vendaB!)))).toEqual([]);
  });

  it('pedido de rede com cabeçalho inventado recebe 401 nas mesmas rotas, enquanto despachos rodam', async () => {
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const running = Promise.all(Array.from({ length: 40 }, () => dispatch('ana', 'cadastros.pessoas', PEOPLE)));
    // `/api/users` confere a empresa antes da sessão e responde 400 a quem não entrou; as outras, 401.
    const ask = (headers: Record<string, string>) => Promise.all(ROUTES().map(([key, input]) => fetch(base + urlOf(card(key), input), { headers }).then((answer) => `${key} ${answer.status}`)));
    const outside = await ask({ 'x-dispatch': '1', 'x-function-key': 'cadastros.pessoas', 'x-user-id': people.ana, 'x-company-id': A.companyId });
    expect(outside).toEqual(await ask({}));
    expect(outside.filter((line) => !line.endsWith(' 401'))).toEqual(['empresa.pessoas 400']);
    expect((await running).every((answer) => answer.status === 200)).toBe(true);
  });

  it('acesso retirado entre uma chamada e outra vale na seguinte', async () => {
    expect((await dispatch('caio', 'vendas.lista')).status).toBe(200);
    await companyRows(admin, A, "UPDATE public.company_memberships SET access_profile_id = (SELECT id FROM public.access_profiles WHERE tenant_id = $1 AND company_id = $2 AND preset_key = 'estoquista') WHERE company_id = $2 AND user_id = $3", A.tenantId, A.companyId, people.caio);
    expect((await dispatch('caio', 'vendas.lista')).status).toBe(403);
    await companyRows(admin, A, "UPDATE public.company_memberships SET status = 'suspended' WHERE company_id = $1 AND user_id = $2", A.companyId, people.caio);
    expect((await dispatch('caio', 'cadastros.produtos')).status).toBe(401);
  });

  it('conexão pausada para na hora, inclusive com a consulta em curso', async () => {
    await pause(admin, connections.beto!, true);
    expect(await failure(dispatch('beto', 'vendas.lista'))).toMatchObject({ code: 'FUNCTION_CONNECTION_REFUSED', reason: 'conexao_pausada' });
    await pause(admin, connections.beto!, false);
    // A rota fica presa na tabela; a pausa chega no meio.
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE public.parties IN ACCESS EXCLUSIVE MODE');
    const running = failure(dispatch('beto', 'cadastros.pessoas', PEOPLE));
    try {
      await vi.waitFor(async () => { expect((await admin.query("SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'public.parties'::regclass")).rowCount).toBeGreaterThan(0); }, 15_000);
      await pause(admin, connections.beto!, true);
    } finally {
      await locker.query('COMMIT');
    }
    expect(await running).toMatchObject({ code: 'FUNCTION_CONNECTION_REFUSED', reason: 'conexao_pausada' });
    await pause(admin, connections.beto!, false);
    expect((await dispatch('beto', 'cadastros.pessoas', PEOPLE)).status).toBe(200);
  });

  it('ação pela rota real: grava uma vez, conta o limite e a trilha fica no nome da pessoa', async () => {
    const operation = randomUUID();
    const body = { kind: 'pj', roles: ['customer'], name: 'Criado pelo assistente SINTETICO' };
    const act = (idempotencyKey: string, over = {}) => dispatch('beto', ACTION.key, { body: { ...body, ...over } }, { idempotencyKey });
    const usage = (id: string) => companyRows(admin, A, 'SELECT status, function_key FROM public.connection_daily_usage WHERE operation_id = $1', id);
    const first = await act(operation);
    expect(first.status, JSON.stringify(first.data)).toBeLessThan(300);
    expect(await usage(operation)).toEqual([{ status: 'concluida', function_key: ACTION.key }]);
    const again = await act(operation);
    expect((again.data as Json).data.id).toBe((first.data as Json).data.id);
    expect(await companyRows(admin, A, 'SELECT owner_id FROM public.parties WHERE name = $1 AND company_id = $2', body.name, A.companyId)).toEqual([{ owner_id: people.beto }]);
    expect(await companyRows(admin, A, 'SELECT actor_id FROM public.audit_trail WHERE record_id = $1', (first.data as Json).data.id)).toEqual([{ actor_id: people.beto }]);

    const refused = randomUUID();
    const wrong = await act(refused, { kind: 'invalido' });
    expect([wrong.status, (await usage(refused))[0]!.status]).toEqual([400, 'devolvida']);
    // Consulta nenhuma, em toda esta suíte, reservou limite.
    expect(await companyRows(admin, A, 'SELECT DISTINCT function_key FROM public.connection_daily_usage WHERE company_id = $1', A.companyId)).toEqual([{ function_key: ACTION.key }]);
  });

  it('arquivo da rota real vira link temporário na pasta da empresa', async () => {
    const answer = await dispatch('ana', 'empresa.auditoria_csv', { query: {} });
    expect(answer.data).toMatchObject({ arquivo: { nome: expect.stringMatching(/\.csv$/u), link: expect.stringContaining(`/companies/${A.companyId}/funcao-temporario/`) } });
  });

  it('custo: o tempo que o despacho acrescenta à tela', async () => {
    const keys: [string, Input][] = [['cadastros.pessoas', PEOPLE], ['vendas.ver', { params: { id: ids.vendaBeto! } }], ['financeiro.titulos', {}], ['estoque.saldos', {}]];
    const middle = (list: number[], at = 0.5) => [...list].sort((left, right) => left - right)[Math.floor(list.length * at)]!;
    const timed = async (work: () => Promise<unknown>) => { const start = performance.now(); await work(); return performance.now() - start; };
    const lines: string[] = [];
    const extras: number[] = [];
    for (const [key, input] of keys) {
      const [viaScreen, viaDispatch]: [number[], number[]] = [[], []];
      for (let round = 0; round < 70; round += 1) {
        const [a, b] = [await timed(() => screen('ana', 'GET', urlOf(card(key), input))), await timed(() => dispatch('ana', key, input))];
        if (round >= 10) { viaScreen.push(a); viaDispatch.push(b); }
      }
      extras.push(middle(viaDispatch) - middle(viaScreen));
      lines.push(`${key} | tela p50 ${middle(viaScreen).toFixed(1)} p95 ${middle(viaScreen, 0.95).toFixed(1)} | despacho p50 ${middle(viaDispatch).toFixed(1)} p95 ${middle(viaDispatch, 0.95).toFixed(1)} | a mais ${extras.at(-1)!.toFixed(1)} ms`);
    }
    console.info(`CUSTO\n${lines.join('\n')}`);
    // Os 15 ms do ADR-0012 valem para a medição, com a máquina livre; na esteira, disputada, só pega um salto de ordem de grandeza.
    expect(middle(extras)).toBeLessThanOrEqual(process.env.DZ23_MEDIR_CUSTO === '1' ? 15 : 150);
  });
});
