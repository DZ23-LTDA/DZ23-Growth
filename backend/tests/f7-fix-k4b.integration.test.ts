import { randomUUID } from 'node:crypto';

import { sql as sqlTag } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { buildApp } from '../api/src/app.js';
import { runWithAuditOrigin } from '../api/src/audit-trail/audit-origin.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { GUARDED_TABLES, RecordGuard, readRecords } from '../api/src/database/record-guard.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ConnectionOperations } from '../api/src/function-catalog/confirm.service.js';
import { DAY_ROWS } from '../api/src/function-catalog/external-text-guard.js';
import { cancelInstallmentsBody } from '../api/src/routes/finance/titles.schemas.js';
import { validEnv } from './helpers/env.js';
import { createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { companyRows, seedPeopleAndPlan } from './helpers/f7-api-v1-real.js';
import { wipeTenant } from './helpers/f7-consultas-dados.js';
import { AVISAR, BAIXAR, CADASTRAR, COM_CHAVE, CONVERTER, FICHAS, GRUPOS } from './helpers/f7-fichas-acao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance } from 'fastify';
import type { FunctionDispatcher, DispatchPrincipal } from '../api/src/function-catalog/dispatcher.js';
import type * as KeyedRoutes from '../api/src/function-catalog/keyed-routes.js';
import type { OperationView } from '../api/src/function-catalog/outcome.service.js';
import type { FunctionCard } from '../api/src/function-catalog/types.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F7-FIX-K4B: os achados N1 a N7 da segunda revisão independente e os da triagem, no app inteiro sobre o Postgres (papel da aplicação, RLS forçado).
 * A conexão é uma chave de API: o MESMO número vale na API v1 e nas ações. Fichas só do teste, dados SINTETICOS, nenhuma rede.
 */
vi.mock('../api/src/function-catalog/keyed-routes.js', async (original) => {
  const { KEYED_ROUTES } = await original<typeof KeyedRoutes>();
  const routes = ['POST /api/sales/documents/:id/convert', 'POST /api/finance/installments/:id/settle', 'POST /api/sales/documents/:id/send-email'];
  return { KEYED_ROUTES: { ...KEYED_ROUTES, ...Object.fromEntries(routes.map((route) => [route, 'idempotencyKey'])) } };
});
vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 });
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
interface Connection { id: string; token: string }

describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL'])('F7-FIX-K4B: os achados da segunda revisão, no Postgres', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;
  let app: FastifyInstance;
  let operations: ConnectionOperations;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let ana = '';
  let session = '';
  let main: Connection;
  let customer = '';
  let product = '';
  let account = '';

  const rows = (text: string, ...values: unknown[]) => companyRows(admin, A, text, ...values) as Promise<Json[]>;
  const connect = async (): Promise<Connection> => {
    const { record, oneTimeToken } = await app.developerApiKeys.create({ ...A, actorId: ana, requestId: 'semente', name: 'Assistente SINTETICO', environment: 'production', permissions: ['contacts:read', 'contacts:write', 'products:read', 'products:write', 'sales:read', 'sales:write'], ipAllowlist: [] });
    const pairs = [...GRUPOS, ...['cadastros', 'vendas', 'financeiro', 'fiscal', 'atendimento', 'relatorios'].map((area) => `consultar.${area}`)].sort();
    await rows(`INSERT INTO public.connection_permissions (id, tenant_id, company_id, api_key_id, owner_id, allowed, catalog_version, created_by, updated_by) VALUES ($1, $2, $3, $1, $4, $5, 1, $4, $4)
      ON CONFLICT (id) DO UPDATE SET allowed = EXCLUDED.allowed`, record.id, A.tenantId, A.companyId, ana, pairs);
    return { id: record.id, token: oneTimeToken };
  };
  const principal = (connection = main): DispatchPrincipal => ({
    tokenId: 'token-SINTETICO', grantId: connection.id, clientId: `api-key:${connection.id}`, scopes: ['consultar', 'cadastrar', 'vender_cobrar', 'fiscal', 'financeiro', 'mensagens', 'configuracoes'].map((group) => `grupo:${group}`) as never, resource: 'http://localhost:3333/api/v1',
    expiresAt: new Date(Date.now() + 600_000), actor: { id: ana } as never, membershipContext: { ...A } as never,
  });
  const screen = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => app.inject({ method, url, headers: { authorization: `Bearer ${session}` }, ...(payload ? { payload } : {}) });
  const create = async (url: string, payload: object): Promise<Json> => {
    const answer = await screen('POST', url, { idempotencyKey: `fixk4b-${randomUUID()}`, ...payload });
    expect(answer.statusCode, `${url}: ${answer.body}`).toBeLessThan(300);
    return answer.json().data;
  };
  const v1 = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, key = `fixk4b-${randomUUID()}`) => app.inject({ method, url: `/api/v1/${url}`, headers: { authorization: `Bearer ${main.token}`, ...(method === 'GET' ? {} : { 'idempotency-key': key }) }, ...(payload ? { payload } : {}) });
  const party = async (name = 'Cliente SINTETICO', extra: object = {}): Promise<string> => (await create('/api/parties', { kind: 'pj', roles: ['customer'], name, ...extra })).id;
  const quote = async (cents: number, partyId = customer): Promise<string> => (await create('/api/sales/documents', { kind: 'orcamento', partyId, validUntil: '2027-12-20', items: [{ itemId: product, quantity: '1', unitPriceCents: cents }] })).id;
  const installment = async (cents: number, partyId = customer): Promise<string> => {
    await create('/api/finance/documents', { direction: 'receber', partyId, description: 'Título SINTETICO', competenceDate: '2026-12-01', expectedBankAccountId: account, allocations: [{ categoryId: defaultCategoryId(A, 'vendas_produtos'), amountCents: cents }], installments: [{ dueDate: '2027-12-20', amountCents: cents }] });
    return (await rows('SELECT i.id::text AS id FROM public.fin_installments i JOIN public.fin_documents d ON d.id = i.document_id WHERE d.company_id = $1 ORDER BY d.created_at DESC LIMIT 1', A.companyId))[0].id;
  };
  const caller = () => ({ requestId: `envio-${randomUUID()}` });
  const prepare = (card: FunctionCard, input: object, through = operations, key = `chave-${randomUUID()}`) => through.prepare(principal(), card.key, input, key, caller());
  const read = ({ pedido, resumo, valorCents, previewHash }: OperationView) => ({ pedido, resumo, valorCents, previewHash });
  const confirm = (view: OperationView, through = operations) => through.confirm(principal(), read(view), caller());
  const touch = (view: OperationView) => { const { pedido, ...payload } = read(view); return screen('POST', `/api/connection-operations/${pedido}/confirm`, payload); };
  /** O que a chamada deu: a visão, ou o erro. */
  const settled = (work: Promise<OperationView>): Promise<Json> => work.catch((error: { code?: string; statusCode?: number; message: string }) => ({ code: error.code, statusCode: error.statusCode, message: error.message }));
  const using = (card: FunctionCard) => new ConnectionOperations(app, { cardOf: () => card, keyedRoutes: COM_CHAVE });
  const toSale = (id: string, body: object = {}) => ({ params: { id }, body: { to: 'venda', ...body } });
  const settle = (id: string, body: object = {}) => ({ params: { id }, body: { paidOn: '2026-12-15', bankAccountId: account, method: 'pix', ...body } });
  const person = (name: string, extra: object = {}) => ({ body: { kind: 'pf', roles: ['customer'], name, ...extra } });
  const sales = (quoteId: string) => rows("SELECT (total * 100)::bigint::text AS cents FROM public.sales_documents WHERE company_id = $1 AND kind = 'venda' AND source_document_id::text = $2", A.companyId, quoteId);
  const spent = (view: OperationView) => rows('SELECT amount_cents::text AS cents, status FROM public.connection_daily_usage WHERE operation_id::text = $1', view.pedido);
  const people = async (name: string) => Number((await rows('SELECT count(*) AS n FROM public.parties WHERE company_id = $1 AND name = $2', A.companyId, name))[0].n);
  const rowsRead = async (): Promise<number> => Number((await rows('SELECT COALESCE(sum(rows_read), 0) AS n FROM public.connection_reads WHERE connection_id::text = $1', main.id))[0].n);
  const alreadyRead = (count: number) => rows("UPDATE public.connection_reads SET rows_read = $2 WHERE connection_id::text = $1 AND source = 'geral'", main.id, count);
  const cheaperToDearer = async (id: string) => { const changed = await v1('PATCH', `sales/${id}`, { items: [{ product_id: product, quantity: '1', unit_price_cents: 5_000_000 }] }); expect(changed.statusCode, changed.body).toBe(200); };
  const starting = (service: ConnectionOperations) => (service as unknown as { repository: { start: (...args: unknown[]) => Promise<boolean> } }).repository;
  /** A janela da revisão: a conferência passou, o pedido já está em andamento, e a rota ainda não foi chamada. */
  const betweenCheckAndRoute = (work: () => Promise<unknown>, service = operations) => {
    const start = starting(service).start.bind(starting(service));
    return vi.spyOn(starting(service), 'start').mockImplementationOnce(async (...args) => { const won = await start(...args); await work(); return won; });
  };
  const openSession = async (): Promise<string> => {
    const { id } = await app.sessions.createSession({ userId: ana, tenantId: A.tenantId, companyIds: [A.companyId], allowedBusinessUnitIds: [], role: 'tenant_owner', metadata: {}, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    return new SignJWT({ tenantId: A.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [A], sessionId: id })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(ana).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  };
  const asRole = async <T>(role: string, profile: string | null, work: () => Promise<T>): Promise<T> => {
    await rows('UPDATE public.company_memberships SET role = $3, access_profile_id = $4::uuid WHERE user_id::text = $1 AND company_id = $2', ana, A.companyId, role, profile);
    try { return await work(); } finally { await rows("UPDATE public.company_memberships SET role = 'company_owner', access_profile_id = NULL WHERE user_id::text = $1 AND company_id = $2", ana, A.companyId); }
  };

  beforeAll(async () => {
    await admin.connect();
    [A, B] = (await createTenantWithCompanies(admin, 'f7-fixk4b', 2)).scopes as [EstoqueScope, EstoqueScope];
    ({ ana } = await seedPeopleAndPlan(admin, A, B));
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'development', DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL!, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '60000', DATABASE_STATEMENT_TIMEOUT: '30000', RATE_LIMIT_MAX: '100000' }));
    database = new DatabaseService(config);
    app = await buildApp(config, database);
    const real = app.getFunctionCatalog.bind(app);
    Object.assign(app, { getFunctionCatalog: () => { const catalog = real(); return { ...catalog, get: (key: string) => FICHAS.get(key) ?? catalog.get(key) }; } });
    await app.ready();
    operations = app.connectionOperations;
    await rows('SELECT dz23_private.provision_company_access_presets($1, $2)', A.tenantId, A.companyId);
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    session = await openSession();
    product = await createCatalogProduct(admin, A, { name: 'Serviço FIX-K4B', salePrice: '25.00', type: 'servico' });
    customer = await party();
    account = (await create('/api/finance/bank-accounts', { name: 'Banco SINTETICO', kind: 'corrente', openingDate: '2026-11-01', openingBalanceCents: 100_000 })).bankAccount.id;
  });
  // Conexão nova em cada teste: limite, leituras e trocas de contato de um não contam no outro.
  beforeEach(async () => { vi.restoreAllMocks(); main = await connect(); });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close().catch(() => undefined);
    await admin.query('ROLLBACK').catch(() => undefined);
    const left = A ? await wipeTenant(admin, [A, B]) : [];
    await database?.shutdown().catch(() => undefined);
    await admin.end();
    expect(left).toEqual([]);
  });

  /* ------------------------------------------------------------------------------------------------ N1 */

  it.each([
    ['lista vazia', () => []],
    ['tabela errada', (input: Json) => [{ table: 'fin_documents', id: input.params.id }]],
    ['código inválido', () => [{ table: 'sales_documents', id: 'nao-e-codigo' }]],
    ['código sem hífens', (input: Json) => [{ table: 'sales_documents', id: input.params.id.replaceAll('-', '') }]],
    ['registro que existe, mas é outro', () => [{ table: 'parties', id: customer }]],
    ['tabela que não existe', (input: Json) => [{ table: 'inventada', id: input.params.id }]],
    ['ficha que quebra', () => { throw new TypeError('SINTETICO'); }],
  ])('N1: ficha com %s em records é recusada; o orçamento de R$ 100 não vira venda de R$ 50.000', async (_name, records) => {
    const id = await quote(10_000);
    const wrong = { ...CONVERTER, records } as FunctionCard;
    const service = using(wrong);
    betweenCheckAndRoute(() => cheaperToDearer(id), service);
    const view = await settled(prepare(wrong, toSale(id), service));
    const answer = view.pedido ? await settled(confirm(view, service)) : view;
    expect(await sales(id), JSON.stringify(answer)).toEqual([]);
    expect(view.code, JSON.stringify(view)).toMatch(/^OPERATION_(?:FUNCTION_UNKNOWN|INPUT_INVALID)$/u);
  });

  it('N1: a tabela declarada é conferida contra o que a rota grava: mexeu em registro que a pessoa não conferiu, nada fica gravado', async () => {
    const id = await installment(10_000);
    // Diz que só cria, e a rota cancela uma parcela que já existe.
    const liar = {
      ...CADASTRAR, key: 'financeiro.prova_mentira', route: 'POST /api/finance/installments/cancel', groups: ['financeiro'], area: 'financeiro', input: { body: cancelInstallmentsBody }, countItems: () => 1, maxItems: 1,
      fields: { 'installmentIds[]': { label: 'Parcela', as: 'registro' }, reason: { label: 'Motivo', as: 'texto' }, idempotencyKey: undefined }, describe: () => ({ summary: 'Prova.', effects: [], reversible: true }), risk: 'tela', exception: 'dinheiro', retry: { kind: 'unica' },
    } as unknown as FunctionCard;
    delete (liar.fields as Json).idempotencyKey;
    const service = using(liar);
    vi.spyOn(app.connectionOperations, 'touch').mockImplementation((...args) => service.touch(...args));
    const view = await settled(prepare(liar, { body: { installmentIds: [id], reason: 'SINTETICO' } }, service));
    expect(view, JSON.stringify(view)).toMatchObject({ situacao: 'precisa_toque' });
    const answer = await touch(view);
    expect((await rows('SELECT status FROM public.fin_installments WHERE id::text = $1', id))[0].status, answer.body).toBe('aberta');
    expect(answer.json().data, answer.body).toMatchObject({ situacao: 'falhou' });
    // E a ficha que mentiu não é mais oferecida.
    expect(await settled(prepare(liar, { body: { installmentIds: [id], reason: 'SINTETICO 2' } }, service))).toMatchObject({ code: 'OPERATION_FUNCTION_UNKNOWN' });
  });

  it('N1: com a tabela errada, a trava do contato recém-trocado (T6) também não cala', async () => {
    const target = await party('Devedor SINTETICO');
    const id = await installment(2_000, target);
    expect((await v1('PATCH', `contacts/${target}`, { phone: '11988887777' })).statusCode).toBe(200);
    expect(await settled(prepare(BAIXAR, settle(id)))).toMatchObject({ situacao: 'precisa_toque' });
    const wrong = { ...BAIXAR, records: (input: Json) => [{ table: 'fin_documents', id: input.params.id }] } as FunctionCard;
    expect((await settled(prepare(wrong, settle(id), using(wrong)))).situacao).toBeUndefined();
  });

  it('N1: toda tabela protegida tem empresa, RLS forçado e a coluna por onde se chega ao dono', async () => {
    for (const [table, parent] of Object.entries(GUARDED_TABLES)) {
      const [found] = (await admin.query(`SELECT relrowsecurity AND relforcerowsecurity AS protegida, (SELECT array_agg(attname::text) FROM pg_attribute WHERE attrelid = c.oid AND attnum > 0) AS colunas FROM pg_class c WHERE oid = to_regclass($1)`, [`public.${table}`])).rows as Json[];
      expect(found?.protegida, table).toBe(true);
      expect(found.colunas, table).toEqual(expect.arrayContaining(['id', 'tenant_id', 'company_id', ...(parent ? [parent.column] : [])]));
    }
  });

  /* ------------------------------------------------------------------------------------------------ N2 */

  it('N2: quem perdeu o acesso não recebe o resultado por nenhuma porta: chave repetida, toque, andamento, confirmação e cancelamento', async () => {
    const [key, id] = [`chave-${randomUUID()}`, await installment(1_234)];
    const done = await prepare(BAIXAR, settle(id), operations, key);
    expect(await confirm(done)).toMatchObject({ situacao: 'concluida' });
    const waiting = await prepare(BAIXAR, settle(await installment(4_321)));
    await asRole('viewer', null, async () => {
      expect(await settled(prepare(BAIXAR, settle(id), operations, key))).toMatchObject({ statusCode: 403 });
      const touched = await touch(done);
      expect([touched.statusCode, touched.body.includes('12,34'), touched.body.includes('installment')], touched.body.slice(0, 300)).toEqual([403, false, false]);
      expect(await settled(operations.status(principal(), done.pedido))).toMatchObject({ statusCode: 403 });
      expect(await settled(confirm(done))).toMatchObject({ statusCode: 403 });
      // Desistir continua livre; o que o pedido dizia, não volta.
      const canceled = await settled(operations.cancel(principal(), waiting.pedido, caller()));
      expect(canceled).toMatchObject({ situacao: 'cancelado', valorCents: null });
      expect(JSON.stringify(canceled)).not.toMatch(/43,21|Banco SINTETICO/u);
    });
    // Com o acesso de volta, a chave repetida devolve o mesmo pedido.
    expect(await prepare(BAIXAR, settle(id), operations, key)).toMatchObject({ pedido: done.pedido, situacao: 'concluida' });
  });

  it('N2: na rota em que basta uma permissão, quem ficou só com contas a pagar não recebe o resultado de um recebimento', async () => {
    const [key, id] = [`chave-${randomUUID()}`, await installment(2_345)];
    const done = await prepare(BAIXAR, settle(id), operations, key);
    expect(await confirm(done)).toMatchObject({ situacao: 'concluida' });
    const made = await screen('POST', '/api/access/profiles', { name: `So pagar ${randomUUID().slice(0, 6)} SINTETICO`, grants: [{ resource: 'finance_payables', actions: ['view', 'create', 'edit'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
    expect(made.statusCode, made.body).toBeLessThan(300);
    const profile = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/u.exec(JSON.stringify(made.json().data.id ?? made.json().data))![0];
    await asRole('viewer', profile, async () => {
      for (const answer of [await settled(operations.status(principal(), done.pedido)), await settled(confirm(done)), await settled(prepare(BAIXAR, settle(id), operations, key))]) {
        expect(JSON.stringify(answer)).not.toMatch(/23,45|2345|Banco SINTETICO/u);
      }
      expect((await touch(done)).body).not.toMatch(/23,45|2345|Banco SINTETICO/u);
      expect((await screen('GET', `/api/connection-operations/${done.pedido}`)).body).not.toMatch(/23,45|2345|Banco SINTETICO/u);
    });
  });

  it('N2: ação que só cria também: quem hoje só alcança fornecedores não recebe a resposta de um cliente cadastrado', async () => {
    const [key, name] = [`chave-${randomUUID()}`, `Cliente reservado ${randomUUID().slice(0, 8)} SINTETICO`];
    const done = await prepare(CADASTRAR, person(name), operations, key);
    expect(await confirm(done)).toMatchObject({ situacao: 'concluida' });
    const made = await screen('POST', '/api/access/profiles', { name: `So fornecedor ${randomUUID().slice(0, 6)} SINTETICO`, grants: [{ resource: 'suppliers', actions: ['view', 'create', 'edit'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
    expect(made.statusCode, made.body).toBeLessThan(300);
    const profile = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/u.exec(JSON.stringify(made.json().data.id ?? made.json().data))![0];
    await asRole('viewer', profile, async () => {
      for (const answer of [await settled(operations.status(principal(), done.pedido)), await settled(confirm(done)), await settled(prepare(CADASTRAR, person(name), operations, key))]) expect(JSON.stringify(answer)).not.toContain(name);
      expect((await touch(done)).body).not.toContain(name);
    });
    expect((await operations.status(principal(), done.pedido)).resumo).toContain(name);
  });

  /* ------------------------------------------------------------------------------------------------ N3 */

  const uncertain = async (card: FunctionCard, input: object): Promise<OperationView> => {
    const slow = new ConnectionOperations(app, { cardOf: (key) => FICHAS.get(key), keyedRoutes: COM_CHAVE, timeoutMs: 1 });
    const view = await prepare(card, input, slow);
    expect(await confirm(view, slow)).toMatchObject({ situacao: 'incerto' });
    return view;
  };

  it('N3: `active: true` não cria a pessoa duas vezes; nem espaço a mais, nem maiúscula', async () => {
    const name = `Quase igual ${randomUUID().slice(0, 8)} SINTETICO`;
    await uncertain(CADASTRAR, person(name));
    await vi.waitFor(async () => { expect(await people(name)).toBe(1); }, { timeout: 20_000 });
    for (const input of [person(name, { active: true }), person(`  ${name} `), person(name.toUpperCase()), person(name, { notes: 'SINTETICO' })]) {
      const again = await prepare(CADASTRAR, input);
      expect(again.resumo, JSON.stringify(input)).toMatch(/^Atenção: um pedido (?:igual|parecido) .*não se sabe se aconteceu/u);
      expect(again).toMatchObject({ situacao: 'precisa_toque' });
      await confirm(again);
    }
    expect(await people(name)).toBe(1);
    // Outra pessoa não é o mesmo pedido.
    expect(await prepare(CADASTRAR, person(`Outra ${randomUUID().slice(0, 8)} SINTETICO`))).toMatchObject({ situacao: 'aguardando' });
  });

  it('N3: enquanto há um pedido incerto sobre a mesma parcela, outro com dados diferentes vai para a tela', async () => {
    const id = await installment(10_000);
    await uncertain(BAIXAR, settle(id, { principalCents: 1_000 }));
    await vi.waitFor(async () => { expect(await rows('SELECT 1 FROM public.fin_settlements WHERE installment_id::text = $1', id)).toHaveLength(1); }, { timeout: 20_000 });
    expect(await prepare(BAIXAR, settle(id, { principalCents: 2_000 }))).toMatchObject({ situacao: 'precisa_toque' });
    expect(await prepare(BAIXAR, settle(await installment(1_000)))).toMatchObject({ situacao: 'aguardando' });
  });

  it('N3: a mesma chave com o padrão escrito por extenso devolve o mesmo pedido', async () => {
    const [key, name] = [`chave-${randomUUID()}`, `Chave ${randomUUID().slice(0, 8)} SINTETICO`];
    const first = await prepare(CADASTRAR, person(name), operations, key);
    expect((await prepare(CADASTRAR, person(`${name} `), operations, key)).pedido).toBe(first.pedido);
    expect(await settled(prepare(CADASTRAR, person(`${name} Filho`), operations, key))).toMatchObject({ code: 'OPERATION_KEY_REUSED' });
  });

  /* ------------------------------------------------------------------------------------------------ N4 */

  it('N4: as rotas das fichas de prova gravam numa transação só, e a trava viu isso', async () => {
    const seen: Json[] = [];
    const { dispatcher } = operations as unknown as { dispatcher: FunctionDispatcher };
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    vi.spyOn(dispatcher, 'dispatch').mockImplementation((request) => { seen.push(request.guard); return dispatch(request); });
    for (const [card, input] of [[CONVERTER, toSale(await quote(1_000))], [BAIXAR, settle(await installment(1_000))], [CADASTRAR, person(`Uma vez ${randomUUID().slice(0, 8)} SINTETICO`)]] as const) {
      const done = await confirm(await prepare(card, input));
      expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'concluida' });
    }
    expect(seen.map((guard) => ({ gravacoes: guard?.writes, problema: guard?.problem }))).toEqual(Array.from({ length: 3 }, () => ({ gravacoes: 1, problema: undefined })));
  });

  it('N4: no toque, a trilha da entrada da pessoa não conta como gravação da ação: a ficha certa continua valendo', async () => {
    for (let turn = 0; turn < 2; turn += 1) {
      const view = await prepare(CONVERTER, toSale(await quote(500_001 + turn)));
      expect(view).toMatchObject({ situacao: 'precisa_toque' });
      session = await openSession();
      const done = await touch(view);
      expect(done.json().data, done.body).toMatchObject({ situacao: 'concluida' });
    }
  });

  it('N4: rota que grava em duas etapas sem dizer é descoberta; dizendo, não para no meio', async () => {
    const target = await party('Duas etapas SINTETICO');
    const run = async (untilWrite: boolean, between?: () => Promise<unknown>) => {
      const records = await database.withTenantScope(A, (tx) => readRecords(tx, A, [{ table: 'parties', id: target }]));
      const guard = new RecordGuard(A, records, { untilWrite });
      const steps: string[] = [];
      await runWithAuditOrigin(async (mark) => {
        mark({ connectionId: main.id, clientName: 'SINTETICO', functionKey: 'prova', operationId: null }, guard);
        for (const step of ['um', 'dois']) {
          await database.withTenantScope(A, (tx) => tx.execute(sqlTag`UPDATE public.parties SET notes = ${step} WHERE id = ${target}::uuid`)).then(() => steps.push(step), () => steps.push(`${step} recusada`));
          if (step === 'um') await between?.();
        }
      }).catch(() => undefined);
      return { steps, problem: guard.problem };
    };
    const change = () => rows("UPDATE public.parties SET phone = '11900000000' WHERE id::text = $1", target);
    expect(await run(false)).toEqual({ steps: ['um', 'dois'], problem: 'etapas' });
    expect(await run(true, change)).toEqual({ steps: ['um', 'dois'], problem: undefined });
    // Sem dizer, e com o registro mudado no meio: não grava em cima do que ninguém conferiu.
    expect(await run(false, change)).toMatchObject({ steps: ['um', 'dois recusada'], problem: 'etapas' });
  });

  it('N4: a ficha que não diz em quantas etapas a rota grava é recusada, e a que disse errado deixa de ser oferecida', async () => {
    const { writesOnce: _once, ...silent } = CONVERTER as Json;
    expect(await settled(prepare(silent, toSale(await quote(1_000)), using(silent)))).toMatchObject({ code: 'OPERATION_FUNCTION_UNKNOWN' });
    const service = using(CONVERTER);
    const { dispatcher } = service as unknown as { dispatcher: FunctionDispatcher };
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    vi.spyOn(dispatcher, 'dispatch').mockImplementationOnce(async (request) => { const answer = await dispatch(request); Object.assign(request.guard!, { problem: 'etapas' }); return answer; });
    const view = await prepare(CONVERTER, toSale(await quote(1_000)), service);
    expect(await confirm(view, service)).toMatchObject({ situacao: 'concluida' });
    expect(await settled(prepare(CONVERTER, toSale(await quote(1_000)), service))).toMatchObject({ code: 'OPERATION_FUNCTION_UNKNOWN' });
    // O resultado do que já foi feito continua à vista.
    expect(await service.status(principal(), view.pedido)).toMatchObject({ situacao: 'concluida' });
  });

  /* ------------------------------------------------------------------------------------------------ N5 */

  /** A pessoa na tela: trava a venda e depois o cadastro, como a rota faz, com a ação da IA no meio. */
  const onScreen = async (quoteId: string, partyId: string, meanwhile: () => Promise<unknown>, holdMs: number): Promise<string> => {
    const other = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
      await other.query('SELECT 1 FROM public.sales_documents WHERE id = $1::uuid FOR UPDATE', [quoteId]);
      await meanwhile();
      await new Promise((resolve) => { setTimeout(resolve, holdMs); });
      const locked = await other.query('SELECT 1 FROM public.parties WHERE id = $1::uuid FOR UPDATE', [partyId]).then(() => 'travou', (error: { code?: string }) => `derrubada ${error.code}`);
      await other.query(locked === 'travou' ? 'COMMIT' : 'ROLLBACK');
      return locked;
    } finally { await other.end(); }
  };

  it('N5: a tela e a IA na mesma venda: quem está na tela nunca é derrubado, e a IA termina ou diz que não fez', async () => {
    for (let turn = 0; turn < 3; turn += 1) {
      const buyer = await party(`Com limite ${turn} SINTETICO`, { creditLimitCents: 10_000_000 });
      const id = await quote(1_000, buyer);
      const view = await prepare(CONVERTER, toSale(id));
      let answer: Promise<OperationView> | undefined;
      let screenResult: Promise<string> | undefined;
      await new Promise<void>((resolve, reject) => {
        betweenCheckAndRoute(async () => { await new Promise<void>((started) => { screenResult = onScreen(id, buyer, async () => { started(); }, 1_200); }); });
        answer = confirm(view);
        answer.then(() => resolve(), reject);
      });
      const done = await answer!;
      expect(await screenResult).toBe('travou');
      expect(['concluida', 'falhou'], JSON.stringify(done)).toContain(done.situacao);
      expect(await sales(id)).toHaveLength(done.situacao === 'concluida' ? 1 : 0);
    }
  });

  it('N5: a tela segura a venda por muito tempo: a IA desiste logo, com aviso claro, sem gravar nada, e o limite volta', async () => {
    const id = await quote(1_000);
    const view = await prepare(CONVERTER, toSale(id));
    let release: (() => void) | undefined;
    let held: Promise<string> | undefined;
    betweenCheckAndRoute(async () => { await new Promise<void>((started) => { held = onScreen(id, customer, async () => { started(); await new Promise<void>((resolve) => { release = resolve; }); }, 0); }); });
    const before = Date.now();
    const done = await Promise.race([confirm(view), new Promise<undefined>((resolve) => { setTimeout(resolve, 15_000); })]);
    release!();
    expect(await held).toBe('travou');
    expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'falhou' });
    expect(done!.mensagem).toContain('outra pessoa');
    expect(Date.now() - before).toBeLessThan(12_000);
    expect(await sales(id)).toEqual([]);
    expect(await spent(view)).toEqual([{ cents: '1000', status: 'devolvida' }]);
    expect(await confirm(await prepare(CONVERTER, toSale(id)))).toMatchObject({ situacao: 'concluida' });
  });

  /* ------------------------------------------------------------------------------------------------ N7 e triagem */

  it('N7: repetir, com a mesma chave, a gravação que deu certo devolve o mesmo resultado com o teto do dia acabado', async () => {
    const [key, name] = [`fixk4b-${randomUUID()}`, `Repetida ${randomUUID().slice(0, 8)} SINTETICO`];
    const first = await v1('POST', 'contacts', { kind: 'pf', name }, key);
    expect(first.statusCode, first.body).toBe(201);
    await alreadyRead(DAY_ROWS);
    const again = await v1('POST', 'contacts', { kind: 'pf', name }, key);
    expect([again.statusCode, again.headers['idempotency-replayed'], again.json().data?.id], again.body).toEqual([201, 'true', first.json().data.id]);
    // Gravação nova continua recusada, e a chave dela serve amanhã.
    const [fresh, other] = [`fixk4b-${randomUUID()}`, `Nova ${randomUUID().slice(0, 8)} SINTETICO`];
    expect((await v1('POST', 'contacts', { kind: 'pf', name: other }, fresh)).statusCode).toBe(429);
    expect(await people(other)).toBe(0);
    main = await connect();
    expect((await v1('POST', 'contacts', { kind: 'pf', name: other }, fresh)).statusCode).toBe(201);
    expect(await rowsRead()).toBeLessThanOrEqual(DAY_ROWS);
  });

  it('triagem 8: a resposta de uma gravação que passa do teto conta até o teto', async () => {
    await v1('GET', 'contacts');
    await alreadyRead(DAY_ROWS - 2);
    const answer = await v1('POST', 'sales', { kind: 'orcamento', contact_id: customer, items: Array.from({ length: 4 }, () => ({ product_id: product, quantity: '1' })) });
    expect(answer.statusCode, answer.body).toBe(201);
    expect(await rowsRead()).toBe(DAY_ROWS);
    expect((await v1('GET', 'contacts')).statusCode).toBe(429);
  });

  it('triagem O1: pedido sem os dados do registro é recusado como dado errado, antes de qualquer leitura', async () => {
    for (const input of [{}, { body: settle('x').body }, { params: {}, body: {} }, settle('x')]) expect(await settled(prepare(BAIXAR, input)), JSON.stringify(input)).toMatchObject({ code: 'OPERATION_INPUT_INVALID', statusCode: 400 });
    expect(await settled(prepare(AVISAR, { body: { message: 'Segue.' } }))).toMatchObject({ code: 'OPERATION_INPUT_INVALID', statusCode: 400 });
    expect(await rowsRead()).toBe(0);
  });
});
