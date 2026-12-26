import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { buildApp } from '../api/src/app.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { TRAIL_TABLES } from '../api/src/database/read-only.js';
import { AUDITED_READS, EXTERNAL_READ_TABLES } from '../api/src/function-catalog/audited-reads.js';
import { createFunctionDispatcher } from '../api/src/function-catalog/dispatcher.js';
import { cardJsonSchema } from '../api/src/function-catalog/json-schema.js';
import { KEYED_ROUTES } from '../api/src/function-catalog/keyed-routes.js';
import { openLink } from '../api/src/function-catalog/private-links.js';
import { isRead } from '../api/src/function-catalog/registry.js';
import { noteDownload } from '../api/src/storage/signed-url/download-recorder.js';
import { workspaceModuleFeatureKeys } from '../api/src/workspace-records/workspace-module-catalog.js';
import { validEnv } from './helpers/env.js';
import { createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { companyRows, seedPeopleAndPlan } from './helpers/f7-api-v1-real.js';
import { seedVigiaData, wipeTenant } from './helpers/f7-consultas-dados.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance } from 'fastify';
import type { DispatchPrincipal, DispatchRequest, FunctionDispatcher, FunctionDispatcherOptions } from '../api/src/function-catalog/dispatcher.js';
import type { FunctionCard } from '../api/src/function-catalog/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';
import type { VigiaData } from './helpers/f7-consultas-dados.js';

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
  /** C: com plano e sem nenhum cadastro padrão. D: sem plano, toda licença recusa. */
  let C: EstoqueScope;
  let D: EstoqueScope;
  let people: Record<Who, string>;
  let database: DatabaseService;
  let app: FastifyInstance;
  let dispatcher: FunctionDispatcher;
  let data: VigiaData;
  let closeApp: () => Promise<void> = async () => undefined;

  /** Ficha SINTETICA de ação, apontando para a rota real de cadastro. */
  const ACTION: FunctionCard = {
    key: 'cadastros.prova_criar', title: 'Cadastrar pessoa', description: 'Prova SINTETICA.', keywords: [], route: 'POST /api/parties', groups: ['cadastrar'], area: 'cadastros', risk: 'medio',
    input: { body: z.strictObject({ idempotencyKey: z.string().optional(), kind: z.string(), roles: z.array(z.string()), name: z.string() }) }, foreignText: false,
    retry: { kind: 'chave', field: 'idempotencyKey' }, amountCents: (_input, before) => (before as { cents: number } | undefined)?.cents ?? 100, countItems: () => 1, resultItems: () => 1, maxItems: 1, directory: false, since: 1,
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
  const scopeOf = (who: string) => ({ anaB: B, anaC: C, anaD: D } as Record<string, EstoqueScope>)[who] ?? A;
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
    actor: { id: /^ana/u.test(who) ? people.ana : people[who as Who] } as never, membershipContext: { ...scopeOf(who) } as never,
  });
  const card = (key: string) => (key === ACTION.key ? ACTION : app.getFunctionCatalog().get(key)!);
  const dispatch = (who: string, key: string, input: Input = {}, more: Partial<DispatchRequest> = {}) => dispatcher.dispatch({ principal: principal(who), card: card(key), input, signal: new AbortController().signal, ...more });
  const failure = (work: Promise<unknown>) => work.then((value) => { throw new Error(`devia ter falhado: ${JSON.stringify(value).slice(0, 200)}`); }, (error: { code?: string; reason?: string; outcome?: string }) => error);
  const dispatcherWith = (over: Partial<FunctionDispatcherOptions>) => createFunctionDispatcher(app, { cardOf: (key) => (key === ACTION.key ? ACTION : app.getFunctionCatalog().get(key)), maxPerConnection: 200, maxPerCompany: 200, ...over });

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
    const created = await createTenantWithCompanies(admin, 'f7-k3', 4);
    tenantId = created.tenantId;
    [A, B, C, D] = created.scopes as [EstoqueScope, EstoqueScope, EstoqueScope, EstoqueScope];
    people = { ...await seedPeopleAndPlan(admin, A, B), edu: randomUUID() };
    for (const scope of [C, D]) await companyRows(admin, scope, "INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, $3, 'company_owner', 'active')", scope.tenantId, scope.companyId, people.ana);
    const customer = randomUUID();
    await companyRows(admin, C, "INSERT INTO public.billing_customers (id, tenant_id, company_id, status) VALUES ($1, $2, $3, 'active')", customer, C.tenantId, C.companyId);
    await companyRows(admin, C, `INSERT INTO public.subscriptions (id, tenant_id, company_id, billing_customer_id, plan_id, status, interval, current_period_start, current_period_end)
      VALUES (gen_random_uuid(), $1, $2, $3, (SELECT id FROM public.plans WHERE code = 'business'), 'active', 'monthly', now() - interval '1 day', now() + interval '20 days')`, C.tenantId, C.companyId, customer);
    for (const feature of new Set(Object.values(workspaceModuleFeatureKeys))) {
      await admin.query("INSERT INTO public.plan_features (id, plan_id, feature_key, enabled) SELECT gen_random_uuid(), p.id, $1::text, true FROM public.plans p WHERE p.code = 'business' AND NOT EXISTS (SELECT 1 FROM public.plan_features f WHERE f.plan_id = p.id AND f.feature_key = $1::text)", [feature]);
    }
    // Em `test`, atendimento, documentos, unidades e outras áreas ficam em memória, e o vigia das consultas não veria a gravação delas.
    const env = validEnv({ NODE_ENV: 'development', DATABASE_URL: appUrl, DATABASE_POOL_MAX: '10', DATABASE_CONNECTION_TIMEOUT: '60000', DATABASE_STATEMENT_TIMEOUT: '30000', RATE_LIMIT_MAX: '100000' });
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
    vi.spyOn(app.storage, 'createSignedDownloadUrl').mockImplementation(async (input) => { const url = `https://arquivos.sintetico.exemplo/${input.key}?X-Amz-Signature=SINTETICA`; noteDownload(url, { ...input, ttlSeconds: input.ttlSeconds ?? 300 }); return url; });
    vi.spyOn(app.storage, 'getObject').mockImplementation(async (key) => (data?.storage.objects.get(key) ?? { body: Buffer.from(`conteudo de ${key}`), contentType: 'text/csv' }) as never);
    // 200 chamadas juntas: o teto de funções ao mesmo tempo tem prova própria em function-dispatcher.test.ts.
    dispatcher = createFunctionDispatcher(app, { cardOf: (key) => (key === ACTION.key ? ACTION : app.getFunctionCatalog().get(key)), maxPerConnection: 200, maxPerCompany: 200 });
    for (const who of ['ana', 'beto', 'caio', 'edu'] as const) {
      tokens[who] = await session(people[who], A);
      connections[who] = await connect(people[who], A);
    }
    tokens.anaB = await session(people.ana, B);
    connections.anaB = await connect(people.ana, B);
    for (const who of ['anaC', 'anaD']) { tokens[who] = await session(people.ana, scopeOf(who)); connections[who] = await connect(people.ana, scopeOf(who)); }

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
    const only = async (table: string) => (await companyRows(admin, A, `SELECT id::text AS id FROM public.${table} WHERE company_id = $1 ORDER BY created_at LIMIT 1`, A.companyId) as { id: string }[])[0]!.id;
    data = await seedVigiaData(admin, database, A, people.ana, { partyId: ids.cliente!, financeDocumentId: await only('fin_documents'), serviceOrderId: await only('service_orders') });
  });

  afterAll(async () => {
    await locker.query('ROLLBACK').catch(() => undefined);
    await closeApp().catch(() => undefined);
    await admin.query('ROLLBACK').catch(() => undefined);
    const left = tenantId ? await wipeTenant(admin, [A, B, C, D]) : [];
    await admin.query('DELETE FROM public.users WHERE id::text = ANY($1::text[])', [Object.values(people ?? {})]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await Promise.all([admin.end(), locker.end()]);
    expect(left).toEqual([]);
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

    // SEG-K3-4: a pessoa continua autora, e a trilha diz por qual conexão, cliente, função e operação veio. A repetição não grava outra linha.
    const via = { connectionId: connections.beto, clientName: 'Assistente SINTETICO', functionKey: ACTION.key, operationId: operation };
    const rows = await companyRows(admin, A, 'SELECT via_connection_id::text AS c, via_client_name AS n, via_function_key AS f, via_operation_id::text AS o FROM public.audit_trail WHERE record_id = $1', (first.data as Json).data.id);
    expect(rows).toEqual([{ c: via.connectionId, n: via.clientName, f: via.functionKey, o: via.operationId }]);
    const page = (await screen('ana', 'GET', `/api/audit?recordId=${(first.data as Json).data.id}`)).json().data.items;
    expect(page).toEqual([expect.objectContaining({ actorId: people.beto, via })]);
    const history = (await screen('beto', 'GET', `/api/audit/records/parties/${(first.data as Json).data.id}`)).json().data.items;
    expect(history).toEqual([expect.objectContaining({ via })]);
    // O que a própria pessoa faz na tela não leva origem.
    const own = (await screen('ana', 'GET', `/api/audit?recordId=${ids.clienteBeto}`)).json().data.items;
    expect([own.length > 0, own.some((item: Json) => 'via' in item)]).toEqual([true, false]);
    const csv = (await screen('ana', 'GET', `/api/audit/export.csv?recordId=${(first.data as Json).data.id}`)).body.trim().split('\r\n');
    expect(csv[1]!.split(';').slice(-2)).toEqual([via.clientName, via.connectionId]);

    const refused = randomUUID();
    const wrong = await act(refused, { kind: 'invalido' });
    expect([wrong.status, (await usage(refused))[0]!.status]).toEqual([400, 'devolvida']);
    // Consulta nenhuma, em toda esta suíte, reservou limite.
    expect(await companyRows(admin, A, 'SELECT DISTINCT function_key FROM public.connection_daily_usage WHERE company_id = $1', A.companyId)).toEqual([{ function_key: ACTION.key }]);
  });

  it('SEG-K3-3: cada rota da lista de repetição, chamada duas vezes com a mesma chave, cria um registro só', async () => {
    const cases: Record<string, { body: Record<string, unknown>; count: string }> = {
      'POST /api/parties': { body: { kind: 'pj', roles: ['customer'], name: 'Repetido SINTETICO' }, count: "SELECT count(*)::int AS n FROM public.parties WHERE name = 'Repetido SINTETICO' AND company_id = $1" },
    };
    // Rota nova na lista sem caso aqui não tem prova.
    expect(Object.keys(cases).sort()).toEqual(Object.keys(KEYED_ROUTES).sort());
    for (const [route, field] of Object.entries(KEYED_ROUTES)) {
      const { body, count } = cases[route]!;
      const [method, url] = route.split(' ') as ['POST', string];
      const send = (key: string) => app.inject({ method, url, headers: { authorization: `Bearer ${tokens.ana}`, ...(field === 'Idempotency-Key' ? { 'idempotency-key': key } : {}) }, payload: field === 'Idempotency-Key' ? body : { ...body, [field]: key } });
      const total = async () => (await companyRows(admin, A, count, A.companyId))[0]!.n;
      const key = randomUUID();
      const answers = [...await Promise.all([send(key), send(key)]), await send(key)];
      expect(answers.filter((answer) => answer.statusCode >= 500).map((answer) => answer.body), route).toEqual([]);
      expect(await total(), route).toBe(1);
      expect((await send(randomUUID())).statusCode, route).toBeLessThan(300);
      expect(await total(), `${route}: outra chave cria outro`).toBe(2);
    }
  });

  it('SEG-K3-1: dois pedidos juntos com a mesma chave, em 25 rodadas: o que foi feito está contado, e o que não foi, não', async () => {
    const wrong: string[] = [];
    const seen = new Set<string>();
    for (let round = 0; round < 25; round += 1) {
      const operation = randomUUID();
      const name = `Corrida ${operation} SINTETICO`;
      const good = { kind: 'pj', roles: ['customer'], name };
      // Rodada par: um pedido errado e um certo. Rodada ímpar: dois iguais.
      const bodies = round % 2 === 0 ? [{ ...good, kind: 'invalido' }, good] : [good, good];
      if (round % 4 === 2) bodies.reverse();
      const answers = await Promise.all(bodies.map((body) => dispatch('beto', ACTION.key, { body }, { idempotencyKey: operation }).then((answer) => String(answer.status), (error: { code?: string }) => error.code ?? String(error))));
      for (const answer of answers) seen.add(answer);
      const [made] = await companyRows(admin, A, 'SELECT count(*)::int AS n FROM public.parties WHERE name = $1 AND company_id = $2', name, A.companyId);
      const [spent] = await companyRows(admin, A, "SELECT count(*)::int AS n, COALESCE(sum(amount_cents) FILTER (WHERE status <> 'devolvida'), 0)::int AS cents FROM public.connection_daily_usage WHERE operation_id = $1", operation);
      if (Number(made!.n) > 1 || spent!.n !== 1 || spent!.cents !== Number(made!.n) * 100) wrong.push(`rodada ${round}: ${answers.join(' e ')}; criados ${String(made!.n)}, contado ${String(spent!.cents)}`);
    }
    console.info(`RESPOSTAS DA CORRIDA ${[...seen].sort().join(', ')}`);
    expect(wrong).toEqual([]);
    expect([...seen].filter((answer) => !['200', '201', '400', 'FUNCTION_OPERATION_RUNNING', 'FUNCTION_OPERATION_CLOSED', 'FUNCTION_KEY_REUSED'].includes(answer))).toEqual([]);
  });

  it('SEG2-1: a operação que aconteceu continua "aconteceu" em toda repetição recusada, e a rota não roda de novo', async () => {
    const operation = randomUUID();
    const name = `Uma vez ${operation} SINTETICO`;
    const body = { kind: 'pj', roles: ['customer'], name };
    const more = (over: Partial<DispatchRequest> = {}) => ({ idempotencyKey: operation, ...over });
    const via = (over: Partial<FunctionDispatcherOptions>) => dispatcherWith(over).dispatch({ principal: principal('beto'), card: ACTION, input: { body }, signal: new AbortController().signal, idempotencyKey: operation });
    expect(await dispatch('beto', ACTION.key, { body }, more())).toMatchObject({ outcome: 'aconteceu' });

    const refusals: [string, () => Promise<unknown>, string][] = [
      ['outro conteúdo', () => dispatch('beto', ACTION.key, { body: { ...body, name: 'Outro SINTETICO' } }, more()), 'FUNCTION_KEY_REUSED'],
      ['campo que não existe', () => dispatch('beto', ACTION.key, { body: { ...body, outro: 1 } }, more()), 'FUNCTION_INPUT_INVALID'],
      ['sem vaga', () => via({ maxPerConnection: 0 }), 'FUNCTION_BUSY'],
      ['cancelada', () => dispatch('beto', ACTION.key, { body }, more({ signal: AbortSignal.abort() })), 'FUNCTION_CANCELED'],
      ['pausada', async () => { await pause(admin, connections.beto!, true); try { return await dispatch('beto', ACTION.key, { body }, more()); } finally { await pause(admin, connections.beto!, false); } }, 'FUNCTION_CONNECTION_REFUSED'],
    ];
    for (const [what, attempt, code] of refusals) expect(await failure(attempt()), what).toMatchObject({ code, outcome: 'aconteceu' });
    // F7-K4: a resposta é sobre a operação de QUEM pergunta. O número é da conexão do Beto; a da Ana não fez nada com ele, e dizer "aconteceu" a
    // faria acreditar numa ação que não existe. A recusa continua, e a do Beto continua dizendo que aconteceu.
    expect(await failure(dispatch('ana', ACTION.key, { body }, more()))).toMatchObject({ code: 'FUNCTION_KEY_REUSED', outcome: 'nao_aconteceu' });
    expect(await companyRows(admin, A, 'SELECT connection_id::text AS c, status FROM public.connection_daily_usage WHERE operation_id = $1', operation)).toEqual([{ c: connections.beto, status: 'concluida' }]);
    // Mesmo pedido, com o registro relido valendo outra coisa: é repetição.
    expect(await dispatch('beto', ACTION.key, { body }, more({ before: { cents: 999 } }))).toMatchObject({ outcome: 'aconteceu' });
    // 4xx na repetição: a pessoa foi bloqueada depois.
    await companyRows(admin, A, "UPDATE public.company_memberships SET status = 'suspended' WHERE company_id = $1 AND user_id = $2", A.companyId, people.beto);
    try {
      expect(await dispatch('beto', ACTION.key, { body }, more())).toMatchObject({ status: 401, outcome: 'aconteceu' });
    } finally {
      await companyRows(admin, A, "UPDATE public.company_memberships SET status = 'active' WHERE company_id = $1 AND user_id = $2", A.companyId, people.beto);
    }
    // Quem ainda não aconteceu diz que não aconteceu; e a devolvida pede outro número.
    const never = randomUUID();
    expect(await dispatch('beto', ACTION.key, { body: { ...body, kind: 'invalido' } }, { idempotencyKey: never })).toMatchObject({ status: 400, outcome: 'nao_aconteceu' });
    expect(await failure(dispatch('beto', ACTION.key, { body: { ...body, kind: 'invalido' } }, { idempotencyKey: never }))).toMatchObject({ code: 'FUNCTION_OPERATION_CLOSED', outcome: 'nao_aconteceu' });
    expect(await failure(dispatch('beto', ACTION.key, { body }, { idempotencyKey: never }))).toMatchObject({ code: 'FUNCTION_KEY_REUSED', outcome: 'nao_aconteceu' });
    expect(await companyRows(admin, A, 'SELECT count(*)::int AS n FROM public.parties WHERE name = $1', name)).toEqual([{ n: 1 }]);
  });

  it('SEG2-1: em andamento e incerta também são ditas como estão, e a incerta que deu certo se esclarece na repetição', async () => {
    const operation = randomUUID();
    const body = { kind: 'pj', roles: ['customer'], name: `Presa ${operation} SINTETICO` };
    const act = (over: Partial<FunctionDispatcherOptions> = {}, more: Partial<DispatchRequest> = {}) => dispatcherWith(over).dispatch({ principal: principal('beto'), card: ACTION, input: { body }, signal: new AbortController().signal, idempotencyKey: operation, ...more });
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE public.parties IN ACCESS EXCLUSIVE MODE');
    try {
      const first = failure(act({ timeoutMs: 3_000 }));
      await vi.waitFor(async () => { expect((await admin.query("SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'public.parties'::regclass")).rowCount).toBeGreaterThan(0); }, 15_000);
      // Outro despachante: como se fosse outro processo.
      expect(await failure(act())).toMatchObject({ code: 'FUNCTION_OPERATION_RUNNING', outcome: 'em_andamento' });
      expect(await failure(act({ maxPerConnection: 0 }))).toMatchObject({ code: 'FUNCTION_BUSY', outcome: 'em_andamento' });
      expect(await first).toMatchObject({ code: 'FUNCTION_TIMEOUT', outcome: 'incerto' });
      // Valor diferente enquanto não se sabe: não roda, e continua incerta.
      expect(await failure(act({}, { before: { cents: 999 } }))).toMatchObject({ code: 'FUNCTION_KEY_REUSED', outcome: 'incerto' });
    } finally {
      await locker.query('COMMIT');
    }
    expect(await act()).toMatchObject({ outcome: 'aconteceu' });
    expect(await companyRows(admin, A, 'SELECT count(*)::int AS n FROM public.parties WHERE name = $1', body.name)).toEqual([{ n: 1 }]);
    expect(await companyRows(admin, A, 'SELECT status FROM public.connection_daily_usage WHERE operation_id = $1', operation)).toEqual([{ status: 'concluida' }]);
  });

  it('SEG2-3: a ação de atendimento pela rota real leva a origem à trilha do atendimento', async () => {
    const macro: FunctionCard = {
      ...ACTION, key: 'cadastros.prova_macro', route: 'POST /api/inbox/macros', input: { body: z.strictObject({ title: z.string(), body: z.string() }) }, retry: { kind: 'chave', field: 'Idempotency-Key' }, countItems: 'um', amountCents: 'sem_valor',
    };
    const operation = randomUUID();
    const answer = await dispatcherWith({ cardOf: () => macro, keyedRoutes: { [macro.route]: 'Idempotency-Key' } })
      .dispatch({ principal: principal('ana'), card: macro, input: { body: { title: 'Origem SINTETICA', body: 'Olá' } }, signal: new AbortController().signal, idempotencyKey: operation });
    expect(answer, JSON.stringify(answer.data)).toMatchObject({ outcome: 'aconteceu' });
    const via = { connectionId: connections.ana, clientName: 'Assistente SINTETICO', functionKey: macro.key, operationId: operation };
    const events = (await screen('ana', 'GET', '/api/inbox/audit')).json().data as Json[];
    expect(events.filter((event) => event.via)).toEqual([expect.objectContaining({ actorId: people.ana, via })]);
  });

  it('PEND-193: o arquivo da rota real sai por link do DZ23, que para na hora em que a conexão é pausada ou desligada', async () => {
    const link = async () => {
      const answer = await dispatch('ana', 'empresa.auditoria_csv', { query: {} });
      expect(answer.data).toMatchObject({ arquivo: { nome: expect.stringMatching(/\.csv$/u) } });
      return new URL((answer.data as Json).arquivo.link as string);
    };
    const open = (url: URL) => app.inject({ method: 'GET', url: url.pathname + url.search });
    const url = await link();
    expect(url.pathname).toBe('/api/public/function-files');
    expect(url.href).not.toContain('arquivos.sintetico');
    const target = openLink(app.config.get('JWT_SECRET'), url.searchParams.get('t')!, new Date())!.target as { key: string };
    expect(target.key).toContain(`/companies/${A.companyId}/funcao-temporario/`);
    const good = await open(url);
    expect([good.statusCode, good.body, good.headers['cache-control'], good.headers['x-content-type-options'], String(good.headers['content-disposition']).startsWith('attachment')]).toEqual([200, `conteudo de ${target.key}`, 'no-store', 'nosniff', true]);

    const dead = async (what: string, at = url) => { const answer = await open(at); expect([answer.statusCode, answer.json().error.code], what).toEqual([404, 'FUNCTION_FILE_LINK_INVALID']); };
    await pause(admin, connections.ana!, true);
    await dead('pausada');
    await pause(admin, connections.ana!, false);
    expect((await open(url)).statusCode, 'retomada').toBe(200);
    // Assistentes desligados na empresa inteira, função desligada, pessoa bloqueada.
    const changes: [string, string, string][] = [
      ['função desligada', "UPDATE public.connection_permissions SET allowed = array_remove(allowed, 'consultar.empresa') WHERE id = $1", "UPDATE public.connection_permissions SET allowed = array_append(allowed, 'consultar.empresa') WHERE id = $1"],
      ['pessoa bloqueada', "UPDATE public.company_memberships SET status = 'suspended' WHERE company_id = (SELECT company_id FROM public.connection_permissions WHERE id = $1) AND user_id = '" + '@ana' + "'", "UPDATE public.company_memberships SET status = 'active' WHERE company_id = (SELECT company_id FROM public.connection_permissions WHERE id = $1) AND user_id = '" + '@ana' + "'"],
    ];
    for (const [what, off, on] of changes) {
      await companyRows(admin, A, off.replace('@ana', people.ana), connections.ana);
      await dead(what);
      await companyRows(admin, A, on.replace('@ana', people.ana), connections.ana);
      expect((await open(url)).statusCode, what).toBe(200);
    }
    // Sem link, mexido, de outra chave; e sem banco para conferir, nega.
    await dead('sem conteúdo', new URL('http://x.exemplo/api/public/function-files'));
    await dead('mexido', new URL(url.href.slice(0, -3) + 'AAA'));
    const broken = vi.spyOn(app.database, 'withTenantScope').mockRejectedValueOnce(new Error('banco fora SINTETICO'));
    await dead('banco fora');
    broken.mockRestore();
    // A tela continua recebendo o arquivo dela, direto.
    expect((await screen('ana', 'GET', '/api/audit/export.csv')).headers['content-type']).toMatch(/csv/u);
    await companyRows(admin, A, 'UPDATE public.oauth_grants SET revoked_at = now(), revoked_reason = $2 WHERE id = $1', connections.ana, 'teste');
    await dead('desligada');
    connections.ana = await connect(people.ana, A);
  });

  it('FIX-SEG-3 (M1): o pacote com 50 notas, o máximo, abre pelo link do DZ23 e para com a conexão', async () => {
    expect(data.documentIds).toHaveLength(50);
    // O contrato da rota ainda não descreve o corpo, e por isso a ficha publicada o recusa (uma das consultas de `widened`, no vigia abaixo). Aqui ela o ganha.
    const packed: FunctionCard = { ...card('notas.baixar_varias'), input: { body: z.object({ documentIds: z.array(z.string()) }) } };
    const open50 = dispatcherWith({ cardOf: (key) => key === packed.key ? packed : app.getFunctionCatalog().get(key) });
    for (const amount of [1, 38, 39, 47, 50]) {
      const answer = await open50.dispatch({ principal: principal('ana'), card: packed, input: { body: { documentIds: data.documentIds.slice(0, amount) } }, signal: new AbortController().signal });
      const url = new URL(/https?:[^"\\]*\/api\/public\/function-files\?t=[^"\\]+/u.exec(JSON.stringify(answer.data))![0]);
      const open = () => app.inject({ method: 'GET', url: url.pathname + url.search });
      const good = await open();
      expect([good.statusCode, good.rawPayload.subarray(0, 2).toString()], `${amount} notas, link de ${url.href.length}`).toEqual([200, 'PK']);
      await pause(admin, connections.ana!, true);
      expect((await open()).statusCode, `${amount} pausada`).toBe(404);
      await pause(admin, connections.ana!, false);
    }
  });

  it('FIX-SEG-3 (M2): a foto recebida no WhatsApp sai para a IA por link do DZ23, que para com a conexão; na tela, por endereço novo', async () => {
    const stored = async () => (await companyRows(admin, A, 'SELECT data::text AS data FROM public.workspace_records WHERE id = $1', data.threadId))[0];
    const before = await stored();
    for (const [key, input] of [['atendimento.canal_ver', { params: { id: data.threadId } }], ['atendimento.canais', {}]] as [string, Input][]) {
      const text = JSON.stringify((await dispatch('ana', key, input)).data);
      expect(text, key).not.toMatch(/X-Amz-Signature|arquivos\.sintetico/u);
      const url = new URL(/https?:[^"\\]*\/api\/public\/function-files\?t=[^"\\]+/u.exec(text)![0]);
      const open = () => app.inject({ method: 'GET', url: url.pathname + url.search });
      expect([(await open()).statusCode, (await open()).body], key).toEqual([200, `conteudo de ${data.mediaKey}`]);
      await pause(admin, connections.ana!, true);
      expect((await open()).statusCode, `${key} pausada`).toBe(404);
      await pause(admin, connections.ana!, false);
    }
    expect((await screen('ana', 'GET', `/api/whatsapp/${data.threadId}`)).body).toContain('X-Amz-Signature');
    expect(await stored()).toEqual(before);
    expect(JSON.stringify(before)).not.toMatch(/https?:/u);
  });

  it('SEG2-2: nenhuma consulta do catálogo grava, com a empresa cheia, vazia ou sem plano', async () => {
    const tried: string[] = [];
    // FIX-SEG-3 (M2 e B6): endereço direto do armazenamento numa resposta reprova a ficha, e o que o despacho teve de retirar também.
    const direct: string[] = [];
    const log = vi.spyOn(app.log, 'error').mockImplementation(((entry: Json) => { if (entry?.event === 'function_dispatch_read_tried_to_write') tried.push(`${entry.functionKey} (${entry.status}): ${entry.statements.join(' ; ')}`); if (entry?.event === 'function_dispatch_direct_address_removed') direct.push(`${entry.functionKey}: retirado pelo despacho`); }) as never);
    vi.stubGlobal('fetch', async () => { throw new Error('sem rede no teste'); });
    const cards = app.getFunctionCatalog().cards.filter(isRead);
    expect(cards.length).toBe(397);

    // Um caixa aberto na empresa, sem unidade: a prévia da venda procura o depósito padrão da empresa, que ainda não existe.
    const shiftOf = async (who: string) => {
      const [terminalId, scope] = [randomUUID(), scopeOf(who)];
      await companyRows(admin, scope, "INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by) VALUES ($1::uuid, $2, $3, NULL, 'Terminal SINTETICO', 'VG' || upper(left($1::text, 6)), 'teste', 'teste')", terminalId, scope.tenantId, scope.companyId);
      return { terminalId, shiftId: (await create(who, '/api/pos/v2/shifts', { terminalId, initialAmountCents: 10_000, operator: 'Operador SINTETICO' })).shift.id as string };
    };
    const till = await shiftOf('ana');
    // FIX-SEG-3 (B6): um registro de cada área, criado pela tela, para a consulta "ver" chegar ao fim em vez de responder "não achei".
    const cake = await createCatalogProduct(admin, A, { name: 'Peça montada K3', salePrice: '90.00', costPrice: '20.00' });
    const seller = (await create('ana', '/api/parties', { kind: 'pj', roles: ['supplier'], name: 'Fornecedor da cotação SINTETICO' })).id;
    const report = (await create('ana', '/api/reports/definitions', { name: 'Vendas por produto SINTETICO', definition: { dataset: 'vendas_itens', dimensions: ['produto'], measures: ['faturamento_liquido'], period: { preset: 'mes_atual' } } })).definition.id as string;
    const [{ today }] = await companyRows(admin, A, "SELECT (now() AT TIME ZONE timezone)::date::text AS today FROM public.companies WHERE id::text = $1", A.companyId) as [{ today: string }];
    const seeds: [string, Json][] = [
      ['/api/projects', { idempotencyKey: undefined, name: 'Projeto SINTETICO', description: 'Implantação', status: 'ativo', priority: 'media', progress: 0, startDate: '2026-12-06', dueDate: '2026-12-28', budget: 10_000 }],
      ['/api/finance/cost-centers', { name: 'Loja SINTETICA', code: 'LJ' }],
      ['/api/finance/recurrences', { direction: 'pagar', description: 'Aluguel SINTETICO', frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-01', end: { mode: 'sem_fim' }, template: { allocations: [{ categoryId: defaultCategoryId(A, 'aluguel'), amountCents: 250_000 }], paymentMethod: 'boleto' } }],
      ['/api/price-lists', { name: 'Atacado SINTETICO', kind: 'fixa', items: [{ itemId: ids.produto, priceCents: 1_500 }] }],
      ['/api/salespeople', { name: 'Vera SINTETICA', defaultCommissionBp: 300 }],
      ['/api/commission-rules', { salespersonId: null, scope: 'item', itemId: ids.produto, percentBp: 500 }],
      ['/api/sales/contracts', { partyId: ids.cliente, items: [{ itemId: ids.produto, quantity: '1' }], billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto' } }],
      ['/api/purchases/quotations', { items: [{ productId: ids.produto, qtyMilli: 1_000 }], supplierPartyIds: [seller], dueOn: '2027-03-20' }],
      ['/api/inventory/v2/transfers', { fromLocationId: ids.deposito1, toLocationId: ids.deposito2, items: [{ productId: ids.produto, qtyMilli: 1_000 }] }],
      ['/api/inventory/v2/boms', { productId: cake, validFrom: today, items: [{ productId: ids.produto, quantity: '0.2500' }] }],
      ['/api/inventory/v2/production-orders', { productId: cake, locationId: ids.deposito1, qtyMilli: 1_000 }],
      ['/api/fiscal/v2/fleet/drivers', { name: 'Condutor SINTETICO', cpf: '52998224725' }],
      ['/api/reports/views', { name: 'Indicadores SINTETICO', target: { kind: 'biblioteca', reportKey: 'indicadores' }, filters: { preset: 'personalizado', from: '2026-12-01', to: '2026-12-21' } }],
    ];
    const unseeded: string[] = [];
    for (const [url, payload] of seeds) await create('ana', url, payload).catch((error: Error) => unseeded.push(`${url}: ${error.message.slice(0, 400)}`));
    console.info(`VIGIA dados que não entraram: ${unseeded.join('\n')}`);
    expect(unseeded).toEqual([]);
    const [title] = await companyRows(admin, A, 'SELECT id::text, document_id::text FROM public.fin_installments WHERE company_id = $1 LIMIT 1', A.companyId) as { id: string; document_id: string }[];
    const TAX = { establishmentId: MISSING, type: 'nfe', purpose: 'normal', factDate: '2026-12-10', draft: { operationRuleId: MISSING, recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false },
      items: [{ itemId: 'mesa', description: 'Mesa SINTETICA', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: null, indOp: null, quantity: '1', unitCents: 100_000, selectiveTaxTrigger: false }] } };
    const MOMENT = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-20T00:00:00.000Z' };
    const PAST = { from: '2026-12-01', to: '2026-12-10' };
    /** O que o nome e o tipo não dizem. Vale por cima do que foi gerado. */
    const special: Record<string, Input> = {
      'agenda.lista': { query: MOMENT }, 'agenda.folgas': { query: MOMENT }, 'agenda.horarios_livres': { query: { professionalMemberId: people.beto, date: '2026-12-15', durationMin: 60 } },
      'cadastros.previa_reajuste': { body: { filter: {}, mode: 'somar', value: 100, rounding: 'nenhum' } }, 'cadastros.codigo_barras': { params: { code: '7891000100103' } }, 'cadastros.pessoa_por_documento': { params: { document: '11222333000181' } },
      'compras.custos': { query: { productIds: ids.produto } }, 'compras.entrada_xml_previa': { body: { receivedDocumentId: MISSING, locationId: ids.deposito1 } },
      'compras.devolucao_previa': { body: { receiptId: MISSING, lines: [{ receiptLineId: MISSING, qtyMilli: 1_000 }] } },
      'estoque.curva_abc': { query: PAST }, 'estoque.giro': { query: PAST }, 'estoque.reposicao': { query: PAST },
      'financeiro.dre': { query: { from: '2026-12', to: '2026-12' } }, 'financeiro.cartoes_previa': { body: { matchIds: [MISSING] } }, 'geral.busca': { query: { q: 'SINTETICO' } },
      'notas.codigos': { query: { type: 'ncm', q: '9403' } }, 'notas.codigo_ver': { params: { type: 'ncm', code: '94036000' } }, 'notas.regras_operacao': { query: { on: '2026-12-10' } }, 'notas.numeros_pulados': { query: { establishmentId: MISSING, type: 'nfe', series: '1' } },
      'notas.previa': { body: TAX }, 'notas.simulacao': { body: TAX }, 'notas.baixar_varias': { body: { documentIds: data.documentIds.slice(0, 2) } }, 'notas.venda_previa': { body: { type: 'nfe' } }, 'notas.caixa_previa': { body: { type: 'nfce' } }, 'notas.contrato_previa': { body: { type: 'nfse' } },
      'caixa.turno_atual': { query: { terminalId: till.terminalId } }, 'caixa.venda_previa': { body: { ...till, items: [{ productId: ids.produto, qtyMilli: 1_000, unitPriceCents: 2_500, discountCents: 0 }], discountCents: 0 } },
      'relatorios.painel': { query: MOMENT }, 'relatorios.painel_analise': { query: MOMENT }, 'relatorios.exportar_agora': { query: { format: 'csv' } }, 'relatorios.personalizado_exportar_agora': { query: { format: 'csv' } }, 'sofia.uso': { query: MOMENT },
      'relatorios.exportacao_baixar': { query: { modo: 'link' } }, 'empresa.plano_conferir': { body: { featureKey: 'inventory' } }, 'atendimento.membros': { query: { queueId: data.queueId } },
    };
    /**
     * Campos que o contrato da rota ainda não descreve: o despacho recusa, e hoje a IA nem chega na rota. Aqui a ficha ganha esses campos, para a rota
     * já estar conferida no dia em que o contrato os descrever.
     */
    const widened = new Map<string, FunctionCard>();
    for (const [key, { query, body }] of Object.entries(special)) {
      const original = card(key);
      const missing = [cardJsonSchema(original).query, cardJsonSchema(original).body].map((schema, index) => Object.keys([query, body as Json][index] ?? {}).some((name) => schema?.properties?.[name] === undefined));
      if (!missing.some(Boolean)) continue;
      const loose = (value: Json) => z.object(Object.fromEntries(Object.keys(value).map((name) => [name, z.any()])));
      widened.set(key, { ...original, input: { ...original.input, ...(missing[0] ? { query: loose(query) } : {}), ...(missing[1] ? { body: loose(body) } : {}) } });
    }
    const watched = dispatcherWith({ cardOf: (key) => widened.get(key) ?? app.getFunctionCatalog().get(key) });
    // Gerado pela própria conexão: a IA não vale como dona, e não baixa o arquivo que a dona gerou na tela com acesso a tudo.
    const exporting = widened.get('relatorios.personalizado_exportar_agora')!;
    expect((await watched.dispatch({ principal: principal('ana'), card: exporting, input: { params: { id: report }, query: { format: 'csv' } }, signal: new AbortController().signal })).status).toBe(200);

    /** O valor de um campo, pelo nome e pelo tipo que a ficha declara. */
    const known: Record<string, unknown> = {
      productId: ids.produto, itemId: ids.produto, partyId: ids.cliente, customerPartyId: ids.cliente, customerId: ids.cliente, locationId: ids.deposito1, bankAccountId: ids.conta, businessUnitId: ids.unidade1, documentId: ids.vendaBeto,
      professionalMemberId: people.beto, key: 'vendas', year: 2026, month: 12, competence: '2026-12', cnpj: '11222333000181', cpf: '52998224725', timezone: 'America/Manaus',
    };
    const valueOf = (name: string, schema: Json, depth = 0): unknown => {
      if (known[name] !== undefined && schema?.type !== 'object' && schema?.type !== 'array') return known[name];
      const [variant] = [schema?.anyOf, schema?.oneOf, schema?.allOf].flatMap((list) => (Array.isArray(list) ? list : []));
      if (variant) return valueOf(name, variant, depth + 1);
      if (schema?.enum) return schema.enum[0];
      if (schema?.const !== undefined) return schema.const;
      if (schema?.type === 'array') return depth > 5 ? [] : [valueOf(name.replace(/s$/u, ''), schema.items, depth + 1)];
      if (schema?.type === 'object') return depth > 5 ? {} : objectOf(schema, depth + 1);
      if (schema?.type === 'integer' || schema?.type === 'number') return Math.max(Number(schema.minimum ?? 1), 1);
      if (schema?.type === 'boolean') return true;
      if (/^(?:from|start|dateFrom|inicio)$/iu.test(name) || /(?:From|Start)$/u.test(name)) return schema?.format === 'date-time' ? '2026-12-01T00:00:00.000Z' : PERIOD.from;
      if (/^(?:to|end|dateTo|fim)$/iu.test(name) || /(?:To|End|At)$/u.test(name) || schema?.format === 'date-time') return schema?.format === 'date-time' || /At$/u.test(name) ? '2026-12-15T00:00:00.000Z' : PERIOD.to;
      if (schema?.format === 'date' || /date$/iu.test(name)) return '2026-12-10';
      if (schema?.format === 'uuid' || /id$/iu.test(name)) return MISSING;
      return 'SINTETICO'.slice(0, Number(schema?.maxLength ?? 9)).padEnd(Number(schema?.minLength ?? 0), 'x');
    };
    const objectOf = (schema: Json, depth = 0): Record<string, unknown> => {
      const names = new Set<string>(schema?.required ?? []);
      return Object.fromEntries(Object.entries(schema?.properties ?? {}).filter(([name]) => names.has(name) || /^(?:from|to|start|end)$/u.test(name)).map(([name, field]) => [name, valueOf(name, field as Json, depth)]));
    };
    /** Ids que cada lista devolveu: `/api/sales/documents` serve a `/api/sales/documents/:id`. */
    const listed = new Map<string, string>([['ana /api/finance/documents', title!.document_id], ['ana /api/finance/installments', title!.id], ['ana /api/pos/v2/shifts', till.shiftId], ...data.lists.map(([path, id]) => [`ana ${path}`, id] as [string, string])]);
    const learn = (path: string, data: unknown): void => { const found = /"id":"([0-9a-f-]{36})"/u.exec(JSON.stringify(data) ?? '')?.[1]; if (found && !listed.has(path)) listed.set(path, found); };
    const inputOf = (entry: FunctionCard, who: string): Input => {
      const schema = cardJsonSchema(entry);
      const path = entry.route.replace(/^\w+ /u, '');
      const params: Record<string, string> = {};
      for (const [whole, before, name] of path.matchAll(/(.*?)\/:(\w+)/gu)) {
        const prefix = path.slice(0, path.indexOf(whole) + before!.length);
        const list = Object.entries(params).reduce((text, [key, value]) => text.replace(`:${key}`, value), prefix);
        params[name!] = String((/id$/iu.test(name!) ? listed.get(`${who} ${list}`) : undefined) ?? valueOf(name!, schema.params?.properties?.[name!] ?? {}));
      }
      const own = special[entry.key];
      Object.assign(params, own?.params);
      const query = own?.query ?? (schema.query ? objectOf(schema.query) : undefined);
      const body = own?.body ?? (schema.body ? objectOf(schema.body) : undefined);
      return { ...(Object.keys(params).length > 0 ? { params } : {}), ...(query ? { query } : {}), ...(body ? { body } : {}) };
    };

    const tables = (await admin.query<{ name: string }>("SELECT c.relname AS name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'company_id' AND NOT a.attisdropped WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY 1")).rows.map((row) => row.name)
      // F7-K4 (T9): o DESPACHO conta quantas linhas a conexão leu, depois da consulta. É a única tabela que cresce; todas as outras seguem conferidas.
      .filter((name) => name !== 'connection_reads');
    const countsOf = async (scope: EstoqueScope) => companyRows(admin, scope, tables.map((name) => `SELECT '${name}' AS name, count(*)::int AS n FROM public.${name} WHERE company_id::text = '${scope.companyId}'`).join(' UNION ALL '));

    const outcome: Record<string, Record<string, string>> = {};
    const screenOnly = new Set<string>();
    const refused: string[] = [];
    for (const who of ['ana', 'anaC', 'anaD']) {
      const before = await countsOf(scopeOf(who));
      let audited = 0;
      // Primeiro as rotas sem parâmetro, que ensinam os ids das outras.
      const order = [...cards].sort((left, right) => (left.route.match(/:/gu)?.length ?? 0) - (right.route.match(/:/gu)?.length ?? 0));
      for (const entry of order) {
        const input = inputOf(entry, who);
        const result = await watched.dispatch({ principal: principal(who), card: widened.get(entry.key) ?? entry, input, signal: new AbortController().signal }).then((answer) => { if (/X-Amz-Signature|arquivos\.sintetico/u.test(JSON.stringify(answer.data) ?? '')) direct.push(`${entry.key}: na resposta`); if (answer.status < 300) learn(`${who} ${Object.entries(input.params ?? {}).reduce((text, [name, value]) => text.replace(`:${name}`, value), entry.route.replace(/^\w+ /u, ''))}`, answer.data); if (who === 'ana' && [400, 403, 409, 422].includes(answer.status)) refused.push(`${entry.key} ${answer.status} ${JSON.stringify(input).slice(0, 160)} => ${JSON.stringify((answer.data as Json)?.error).slice(0, 260)}`); return String(answer.status); }, (error: { code?: string }) => error.code ?? String(error));
        if (AUDITED_READS.has(entry.route) && /^2/u.test(result)) audited += 1;
        if (result === 'FUNCTION_NOT_DISPATCHABLE') screenOnly.add(entry.route); else (outcome[entry.key] ??= {})[who] = result;
      }
      // A trilha obrigatória das leituras listadas é a única exceção, e cresce no máximo uma linha por leitura.
      const [seen, was] = [await countsOf(scopeOf(who)), before].map((rows) => Object.fromEntries((rows as Json[]).map((row) => [row.name, row.n])) as Record<string, number>);
      const trail = seen!.audit_trail! - was!.audit_trail!;
      expect(trail >= 0 && trail <= audited, `${who}: ${trail} linhas de trilha em ${audited} leituras auditadas`).toBe(true);
      const exported = seen!.report_exports! - was!.report_exports!;
      expect(exported >= 0 && exported <= audited, `${who}: ${exported} exportações registradas em ${audited} leituras auditadas`).toBe(true);
      if (who === 'ana') expect([trail, exported]).toEqual([9, 2]);
      // A agenda do Google registra a chamada ao outro sistema: uma linha, e nenhuma consulta além dela.
      expect(seen!.integration_oauth_audit_events! - was!.integration_oauth_audit_events!, who).toBe(1);
      const except = Object.fromEntries([...TRAIL_TABLES, ...EXTERNAL_READ_TABLES].map((name) => [name.replace('public.', ''), 0]));
      expect({ ...seen, ...except }, who).toEqual({ ...was, ...except });
    }
    log.mockRestore();
    vi.unstubAllGlobals();

    const all = Object.entries(outcome);
    const count = (test: (status: string) => boolean) => all.filter(([, by]) => Object.values(by).some(test)).length;
    const summary = Object.values(outcome).flatMap((by) => Object.values(by)).reduce<Record<string, number>>((sum, status) => ({ ...sum, [status]: (sum[status] ?? 0) + 1 }), {});
    console.info(`VIGIA ${all.length} consultas x 3 empresas; responderam com sucesso em alguma: ${count((status) => /^[23]/u.test(status))}; respostas: ${JSON.stringify(summary)}`);
    console.info(`VIGIA sem sucesso em nenhuma: ${all.filter(([, by]) => !Object.values(by).some((status) => /^[23]/u.test(status))).map(([key, by]) => `${key} ${by.ana}`).join(', ')}`);
    console.info(`VIGIA pedem a tela uma vez: ${all.filter(([, by]) => Object.values(by).includes('FUNCTION_NEEDS_SCREEN') || Object.values(by).includes('409')).map(([key, by]) => `${key} ${JSON.stringify(by)}`).join(', ')}`);
    console.info(`VIGIA campos fora do contrato ${widened.size}: ${[...widened.keys()].join(', ')}`);
    console.info(`VIGIA recusas do dono:\n${refused.join('\n')}`);
    console.info(`VIGIA erro 5xx: ${all.filter(([, by]) => Object.values(by).some((status) => /^5/u.test(status))).map(([key, by]) => `${key} ${JSON.stringify(by)}`).join(', ')}`);
    console.info(`VIGIA tentaram gravar ${tried.length}:\n${tried.join('\n')}`);
    console.info(`VIGIA registro obrigatório que rodou até o fim: ${cards.filter((entry) => AUDITED_READS.has(entry.route)).map((entry) => `${entry.key} ${outcome[entry.key]?.ana}`).join(', ')}`);
    expect(tried).toEqual([]);
    expect(direct).toEqual([]);
    expect(count((status) => /^2/u.test(status))).toBeGreaterThanOrEqual(290);
    expect(screenOnly.size).toBe(10);
    expect(all.length).toBe(387);
    // As que registram a leitura de propósito são consultas do catálogo.
    expect([...AUDITED_READS].filter((route) => !cards.some((entry) => entry.route === route))).toEqual([]);
  }, 900_000);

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
