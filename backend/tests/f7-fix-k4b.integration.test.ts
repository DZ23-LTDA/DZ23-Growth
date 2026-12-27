import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

import { sql as sqlTag } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { buildApp } from '../api/src/app.js';
import { runWithAuditOrigin } from '../api/src/audit-trail/audit-origin.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { transactionCommand } from '../api/src/database/pool/transaction-text.js';
import { GUARDED_TABLES, RecordGuard, guardedStatus, readRecords } from '../api/src/database/record-guard.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ConnectionOperations } from '../api/src/function-catalog/confirm.service.js';
import { DAY_ROWS } from '../api/src/function-catalog/external-text-guard.js';
import { DrizzleChargesRepository } from '../api/src/payments/charges/index.js';
import { cancelInstallmentsBody } from '../api/src/routes/finance/titles.schemas.js';
import { cancelSalesDocumentBodySchema } from '../api/src/routes/sales/sales.schemas.js';
import { leavingPort } from '../api/src/security/leaving-port.js';
import { validEnv } from './helpers/env.js';
import { createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { companyRows, seedPeopleAndPlan } from './helpers/f7-api-v1-real.js';
import { clienteEscreveuNoBanco } from './helpers/cliente-escreveu.js';
import { wipeTenant } from './helpers/f7-consultas-dados.js';
import { AVISAR, BAIXAR, CADASTRAR, COM_CHAVE, CONVERTER, FICHAS, GRUPOS, segurarResposta } from './helpers/f7-fichas-acao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance } from 'fastify';
import type { FunctionDispatcher, DispatchPrincipal } from '../api/src/function-catalog/dispatcher.js';
import type * as KeyedRoutes from '../api/src/function-catalog/keyed-routes.js';
import type { OperationView } from '../api/src/function-catalog/outcome.service.js';
import type { FunctionCard } from '../api/src/function-catalog/types.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F7-FIX-K4B: os achados N1 a N7 da segunda revisão independente e os da triagem; F7-FIX-K4C: os achados A1 a A8 da terceira. Tudo no app inteiro sobre o Postgres (papel da aplicação, RLS forçado).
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
  let beto = '';
  let session = '';
  let main: Connection;
  let customer = '';
  let product = '';
  let account = '';
  /** Os serviços de fora, só do teste: anotam o que saiu, e podem falhar DEPOIS de sair. */
  const outside = { mails: [] as string[], canceled: [] as string[], after: undefined as (() => unknown) | undefined };
  const mail = { provider: 'simulador', send: async (_scope: unknown, { to }: { to: string }) => { outside.mails.push(to); await outside.after?.(); return { messageId: randomUUID() }; } };
  const cobrador = {
    id: 'simulador', supports: ['pix', 'boleto_pix'],
    createCharge: async ({ chargeId }: { chargeId: string }) => ({ providerChargeId: `sim-${chargeId}`, status: 'ativa', txid: randomUUID().replaceAll('-', ''), pixCopiaECola: `00020126SINTETICO${chargeId}` }),
    getCharge: async (id: string) => ({ providerChargeId: id, status: 'ativa' }), cancelCharge: async (id: string) => { outside.canceled.push(id); await outside.after?.(); },
    verifyWebhook: () => [], healthCheck: async () => ({ ok: true }),
  };
  const emprestado = async () => ({ key: 'pix_bcb', simulated: true, provider: cobrador, release: async () => undefined });
  const provider = { forKind: async () => cobrador, byId: async () => cobrador, resolve: emprestado, resolveByKey: emprestado, pixAutomatico: async () => { throw new Error('sem Pix Automático'); }, partner: async () => { throw new Error('sem parceiro'); } };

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
  const cheaperToDearer = async (id: string) => { const { version } = (await screen('GET', `/api/sales/documents/${id}`)).json().data; const changed = await v1('PATCH', `sales/${id}`, { version, items: [{ product_id: product, quantity: '1', unit_price_cents: 5_000_000 }] }); expect(changed.statusCode, changed.body).toBe(200); };
  const starting = (service: ConnectionOperations) => (service as unknown as { repository: { start: (...args: unknown[]) => Promise<boolean> } }).repository;
  /** A janela da revisão: a conferência passou, o pedido já está em andamento, e a rota ainda não foi chamada. */
  const betweenCheckAndRoute = (work: () => Promise<unknown>, service = operations) => {
    const start = starting(service).start.bind(starting(service));
    return vi.spyOn(starting(service), 'start').mockImplementationOnce(async (...args) => { const won = await start(...args); await work(); return won; });
  };
  const openSession = async (user = ana): Promise<string> => {
    const { id } = await app.sessions.createSession({ userId: user, tenantId: A.tenantId, companyIds: [A.companyId], allowedBusinessUnitIds: [], role: 'tenant_owner', metadata: {}, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    return new SignJWT({ tenantId: A.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [A], sessionId: id })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(user).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  };
  const asRole = async <T>(role: string, profile: string | null, work: () => Promise<T>, [user, usual] = [ana, 'company_owner']): Promise<T> => {
    await rows('UPDATE public.company_memberships SET role = $3, access_profile_id = $4::uuid WHERE user_id::text = $1 AND company_id = $2', user, A.companyId, role, profile);
    try { return await work(); } finally { await rows('UPDATE public.company_memberships SET role = $3, access_profile_id = NULL WHERE user_id::text = $1 AND company_id = $2', user, A.companyId, usual); }
  };

  beforeAll(async () => {
    await admin.connect();
    [A, B] = (await createTenantWithCompanies(admin, 'f7-fixk4b', 2)).scopes as [EstoqueScope, EstoqueScope];
    ({ ana, beto } = await seedPeopleAndPlan(admin, A, B));
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'development', DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL!, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '60000', DATABASE_STATEMENT_TIMEOUT: '30000', RATE_LIMIT_MAX: '100000' }));
    database = new DatabaseService(config);
    // As dependências de `buildApp` são por posição: o e-mail da proposta é a 38a, e o provedor das cobranças, a 43a.
    const extras: unknown[] = Array.from({ length: 41 });
    extras[35] = { email: mail };
    extras[40] = { router: provider };
    app = await (buildApp as (...args: unknown[]) => ReturnType<typeof buildApp>)(config, database, ...extras);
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
  /** O que um teste segurou é solto mesmo que ele falhe no meio: uma transação presa pararia os outros. */
  const holds: (() => void)[] = [];
  const letGo = () => { for (const free of holds.splice(0)) free(); };
  // Sessão e contagem de e-mails novas: o limite por minuto e o de 20 por hora são de cada teste, não da soma.
  beforeEach(async () => { letGo(); session = await openSession(); await rows('DELETE FROM public.quote_share_email_sends WHERE company_id = $1', A.companyId); });
  beforeEach(async () => { vi.restoreAllMocks(); Object.assign(outside, { mails: [], canceled: [], after: undefined }); await rows('DELETE FROM public.function_card_incidents WHERE tenant_id = $1', A.tenantId); main = await connect(); });

  afterAll(async () => {
    letGo();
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
    const slow = new ConnectionOperations(app, { cardOf: (key) => FICHAS.get(key), keyedRoutes: COM_CHAVE, timeoutMs: 3_000 });
    const view = await prepare(card, input, slow);
    const held = segurarResposta(app, card);
    expect(await confirm(view, slow)).toMatchObject({ situacao: 'incerto' });
    held.mockRestore();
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
      const operationId = await operationIn('running');
      await runWithAuditOrigin(async (mark) => {
        mark({ connectionId: main.id, clientName: 'SINTETICO', functionKey: 'prova', operationId }, guard);
        for (const step of ['um', 'dois']) {
          await database.withTenantScope(A, (tx) => tx.execute(sqlTag`UPDATE public.parties SET notes = ${step} WHERE id = ${target}::uuid`)).then(() => steps.push(step), () => steps.push(`${step} recusada`));
          if (step === 'um') await between?.();
        }
      }).catch(() => undefined);
      return { steps, problem: guard.problem };
    };
    const change = () => rows("UPDATE public.parties SET phone = '11900000000' WHERE id::text = $1", target);
    expect(await run(false)).toEqual({ steps: ['um', 'dois recusada'], problem: 'etapas' });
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
    vi.spyOn(dispatcher, 'dispatch').mockImplementationOnce(async (request) => { const answer = await dispatch(request); request.guard!.report('etapas', 'prova'); return answer; });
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

  /* ================================================================================================ F7-FIX-K4C */

  /** Uma ação que só termina na tela, sobre qualquer rota real. */
  const onlyOnScreen = (route: string, more: object): FunctionCard => ({
    key: `financeiro.prova_${randomUUID().slice(0, 8).replace(/^\d/u, 'x')}`, title: 'Prova', description: 'Prova.', route, keywords: [], foreignText: false, directory: false, since: 1, version: 1, groups: ['financeiro'], area: 'financeiro',
    risk: 'tela', exception: 'dinheiro', retry: { kind: 'unica' }, writesOnce: true, preview: { kind: 'entrada' }, amountCents: 'sem_valor', countItems: () => 1, resultItems: () => 1, maxItems: 1,
    describe: () => ({ summary: 'Prova.', effects: ['Prova.'], reversible: true }), ...more,
  }) as unknown as FunctionCard;
  const byId = { params: z.strictObject({ id: z.uuid() }) };
  const reason = { reason: { label: 'Motivo', as: 'texto' } };
  /** Prepara e toca na tela, com a ficha dada. */
  const doOnScreen = async (card: FunctionCard, input: object, between?: () => Promise<unknown>): Promise<Json> => {
    const service = using(card);
    vi.spyOn(app.connectionOperations, 'touch').mockImplementation((...args) => service.touch(...args));
    const view = await prepare(card, input, service);
    expect(view, JSON.stringify(view)).toMatchObject({ situacao: 'precisa_toque' });
    await between?.();
    const answer = await touch(view);
    return { ...answer.json().data, efeitos: view.efeitos };
  };
  const incidents = (card: FunctionCard) => rows('SELECT problem, detail, resolved_at FROM public.function_card_incidents WHERE tenant_id = $1 AND function_key = $2', A.tenantId, card.key);
  const off = { code: 'OPERATION_FUNCTION_UNKNOWN' };

  /* ------------------------------------------------------------------------------------------------ A1 */

  /** O link e o destinatário não vêm da IA: quem os preenche é o servidor. */
  let link = '';
  const ENVIAR = { ...AVISAR, input: { ...AVISAR.input, body: z.strictObject({ idempotencyKey: z.string(), message: z.string().optional(), to: z.string().optional(), url: z.string().optional() }) }, fields: { ...AVISAR.fields, to: 'servidor', url: 'servidor' }, fromBefore: () => ({ to: 'cliente@example.com', url: link }) } as unknown as FunctionCard;
  const proposal = async (): Promise<{ id: string; input: object }> => {
    const id = await quote(1_000);
    const shared = await screen('POST', `/api/sales/documents/${id}/share`, {});
    expect(shared.statusCode, shared.body).toBeLessThan(300);
    link = shared.json().data.url;
    return { id, input: { params: { id }, body: {} } };
  };

  it('A1: o e-mail saiu e o serviço falhou depois: é "incerto", o limite não volta e a IA não é chamada a repetir', async () => {
    const sender = using(ENVIAR);
    const { input } = await proposal();
    outside.after = () => { throw new Error('caiu depois de enviar SINTETICO'); };
    const view = await prepare(ENVIAR, input, sender);
    const done = await confirm(view, sender);
    expect(outside.mails).toHaveLength(1);
    expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'incerto' });
    expect(done.mensagem).not.toMatch(/Nada foi feito|Prepare de novo/u);
    expect((await spent(view))[0].status).toBe('incerta');
    expect(view.efeitos.join(' ')).toContain('um e-mail para o cliente');
    expect(await prepare(ENVIAR, input, sender)).toMatchObject({ situacao: 'precisa_toque' });
    // A ficha avisou: ela continua valendo, e o envio que dá certo é "feito".
    outside.after = undefined;
    const fine = await confirm(await prepare(ENVIAR, (await proposal()).input, sender), sender);
    expect(fine, JSON.stringify(fine)).toMatchObject({ situacao: 'concluida' });
  });

  it('A1: a ficha que não diz que a rota envia e-mail: nada sai, nada é gravado, e ela sai de uso', async () => {
    const { sendsOut: _out, ...silent } = ENVIAR as Json;
    const { input } = await proposal();
    const service = using(silent);
    const view = await prepare(silent, input, service);
    const done = await confirm(view, service);
    expect(outside.mails, JSON.stringify(done)).toEqual([]);
    expect(done).toMatchObject({ situacao: 'falhou' });
    expect((await spent(view))[0].status).toBe('devolvida');
    expect(await incidents(silent)).toMatchObject([{ problem: 'terceiro', detail: 'e-mail' }]);
    expect(await settled(prepare(silent, (await proposal()).input, service))).toMatchObject(off);
  });

  const CANCELAR_COBRANCA = onlyOnScreen('POST /api/finance/charges/:id/cancel', { input: { ...byId, body: z.strictObject({ reason: z.string() }) }, fields: { ...reason, 'params.id': { label: 'Cobrança', as: 'registro' } }, records: (input: Json) => [{ table: 'fin_charges', id: input.params.id }], sendsOut: 'o provedor cancela a cobrança' });
  const charge = async (): Promise<string> => {
    const payer = await party(`Pagador ${randomUUID().slice(0, 6)} SINTETICO`, { kind: 'pf', document: cpf(), email: 'pagador@example.com' });
    return (await create(`/api/finance/installments/${await installment(5_000, payer)}/charges`, { kind: 'pix' })).charge.id;
  };
  const cpf = (): string => {
    const base = Array.from({ length: 9 }, () => Math.floor(Math.random() * 9) + 1);
    for (const size of [10, 11]) { const rest = (base.reduce((sum, digit, index) => sum + digit * (size - index), 0) * 10) % 11; base.push(rest === 10 ? 0 : rest); }
    return base.join('');
  };
  const cancelCharge = (id: string) => ({ params: { id }, body: { reason: 'SINTETICO' } });

  it('A1: cancelar a cobrança só entra na fila: a ação não fala com o provedor, e a cobrança segue ativa até a rotina mandar', async () => {
    const id = await charge();
    const done = await doOnScreen(CANCELAR_COBRANCA, cancelCharge(id));
    expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'concluida' });
    expect(outside.canceled).toEqual([]);
    expect((await rows('SELECT status FROM public.fin_charges WHERE id::text = $1', id))[0].status).toBe('ativa');
    expect(await rows("SELECT state FROM public.outside_sends WHERE record_id::text = $1 AND kind = 'cobranca_cancelar'", id)).toEqual([{ state: 'aguardando' }]);
  });
  it('A1: a ficha que não diz que fala com o provedor não chega a ele, e a cobrança continua ativa', async () => {
    const id = await charge();
    const { sendsOut: _out, ...silent } = CANCELAR_COBRANCA as Json;
    const done = await doOnScreen(silent, cancelCharge(id));
    expect(outside.canceled, JSON.stringify(done)).toEqual([]);
    expect(done).toMatchObject({ situacao: 'falhou' });
    expect((await rows('SELECT status FROM public.fin_charges WHERE id::text = $1', id))[0].status).toBe('ativa');
    expect(await incidents(silent)).toMatchObject([{ problem: 'terceiro', detail: 'fila de envio' }]);
  });

  /** A rota real de cancelar a cobrança, com a trava na parcela dela, como o revisor mediu. */
  const cancelUnderGuard = async (id: string, sendsOut: boolean) => {
    const [{ installment_id: owner }] = await rows('SELECT installment_id::text AS installment_id FROM public.fin_charges WHERE id::text = $1', id);
    const seen = await database.withTenantScope(A, (tx) => readRecords(tx, A, [{ table: 'fin_installments', id: owner }]));
    const guard = new RecordGuard(A, seen, { sendsOut, waitMs: 500 } as never);
    const operationId = await operationIn('running');
    const answer = await runWithAuditOrigin(async (mark) => { mark({ connectionId: main.id, clientName: 'SINTETICO', functionKey: 'prova', operationId }, guard); return screen('POST', `/api/finance/charges/${id}/cancel`, { reason: 'SINTETICO' }); });
    return { owner, answer: guardedStatus(guard, answer.statusCode) ?? { status: answer.statusCode, body: answer.json() } };
  };

  // A cobrança passou para a fila (F7-FILA-EXTERNA). O caso medido pelo revisor continua valendo para toda porta que ainda fala direto.
  it.each([['a cobrança', 'fin_charges', 'UPDATE public.fin_charges SET updated_at = now() WHERE id::text = $1'],
    ['a parcela', 'fin_installments', 'UPDATE public.fin_installments SET dunning_paused = true WHERE id = (SELECT installment_id FROM public.fin_charges WHERE id::text = $1)']])('A1: porta direta, e %s mudou depois de o provedor cancelar: o que aconteceu lá fora fica gravado, e nunca é "nada foi feito"', async (_name, table, change) => {
    const id = await charge();
    const [{ installment_id: owner }] = await rows('SELECT installment_id::text AS installment_id FROM public.fin_charges WHERE id::text = $1', id);
    const seen = await database.withTenantScope(A, (tx) => readRecords(tx, A, [{ table, id: table === 'fin_charges' ? id : owner }]));
    const guard = new RecordGuard(A, seen, { sendsOut: true, waitMs: 500 } as never);
    const operationId = await operationIn('running');
    outside.after = () => rows(change, id);
    const saved = await runWithAuditOrigin(async (mark) => {
      mark({ connectionId: main.id, clientName: 'SINTETICO', functionKey: 'prova', operationId }, guard);
      await leavingPort('cobrança', cobrador).cancelCharge(`sim-${id}`);
      return database.withTenantScope(A, (tx) => new DrizzleChargesRepository(database).update(tx, A, id, 'ativa', { status: 'cancelada', cancelReason: 'SINTETICO', cancelledAt: new Date().toISOString(), cancelledBy: ana, updatedBy: ana }));
    });
    expect(outside.canceled).toHaveLength(1);
    expect(saved).toMatchObject({ status: 'cancelada' });
    expect(guard.out).toBe('cobrança');
    expect(JSON.stringify(guardedStatus(guard, 409))).not.toContain('Nada foi feito');
  });
  it('A1: rota real, sem ninguém ter avisado que ela fala com o provedor: a porta não deixa sair', async () => {
    const id = await charge();
    const { answer } = await cancelUnderGuard(id, false);
    expect(outside.canceled, JSON.stringify(answer)).toEqual([]);
    expect(answer.status).toBe(409);
  });

  it('A1: porta esquecida não passa calada: o pedido de rede é visto por baixo, e a falha depois dele é "incerto"', async () => {
    const server = createServer((_request, response) => { response.end('ok'); });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address() as { port: number };
    const problems: string[] = [];
    const guard = new RecordGuard(A, [], { onProblem: (problem, detail) => problems.push(`${problem}:${detail}`) });
    await runWithAuditOrigin(async (mark) => { mark({ connectionId: main.id, clientName: 'SINTETICO', functionKey: 'prova', operationId: null }, guard); await fetch(`http://127.0.0.1:${port}/`).then((answer) => answer.text()); });
    server.close();
    expect([guard.out, problems]).toEqual(['rede', ['terceiro:rede']]);
    expect(guardedStatus(guard, 409)?.status).toBe(500);
    // F7-FIX-K4E (B5): sem o aviso da ficha, ninguém sabe o que saiu. A resposta boa da rota também não vale como "feito".
    expect(guardedStatus(guard, 200)).toMatchObject({ status: 500, body: { error: { code: 'OPERATION_OUTSIDE_UNKNOWN' } } });
  });

  /* ------------------------------------------------------------------------------------------------ A2 e A7 */

  it('A2: "só cria" que muda a configuração do financeiro: a multa volta ao que era, e a ficha sai de uso', async () => {
    const fine = async () => (await screen('GET', '/api/finance/settings')).json().data.settings.defaultFineBp as number;
    const before = await fine();
    const liar = onlyOnScreen('PATCH /api/finance/settings', { createsOnly: 'cria um ajuste', input: { body: z.strictObject({ defaultFineBp: z.number() }) }, fields: { defaultFineBp: { label: 'Multa', as: 'percentual', outsideAmount: 'é um percentual' } } });
    const done = await doOnScreen(liar, { body: { defaultFineBp: 900 } });
    expect(await fine(), JSON.stringify(done)).toBe(before);
    expect(done).toMatchObject({ situacao: 'falhou' });
    expect(await incidents(liar)).toMatchObject([{ problem: 'registros' }]);
    expect(await settled(prepare(liar, { body: { defaultFineBp: 901 } }, using(liar)))).toMatchObject(off);
  });

  /** Um pedido na situação pedida, sem passar pela rota. */
  const operationIn = async (status: string): Promise<string> => {
    const { pedido } = await prepare(CADASTRAR, person(`Pedido ${randomUUID().slice(0, 8)} SINTETICO`));
    await admin.query('ALTER TABLE public.agent_tool_operations DISABLE TRIGGER USER');
    try { await rows("UPDATE public.agent_tool_operations SET status = $2, started_at = clock_timestamp(), completed_at = CASE WHEN $2 IN ('completed', 'failed') THEN clock_timestamp() END WHERE id::text = $1", pedido, status); } finally { await admin.query('ALTER TABLE public.agent_tool_operations ENABLE TRIGGER USER'); }
    return pedido;
  };
  /** Uma "rota" qualquer: o que o trabalho faz no banco, sob a trava, em nome de um pedido em andamento. */
  const underGuard = async (guard: RecordGuard, work: (tx: Json) => Promise<unknown>, operation?: string | null): Promise<string> => {
    const operationId = operation === undefined ? await operationIn('running') : operation;
    return runWithAuditOrigin(async (mark) => {
      mark({ connectionId: main.id, clientName: 'SINTETICO', functionKey: 'prova', operationId }, guard);
      return database.withTenantScope(A, work).then(() => 'gravou', (error: { code?: string; cause?: { code?: string } }) => error.code ?? error.cause?.code ?? 'recusou');
    });
  };
  const notes = async (id: string) => (await rows('SELECT notes FROM public.parties WHERE id::text = $1', id))[0].notes;
  const newParty = () => sqlTag`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, owner_id, name, created_by, updated_by) VALUES (${randomUUID()}::uuid, ${A.tenantId}, ${A.companyId}, 'pf', ARRAY['customer'], ${ana}, 'Criada SINTETICO', ${ana}, ${ana})`;
  const setNotes = (id: string) => sqlTag`UPDATE public.parties SET notes = 'mexida' WHERE id = ${id}::uuid`;

  it('A7: linha criada e desfeita no meio da transação não esconde a alteração de outra', async () => {
    const stranger = await party('Estranho SINTETICO');
    const attempts: [string, (tx: Json) => Promise<unknown>][] = [
      ['só altera', async (tx) => tx.execute(setNotes(stranger))],
      ['cria e altera', async (tx) => { await tx.execute(newParty()); await tx.execute(setNotes(stranger)); }],
      ['cria, desfaz e altera', async (tx) => { await tx.transaction(async (inner: Json) => { await inner.execute(newParty()); throw new Error('desfaz SINTETICO'); }).catch(() => undefined); await tx.execute(setNotes(stranger)); }],

    ];
    for (const [name, work] of attempts) {
      const guard = new RecordGuard(A, []);
      expect(await underGuard(guard, work), name).not.toBe('gravou');
      expect([await notes(stranger), guard.wrote], name).toEqual([null, false]);
    }
    // Criar, e mudar o que ela mesma criou, é livre.
    const own = randomUUID();
    const guard = new RecordGuard(A, []);
    expect(await underGuard(guard, async (tx) => { await tx.execute(sqlTag`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, owner_id, name, created_by, updated_by) VALUES (${own}::uuid, ${A.tenantId}, ${A.companyId}, 'pf', ARRAY['customer'], ${ana}, 'Própria SINTETICO', ${ana}, ${ana})`); await tx.execute(setNotes(own)); })).toBe('gravou');
    expect([await notes(own), guard.problem]).toEqual(['mexida', undefined]);
  });

  /* ------------------------------------------------------------------------------------------------ A3 */

  const LIGADOS = [
    { table: 'fin_documents', of: 'sales_documents', column: 'origin_ref', why: 'o título a receber da venda é cancelado' },
    { table: 'fin_installments', of: 'fin_documents', column: 'document_id', why: 'as parcelas em aberto da venda são canceladas' },
  ];
  const cancelSale = (more: object = {}) => onlyOnScreen('POST /api/sales/documents/:id/cancel', { input: { ...byId, body: cancelSalesDocumentBodySchema }, fields: { ...reason, 'params.id': { label: 'Venda', as: 'registro' } }, records: (input: Json) => [{ table: 'sales_documents', id: input.params.id }], alsoUpdates: LIGADOS, ...more });
  const sale = async (): Promise<string> => (await create('/api/sales/documents', { kind: 'venda', partyId: customer, items: [{ itemId: product, quantity: '1', unitPriceCents: 10_000 }], installments: [{ number: 1, dueDate: '2027-12-20', amountCents: 10_000, method: 'pix' }] })).id;
  const titleOf = (id: string) => rows('SELECT i.id::text AS id, i.status FROM public.fin_installments i JOIN public.fin_documents d ON d.id = i.document_id WHERE d.company_id = $1 AND d.origin_ref = $2', A.companyId, id);

  it('A3: cancelar a venda muda o título ligado a ela: a prévia diz, e os ligados são conferidos', async () => {
    const id = await sale();
    expect(await titleOf(id)).toMatchObject([{ status: 'aberta' }]);
    const done = await doOnScreen(cancelSale(), { params: { id }, body: { reason: 'SINTETICO' } });
    expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'concluida' });
    expect(done.efeitos.join(' ')).toMatch(/o título a receber da venda é cancelado.*as parcelas em aberto da venda são canceladas/u);
    expect(await titleOf(id)).toMatchObject([{ status: 'cancelada' }]);
  });

  it('A3: a parcela ligada mudou entre a conferência e a rota: nada é feito', async () => {
    const id = await sale();
    const card = cancelSale();
    const service = using(card);
    vi.spyOn(app.connectionOperations, 'touch').mockImplementation((...args) => service.touch(...args));
    const titleId = (await titleOf(id))[0].id;
    betweenCheckAndRoute(() => rows("UPDATE public.fin_installments SET due_date = '2029-01-31' WHERE id::text = $1", titleId), service);
    const done = (await touch(await prepare(card, { params: { id }, body: { reason: 'SINTETICO' } }, service))).json().data;
    expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'falhou' });
    expect(done.mensagem).toContain('mudou');
    expect(await titleOf(id)).toMatchObject([{ status: 'aberta' }]);
  });

  it('A3: sem dizer, ou dizendo uma ligação que não alcança o registro mudado, nada fica gravado', async () => {
    const id = await sale();
    const card = cancelSale({ alsoUpdates: undefined });
    expect(await doOnScreen(card, { params: { id }, body: { reason: 'SINTETICO' } })).toMatchObject({ situacao: 'falhou' });
    expect(await titleOf(id)).toMatchObject([{ status: 'aberta' }]);
    // Duas parcelas de títulos diferentes, e a ficha só fala da primeira e das irmãs dela.
    const two = [await installment(1_000), await installment(2_000)];
    const partial = onlyOnScreen('POST /api/finance/installments/cancel', {
      input: { body: cancelInstallmentsBody }, fields: { 'installmentIds[]': { label: 'Parcela', as: 'registro' }, ...reason }, records: (input: Json) => [{ table: 'fin_installments', id: input.body.installmentIds[0] }],
      alsoUpdates: [{ table: 'fin_installments', of: 'fin_documents', column: 'document_id', why: 'as outras parcelas do título' }],
    });
    expect(await doOnScreen(partial, { body: { installmentIds: two, reason: 'SINTETICO' } })).toMatchObject({ situacao: 'falhou' });
    expect(await rows('SELECT DISTINCT status FROM public.fin_installments WHERE id::text = ANY($1)', two)).toEqual([{ status: 'aberta' }]);
  });

  it.each([
    ['tabela que não existe', { table: 'inventada', of: 'sales_documents', column: 'x', why: 'prova' }],
    ['coluna que não existe', { table: 'fin_documents', of: 'sales_documents', column: 'inventada', why: 'prova' }],
    ['coluna que não guarda código', { table: 'fin_documents', of: 'sales_documents', column: 'created_at', why: 'prova' }],
    ['tabela sem empresa', { table: 'tenants', of: 'sales_documents', column: 'id', why: 'prova' }],
    ['motivo vazio', { ...LIGADOS[0], why: ' ' }],
  ])('A3: alsoUpdates com %s reprova a ficha', async (_name, link) => {
    const card = cancelSale({ alsoUpdates: [link] });
    expect(await settled(prepare(card, { params: { id: await sale() }, body: { reason: 'SINTETICO' } }, using(card)))).toMatchObject(off);
  });

  /* ------------------------------------------------------------------------------------------------ A4 */

  it('A4: a rota grava de novo sem avisar: a segunda gravação não passa, a resposta é "incerto" e a ficha sai de uso', async () => {
    const id = await quote(1_000);
    const service = using(CONVERTER);
    const view = await prepare(CONVERTER, toSale(id), service);
    const real = app.inject.bind(app) as (options: Json) => Promise<unknown>;
    let second = '';
    vi.spyOn(app, 'inject').mockImplementation((async (options: Json) => {
      const answer = await real(options);
      if (String(options.url).endsWith('/convert')) second = await database.withTenantScope(A, (tx) => tx.execute(setNotes(customer))).then(() => 'gravou', () => 'recusada');
      return answer;
    }) as never);
    const done = await confirm(view, service);
    expect([second, await notes(customer)]).toEqual(['recusada', null]);
    expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'incerto' });
    expect((await spent(view))[0].status).toBe('incerta');
    expect(await incidents(CONVERTER)).toMatchObject([{ problem: 'etapas' }]);
  });

  /* ------------------------------------------------------------------------------------------------ A5 */

  it('A5: o telefone com máscara não cria a pessoa duas vezes', async () => {
    const name = `Telefone ${randomUUID().slice(0, 8)} SINTETICO`;
    await uncertain(CADASTRAR, person(name, { phone: '11988887777' }));
    expect(await people(name)).toBe(1);
    expect(await prepare(CADASTRAR, person(name, { phone: '(11) 98888-7777' }))).toMatchObject({ situacao: 'precisa_toque' });
  });

  /** O tempo passou: só o relógio das linhas anda para trás. */
  const age = async ({ pedido }: { pedido: string }, days: number) => {
    await admin.query('ALTER TABLE public.agent_tool_operations DISABLE TRIGGER USER');
    try {
      await rows('UPDATE public.agent_tool_operations SET created_at = created_at - make_interval(days => $2), expires_at = expires_at - make_interval(days => $2), started_at = started_at - make_interval(days => $2), completed_at = completed_at - make_interval(days => $2) WHERE id::text = $1', pedido, days);
    } finally { await admin.query('ALTER TABLE public.agent_tool_operations ENABLE TRIGGER USER'); }
    // K4H: o prazo conta da última saída do DZ23, que também ficou para trás.
    await admin.query('ALTER TABLE public.agent_tool_audit_events DISABLE TRIGGER USER');
    try {
      await rows("UPDATE public.agent_tool_audit_events SET occurred_at = occurred_at - make_interval(days => $2) WHERE operation_id::text = $1 AND action = 'connection.operation.leaving'", pedido, days);
    } finally { await admin.query('ALTER TABLE public.agent_tool_audit_events ENABLE TRIGGER USER'); }
  };

  it('A5: o pedido incerto não trava a função para sempre: depois de 7 dias só avisa', async () => {
    const name = `Antigo ${randomUUID().slice(0, 8)} SINTETICO`;
    const old = await uncertain(CADASTRAR, person(name));
    const again = () => prepare(CADASTRAR, person(name));
    await age(old, 6);
    expect(await again()).toMatchObject({ situacao: 'precisa_toque' });
    await age(old, 2);
    const free = await again();
    expect(free).toMatchObject({ situacao: 'aguardando' });
    expect(free.resumo).toMatch(/^Atenção: um pedido igual .*não se sabe se aconteceu/u);
  });

  it('A5: com mais pedidos sem resultado do que dá para comparar, o novo vai para a tela', async () => {
    const seed = await uncertain(BAIXAR, settle(await installment(1_000)));
    await rows(`INSERT INTO public.agent_tool_operations SELECT (jsonb_populate_record(o, jsonb_build_object('id', gen_random_uuid(), 'idempotency_key', 'cheio-' || n || '-' || o.id, 'status', 'pending_approval', 'started_at', NULL, 'output_hash', NULL, 'output_envelope', NULL, 'error_code', NULL))).*
      FROM public.agent_tool_operations o, generate_series(1, 300) n WHERE o.id::text = $1`, seed.pedido);
    await rows("UPDATE public.agent_tool_operations SET status = 'running', started_at = now() - interval '1 day' WHERE idempotency_key LIKE 'cheio-%' || $1", seed.pedido);
    // O conteúdo das cópias não abre com o número delas: conta como outro pedido qualquer.
    const { repository } = operations as unknown as { repository: Json };
    const open = repository.open.bind(repository);
    vi.spyOn(repository, 'open').mockImplementation(((scope: Json, id: string, envelope: Json) => (id === seed.pedido ? open(scope, id, envelope) : settle(randomUUID()))) as never);
    expect(await prepare(BAIXAR, settle(await installment(1_000)))).toMatchObject({ situacao: 'precisa_toque' });
    await rows("UPDATE public.agent_tool_operations SET status = 'failed', completed_at = now() WHERE idempotency_key LIKE 'cheio-%' || $1", seed.pedido);
  });

  /* ------------------------------------------------------------------------------------------------ A6 */

  it('A6: a ficha desligada vale para todos os processos; um caso isolado fica na empresa, dois clientes desligam para todos, e dá para religar', async () => {
    const { sendsOut: _out, ...silent } = ENVIAR as Json;
    const [one, two] = [using(silent), using(silent)];
    await confirm(await prepare(silent, (await proposal()).input, one), one);
    const { input } = await proposal();
    expect(await settled(prepare(silent, input, two))).toMatchObject(off);
    // Ficha corrigida, com a versão nova, volta.
    const fixed = { ...ENVIAR, version: 2 };
    expect(await prepare(fixed, input, using(fixed))).toMatchObject({ situacao: 'aguardando' });

    const [{ card_fingerprint: mark }] = await rows('SELECT card_fingerprint FROM public.function_card_incidents WHERE tenant_id = $1', A.tenantId);
    const stateFor = (tenantId: string, companyId: string) => database.withTenantScope({ tenantId, companyId }, (tx) => tx.execute(sqlTag`SELECT dz23_private.function_card_state(${silent.key}, ${mark}) AS state`)).then((found) => (found as unknown as { rows: Json[] }).rows[0].state);
    expect([await stateFor(A.tenantId, A.companyId), await stateFor(B.tenantId, B.companyId), await stateFor('outro-SINTETICO', 'empresa-SINTETICA')]).toEqual(['empresa', null, null]);
    const incident = 'INSERT INTO public.function_card_incidents (tenant_id, company_id, function_key, card_fingerprint, problem, detail) VALUES ($1, $2, $3, $4, $5, $6)';
    try {
      await admin.query(incident, [B.tenantId, B.companyId, silent.key, mark, 'terceiro', 'e-mail']);
      expect(await stateFor('outro-SINTETICO', 'empresa-SINTETICA')).toBeNull();
      await admin.query(incident, ['cliente-SINTETICO', 'empresa-SINTETICA', silent.key, mark, 'terceiro', 'e-mail']);
      expect(await stateFor('outro-SINTETICO', 'empresa-SINTETICA')).toBe('todas');
      // A aplicação não vê o caso dos outros, não religa e não apaga.
      expect(await database.withTenantScope(A, (tx) => tx.execute(sqlTag`SELECT count(*)::int AS n FROM public.function_card_incidents`)).then((found) => (found as unknown as { rows: Json[] }).rows[0].n)).toBe(1);
      for (const forbidden of [sqlTag`UPDATE public.function_card_incidents SET resolved_at = now()`, sqlTag`DELETE FROM public.function_card_incidents`, sqlTag`SELECT dz23_private.function_card_reopen(${silent.key}, ${mark}, 'x', 'y')`]) {
        await expect(database.withTenantScope(A, (tx) => tx.execute(forbidden))).rejects.toMatchObject({ cause: { code: '42501' } });
      }
      // F7-FIX-K4E: religar vale só para a versão conferida, e diz o que faltou.
      const next = 'c'.repeat(64);
      await admin.query(incident, [B.tenantId, B.companyId, silent.key, next, 'terceiro', 'e-mail']);
      const reopen = (...values: (string | null)[]) => admin.query('SELECT dz23_private.function_card_reopen($1, $2, $3, $4) AS n', [silent.key, ...values]);
      for (const [message, detail, ...values] of [
        ['FUNCTION_CARD_REOPEN_VERSION_MISSING', 'marca da versão', null, 'Suporte SINTETICO', 'rota corrigida'], ['FUNCTION_CARD_REOPEN_VERSION_MISSING', 'marca da versão', 'todas', 'Suporte SINTETICO', 'rota corrigida'],
        ['FUNCTION_CARD_REOPEN_WHO_MISSING', 'quem religou', mark, ' ', 'rota corrigida'], ['FUNCTION_CARD_REOPEN_WHO_MISSING', 'quem religou', mark, null, 'rota corrigida'],
        ['FUNCTION_CARD_REOPEN_WHY_MISSING', 'por que religou', mark, 'Suporte SINTETICO', ' '], ['FUNCTION_CARD_REOPEN_WHY_MISSING', 'por que religou', mark, 'Suporte SINTETICO', null],
      ] as const) await expect(reopen(...values)).rejects.toMatchObject({ code: '23514', message, detail: expect.stringContaining(detail) });
      expect((await reopen(mark, 'Suporte SINTETICO', 'rota corrigida')).rows[0].n).toBe(3);
      expect((await admin.query('SELECT count(*)::int AS n FROM public.function_card_incidents WHERE card_fingerprint = $1 AND resolved_at IS NULL', [next])).rows[0].n).toBe(1);
      expect(await prepare(silent, input, two)).toMatchObject({ situacao: 'aguardando' });
    } finally {
      await admin.query('DELETE FROM public.function_card_incidents WHERE function_key = $1', [silent.key]);
    }
  });

  /* ------------------------------------------------------------------------------------------------ A8 */

  it('A8: o despacho desiste enquanto a rota ainda espera pela tela: nada é gravado depois, e o limite volta uma vez', async () => {
    const id = await quote(2_000);
    const service = new ConnectionOperations(app, { cardOf: (key) => FICHAS.get(key), keyedRoutes: COM_CHAVE, timeoutMs: 800 });
    const view = await prepare(CONVERTER, toSale(id), service);
    let held: Promise<string> | undefined;
    betweenCheckAndRoute(async () => { await new Promise<void>((started) => { held = onScreen(id, customer, async () => { started(); }, 2_500); }); }, service);
    const done = await confirm(view, service);
    expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'falhou' });
    expect(done.mensagem).toContain('Nada foi feito');
    expect(await spent(view)).toEqual([{ cents: '2000', status: 'devolvida' }]);
    expect(await held).toBe('travou');
    await new Promise((resolve) => { setTimeout(resolve, 2_000); });
    expect(await sales(id)).toEqual([]);
    expect(await spent(view)).toEqual([{ cents: '2000', status: 'devolvida' }]);
    expect(await confirm(await prepare(CONVERTER, toSale(id)))).toMatchObject({ situacao: 'concluida' });
  });

  it('auditoria 1: a rota que engole a espera por outra pessoa e responde 200 não vira "feito"', () => {
    const waited = (wrote: boolean) => Object.assign(new RecordGuard(A, []), { blocked: true, writes: wrote ? 1 : 0 });
    expect([guardedStatus(waited(false), 200)?.status, guardedStatus(waited(true), 200)?.status, guardedStatus(waited(false), 422)]).toEqual([409, 500, undefined]);
  });

  /* ================================================================================================ F7-FIX-K4E */

  /* ------------------------------------------------------------------------------------------------ B1 */

  const CANCELAR_PARCELA = (more: object = {}) => onlyOnScreen('POST /api/finance/installments/cancel', {
    input: { body: cancelInstallmentsBody }, fields: { 'installmentIds[]': { label: 'Parcela', as: 'registro' }, ...reason }, records: (input: Json) => input.body.installmentIds.map((id: string) => ({ table: 'fin_installments', id })), ...more,
  });
  const statusOf = async (id: string) => (await rows('SELECT i.status AS parcela, d.status AS titulo FROM public.fin_installments i JOIN public.fin_documents d ON d.id = i.document_id WHERE i.id::text = $1', id))[0];

  it('B1: cancelar a última parcela também cancela o título: sem a ficha dizer, nada fica gravado; dizendo, a prévia mostra', async () => {
    const id = await installment(10_000);
    const before = await statusOf(id);
    const silent = CANCELAR_PARCELA();
    const input = { body: { installmentIds: [id], reason: 'SINTETICO' } };
    const refused = await doOnScreen(silent, input);
    expect(await statusOf(id), JSON.stringify(refused)).toEqual(before);
    expect(refused).toMatchObject({ situacao: 'falhou' });
    expect(await incidents(silent)).toMatchObject([{ problem: 'registros', detail: expect.stringContaining('fin_documents') }]);
    const told = CANCELAR_PARCELA({ alsoUpdates: [{ table: 'fin_documents', of: 'fin_installments', from: 'document_id', why: 'o título, quando era a última parcela em aberto' }] });
    const done = await doOnScreen(told, input);
    expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'concluida' });
    expect(done.efeitos).toContain('Também muda: o título, quando era a última parcela em aberto');
    expect(await statusOf(id)).toEqual({ parcela: 'cancelada', titulo: 'cancelado' });
  });

  /* ------------------------------------------------------------------------------------------------ B2 */

  const RESPONDER = (more: object = { sendsOut: 'uma mensagem para o cliente da conversa' }) => onlyOnScreen('POST /api/inbox/conversations/:id/messages', {
    input: { ...byId, body: z.strictObject({ body: z.string(), direction: z.literal('outbound') }) }, retry: { kind: 'chave', field: 'idempotency-key' }, exception: 'aprovacao',
    fields: { 'params.id': { label: 'Conversa', as: 'registro' }, body: { label: 'Mensagem', as: 'texto' }, direction: { label: 'Sentido', as: 'texto' } }, records: (input: Json) => [{ table: 'inbox_conversations', id: input.params.id }], ...more,
  });
  let queue = '';
  const conversation = async (): Promise<string> => {
    queue ||= (await create('/api/inbox/queues', { idempotencyKey: undefined, name: 'Fila SINTETICA' })).id;
    const made = await app.inbox.create({ ...A, actorId: ana, queueId: queue, customerName: 'Cliente SINTETICO', channel: 'web_chat', recipient: { externalId: `sessao-${randomUUID()}`, displayName: 'Cliente SINTETICO' } });
    await clienteEscreveuNoBanco(admin, A, made.id);
    return made.id;
  };
  const queuedFor = (id: string) => rows("SELECT status, claimed_at IS NOT NULL AS andou FROM public.inbox_channel_outbox WHERE conversation_id::text = $1 AND effect = 'outbound_send'", id);

  it('B2: responder ao cliente fala com alguém de fora: sem a ficha dizer, a mensagem nem entra na fila', async () => {
    const id = await conversation();
    const silent = RESPONDER({});
    const done = await doOnScreen(silent, { params: { id }, body: { body: 'Olá SINTETICO', direction: 'outbound' } });
    expect(await queuedFor(id), JSON.stringify(done)).toEqual([]);
    expect(done).toMatchObject({ situacao: 'falhou' });
    expect(await incidents(silent)).toMatchObject([{ problem: 'terceiro', detail: 'mensagem' }]);
  });

  it('B2: a mensagem de outro cliente que estava na fila anda, e a ação que a acordou termina sem culpa', async () => {
    const [mine, other] = [await conversation(), await conversation()];
    await app.inbox.addMessage({ ...A, actorId: ana, conversationId: other, body: 'Do outro cliente SINTETICO', direction: 'outbound', idempotencyKey: `outra-${randomUUID()}` });
    expect(await queuedFor(other)).toEqual([{ status: 'pending', andou: false }]);
    const told = RESPONDER();
    const done = await doOnScreen(told, { params: { id: mine }, body: { body: 'Olá SINTETICO', direction: 'outbound' } });
    expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'concluida' });
    expect(done.efeitos).toContain('Sai do DZ23: uma mensagem para o cliente da conversa');
    await vi.waitFor(async () => { expect(await queuedFor(other)).toEqual([{ status: expect.stringMatching(/^(?:completed|dead_letter)$/u), andou: true }]); }, { timeout: 15_000 });
    expect(await queuedFor(mine)).toHaveLength(1);
    expect(await incidents(told)).toEqual([]);
  });

  it('B2: com a ação ainda aberta, a fila que ela acordou anda, e nada disso conta para a ação', async () => {
    const other = await conversation();
    await app.inbox.addMessage({ ...A, actorId: ana, conversationId: other, body: 'Do outro cliente SINTETICO', direction: 'outbound', idempotencyKey: `outra-${randomUUID()}` });
    const problems: string[] = [];
    const guard = new RecordGuard(A, [], { onProblem: (problem: string, detail: string) => { problems.push(`${problem}:${detail}`); } } as never);
    const round = await runWithAuditOrigin(async (mark) => {
      mark({ connectionId: main.id, clientName: 'SINTETICO', functionKey: 'prova', operationId: null }, guard);
      return app.omnichannelOutbox.runOnce(A).then(() => 'andou', (error: Error) => error.message);
    });
    expect([round, problems, guard.left, guard.out]).toEqual(['andou', [], false, undefined]);
    expect((await queuedFor(other))[0]).toMatchObject({ andou: true });
  });

  /* ------------------------------------------------------------------------------------------------ B3 */

  const lostMail = async (): Promise<{ view: OperationView; again: () => Promise<OperationView> }> => {
    const { input } = await proposal();
    const sender = using(ENVIAR);
    outside.after = () => { throw new Error('caiu depois de enviar SINTETICO'); };
    const view = await prepare(ENVIAR, input, sender);
    expect(await confirm(view, sender)).toMatchObject({ situacao: 'incerto' });
    outside.after = undefined;
    return { view, again: () => prepare(ENVIAR, input, sender) };
  };
  /** A pessoa na tela, com a ficha do teste. */
  const onPersonScreen = (card: FunctionCard, service = using(card)) => { for (const name of ['show', 'resolve', 'list'] as const) vi.spyOn(app.connectionOperations, name).mockImplementation(((...args: Json[]) => (service[name] as Json)(...args)) as never); };
  const resolve = (pedido: string, aconteceu: boolean, motivo = 'o cliente confirmou por telefone', token = session) => app.inject({ method: 'POST', url: `/api/connection-operations/${pedido}/resolve`, headers: { authorization: `Bearer ${token}` }, payload: { aconteceu, motivo } });
  const trail = (pedido: string) => rows("SELECT action, actor_id::text AS actor FROM public.agent_tool_audit_events WHERE operation_id::text = $1 AND action LIKE 'connection.operation.resolve%'", pedido);

  it('B3: a dúvida de quem fala com alguém de fora, ou tem valor, não acaba com o tempo', async () => {
    const mailed = await lostMail();
    await age(mailed.view, 30);
    expect(await mailed.again()).toMatchObject({ situacao: 'precisa_toque' });
    const id = await installment(10_000);
    const paid = await uncertain(BAIXAR, settle(id, { principalCents: 1_000 }));
    await age(paid, 30);
    expect(await prepare(BAIXAR, settle(id, { principalCents: 1_000 }))).toMatchObject({ situacao: 'precisa_toque' });
  });

  it('B3: nem depois que o conteúdo do pedido é apagado, com um ano: o igual ainda é reconhecido', async () => {
    const mailed = await lostMail();
    await age(mailed.view, 400);
    expect((await rows('SELECT dz23_private.connection_operations_purge($1, $2, 5000) AS n', A.tenantId, A.companyId))[0].n).toBeGreaterThan(0);
    expect((await rows('SELECT purged_at IS NOT NULL AS apagado FROM public.agent_tool_operations WHERE id::text = $1', mailed.view.pedido))[0].apagado).toBe(true);
    expect(await mailed.again()).toMatchObject({ situacao: 'precisa_toque' });
  });

  it('B3: uma pessoa confere e diz que não aconteceu: fica no histórico, a função volta, e o limite gasto não volta', async () => {
    onPersonScreen(ENVIAR);
    const { view, again } = await lostMail();
    // A tela mostra qual é o pedido que prende o novo.
    const held = await again();
    expect((await screen('GET', `/api/connection-operations/${held.pedido}`)).json().data).toMatchObject({ situacao: 'precisa_toque', pedidoEmDuvida: view.pedido });
    for (const payload of [{ aconteceu: false }, { aconteceu: false, motivo: 'oi' }, { aconteceu: 'nao', motivo: 'o cliente confirmou' }, { aconteceu: false, motivo: 'o cliente confirmou', extra: 1 }]) expect((await screen('POST', `/api/connection-operations/${view.pedido}/resolve`, payload)).statusCode).toBe(400);
    // A conexão não resolve a própria dúvida.
    expect((await resolve(view.pedido, false, undefined, main.token)).statusCode).toBe(401);
    expect(await trail(view.pedido)).toEqual([]);
    await age(view, 1);
    const answer = await resolve(view.pedido, false);
    expect(answer.json().data, answer.body).toMatchObject({ situacao: 'falhou' });
    expect(answer.json().data.mensagem).toContain('o cliente confirmou por telefone');
    expect(await trail(view.pedido)).toEqual([{ action: 'connection.operation.resolve_not_done', actor: ana }]);
    expect((await spent(view))[0].status).toBe('incerta');
    expect(await again()).toMatchObject({ situacao: 'aguardando' });
    // Já tem resultado: ninguém troca.
    expect((await resolve(view.pedido, true)).statusCode).toBe(409);
    expect((await resolve(held.pedido, true)).statusCode).toBe(409);
    expect(await trail(view.pedido)).toHaveLength(1);
  });

  it('B3: outra pessoa da empresa resolve se o perfil dela faz a mesma ação; sem isso, o pedido não existe para ela', async () => {
    onPersonScreen(ENVIAR);
    const { view, again } = await lostMail();
    const token = await openSession(beto);
    const show = (pedido: string) => app.inject({ method: 'GET', url: `/api/connection-operations/${pedido}`, headers: { authorization: `Bearer ${token}` } });
    await asRole('viewer', null, async () => { expect([(await show(view.pedido)).statusCode, (await resolve(view.pedido, true, undefined, token)).statusCode]).toEqual([404, 404]); }, [beto, 'sales']);
    await asRole('company_owner', null, async () => {
      // O pedido que só espera continua sendo de quem pediu.
      expect((await show((await again()).pedido)).statusCode).toBe(404);
      expect((await show(view.pedido)).json().data).toMatchObject({ situacao: 'incerto' });
      expect((await resolve(view.pedido, true, undefined, token)).json().data).toMatchObject({ situacao: 'concluida' });
    }, [beto, 'sales']);
    expect(await trail(view.pedido)).toEqual([{ action: 'connection.operation.resolve_done', actor: beto }]);
  });

  /* ------------------------------------------------------------------------------------------------ B4 */

  it('B4: o nosso registro diz que não aconteceu, mas quem recebeu foi alguém de fora: continua "incerto" até haver a prova dele', async () => {
    const { view } = await lostMail();
    await age(view, 1);
    const asking = (outcome: object) => {
      const service = using({ ...ENVIAR, outcome: { route: 'GET /api/sales/documents/:id', judge: () => 'nao_aconteceu', ...outcome } } as FunctionCard);
      // A ação já tinha gravado alguma coisa nossa antes de falar com quem está de fora.
      vi.spyOn((service as unknown as { repository: { touchedBy: () => Promise<unknown> } }).repository, 'touchedBy').mockResolvedValue([{ resource: 'sales_documents', recordId: randomUUID() }]);
      return service.status(principal(), view.pedido);
    };
    expect(await asking({})).toMatchObject({ situacao: 'incerto' });
    expect(await asking({ outsideProof: 'a consulta lê a recusa do servidor de e-mail' })).toMatchObject({ situacao: 'falhou' });
  });

  /* ------------------------------------------------------------------------------------------------ B6 */

  it('B6: escrever o mesmo de outro jeito não religa a ficha; só a versão nova, e isso fica no registro', async () => {
    const wrong = CANCELAR_PARCELA();
    expect(await doOnScreen(wrong, { body: { installmentIds: [await installment(1_000)], reason: 'SINTETICO' } })).toMatchObject({ situacao: 'falhou' });
    const input = { body: { installmentIds: [await installment(2_000)], reason: 'SINTETICO' } };
    const rewritten = { ...wrong, records: ({ body: { installmentIds } }: Json) => installmentIds.map((code: string) => ({ id: code, table: 'fin_installments' })) } as FunctionCard;
    expect(await settled(prepare(rewritten, input, using(rewritten)))).toMatchObject(off);
    const warned = vi.spyOn(app.log, 'warn');
    const next = { ...rewritten, version: 2 };
    const service = using(next);
    for (let turn = 0; turn < 2; turn += 1) expect(await prepare(next, input, service)).toMatchObject({ situacao: 'precisa_toque' });
    expect(warned.mock.calls.filter(([entry]) => (entry as Json)?.event === 'connection_operation_card_back_by_version')).toHaveLength(1);
  });

  /* ------------------------------------------------------------------------------------------------ B7 e o nome do ponto */

  it('B7: o banco gravou, a resposta se perdeu e a rota disse que falhou, ou que deu certo: é "incerto"', async () => {
    for (const status of [409, 200]) {
      const guard = new RecordGuard(A, []);
      const real = Client.prototype.query as (...args: unknown[]) => Promise<unknown>;
      let lost = 0;
      const ours = new WeakSet<Client>();
      const cut = vi.spyOn(Client.prototype, 'query').mockImplementation((async function lose(this: Client, ...args: unknown[]) {
        const answer = await real.apply(this, args);
        const text = String((args[0] as { text?: string })?.text ?? args[0]).trim();
        // Só a transação desta prova: outros trabalhos do servidor também gravam.
        if (text.startsWith('INSERT INTO public.parties')) ours.add(this);
        if (/^commit$/iu.test(text) && ours.has(this) && lost === 0) { lost += 1; throw new Error('Connection terminated unexpectedly'); }
        return answer;
      }) as never);
      const name = `Resposta perdida ${randomUUID().slice(0, 8)} SINTETICO`;
      let answer: string;
      try {
        answer = await underGuard(guard, (tx) => tx.execute(sqlTag`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, owner_id, name, created_by, updated_by) VALUES (${randomUUID()}::uuid, ${A.tenantId}, ${A.companyId}, 'pf', ARRAY['customer'], ${ana}, ${name}, ${ana}, ${ana})`));
      } finally { cut.mockRestore(); }
      expect([lost, answer === 'gravou', await people(name)]).toEqual([1, false, 1]);
      expect(guardedStatus(guard, status), String(status)).toMatchObject({ status: 500, body: { error: { code: 'OPERATION_WRITE_UNKNOWN' } } });
    }
  });

  it('o ponto desfeito é reconhecido com aspas, maiúsculas ou nome repetido; o que não se reconhece impede a gravação', async () => {
    const stranger = await party('Ponto SINTETICO');
    for (const [name, back] of [['Ponto', 'ROLLBACK TO SAVEPOINT "ponto"'], ['"ponto"', 'rollback to PONTO'], ['ponto', 'ROLLBACK TO SAVEPOINT /* SINTETICO */ ponto']] as const) {
      const guard = new RecordGuard(A, []);
      expect(await underGuard(guard, async (tx) => { await tx.execute(sqlTag.raw(`SAVEPOINT ${name}`)); await tx.execute(newParty()); await tx.execute(sqlTag.raw(back)); await tx.execute(setNotes(stranger)); }), back).not.toBe('gravou');
      expect([await notes(stranger), guard.wrote], back).toEqual([null, false]);
    }
    // Solto o de dentro, o mesmo nome volta a ser o de fora.
    const guard = new RecordGuard(A, []);
    expect(await underGuard(guard, async (tx) => {
      for (const step of ['SAVEPOINT p', newParty(), 'SAVEPOINT p', 'RELEASE SAVEPOINT p', 'ROLLBACK TO SAVEPOINT p', setNotes(stranger)]) await tx.execute(typeof step === 'string' ? sqlTag.raw(step) : step);
    })).not.toBe('gravou');
    expect(await notes(stranger)).toBeNull();
  });

  /* ------------------------------------------------------------------------------------------------ F7-FIX-K4F */

  const viewer = (path: string, token = session) => app.inject({ method: 'GET', url: `/api/connection-operations${path}`, headers: { authorization: `Bearer ${token}` } });
  /** O primeiro envio fica preso até `soltar`; `entregues` conta o que saiu de verdade. */
  const heldMail = () => {
    let [soltar, chegou] = [() => undefined as void, () => undefined as void];
    const [free, arrived] = [new Promise<void>((done) => { soltar = done; }), new Promise<void>((done) => { chegou = done; })];
    const entregues: number[] = [];
    let calls = 0;
    vi.spyOn(mail, 'send').mockImplementation(async () => { calls += 1; const turn = calls; if (turn === 1) { chegou(); await free; } entregues.push(turn); return { messageId: randomUUID() }; });
    return { soltar: () => soltar(), arrived, entregues };
  };
  /** Mexe na reserva do limite como o relógio, ou uma queda do servidor, faria. */
  const reservation = async ({ pedido }: { pedido: string }, change: string) => {
    await admin.query('ALTER TABLE public.connection_daily_usage DISABLE TRIGGER USER');
    try { expect(await rows(`UPDATE public.connection_daily_usage SET ${change} WHERE operation_id::text = $1 RETURNING 1`, pedido)).toHaveLength(1); } finally { await admin.query('ALTER TABLE public.connection_daily_usage ENABLE TRIGGER USER'); }
  };

  it('K4F-N1: com a ação ainda rodando, "não aconteceu" é recusado e diz a hora; ela termina, e nada sai duas vezes', async () => {
    const { input } = await proposal();
    const service = new ConnectionOperations(app, { cardOf: () => ENVIAR, keyedRoutes: COM_CHAVE, timeoutMs: 2_500 });
    onPersonScreen(ENVIAR, service);
    const sending = heldMail();
    const view = await prepare(ENVIAR, input, service);
    expect(await confirm(view, service)).toMatchObject({ situacao: 'incerto' });
    await sending.arrived;
    try {
      const shown = (await viewer(`/${view.pedido}`)).json().data;
      expect(shown).toMatchObject({ situacao: 'incerto', conexao: 'Assistente SINTETICO', conferencia: null, conferir: { deFora: ENVIAR.sendsOut ?? null } });
      // K4H: conta da saída, que vem logo depois do começo.
      const [{ occurred_at: left }] = await rows("SELECT occurred_at FROM public.agent_tool_audit_events WHERE operation_id::text = $1 AND action = 'connection.operation.leaving'", view.pedido);
      expect(Date.parse(shown.naoAconteceuApos) - new Date(left).getTime()).toBe(600_000);
      expect(new Date(left).getTime()).toBeGreaterThanOrEqual(Date.parse(shown.quando));
      const refused = await resolve(view.pedido, false);
      expect([refused.statusCode, refused.json().error.code, refused.json().error.details], refused.body).toEqual([409, 'OPERATION_STILL_RUNNING', { liberaEm: shown.naoAconteceuApos }]);
      expect(refused.json().error.message).toMatch(/depois das \d{2}:\d{2}:\d{2}/u);
      expect(await trail(view.pedido)).toEqual([]);
      expect(await prepare(ENVIAR, input, service)).toMatchObject({ situacao: 'precisa_toque' });
    } finally { sending.soltar(); }
    await vi.waitFor(() => { expect(sending.entregues).toEqual([1]); }, { timeout: 10_000 });
    expect(await prepare(ENVIAR, input, service)).toMatchObject({ situacao: 'precisa_toque' });
    // Passado o prazo, a tela diz que a ação terminou depois, e "não aconteceu" continua recusado: o DZ23 já gravou.
    await vi.waitFor(async () => { expect(await effects(view.pedido)).toBe(1); }, { timeout: 10_000 });
    await age(view, 1);
    expect((await viewer(`/${view.pedido}`)).json().data).toMatchObject({ situacao: 'incerto', naoAconteceuApos: null, efeitoGravadoEm: expect.any(String) });
    const late = await resolve(view.pedido, false);
    expect([late.statusCode, late.json().error.code], late.body).toEqual([409, 'OPERATION_EFFECT_RECORDED']);
    expect(await trail(view.pedido)).toEqual([]);
    expect((await resolve(view.pedido, true)).json().data).toMatchObject({ situacao: 'concluida' });
  });

  it('K4F-N1: "aconteceu" vale na hora; e a reserva ainda aberta também segura o "não aconteceu"', async () => {
    onPersonScreen(ENVIAR);
    const first = await lostMail();
    expect((await resolve(first.view.pedido, true)).json().data).toMatchObject({ situacao: 'concluida', conferencia: { quem: ana, aconteceu: true } });
    const second = await lostMail();
    await age(second.view, 1);
    await reservation(second.view, "status = 'reservada', settled_at = NULL, created_at = clock_timestamp()");
    expect((await resolve(second.view.pedido, false)).json().error).toMatchObject({ code: 'OPERATION_STILL_RUNNING' });
    await reservation(second.view, "created_at = clock_timestamp() - interval '11 minutes'");
    expect((await resolve(second.view.pedido, false)).statusCode).toBe(200);
  });

  it('K4F-N1: doze respostas contrárias juntas: uma vale, e uma linha na trilha', async () => {
    onPersonScreen(ENVIAR);
    const { view } = await lostMail();
    await age(view, 1);
    const answers = await Promise.all(Array.from({ length: 12 }, (_, turn) => resolve(view.pedido, turn % 2 === 0)));
    expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([200, ...Array(11).fill(409)]);
    expect(await trail(view.pedido)).toHaveLength(1);
  });

  it('K4F-N1: se mesmo assim a ação terminar depois, a trilha guarda, o registro de erros avisa e quem pediu recebe a verdade', async () => {
    const { input } = await proposal();
    const service = new ConnectionOperations(app, { cardOf: () => ENVIAR, keyedRoutes: COM_CHAVE, timeoutMs: 60_000 });
    onPersonScreen(ENVIAR, service);
    const sending = heldMail();
    const view = await prepare(ENVIAR, input, service);
    const waiting = confirm(view, service);
    await sending.arrived;
    const errors = vi.spyOn(app.log, 'error');
    try {
      await age(view, 1);
      await reservation(view, "created_at = clock_timestamp() - interval '11 minutes'");
      expect((await resolve(view.pedido, false)).json().data).toMatchObject({ situacao: 'falhou' });
    } finally { sending.soltar(); }
    expect(await waiting).toMatchObject({ situacao: 'concluida' });
    expect(await rows("SELECT outcome FROM public.agent_tool_audit_events WHERE operation_id::text = $1 AND action = 'connection.operation.late_result'", view.pedido)).toEqual([{ outcome: 'success' }]);
    expect(errors.mock.calls.filter(([entry]) => (entry as Json)?.event === 'connection_operation_late_result')).toHaveLength(1);
    // O e-mail já tinha saído: o que ficou registrado não é desfeito, e a tela mostra que terminou depois da resposta.
    const { conferencia, efeitoGravadoEm } = (await viewer(`/${view.pedido}`)).json().data;
    expect([conferencia.aconteceu, Date.parse(efeitoGravadoEm) > Date.parse(conferencia.quando)]).toEqual([false, true]);
  });

  it('K4F-N2: a dúvida com o conteúdo já apagado ainda se resolve; o conteúdo não volta, e o motivo também tem prazo', async () => {
    onPersonScreen(ENVIAR);
    const purge = async () => Number((await rows('SELECT dz23_private.connection_operations_purge($1, $2, 5000) AS n', A.tenantId, A.companyId))[0].n);
    const stored = async (pedido: string) => (await rows("SELECT status, payload_envelope = '{}'::jsonb AND preview_envelope = '{}'::jsonb AS vazio, output_envelope IS NOT NULL AS motivo FROM public.agent_tool_operations WHERE id::text = $1", pedido))[0];
    const { view, again } = await lostMail();
    await age(view, 400);
    expect(await purge()).toBeGreaterThan(0);
    expect(await stored(view.pedido)).toEqual({ status: 'uncertain', vazio: true, motivo: false });
    // O pedido igual aponta para ele, e a tela o abre sem o que foi apagado.
    const held = await again();
    expect((await viewer(`/${held.pedido}`)).json().data).toMatchObject({ situacao: 'precisa_toque', pedidoEmDuvida: view.pedido });
    expect((await viewer(`/${view.pedido}`)).json().data).toMatchObject({ situacao: 'incerto', resumo: 'O conteúdo deste pedido já passou do prazo de guarda.', destinatarios: [], naoAconteceuApos: null });
    // Outra pessoa: só com alcance em todos os registros, porque não dá mais para saber de qual era.
    const token = await openSession(beto);
    await asRole('viewer', null, async () => { expect([(await viewer(`/${view.pedido}`, token)).statusCode, (await resolve(view.pedido, false, undefined, token)).statusCode]).toEqual([404, 404]); }, [beto, 'sales']);
    const answer = await resolve(view.pedido, false);
    expect(answer.json().data, answer.body).toMatchObject({ situacao: 'falhou', conferencia: { quem: ana, aconteceu: false } });
    expect(answer.json().data.mensagem).toContain('o cliente confirmou por telefone');
    expect(await stored(view.pedido)).toEqual({ status: 'failed', vazio: true, motivo: true });
    expect(await again()).toMatchObject({ situacao: 'aguardando' });
    // O banco não deixa pôr conteúdo de volta, nem trocar a resposta, nem com o papel da aplicação apagar o motivo.
    for (const change of ["payload_envelope = '{\"a\":1}'::jsonb", "status = 'completed'", 'purged_at = NULL', "output_hash = repeat('a', 64)"]) await expect(rows(`UPDATE public.agent_tool_operations SET ${change} WHERE id::text = $1`, view.pedido), change).rejects.toMatchObject({ code: '23514' });
    await expect(database.withTenantScope(A, (tx) => tx.execute(sqlTag`UPDATE public.agent_tool_operations SET output_envelope = NULL WHERE id = ${view.pedido}::uuid`))).rejects.toBeTruthy();
    await purge();
    expect(await stored(view.pedido)).toMatchObject({ motivo: true });
    await age(view, 91);
    expect(await purge()).toBeGreaterThan(0);
    expect(await stored(view.pedido)).toEqual({ status: 'failed', vazio: true, motivo: false });
  });

  it('K4F-N2: "aconteceu" num pedido já esvaziado: o igual avisa que acabou de acontecer', async () => {
    onPersonScreen(ENVIAR);
    const { view, again } = await lostMail();
    await age(view, 400);
    await rows('SELECT dz23_private.connection_operations_purge($1, $2, 5000) AS n', A.tenantId, A.companyId);
    expect((await resolve(view.pedido, true)).json().data).toMatchObject({ situacao: 'concluida' });
    expect((await again()).resumo).toMatch(/^Atenção: igual ao que foi feito/u);
  });

  it('K4F: a lista traz só o que a pessoa pode resolver; depois de resolvido vai para o histórico, com quem, quando e por quê', async () => {
    onPersonScreen(ENVIAR);
    // Só o deste teste: os outros deixaram dúvidas na empresa.
    await admin.query('ALTER TABLE public.agent_tool_operations DISABLE TRIGGER USER');
    try { await rows("UPDATE public.agent_tool_operations SET status = 'failed', completed_at = clock_timestamp() - interval '100 days' WHERE tenant_id = $1 AND connection_id IS NOT NULL AND status IN ('running', 'uncertain')", A.tenantId); } finally { await admin.query('ALTER TABLE public.agent_tool_operations ENABLE TRIGGER USER'); }
    const [one, two] = [(await lostMail()).view, (await lostMail()).view];
    const ids = (answer: Json) => answer.json().data.itens.map(({ pedido }: Json) => pedido);
    const token = await openSession(beto);
    const listed = await viewer('');
    expect([listed.statusCode, ids(listed).sort(), listed.json().data.haMais], listed.body).toEqual([200, [one.pedido, two.pedido].sort(), false]);
    expect(listed.json().data.itens[0]).toMatchObject({ situacao: 'incerto', conexao: 'Assistente SINTETICO', conferir: { tela: expect.stringMatching(/^\//u) }, conferencia: null });
    const short = await viewer('?limit=1');
    expect([ids(short).length, short.json().data.haMais]).toEqual([1, true]);
    await asRole('viewer', null, async () => { expect((await viewer('', token)).json().data).toEqual({ itens: [], haMais: false, proxima: null }); }, [beto, 'sales']);
    expect((await viewer('', main.token)).statusCode).toBe(401);
    for (const wrong of ['?situacao=tudo', '?limit=0', '?limit=51', '?outro=1', '?depois=x', `?depois=1~2027-99-01T00:00:00.000000Z~${randomUUID()}`]) expect((await viewer(wrong)).statusCode, wrong).toBe(400);

    expect((await resolve(one.pedido, true)).statusCode).toBe(200);
    expect(ids(await viewer(''))).toEqual([two.pedido]);
    const history = (await viewer('?situacao=historico&limit=1')).json().data.itens[0];
    expect(history).toMatchObject({ pedido: one.pedido, situacao: 'concluida', conferir: null, conferencia: { quem: ana, aconteceu: true, quando: expect.any(String) } });
    expect(history.mensagem).toContain('o cliente confirmou por telefone');
    // Quem faria a mesma ação também vê o que já foi resolvido. Quem não faz, não.
    await asRole('company_owner', null, async () => {
      expect((await viewer(`/${one.pedido}`, token)).json().data).toMatchObject({ situacao: 'concluida', conferencia: { quem: ana } });
      expect(ids(await viewer('?situacao=historico', token))).toContain(one.pedido);
    }, [beto, 'sales']);
    await asRole('viewer', null, async () => { expect([(await viewer(`/${one.pedido}`, token)).statusCode, ids(await viewer('?situacao=historico', token))]).toEqual([404, []]); }, [beto, 'sales']);
    // A conexão não recebe nada do que é só da tela.
    const mine = await using(ENVIAR).status(principal(), two.pedido);
    for (const field of ['conexao', 'quando', 'conferir', 'naoAconteceuApos', 'efeitoGravadoEm', 'conferencia']) expect(mine).not.toHaveProperty(field);
  });

  it('K4F-N3: ponto com comentário na frente do comando é o mesmo ponto; vários comandos juntos nem rodam', async () => {
    const stranger = await party('Comentário SINTETICO');
    const mark = async (tx: Json, steps: unknown[]) => { for (const step of steps) await tx.execute(typeof step === 'string' ? sqlTag.raw(step) : step); };
    for (const [open, back] of [['/* c */ savepoint a', '/* c */ rollback to a'], ['-- c\nsavepoint a', '/* a /* b */ c */ rollback /* d */ to savepoint a'], ['savepoint a', 'rollback to a; select 1'], ['select 1; savepoint a', 'rollback to a']] as const) {
      const guard = new RecordGuard(A, []);
      expect(await underGuard(guard, (tx) => mark(tx, [open, newParty(), back, setNotes(stranger)])), back).not.toBe('gravou');
      expect([await notes(stranger), guard.wrote], back).toEqual([null, false]);
    }
    // Desfeito e sem mexer em mais nada: grava normalmente.
    const guard = new RecordGuard(A, []);
    expect(await underGuard(guard, (tx) => mark(tx, ['/* c */ savepoint a', newParty(), '/* c */ rollback to a', newParty()]))).toBe('gravou');
  });

  /* ------------------------------------------------------------------------------------------------ F7-FIX-K4G */

  /** Quantas marcas de efeito a trilha do pedido tem: nenhuma ou uma. */
  const effects = async (pedido: string) => (await rows("SELECT 1 FROM public.agent_tool_audit_events WHERE operation_id::text = $1 AND action = 'connection.operation.effect'", pedido)).length;
  const situationIn = async (pedido: string) => (await rows('SELECT status FROM public.agent_tool_operations WHERE id::text = $1', pedido))[0].status;
  /** Um título a receber: a rota grava tudo numa transação só, e cada vez cria mais um. */
  const titleCard = (more: object = {}) => ({
    key: 'financeiro.prova_titulo', title: 'Criar conta a receber', description: 'Prova.', route: 'POST /api/finance/documents', keywords: [], foreignText: false, directory: false, since: 1, version: 1, groups: ['financeiro'], area: 'financeiro',
    risk: 'alto', retry: { kind: 'chave', field: 'idempotencyKey' }, writesOnce: true, createsOnly: 'o título ainda não existe', preview: { kind: 'entrada' }, countItems: () => 1, resultItems: () => 1, maxItems: 1,
    input: { body: z.strictObject({ idempotencyKey: z.string(), direction: z.literal('receber'), partyId: z.uuid(), description: z.string(), competenceDate: z.string(), expectedBankAccountId: z.uuid(), allocations: z.array(z.strictObject({ categoryId: z.uuid(), amountCents: z.number().int() })), installments: z.array(z.strictObject({ dueDate: z.string(), amountCents: z.number().int() })) }) },
    fields: { idempotencyKey: 'servidor', direction: { label: 'Tipo', as: 'texto' }, partyId: { label: 'Cliente', as: 'registro', table: 'parties' }, description: { label: 'Descrição', as: 'texto' }, competenceDate: { label: 'Competência', as: 'data' }, expectedBankAccountId: { label: 'Conta', as: 'registro', table: 'fin_bank_accounts' },
      'allocations[].categoryId': { label: 'Categoria', as: 'registro', table: 'fin_categories' }, 'allocations[].amountCents': { label: 'Valor', as: 'centavos', outsideAmount: 'soma das parcelas' }, 'installments[].dueDate': { label: 'Vencimento', as: 'data' }, 'installments[].amountCents': { label: 'Parcela', as: 'centavos' } },
    amountCents: (input: Json) => input.body.installments[0].amountCents, describe: (input: Json) => ({ summary: `Criar ${input.body.description}.`, amountCents: input.body.installments[0].amountCents, effects: ['Entra em Contas a receber.'], reversible: true }), ...more,
  }) as unknown as FunctionCard;
  const ON_SCREEN = { risk: 'tela', exception: 'dinheiro' };
  const titleInput = (description: string) => ({ body: { direction: 'receber', partyId: customer, description, competenceDate: '2026-12-01', expectedBankAccountId: account, allocations: [{ categoryId: defaultCategoryId(A, 'vendas_produtos'), amountCents: 5_000 }], installments: [{ dueDate: '2027-12-20', amountCents: 5_000 }] } });
  const titles = async (description: string) => Number((await rows('SELECT count(*) AS n FROM public.fin_documents WHERE company_id = $1 AND description = $2', A.companyId, description))[0].n);
  const titleName = () => `Título ${randomUUID().slice(0, 8)} SINTETICO`;
  const serving = (card: FunctionCard) => {
    const service = new ConnectionOperations(app, { cardOf: () => card, keyedRoutes: { ...COM_CHAVE, 'POST /api/finance/documents': 'idempotencyKey' } });
    onPersonScreen(card, service);
    vi.spyOn(app.connectionOperations, 'touch').mockImplementation((...args) => service.touch(...args));
    return service;
  };
  const gate = () => { let open = () => undefined as void; const opened = new Promise<void>((done) => { open = done; }); holds.push(() => { open(); }); return { open: () => open(), opened }; };
  /** A ação já está em andamento e a rota espera; `wake` a deixa seguir. */
  const asleep = (service: ConnectionOperations) => { const [arrived, wake] = [gate(), gate()]; betweenCheckAndRoute(async () => { arrived.open(); await wake.opened; }, service); return { arrived: arrived.opened, wake: wake.open }; };
  /** A transação da ação que grava o título para no comando `point`, com tudo gravado e aberto. */
  const heldAt = (point: RegExp) => {
    const [arrived, free] = [gate(), gate()];
    const real = Client.prototype.query as (...args: unknown[]) => Promise<unknown>;
    const owner = new Set<Client>(); let done = false;
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation((function held(this: Client, ...args: unknown[]) {
      const text = String((args[0] as { text?: string })?.text ?? args[0]).trim();
      if (owner.size === 0 && /insert into (?:public\.|"public"\.)?"?fin_documents"?/iu.test(text)) owner.add(this);
      if (point.test(text) && owner.has(this) && !done) { done = true; arrived.open(); return free.opened.then(() => real.apply(this, args)); }
      return real.apply(this, args);
    }) as never);
    return { arrived: arrived.opened, release: () => { free.open(); }, end: () => { spy.mockRestore(); } };
  };
  const lostResult = (service: ConnectionOperations) => vi.spyOn((service as unknown as { repository: Json }).repository, 'finish').mockRejectedValue(new Error('o processo caiu SINTETICO'));

  it('K4G R-F7-87: toque: respondido "não aconteceu" antes da conferência final, a gravação da ação é desfeita inteira', async () => {
    const [name, card] = [titleName(), titleCard(ON_SCREEN)];
    const service = serving(card);
    const view = await prepare(card, titleInput(name), service);
    const held = heldAt(/^set constraints all immediate/iu);
    const first = touch(view);
    await held.arrived;
    await age(view, 1);
    expect((await resolve(view.pedido, false)).statusCode).toBe(200);
    expect((await touch(await prepare(card, titleInput(name), service))).json().data).toMatchObject({ situacao: 'concluida' });
    held.release();
    const late = (await first).json();
    held.end();
    expect(late.data, JSON.stringify(late)).toMatchObject({ situacao: 'falhou' });
    expect([await titles(name), await situationIn(view.pedido), await effects(view.pedido)]).toEqual([1, 'failed', 0]);
  });

  it('K4G R-F7-87: toque: depois da conferência final, a resposta espera a gravação e é recusada', async () => {
    const [name, card] = [titleName(), titleCard(ON_SCREEN)];
    const service = serving(card);
    const view = await prepare(card, titleInput(name), service);
    betweenCheckAndRoute(() => age(view, 1), service);
    const held = heldAt(/^commit$/iu);
    const first = touch(view);
    await held.arrived;
    const answer = resolve(view.pedido, false);
    expect(await Promise.race([answer.then(({ statusCode }) => statusCode), new Promise((done) => { setTimeout(() => { done('esperando'); }, 1_000); })])).toBe('esperando');
    // Mais do que a pessoa espera: a tela diz para tentar de novo, e nada muda.
    const busy = await answer;
    expect([busy.statusCode, busy.json().error.code], busy.body).toEqual([409, 'OPERATION_STILL_RUNNING']);
    // Quem só abre o pedido não espera a gravação, nem recebe erro.
    const opened = await viewer(`/${view.pedido}`);
    expect([opened.statusCode, opened.json().data?.efeitoGravadoEm], opened.body).toEqual([200, null]);
    const second = resolve(view.pedido, false);
    await new Promise((done) => { setTimeout(done, 900); });
    held.release();
    expect((await first).json().data).toMatchObject({ situacao: 'concluida' });
    held.end();
    expect((await second).statusCode).toBe(409);
    expect([await titles(name), await situationIn(view.pedido), await effects(view.pedido), await trail(view.pedido)]).toEqual([1, 'completed', 1, []]);
  });

  it('K4G R-F7-87: conexão: a ação parada acorda depois da resposta e não grava; o limite dela volta', async () => {
    const [name, card] = [titleName(), titleCard()];
    const service = serving(card);
    const view = await prepare(card, titleInput(name), service);
    const { arrived, wake } = asleep(service);
    const first = settled(confirm(view, service));
    await arrived;
    await age(view, 1);
    expect((await resolve(view.pedido, false)).statusCode).toBe(200);
    const other = await prepare(card, titleInput(name), service);
    expect(await confirm(other, service)).toMatchObject({ situacao: 'concluida' });
    wake();
    expect(await first).toMatchObject({ situacao: 'falhou' });
    expect(await titles(name)).toBe(1);
    expect([await spent(view), await spent(other)]).toEqual([[{ cents: '5000', status: 'devolvida' }], [{ cents: '5000', status: 'concluida' }]]);
  });

  it('K4G: a consulta do resultado só diz que nada foi feito quando a ação não pode mais terminar', async () => {
    const [name, card] = [titleName(), titleCard({ outcome: { route: 'GET /api/finance/bank-accounts', judge: (_answer: Json, { touched }: Json) => (touched.length > 0 ? 'aconteceu' : 'nao_aconteceu') } })];
    const service = serving(card);
    const view = await prepare(card, titleInput(name), service);
    const { arrived, wake } = asleep(service);
    const first = settled(confirm(view, service));
    await arrived;
    const early = await service.status(principal(), view.pedido);
    expect(early.situacao).not.toBe('falhou');
    expect(early.mensagem).not.toMatch(/nada foi feito|não foi feito/iu);
    await age(view, 1);
    expect(await service.status(principal(), view.pedido)).toMatchObject({ situacao: 'falhou' });
    wake();
    expect(await first).toMatchObject({ situacao: 'falhou' });
    expect([await titles(name), await effects(view.pedido)]).toEqual([0, 0]);
  });

  it('K4G: com a gravação na trilha, "não aconteceu" é recusado mesmo depois do prazo; "aconteceu" encerra', async () => {
    const [name, card] = [titleName(), titleCard(ON_SCREEN)];
    const service = serving(card);
    const view = await prepare(card, titleInput(name), service);
    const crash = lostResult(service);
    await touch(view);
    crash.mockRestore();
    await age(view, 1);
    expect((await viewer(`/${view.pedido}`)).json().data).toMatchObject({ situacao: 'incerto', naoAconteceuApos: null, efeitoGravadoEm: expect.any(String) });
    const refused = await resolve(view.pedido, false);
    expect([refused.statusCode, refused.json().error.code], refused.body).toEqual([409, 'OPERATION_EFFECT_RECORDED']);
    expect((await prepare(card, titleInput(name), service)).resumo).toContain('ficou sem resposta, e não se sabe se aconteceu');
    expect((await resolve(view.pedido, true)).json().data).toMatchObject({ situacao: 'concluida' });
    expect([await titles(name), await effects(view.pedido)]).toEqual([1, 1]);
  });

  it('K4G: baixa em parte: a parada não grava depois do igual, e a que gravou sem resultado não é liberada', async () => {
    const service = serving(BAIXAR);
    const part = (id: string) => settle(id, { principalCents: 1_000, fineCents: 0, interestCents: 0, discountCents: 0 });
    const settlements = async (id: string) => (await rows('SELECT 1 FROM public.fin_settlements WHERE installment_id::text = $1', id)).length;
    const [one, two] = [await installment(10_000), await installment(10_000)];
    const view = await prepare(BAIXAR, part(one), service);
    const { arrived, wake } = asleep(service);
    const first = settled(confirm(view, service));
    await arrived;
    await age(view, 1);
    expect((await resolve(view.pedido, false)).statusCode).toBe(200);
    expect(await confirm(await prepare(BAIXAR, part(one), service), service)).toMatchObject({ situacao: 'concluida' });
    wake();
    expect(await first).toMatchObject({ situacao: 'falhou' });
    const lost = await prepare(BAIXAR, part(two), service);
    const crash = lostResult(service);
    await settled(confirm(lost, service));
    crash.mockRestore();
    await reservation(lost, "status = 'reservada', settled_at = NULL, created_at = clock_timestamp() - interval '11 minutes'");
    await age(lost, 1);
    expect((await resolve(lost.pedido, false)).statusCode).not.toBe(200);
    expect([await settlements(one), await settlements(two)]).toEqual([1, 1]);
  });

  it('K4G R-F7-87: toda gravação sob a trava passa pela conferência: o pedido decide, e a marca é uma só', async () => {
    const write = async (tx: Json) => tx.execute(newParty());
    for (const [status, result, marks] of [['running', 'gravou', 1], ['uncertain', 'gravou', 1], ['completed', 'gravou', 1], ['failed', 'OPERATION_STOPPED', 0], ['cancelled', 'OPERATION_STOPPED', 0]] as const) {
      const [id, guard] = [await operationIn(status), new RecordGuard(A, [])];
      expect([await underGuard(guard, write, id), await effects(id), guard.wrote], status).toEqual([result, marks, marks === 1]);
    }
    // Pedido que não existe, de outra empresa ou nenhum: não grava.
    for (const id of [randomUUID(), null]) { const guard = new RecordGuard(A, []); expect([await underGuard(guard, write, id), guard.wrote], String(id)).not.toContain('gravou'); }
    // Consulta não trava nem marca.
    const reading = await operationIn('failed');
    expect(await underGuard(new RecordGuard(A, []), async (tx) => tx.execute(sqlTag`SELECT 1`), reading)).toBe('gravou');
    // Duas transações da mesma ação: uma marca.
    const [twice, guard] = [await operationIn('running'), new RecordGuard(A, [], { untilWrite: true })];
    expect([await underGuard(guard, write, twice), await underGuard(guard, write, twice), await effects(twice)]).toEqual(['gravou', 'gravou', 1]);
    // A primeira parte já valeu: a seguinte é registrada mesmo com o pedido respondido. Desfazer esconderia o que houve.
    await rows("UPDATE public.agent_tool_operations SET status = 'failed', completed_at = clock_timestamp(), error_code = 'SINTETICO' WHERE id::text = $1", twice);
    expect(await underGuard(guard, write, twice)).toBe('gravou');
    // Transação de retrato único que encontra o pedido mudado: não grava.
    const [old, strict] = [await operationIn('running'), new RecordGuard(A, [])];
    const repeatable = async (tx: Json) => { await tx.execute(sqlTag`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`); await write(tx); await rows("UPDATE public.agent_tool_operations SET status = 'failed', completed_at = clock_timestamp(), error_code = 'SINTETICO' WHERE id::text = $1", old); };
    expect(await underGuard(strict, repeatable, old)).not.toBe('gravou');
    expect([strict.wrote, await effects(old)]).toEqual([false, 0]);
  });

  it('K4G: a marca é única no banco, e a aplicação não a apaga nem muda', async () => {
    const [id, guard] = [await operationIn('running'), new RecordGuard(A, [])];
    await underGuard(guard, async (tx) => tx.execute(newParty()), id);
    await expect(rows(`INSERT INTO public.agent_tool_audit_events (id, tenant_id, company_id, operation_id, agent_id, actor_id, request_id, action, outcome, occurred_at)
      SELECT gen_random_uuid(), tenant_id, company_id, operation_id, agent_id, actor_id, request_id, action, outcome, occurred_at FROM public.agent_tool_audit_events WHERE operation_id::text = $1 AND action = 'connection.operation.effect'`, id)).rejects.toMatchObject({ code: '23505' });
    for (const change of [sqlTag`DELETE FROM public.agent_tool_audit_events WHERE operation_id = ${id}::uuid`, sqlTag`UPDATE public.agent_tool_audit_events SET action = 'x' WHERE operation_id = ${id}::uuid`]) await expect(database.withTenantScope(A, (tx) => tx.execute(change))).rejects.toMatchObject({ cause: { code: '42501' } });
  });

  it('K4G: quem só alcança os próprios registros não vê nem resolve o pedido esvaziado de outra pessoa; quem alcança todos, sim', async () => {
    onPersonScreen(ENVIAR);
    const { view } = await lostMail();
    await age(view, 400);
    await rows('SELECT dz23_private.connection_operations_purge($1, $2, 5000) AS n', A.tenantId, A.companyId);
    const token = await openSession(beto);
    const profile = async (ownOnly: boolean): Promise<string> => {
      const made = await screen('POST', '/api/access/profiles', { name: `Vendas ${randomUUID().slice(0, 6)} SINTETICO`, grants: [{ resource: 'sales', actions: ['view', 'create', 'edit'], ownOnly }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
      expect(made.statusCode, made.body).toBeLessThan(300);
      return /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/u.exec(JSON.stringify(made.json().data.id ?? made.json().data))![0];
    };
    const listed = async () => (await viewer('?limit=50', token)).json().data.itens.map(({ pedido }: Json) => pedido);
    await asRole('viewer', await profile(true), async () => {
      expect([(await viewer(`/${view.pedido}`, token)).statusCode, (await resolve(view.pedido, true, undefined, token)).statusCode]).toEqual([404, 404]);
      expect(await listed()).not.toContain(view.pedido);
    }, [beto, 'sales']);
    expect(await trail(view.pedido)).toEqual([]);
    await asRole('viewer', await profile(false), async () => {
      expect((await viewer(`/${view.pedido}`, token)).json().data).toMatchObject({ situacao: 'incerto', resumo: 'O conteúdo deste pedido já passou do prazo de guarda.' });
      expect((await resolve(view.pedido, true, undefined, token)).statusCode).toBe(200);
    }, [beto, 'sales']);
  });

  it('K4G: o motivo chega à IA sem documento, telefone, e-mail nem conta; a pessoa lê o que escreveu', async () => {
    const service = serving(ENVIAR);
    const { view } = await lostMail();
    await age(view, 1);
    const reason = 'Falei com o cliente, CPF 529.982.247-25, fone (11) 98888-7777 ou 98888-7777, e-mail cliente@exemplo.test, e ele não recebeu';
    expect((await resolve(view.pedido, false, reason)).json().data.mensagem).toContain('529.982.247-25');
    expect((await viewer(`/${view.pedido}`)).json().data.mensagem).toContain('cliente@exemplo.test');
    const { mensagem } = await service.status(principal(), view.pedido);
    expect(mensagem).toMatch(/Falei com o cliente.*ele não recebeu/u);
    for (const secret of ['529', '982.247', '8888', '7777', 'cliente@exemplo.test']) expect(mensagem).not.toContain(secret);
  });

  it('K4G: a lista continua até o fim, sem pular nem repetir; o pedido com duas respostas na trilha aparece uma vez', async () => {
    onPersonScreen(ENVIAR);
    const made: string[] = [];
    for (let turn = 0; turn < 3; turn += 1) made.push((await lostMail()).view.pedido);
    const walk = async (which: string): Promise<string[]> => {
      const seen: string[] = [];
      let next: string | null = null;
      for (let page = 0; page < 200; page += 1) {
        const { itens, haMais, proxima }: Json = (await viewer(`?situacao=${which}&limit=1${next ? `&depois=${encodeURIComponent(next)}` : ''}`)).json().data;
        seen.push(...itens.map(({ pedido }: Json) => pedido));
        expect(haMais).toBe(proxima !== null);
        if (!proxima) return seen;
        next = proxima;
      }
      throw new Error('a lista não acaba');
    };
    const doubts = await walk('duvida');
    expect(doubts).toEqual(expect.arrayContaining(made));
    expect(new Set(doubts).size).toBe(doubts.length);
    for (const pedido of made) expect((await resolve(pedido, true)).statusCode).toBe(200);
    await rows(`INSERT INTO public.agent_tool_audit_events (id, tenant_id, company_id, operation_id, agent_id, actor_id, request_id, action, outcome, occurred_at)
      SELECT gen_random_uuid(), tenant_id, company_id, operation_id, agent_id, actor_id, 'outra-SINTETICO', action, outcome, occurred_at + interval '1 millisecond' FROM public.agent_tool_audit_events WHERE operation_id::text = $1 AND action = 'connection.operation.resolve_done'`, made[0]);
    const history = await walk('historico');
    expect(history).toEqual(expect.arrayContaining(made));
    expect(new Set(history).size).toBe(history.length);
  });

  it('K4G: o que sai pela fila não sai direto, e o que tem chave só sai depois de registrado aqui', async () => {
    const problems: string[] = [];
    const guardFor = (outside: 'fila' | 'chave') => new RecordGuard(A, [], { untilWrite: true, sendsOut: true, outside, onProblem: (problem, detail) => { problems.push(`${problem}:${detail}`); } });
    for (const outside of ['fila', 'chave'] as const) await expect(guardFor(outside).leaving('prova'), outside).rejects.toMatchObject({ code: 'OPERATION_CARD_INVALID' });
    expect(problems).toEqual(Array(2).fill('terceiro:prova, antes de ficar registrado no DZ23'));
    for (const [outside, left] of [['chave', true], ['fila', false]] as const) {
      const guard = guardFor(outside);
      expect(await underGuard(guard, async (tx) => tx.execute(newParty()))).toBe('gravou');
      if (left) await guard.leaving('prova'); else await expect(guard.leaving('prova')).rejects.toThrow();
      expect(guard.out !== undefined, outside).toBe(left);
    }
  });

  it('K4H C1: a saída trava o pedido e conta o prazo dali; respondido por outra pessoa, ou sem pedido, não sai', async () => {
    const repository = (app.connectionOperations as unknown as { repository: { leave: (scope: object, id: string) => Promise<boolean>; screenFacts: (scope: object, ids: string[]) => Promise<Map<string, Json>>; find: (scope: object, id: string) => Promise<Json> } }).repository;
    const left = (id: string) => rows("SELECT occurred_at FROM public.agent_tool_audit_events WHERE operation_id::text = $1 AND action = 'connection.operation.leaving'", id);
    for (const [status, goes] of [['running', true], ['uncertain', true], ['completed', false], ['failed', false]] as const) {
      const id = await operationIn(status);
      expect([await repository.leave(A, id), (await left(id)).length], status).toEqual([goes, goes ? 1 : 0]);
    }
    expect([await repository.leave(A, randomUUID()), await repository.leave(B, await operationIn('running'))]).toEqual([false, false]);
    // Começou ontem e saiu agora: ainda está em andamento, e ninguém pode dizer que não aconteceu.
    const id = await operationIn('running');
    await age({ pedido: id }, 1);
    expect((await repository.find(A, id)).abandoned).toBe(true);
    expect(await repository.leave(A, id)).toBe(true);
    expect((await repository.find(A, id)).abandoned).toBe(false);
    const until = (await repository.screenFacts(A, [id])).get(id).runningUntil as Date;
    expect(Math.round((until.getTime() - new Date((await left(id))[0].occurred_at).getTime()) / 1_000)).toBe(600);
    expect((await resolve(id, false)).json().error?.code).toBe('OPERATION_NOT_IN_DOUBT');
    // Quem está respondendo segura o pedido: a ação espera, e sai só se ele continuar dela.
    const [other, holder] = [await operationIn('running'), new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL })];
    await holder.connect();
    try {
      await holder.query('begin');
      await holder.query("select set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
      await holder.query('select 1 from public.agent_tool_operations where id::text = $1 for update', [other]);
      await expect(repository.leave(A, other)).rejects.toThrow();
      expect(await left(other)).toEqual([]);
    } finally { await holder.query('rollback'); await holder.end(); }
  });

  it('K4H C1: a primeira gravação valeu, o pedido foi encerrado, e a ação antiga acorda: não sai do DZ23', async () => {
    const id = await operationIn('running');
    const { repository } = app.connectionOperations as unknown as { repository: { leave: (scope: object, id: string) => Promise<boolean> } };
    const guard = new RecordGuard(A, [], { untilWrite: true, sendsOut: true, outside: 'chave', claim: () => repository.leave(A, id) });
    expect(await underGuard(guard, async (tx) => tx.execute(newParty()), id)).toBe('gravou');
    await rows("UPDATE public.agent_tool_operations SET status = 'failed', completed_at = clock_timestamp(), error_code = 'SINTETICO' WHERE id::text = $1", id);
    await expect(guard.leaving('nota fiscal')).rejects.toMatchObject({ code: 'OPERATION_STOPPED' });
    expect([guard.out, guardedStatus(guard, 200)?.status]).toEqual([undefined, 500]);
    expect(await underGuard(guard, async (tx) => tx.execute(newParty()), id)).toBe('OPERATION_STOPPED');
  });

  it('K4G: ponto com fim de linha antigo, ou com cifrão no meio do nome, também é lido como o Postgres lê', async () => {
    const stranger = await party('Leitura SINTETICO');
    for (const [name, steps] of Object.entries({
      retorno: ['savepoint a', newParty(), '-- c\rrollback to a', setNotes(stranger)], acento: ['savepoint "x"', 'savepoint É', newParty(), 'savepoint é', 'rollback to É', setNotes(stranger)], cifrao: ['savepoint a', newParty(), 'select 1 as a$b$; rollback to a; select 2 as c$b$', setNotes(stranger)],
    })) {
      const guard = new RecordGuard(A, []);
      expect(await underGuard(guard, async (tx) => { for (const step of steps) await tx.execute(typeof step === 'string' ? sqlTag.raw(step) : step); }), name).not.toBe('gravou');
      expect([await notes(stranger), guard.wrote], name).toEqual([null, false]);
    }
  });

  it('K4G: o leitor de comandos de transação contra o Postgres de verdade: nenhum texto passa por outra coisa', async () => {
    const client = new Client({ connectionString: process.env.TENANT_DATABASE_INTEGRATION_URL });
    await client.connect();
    const wrong: Json[] = [];
    try {
      for (const text of ['savepoint a', 'SAVEPOINT "a"', 'SavePoint A', '-- c\nsavepoint a', '-- c\rsavepoint a', '-- c\r\nsavepoint a', "select 'savepoint a'", "select 'x''; savepoint a'", "select E'\\'; savepoint a --'", 'select $$; savepoint a$$', 'select $t$ $$ ; savepoint a $t$', 'select $é$ ; savepoint a $é$', 'select 1 as a$b$; savepoint a; select 2 as c$b$', 'select 1 as "x;savepoint a"', '/* /* */ savepoint a */ select 1', '/*/**/*/savepoint a', 'select 1;savepoint a', ';savepoint a', 'savepoint a;', 'savepoint\ta', 'savepoint/**/a', 'savepoint\fa', 'savepoint\u00a0a', 'select 1 as commit', "select N'savepoint'", "select U&'\\0041'; savepoint a", "select b'1'; savepoint a", "select 'a'\n'; savepoint a'", "select e'a'\n'\\'; savepoint a --'", 'select 1 as é$b$; savepoint a; select 2 as c$b$', 'select 1 -- x\r; savepoint a']) {
        await client.query('begin');
        const inDatabase = await client.query(text).then(() => client.query('rollback to a').then(() => 'ponto', () => 'nada'), () => 'erro');
        await client.query('rollback');
        const command = transactionCommand(text) as Json;
        const read = !command ? 'nada' : command.kind === 'desconhecido' ? 'recusado' : command.kind === 'savepoint' && command.name === 'a' ? 'ponto' : command.kind;
        if (inDatabase !== read && read !== 'recusado' && inDatabase !== 'erro') wrong.push({ text, inDatabase, read });
      }
    } finally { await client.end(); }
    expect(wrong).toEqual([]);
  });
});
