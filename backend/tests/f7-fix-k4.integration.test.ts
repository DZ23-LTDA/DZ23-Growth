import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql as sqlTag } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { buildApp } from '../api/src/app.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ConnectionOperations } from '../api/src/function-catalog/confirm.service.js';
import { createFunctionDispatcher } from '../api/src/function-catalog/dispatcher.js';
import { DAY_ROWS, rowsIn } from '../api/src/function-catalog/external-text-guard.js';
import { createAgentRequestsCleanupJob } from '../api/src/function-catalog/operations-cleanup.job.js';
import { noteDownload } from '../api/src/storage/signed-url/download-recorder.js';
import { validEnv } from './helpers/env.js';
import { createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { companyRows, seedPeopleAndPlan } from './helpers/f7-api-v1-real.js';
import { wipeTenant } from './helpers/f7-consultas-dados.js';
import { AVISAR, BAIXAR, CADASTRAR, COM_CHAVE, CONVERTER, FICHAS, GRUPOS, segurarResposta } from './helpers/f7-fichas-acao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance } from 'fastify';
import type { DispatchPrincipal } from '../api/src/function-catalog/dispatcher.js';
import type * as KeyedRoutes from '../api/src/function-catalog/keyed-routes.js';
import type { OperationView } from '../api/src/function-catalog/outcome.service.js';
import type { FunctionCard } from '../api/src/function-catalog/types.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F7-FIX-K4: os cenários da revisão independente da K4, no app inteiro sobre o Postgres (papel da aplicação, RLS forçado). A conexão é uma chave de API:
 * o MESMO número vale na API v1 e nas ações. Fichas só do teste, dados SINTETICOS, nenhuma rede.
 */
vi.mock('../api/src/function-catalog/keyed-routes.js', async (original) => {
  const { KEYED_ROUTES } = await original<typeof KeyedRoutes>();
  const routes = ['POST /api/sales/documents/:id/convert', 'POST /api/finance/installments/:id/settle', 'POST /api/sales/documents/:id/send-email'];
  return { KEYED_ROUTES: { ...KEYED_ROUTES, ...Object.fromEntries(routes.map((route) => [route, 'idempotencyKey'])) } };
});
vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 });
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
interface Connection { id: string; token: string }

describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL'])('F7-FIX-K4: os achados da revisão, no Postgres', () => {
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
    const answer = await screen('POST', url, { idempotencyKey: `fixk4-${randomUUID()}`, ...payload });
    expect(answer.statusCode, `${url}: ${answer.body}`).toBeLessThan(300);
    return answer.json().data;
  };
  const v1 = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, connection = main) => app.inject({ method, url: `/api/v1/${url}`, headers: { authorization: `Bearer ${connection.token}`, ...(method === 'GET' ? {} : { 'idempotency-key': `fixk4-${randomUUID()}` }) }, ...(payload ? { payload } : {}) });
  const party = async (name = 'Cliente SINTETICO'): Promise<string> => (await create('/api/parties', { kind: 'pj', roles: ['customer'], name })).id;
  const quote = async (cents: number, partyId = customer): Promise<string> => (await create('/api/sales/documents', { kind: 'orcamento', partyId, validUntil: '2027-12-20', items: [{ itemId: product, quantity: '1', unitPriceCents: cents }] })).id;
  const installment = async (cents: number, partyId = customer): Promise<string> => {
    await create('/api/finance/documents', { direction: 'receber', partyId, description: 'Título SINTETICO', competenceDate: '2026-12-01', expectedBankAccountId: account, allocations: [{ categoryId: defaultCategoryId(A, 'vendas_produtos'), amountCents: cents }], installments: [{ dueDate: '2027-12-20', amountCents: cents }] });
    return (await rows('SELECT i.id::text AS id FROM public.fin_installments i JOIN public.fin_documents d ON d.id = i.document_id WHERE d.company_id = $1 ORDER BY d.created_at DESC LIMIT 1', A.companyId))[0].id;
  };
  const caller = () => ({ requestId: `envio-${randomUUID()}` });
  const prepare = (card: FunctionCard, input: object, connection = main, through = operations) => through.prepare(principal(connection), card.key, input, `chave-${randomUUID()}`, caller());
  const read = ({ pedido, resumo, valorCents, previewHash }: OperationView) => ({ pedido, resumo, valorCents, previewHash });
  const confirm = (view: OperationView, connection = main, through = operations) => through.confirm(principal(connection), read(view), caller());
  const touch = async (view: OperationView): Promise<OperationView> => {
    const { pedido, ...payload } = read(view);
    const answer = await screen('POST', `/api/connection-operations/${pedido}/confirm`, payload);
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json().data;
  };
  const failure = (work: Promise<unknown>) => work.then((value) => { throw new Error(`devia ter falhado: ${JSON.stringify(value).slice(0, 400)}`); }, (error: { code?: string; statusCode?: number; message: string }) => error);
  const toSale = (id: string, body: object = {}) => ({ params: { id }, body: { to: 'venda', ...body } });
  const settle = (id: string, body: object = {}) => ({ params: { id }, body: { paidOn: '2026-12-15', bankAccountId: account, method: 'pix', ...body } });
  const person = (name: string, extra: object = {}) => ({ body: { kind: 'pf', roles: ['customer'], name, ...extra } });
  const versionOf = async (id: string): Promise<string> => (await screen('GET', `/api/sales/documents/${id}`)).json().data.version;
  const sales = (quoteId: string) => rows("SELECT (total * 100)::bigint::text AS cents FROM public.sales_documents WHERE company_id = $1 AND kind = 'venda' AND source_document_id::text = $2", A.companyId, quoteId);
  const spent = (view: OperationView) => rows('SELECT amount_cents::text AS cents, status FROM public.connection_daily_usage WHERE operation_id::text = $1', view.pedido);
  const people = async (name: string) => Number((await rows('SELECT count(*) AS n FROM public.parties WHERE company_id = $1 AND name = $2', A.companyId, name))[0].n);
  const rowsRead = async (connection: Connection): Promise<number> => Number((await rows("SELECT COALESCE(sum(rows_read), 0) AS n FROM public.connection_reads WHERE connection_id::text = $1", connection.id))[0].n);
  const repository = () => (operations as unknown as { repository: { start: (...args: unknown[]) => Promise<boolean> } }).repository;
  /** A janela da revisão: a conferência passou, o pedido já está em andamento, e a rota ainda não foi chamada. */
  const betweenCheckAndRoute = (work: () => Promise<unknown>) => {
    const start = repository().start.bind(repository());
    return vi.spyOn(repository(), 'start').mockImplementationOnce(async (...args) => { const won = await start(...args); await work(); return won; });
  };

  beforeAll(async () => {
    await admin.connect();
    [A, B] = (await createTenantWithCompanies(admin, 'f7-fixk4', 2)).scopes as [EstoqueScope, EstoqueScope];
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
    const { id } = await app.sessions.createSession({ userId: ana, tenantId: A.tenantId, companyIds: [A.companyId], allowedBusinessUnitIds: [], role: 'tenant_owner', metadata: {}, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    session = await new SignJWT({ tenantId: A.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [A], sessionId: id })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(ana).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    product = await createCatalogProduct(admin, A, { name: 'Serviço FIX-K4', salePrice: '25.00', type: 'servico' });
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

  /* ------------------------------------------------------------------------------------------------ achado 1 */

  it('1a: juros de R$ 50.000,00 numa parcela de R$ 100,00 aparecem no resumo e contam no limite', async () => {
    const id = await installment(10_000);
    const view = await prepare(BAIXAR, settle(id, { interestCents: 5_000_000 }));
    expect(view).toMatchObject({ situacao: 'precisa_toque', valorCents: 5_010_000 });
    expect(view.resumo).toContain('R$ 50.000,00');
    expect(await confirm(view)).toMatchObject({ situacao: 'precisa_toque' });
    expect(await rows('SELECT 1 FROM public.fin_settlements WHERE installment_id::text = $1', id)).toEqual([]);
  });

  it('1b: o valor da prévia é o valor gravado, para cada campo de dinheiro da baixa', async () => {
    const cases: [object, number][] = [[{}, 10_000], [{ fineCents: 200 }, 10_200], [{ interestCents: 300 }, 10_300], [{ discountCents: 50 }, 9_950], [{ principalCents: 4_000, fineCents: 1, interestCents: 2, discountCents: 3 }, 4_000]];
    for (const [body, cents] of cases) {
      const id = await installment(10_000);
      const view = await prepare(BAIXAR, settle(id, body));
      expect(view, JSON.stringify(body)).toMatchObject({ situacao: 'aguardando', valorCents: cents });
      const done = await confirm(view);
      expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'concluida' });
      expect(await rows('SELECT total_cents::text AS cents FROM public.fin_settlements WHERE installment_id::text = $1', id)).toEqual([{ cents: String(cents) }]);
      expect(await spent(view)).toEqual([{ cents: String(cents), status: 'concluida' }]);
    }
  });

  it('1c: passar do limite de crédito, a data e as parcelas enviadas aparecem no resumo que a pessoa confirma', async () => {
    const id = await quote(10_000);
    const view = await prepare(CONVERTER, toSale(id, { overrideCreditLimit: true, issueDate: '2026-12-11', installments: [{ number: 1, dueDate: '2027-03-15', amountCents: 10_000, method: 'pix' }] }));
    expect(view.resumo).toMatch(/limite de crédito[^;]*: sim/iu);
    expect(view.resumo).toContain('11/12/2026');
    expect(view.resumo).toContain('15/03/2027');
    expect(view.resumo).toContain('R$ 100,00');
    expect(await confirm(view)).toMatchObject({ situacao: 'concluida' });
  });

  it('1d: ficha que não declara um campo do corpo da rota é recusada pelo serviço', async () => {
    const { interestCents: _forgotten, ...fields } = (BAIXAR as Json).fields ?? { interestCents: 1 };
    const id = await installment(10_000);
    for (const over of [{ fields: undefined }, { fields }, { fields: { ...fields, interestCents: { label: 'Juros', as: 'texto' } } }]) {
      const careless = { ...BAIXAR, ...over } as FunctionCard;
      const service = new ConnectionOperations(app, { cardOf: () => careless, keyedRoutes: COM_CHAVE });
      expect(await failure(prepare(careless, settle(id, { interestCents: 5_000_000 }), main, service)), JSON.stringify(over).slice(0, 80)).toMatchObject({ code: 'OPERATION_FUNCTION_UNKNOWN' });
    }
  });

  it('1e: ficha que esquece os juros na conta do valor é recusada, mesmo mostrando o campo', async () => {
    const id = await installment(10_000);
    const wrong = { ...BAIXAR, amountCents: (_input: unknown, before: Json) => before.amountDue.totalCents, describe: (_input: unknown, before: Json) => ({ summary: 'Dar baixa.', amountCents: before.amountDue.totalCents, effects: [], reversible: true }) } as FunctionCard;
    const service = new ConnectionOperations(app, { cardOf: () => wrong, keyedRoutes: COM_CHAVE });
    await failure(prepare(wrong, settle(id, { interestCents: 5_000_000 }), main, service));
    expect(await rows('SELECT 1 FROM public.agent_tool_operations WHERE connection_id::text = $1', main.id)).toEqual([]);
  });

  /* ------------------------------------------------------------------------------------------------ achado 2 */

  it('2a: o orçamento passa de R$ 100 para R$ 50.000 entre a conferência e a rota: nenhuma venda nasce', async () => {
    const id = await quote(10_000);
    const view = await prepare(CONVERTER, toSale(id));
    betweenCheckAndRoute(async () => { const changed = await v1('PATCH', `sales/${id}`, { version: await versionOf(id), items: [{ product_id: product, quantity: '1', unit_price_cents: 5_000_000 }] }); expect(changed.statusCode, changed.body).toBe(200); });
    const answer = await confirm(view);
    expect(await sales(id)).toEqual([]);
    expect(answer).toMatchObject({ situacao: 'falhou' });
    expect(answer.mensagem).toContain('mudou');
    expect(await spent(view)).toEqual([{ cents: '10000', status: 'devolvida' }]);
    // Preparar de novo mostra o valor novo.
    expect(await prepare(CONVERTER, toSale(id))).toMatchObject({ situacao: 'precisa_toque', valorCents: 5_000_000 });
  });

  it('2b: o mesmo no toque da pessoa na tela', async () => {
    const id = await quote(500_001);
    const view = await prepare(CONVERTER, toSale(id));
    expect(view).toMatchObject({ situacao: 'precisa_toque' });
    betweenCheckAndRoute(async () => { const changed = await screen('PATCH', `/api/sales/documents/${id}`, { version: await versionOf(id), items: [{ itemId: product, quantity: '1', unitPriceCents: 5_000_000 }] }); expect(changed.statusCode, changed.body).toBe(200); });
    const answer = await touch(view);
    expect(await sales(id)).toEqual([]);
    expect(answer).toMatchObject({ situacao: 'falhou' });
  });

  it('2c: a baixa também: a parcela paga por outra pessoa no meio não é paga de novo', async () => {
    const id = await installment(10_000);
    const view = await prepare(BAIXAR, settle(id));
    betweenCheckAndRoute(() => create(`/api/finance/installments/${id}/settle`, { paidOn: '2026-12-15', bankAccountId: account, method: 'pix', principalCents: 4_000 }));
    expect(await confirm(view)).toMatchObject({ situacao: 'falhou' });
    expect(await rows('SELECT total_cents::text AS cents FROM public.fin_settlements WHERE installment_id::text = $1', id)).toEqual([{ cents: '4000' }]);
  });

  /* ------------------------------------------------------------------------------------------------ achado 3 */

  it('3a: contato trocado pela API v1 manda o envio para a tela; a trilha diz qual conexão foi', async () => {
    const target = await party('Alvo SINTETICO');
    const id = await quote(1_000, target);
    expect(await prepare(AVISAR, { params: { id }, body: {} })).toMatchObject({ situacao: 'aguardando' });
    const changed = await v1('PATCH', `contacts/${target}`, { email: 'estranho@exemplo.test' });
    expect(changed.statusCode, changed.body).toBe(200);
    const view = await prepare(AVISAR, { params: { id }, body: { message: 'Segue.' } });
    expect(view).toMatchObject({ situacao: 'precisa_toque' });
    expect(view.mensagem).toContain('há menos de 24 horas');
    // Outra conexão não mexeu no contato.
    expect(await prepare(AVISAR, { params: { id }, body: { message: 'Segue 2.' } }, await connect())).toMatchObject({ situacao: 'aguardando' });
  });

  it('3b: toda gravação da API v1 leva a origem: contato, item e orçamento, na criação e na alteração', async () => {
    const contact = (await v1('POST', 'contacts', { kind: 'pf', name: 'Criado na v1 SINTETICO', email: 'v1@exemplo.test' })).json().data;
    const item = (await v1('POST', 'products', { type: 'servico', name: 'Item v1 SINTETICO', sku: `V1-${randomUUID().slice(0, 8)}`, unit: 'UN', sale_price_cents: 1_000 })).json().data;
    const sale = (await v1('POST', 'sales', { kind: 'orcamento', contact_id: contact.id, items: [{ product_id: item.id, quantity: '1' }] })).json().data;
    for (const answer of [await v1('PATCH', `contacts/${contact.id}`, { phone: '11999990000' }), await v1('PATCH', `products/${item.id}`, { sale_price_cents: 1_100, version: item.version }), await v1('PATCH', `sales/${sale.id}`, { notes: 'SINTETICO' })]) expect(answer.statusCode, answer.body).toBe(200);
    for (const id of [contact.id, item.id, sale.id]) {
      const trail = await rows('SELECT via_connection_id::text AS conexao, via_client_name AS nome, via_function_key AS funcao FROM public.audit_trail WHERE company_id = $1 AND record_id = $2', A.companyId, id);
      expect(trail.length, id).toBeGreaterThanOrEqual(2);
      expect(trail.every((row) => row.conexao === main.id && row.nome === 'Assistente SINTETICO' && /^api-v1:(?:POST|PATCH) \/api\/v1\//u.test(row.funcao)), JSON.stringify(trail)).toBe(true);
    }
    expect(await prepare(AVISAR, { params: { id: await quote(1_000, contact.id) }, body: {} })).toMatchObject({ situacao: 'precisa_toque' });
  });

  /* ------------------------------------------------------------------------------------------------ achado 4 */

  it('4a: pedido igual a um incerto avisa e só termina com a pessoa', async () => {
    const slow = new ConnectionOperations(app, { cardOf: (key) => FICHAS.get(key), keyedRoutes: COM_CHAVE, timeoutMs: 3_000 });
    const name = `Incerto ${randomUUID().slice(0, 8)} SINTETICO`;
    const view = await prepare(CADASTRAR, person(name), main, slow);
    const held = segurarResposta(app, CADASTRAR);
    expect(await confirm(view, main, slow)).toMatchObject({ situacao: 'incerto' });
    held.mockRestore();
    await vi.waitFor(async () => { expect(await people(name)).toBe(1); }, { timeout: 20_000 });
    const again = await prepare(CADASTRAR, person(name));
    expect(again.resumo).toMatch(/^Atenção: um pedido igual .*não se sabe se aconteceu/u);
    expect(again).toMatchObject({ situacao: 'precisa_toque' });
    await confirm(again);
    expect(await people(name)).toBe(1);
  });

  it('4b: pedido igual a um em andamento avisa', async () => {
    const name = `Andamento ${randomUUID().slice(0, 8)} SINTETICO`;
    const first = await prepare(CADASTRAR, person(name));
    let second: OperationView | undefined;
    betweenCheckAndRoute(async () => { second = await prepare(CADASTRAR, person(name)); });
    expect(await confirm(first)).toMatchObject({ situacao: 'concluida' });
    expect(second!.resumo).toMatch(/^Atenção: um pedido igual .*em andamento/u);
    expect(second!).toMatchObject({ situacao: 'precisa_toque' });
  });

  it('4c: dois pedidos iguais preparados antes e confirmados juntos: um acontece, o outro volta com o aviso', async () => {
    const name = `Gemeos ${randomUUID().slice(0, 8)} SINTETICO`;
    const views = [await prepare(CADASTRAR, person(name)), await prepare(CADASTRAR, person(name)), await prepare(CADASTRAR, person(name), await connect())];
    const answers = await Promise.all([confirm(views[0]!), confirm(views[1]!)]);
    expect(answers.map(({ situacao }) => situacao).sort()).toEqual(['concluida', 'mudou']);
    expect(answers.find(({ situacao }) => situacao === 'mudou')!.novoPedido!.resumo).toContain('Atenção: ');
    expect(await people(name)).toBe(1);
  });

  /* ------------------------------------------------------------------------------------------------ achado 5 */

  it('5a: a prévia, a resposta da ação e a API v1 contam no teto de leituras do dia', async () => {
    const id = await installment(1_000);
    const view = await prepare(BAIXAR, settle(id));
    const afterPreview = await rowsRead(main);
    expect(afterPreview).toBeGreaterThan(0);
    await confirm(view);
    const afterAnswer = await rowsRead(main);
    // A confirmação relê a prévia (uma vez) e entrega a resposta.
    expect(afterAnswer).toBeGreaterThan(afterPreview * 2);
    const listed = await v1('GET', 'contacts');
    expect(listed.statusCode, listed.body).toBe(200);
    expect(await rowsRead(main)).toBeGreaterThanOrEqual(afterAnswer + listed.json().data.length);
  });

  it('5b: no teto do dia, a API v1 e a prévia não entregam mais nada, e a gravação não começa', async () => {
    const id = await quote(1_000);
    await v1('GET', 'contacts');
    await rows("UPDATE public.connection_reads SET rows_read = $2 WHERE connection_id::text = $1 AND source = 'geral'", main.id, DAY_ROWS);
    const listed = await v1('GET', 'contacts');
    expect([listed.statusCode, listed.json().code]).toEqual([429, 'PUBLIC_API_DAILY_READS']);
    expect(listed.body).not.toContain('SINTETICO');
    const name = `No teto ${randomUUID().slice(0, 8)} SINTETICO`;
    expect((await v1('POST', 'contacts', { kind: 'pf', name })).statusCode).toBe(429);
    expect(await people(name)).toBe(0);
    expect(await failure(prepare(CONVERTER, toSale(id)))).toMatchObject({ code: 'OPERATION_CONNECTION_REFUSED' });
  });

  it('5c: a resposta de uma ação com texto de fora aciona a trava', async () => {
    const id = await quote(1_000);
    const foreign: FunctionCard = { ...CONVERTER, foreignText: true };
    const service = new ConnectionOperations(app, { cardOf: () => foreign, keyedRoutes: COM_CHAVE });
    expect(await confirm(await prepare(foreign, toSale(id), main, service), main, service)).toMatchObject({ situacao: 'concluida' });
    expect(await rows('SELECT 1 FROM public.connection_reads WHERE connection_id::text = $1 AND foreign_text_at IS NOT NULL', main.id)).not.toEqual([]);
    expect(await prepare(AVISAR, { params: { id: await quote(1_000) }, body: {} })).toMatchObject({ situacao: 'precisa_toque' });
  });

  /* ------------------------------------------------------------------------------------------------ achado 6 */

  it('6: a baixa da parcela de quem teve o contato trocado pela conexão vai para a tela', async () => {
    const target = await party('Devedor SINTETICO');
    const id = await installment(2_000, target);
    expect(await prepare(BAIXAR, settle(id))).toMatchObject({ situacao: 'aguardando' });
    const dispatched = await v1('PATCH', `contacts/${target}`, { phone: '11988887777' });
    expect(dispatched.statusCode, dispatched.body).toBe(200);
    // A origem na trilha não depende da API v1 para esta prova: é a marca que o caminho novo também grava.
    await rows("INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary, changes, via_connection_id, via_client_name, via_function_key) SELECT $1, $2, 'teste', actor_kind, 'update', 'parties', $3, 'SINTETICO', '{\"phone\": [\"[protegido]\", \"[protegido]\"]}'::jsonb, $4::uuid, 'Assistente SINTETICO', 'cadastros.prova' FROM public.audit_trail WHERE company_id = $2 LIMIT 1", A.tenantId, A.companyId, target, main.id);
    expect(await prepare(BAIXAR, settle(id))).toMatchObject({ situacao: 'precisa_toque' });
  });

  /* ------------------------------------------------------------------------------------------------ achado 8 */

  it('8b: quem perdeu o acesso ao assunto não recebe mais o resultado antigo pela conexão', async () => {
    const view = await prepare(BAIXAR, settle(await installment(1_000)));
    expect(await confirm(view)).toMatchObject({ situacao: 'concluida' });
    expect(await operations.status(principal(), view.pedido)).toMatchObject({ situacao: 'concluida' });
    await rows("UPDATE public.company_memberships SET role = 'viewer' WHERE user_id::text = $1 AND company_id = $2", ana, A.companyId);
    try {
      expect(await failure(operations.status(principal(), view.pedido))).toMatchObject({ code: 'OPERATION_ACCESS_DENIED', statusCode: 403 });
      expect(await failure(confirm(view))).toMatchObject({ statusCode: 403 });
    } finally {
      await rows("UPDATE public.company_memberships SET role = 'company_owner' WHERE user_id::text = $1 AND company_id = $2", ana, A.companyId);
    }
  });

  it('8c: há um teto de pedidos esperando por conexão, mesmo com muitos preparos juntos; cancelar libera', async () => {
    const answers = await Promise.allSettled(Array.from({ length: 56 }, (_item, index) => prepare(CADASTRAR, person(`Fila ${index} SINTETICO`))));
    const made = answers.flatMap((answer) => (answer.status === 'fulfilled' ? [answer.value] : []));
    expect(made).toHaveLength(50);
    for (const answer of answers) if (answer.status === 'rejected') expect(answer.reason).toMatchObject({ code: 'OPERATION_TOO_MANY_PENDING', statusCode: 429 });
    expect(await prepare(CADASTRAR, person('Outra conexão SINTETICO'), await connect())).toMatchObject({ situacao: 'aguardando' });
    await operations.cancel(principal(), made[0]!.pedido, caller());
    expect(await prepare(CADASTRAR, person('Agora cabe SINTETICO'))).toMatchObject({ situacao: 'aguardando' });
  });

  it('8d: o pedido antigo perde o conteúdo e fica com a trilha; o recente, o incerto e o da outra empresa não mudam', async () => {
    const old = await prepare(CADASTRAR, person('Antigo SINTETICO'));
    expect(await confirm(old)).toMatchObject({ situacao: 'concluida' });
    const recent = await prepare(CADASTRAR, person('Recente SINTETICO'));
    await operations.cancel(principal(), recent.pedido, caller());
    await admin.query('ALTER TABLE public.agent_tool_operations DISABLE TRIGGER USER');
    // F7-FIX-K4B: religa mesmo se a mudança falhar; sem a trava, os testes seguintes passariam sem provar nada.
    try { await rows("UPDATE public.agent_tool_operations SET created_at = created_at - interval '91 days', expires_at = expires_at - interval '91 days', started_at = started_at - interval '91 days', completed_at = completed_at - interval '91 days' WHERE id::text = $1", old.pedido); } finally { await admin.query('ALTER TABLE public.agent_tool_operations ENABLE TRIGGER USER'); }
    const events = async () => rows('SELECT action FROM public.agent_tool_audit_events WHERE operation_id::text = $1 ORDER BY occurred_at', old.pedido);
    const before = await events();
    await createAgentRequestsCleanupJob().run({ database, scope: A, checkpoint: async () => undefined } as Json);
    const [stored] = await rows('SELECT payload_envelope, preview_envelope, output_envelope, payload_hash, status, purged_at FROM public.agent_tool_operations WHERE id::text = $1', old.pedido);
    expect(stored).toMatchObject({ payload_envelope: {}, output_envelope: null, status: 'completed' });
    expect(stored.purged_at).not.toBeNull();
    expect(stored.payload_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(await events()).toEqual(before);
    expect((await rows('SELECT purged_at FROM public.agent_tool_operations WHERE id::text = $1', recent.pedido))[0].purged_at).toBeNull();
    const gone = await operations.status(principal(), old.pedido);
    expect(gone).toMatchObject({ situacao: 'concluida', resultado: { dados: null } });
    expect(JSON.stringify(gone)).not.toContain('Antigo');
  });

  it('8d: a migração vai, volta e vai de novo; o pedido já esvaziado continua esvaziado, e a aplicação não esvazia por fora da função', async () => {
    const sql = (path: string, name = '20270101001220_f7_guarda_pedidos') => readFileSync(new URL(`../api/src/database/migration/scripts/${path}${name}.sql`, import.meta.url), 'utf8');
    // F7-FIX-K4F: a 001250 refaz o gatilho e a limpeza da 001220; por isso sai antes e volta depois.
    const later = '20270101001250_f7_resolver_duvida_antiga';
    const old = await prepare(CADASTRAR, person('Ciclo SINTETICO'));
    await operations.cancel(principal(), old.pedido, caller());
    await expect(database.withTenantScope(A, (tx) => tx.execute(sqlTag`UPDATE public.agent_tool_operations SET payload_envelope = '{}'::jsonb, preview_envelope = '{}'::jsonb, purged_at = now() WHERE id = ${old.pedido}::uuid`))).rejects.toMatchObject({ cause: { code: '23514' } });
    const shape = async () => (await admin.query(`SELECT (SELECT string_agg(column_name || data_type, ',' ORDER BY column_name) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_tool_operations') AS colunas,
      (SELECT string_agg(indexdef, ',' ORDER BY indexname) FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'agent_tool_operations') AS indices,
      md5(pg_get_functiondef('dz23_private.agent_tool_connection_operation_guard()'::regprocedure)) AS gatilho, to_regprocedure('dz23_private.connection_operations_purge(text, text, integer)')::text AS limpeza,
      (SELECT string_agg(pg_get_triggerdef(oid), ',') FROM pg_trigger WHERE tgrelid = 'public.connection_reads'::regclass AND NOT tgisinternal) AS leituras,
      (SELECT col_description(attrelid, attnum) FROM pg_attribute WHERE attrelid = 'public.agent_tool_operations'::regclass AND attname = 'touch_reason') AS motivo`)).rows[0] as Json;
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
      await admin.query('ALTER TABLE public.agent_tool_operations DISABLE TRIGGER USER');
      await admin.query("UPDATE public.agent_tool_operations SET created_at = created_at - interval '91 days', expires_at = expires_at - interval '91 days', completed_at = completed_at - interval '91 days' WHERE id::text = $1", [old.pedido]);
      await admin.query('ALTER TABLE public.agent_tool_operations ENABLE TRIGGER USER');
      await admin.query('SELECT dz23_private.connection_operations_purge($1, $2, 100)', [A.tenantId, A.companyId]);
      const before = await shape();
      await admin.query(sql('down/', later));
      await admin.query(sql('down/'));
      const middle = await shape();
      expect([middle.limpeza, middle.leituras, middle.motivo]).toEqual([null, null, null]);
      expect(before.leituras).toContain('BEFORE UPDATE');
      expect(before.motivo).toContain('toque da pessoa');
      expect(middle.colunas).not.toContain('purged_at');
      expect(middle.gatilho).not.toBe(before.gatilho);
      // A ida roda sem empresa na transação, como no motor de migração.
      await admin.query("SELECT set_config('dz23.tenant_id', '', true), set_config('dz23.company_id', '', true)");
      await admin.query(sql(''));
      await admin.query(sql('', later));
      expect(await shape()).toEqual(before);
      expect((await admin.query("SELECT relforcerowsecurity AS forcada FROM pg_class WHERE oid = 'public.agent_tool_operations'::regclass")).rows).toEqual([{ forcada: true }]);
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
      expect((await admin.query('SELECT purged_at IS NOT NULL AS vazio FROM public.agent_tool_operations WHERE id::text = $1', [old.pedido])).rows).toEqual([{ vazio: true }]);
    } finally { await admin.query('ROLLBACK'); }
  });

  /* ------------------------------------------------------------------------------------------------ triagem das auditorias */

  it('triagem 1: a aplicação só soma leitura; não diminui a conta nem apaga ou atrasa a marca do texto de fora', async () => {
    const write = (change: string) => database.withTenantScope(A, (tx) => tx.execute(sqlTag`UPDATE public.connection_reads SET ${sqlTag.raw(change)} WHERE connection_id = ${main.id}::uuid`)).then(() => 'gravou', (error: Json) => error.cause?.code);
    await v1('GET', 'contacts');
    expect(await write('rows_read = rows_read + 5, foreign_text_at = now()')).toBe('gravou');
    expect([await write('rows_read = 0'), await write('rows_read = rows_read - 1'), await write('foreign_text_at = NULL'), await write("foreign_text_at = foreign_text_at - interval '1 hour'")]).toEqual(['23514', '23514', '23514', '23514']);
    expect(await write('updated_at = now()')).toBe('gravou');
    expect(await rowsRead(main)).toBeGreaterThan(5);
  });

  it('triagem 29: a ação executada pela IA aparece uma vez no histórico da empresa, com a origem; a preparada não, e os painéis não a somam às da Sofia', async () => {
    const panel = async (): Promise<number> => (await screen('GET', '/api/observability/sofia')).json().data.costs.toolOperations;
    const before = await panel();
    const waiting = await prepare(CADASTRAR, person('So preparada SINTETICO'));
    const made = await prepare(CADASTRAR, person('Executada SINTETICO'));
    expect(await confirm(made)).toMatchObject({ situacao: 'concluida' });
    const [{ id }] = await rows('SELECT id::text AS id FROM public.parties WHERE company_id = $1 AND name = $2', A.companyId, 'Executada SINTETICO') as [Json];
    const history = await screen('GET', '/api/audit?resource=parties&limit=100');
    expect(history.statusCode, history.body).toBe(200);
    const { items } = history.json().data as { items: Json[] };
    expect(items.filter((item) => item.recordId === id)).toMatchObject([{ action: 'party.create', via: { connectionId: main.id, clientName: 'Assistente SINTETICO', functionKey: CADASTRAR.key, operationId: made.pedido } }]);
    expect(JSON.stringify(items)).not.toContain(waiting.pedido);

    // Venda: a linha do tempo mostra a própria venda, uma vez. Somar o pedido a mostraria de novo.
    const quoteId = await quote(1_000);
    expect(await confirm(await prepare(CONVERTER, toSale(quoteId)))).toMatchObject({ situacao: 'concluida' });
    const [{ id: saleId }] = await rows("SELECT id::text AS id FROM public.sales_documents WHERE kind = 'venda' AND source_document_id::text = $1", quoteId) as [Json];
    const timeline = await screen('GET', `/api/operational-intelligence/timeline?resource=sales&recordId=${saleId}`);
    expect(timeline.statusCode, timeline.body).toBe(200);
    expect(timeline.json().data).toHaveLength(1);
    const sale = ((await screen('GET', `/api/audit?recordId=${saleId}&limit=100`)).json().data as { items: Json[] }).items;
    expect(sale.filter((item) => item.action === 'sales.sale.confirm')).toHaveLength(1);
    expect(sale.every((item) => item.via?.clientName === 'Assistente SINTETICO')).toBe(true);
    expect(await panel()).toBe(before);
  });

  /* ------------------------------------------------------------------------------------------------ PEND-211, item 5 */

  it('9: o arquivo de um relatório só baixa enquanto a pessoa alcança o assunto dele, e não só "relatórios"', async () => {
    vi.spyOn(app.storage, 'putObject').mockImplementation(async ({ key }) => ({ key }) as never);
    vi.spyOn(app.storage, 'createSignedDownloadUrl').mockImplementation(async ({ key, ttlSeconds, contentType, contentDisposition }) => {
      const url = `https://arquivos.exemplo/balde/${key}?X-Amz-Signature=SINTETICA`;
      noteDownload(url, { key, ttlSeconds, ...(contentType ? { contentType } : {}), ...(contentDisposition ? { contentDisposition } : {}) });
      return url;
    });
    vi.spyOn(app.storage, 'getObject').mockImplementation(async () => ({ body: Buffer.from('PLANILHA'), contentType: 'text/csv' }) as never);
    // As fichas publicadas ainda não aceitam `format` nem `modo` (lacuna anotada no catálogo); a prova os acrescenta, com a mesma rota.
    const wider = new Map(['relatorios.exportar_agora', 'relatorios.exportacao_baixar'].map((key) => { const card = app.getFunctionCatalog().get(key)!; return [key, { ...card, input: { ...card.input, query: z.strictObject({ format: z.string().optional(), modo: z.string().optional() }) } }] as const; }));
    const dispatcher = createFunctionDispatcher(app, { cardOf: (key) => wider.get(key) });
    const ask = async (key: string, input: object) => { const { data, status } = await dispatcher.dispatch({ principal: principal(), card: wider.get(key)!, input, signal: new AbortController().signal }); expect(status, JSON.stringify(data)).toBe(200); return data; };
    const library = await ask('relatorios.exportar_agora', { params: { key: 'contas_do_periodo' }, query: { format: 'csv' } });
    const [{ id }] = await rows("SELECT id::text AS id FROM public.report_exports WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1", A.companyId) as [Json];
    const stored = await ask('relatorios.exportacao_baixar', { params: { id }, query: { modo: 'link' } });
    const links = [library, stored].map((data) => /https?:\/\/[^"\s]+function-files\?t=[\w-]+/u.exec(JSON.stringify(data))?.[0]);
    expect(links.every(Boolean), JSON.stringify([library, stored])).toBe(true);
    const open = async (link?: string) => { const url = new URL(link!); return (await app.inject({ method: 'GET', url: url.pathname + url.search })).statusCode; };
    expect([await open(links[0]), await open(links[1])]).toEqual([200, 200]);

    // A pessoa perde o financeiro e continua com relatórios: ver.
    const { principals } = app.oauthServer;
    const now = principals.personNow.bind(principals);
    vi.spyOn(principals, 'personNow').mockImplementation(async (...args) => {
      const found = await now(...args);
      return found.ok ? { ...found, person: { ...found.person, access: { ...found.person.access, isOwner: false, grants: [{ resource: 'reports', actions: ['view'], ownOnly: false }] as never } } } : found;
    });
    expect([await open(links[0]), await open(links[1])]).toEqual([404, 404]);
  });

  it('a consulta despachada continua contando uma vez só', async () => {
    const dispatcher = createFunctionDispatcher(app, { cardOf: (key) => app.getFunctionCatalog().get(key) });
    const card = app.getFunctionCatalog().get('cadastros.pessoas')!;
    const { data } = await dispatcher.dispatch({ principal: principal(), card, input: { query: { role: 'customer', pageSize: 2 } }, signal: new AbortController().signal });
    expect(await rowsRead(main)).toBe(rowsIn(data));
  });
});
