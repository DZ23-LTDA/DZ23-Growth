import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { buildApp } from '../api/src/app.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ConnectionOperations } from '../api/src/function-catalog/confirm.service.js';
import { createFunctionDispatcher } from '../api/src/function-catalog/dispatcher.js';
import { DAY_ROWS, guardReason, recordRead } from '../api/src/function-catalog/external-text-guard.js';
import { validEnv } from './helpers/env.js';
import { createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { companyRows, seedPeopleAndPlan } from './helpers/f7-api-v1-real.js';
import { wipeTenant } from './helpers/f7-consultas-dados.js';
import { APROVAR, AVISAR, BAIXAR, CADASTRAR, COM_CHAVE, CONVERTER, FICHAS, GRUPOS, PAGAR, PERFIL, segurarResposta } from './helpers/f7-fichas-acao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance } from 'fastify';
import type { Confirmation } from '../api/src/function-catalog/confirm.service.js';
import type { DispatchPrincipal } from '../api/src/function-catalog/dispatcher.js';
import type * as KeyedRoutes from '../api/src/function-catalog/keyed-routes.js';
import type { OperationView } from '../api/src/function-catalog/outcome.service.js';
import type { FunctionCard } from '../api/src/function-catalog/types.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F7-K4: preparar, confirmar e executar pela conexão, com o app INTEIRO em duas instâncias sobre o mesmo Postgres (papel da aplicação, RLS forçado).
 * As ações são as rotas reais da tela. As fichas são do teste: o catálogo publicado continua sem ação. Dados SINTETICOS, nenhuma rede.
 */
vi.mock('../api/src/function-catalog/keyed-routes.js', async (original) => {
  const { KEYED_ROUTES } = await original<typeof KeyedRoutes>();
  const routes = ['POST /api/sales/documents/:id/convert', 'POST /api/finance/installments/:id/settle', 'POST /api/sales/documents/:id/send-email'];
  return { KEYED_ROUTES: { ...KEYED_ROUTES, ...Object.fromEntries(routes.map((route) => [route, 'idempotencyKey'])) } };
});
vi.setConfig({ testTimeout: 180_000, hookTimeout: 240_000 });
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const API = 'http://localhost:3333/api/v1';
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const sqlOf = (path: string) => readFileSync(new URL(`${path}20270101001210_f7_acoes_conexao.sql`, scripts), 'utf8');
/** F7-FIX-K4 e F7-FIX-K4F: o prazo de guarda dos pedidos e a dúvida antiga mexem na mesma tabela e no mesmo gatilho; na volta, saem antes; na ida, entram depois. */
const keepOf = (path: '' | 'down/') => (path ? ['20270101001250_f7_resolver_duvida_antiga', '20270101001220_f7_guarda_pedidos'] : ['20270101001220_f7_guarda_pedidos', '20270101001250_f7_resolver_duvida_antiga']).map((name) => readFileSync(new URL(`${path}${name}.sql`, scripts), 'utf8')).join('\n');
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
type Who = 'ana' | 'ana2' | 'beto' | 'anaB';

describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL'])('F7-K4: a IA prepara, a pessoa confirma, o servidor executa uma vez', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const connections = {} as Record<Who, string>;
  const tokens = {} as Record<Who, string>;
  const apps: FastifyInstance[] = [];
  const databases: DatabaseService[] = [];
  let A: EstoqueScope;
  let B: EstoqueScope;
  let people: Awaited<ReturnType<typeof seedPeopleAndPlan>>;
  let app: FastifyInstance;
  let one: ConnectionOperations;
  let two: ConnectionOperations;
  let customer = '';
  let product = '';
  let account = '';

  const scopeOf = (who: Who) => (who === 'anaB' ? B : A);
  const userOf = (who: Who) => (who === 'beto' ? people.beto : people.ana);
  const rows = (text: string, ...values: unknown[]) => companyRows(admin, A, text, ...values) as Promise<Json[]>;
  const count = async (table: string, where = 'true') => Number((await rows(`SELECT count(*) AS n FROM public.${table} WHERE tenant_id::text = $1 AND ${where}`, A.tenantId))[0].n);
  const openSession = async (who: Who, minutesAgo = 0) => {
    const scope = scopeOf(who);
    const { id } = await app.sessions.createSession({ userId: userOf(who), tenantId: scope.tenantId, companyIds: [scope.companyId], allowedBusinessUnitIds: [], role: 'tenant_owner', metadata: {}, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    if (minutesAgo > 0) { const real = app.sessions.getSessionById.bind(app.sessions); vi.spyOn(app.sessions, 'getSessionById').mockImplementation(async (wanted) => { const found = await real(wanted); return found && wanted === id ? { ...found, createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() } : found; }); }
    return new SignJWT({ tenantId: scope.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [scope], sessionId: id })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(userOf(who)).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  };
  const connect = async (who: Who) => {
    const [client, id, scope, userId] = [randomUUID(), randomUUID(), scopeOf(who), userOf(who)];
    const pairs = [...GRUPOS, ...['cadastros', 'vendas', 'financeiro', 'fiscal', 'atendimento'].map((area) => `consultar.${area}`)].sort();
    await companyRows(admin, scope, `INSERT INTO public.oauth_clients (id, tenant_id, company_id, kind, client_id, name, redirect_uris, refresh_allowed, created_by) VALUES ($1::uuid, $2, $3, 'cimd', 'https://x.exemplo/' || $1::text, 'Assistente SINTETICO', '["https://x.exemplo/r"]', true, $4)`, client, scope.tenantId, scope.companyId, userId);
    await companyRows(admin, scope, `INSERT INTO public.oauth_grants (id, tenant_id, company_id, user_id, client_ref, client_id, scopes, resource, refresh_allowed, created_by) VALUES ($1, $2, $3, $4, $5::uuid, 'https://x.exemplo/' || $5::text, $7::jsonb, $6, true, $4)`, id, scope.tenantId, scope.companyId, userId, client, API, JSON.stringify(SCOPES));
    await companyRows(admin, scope, 'INSERT INTO public.connection_permissions (id, tenant_id, company_id, grant_id, owner_id, allowed, catalog_version, created_by, updated_by) VALUES ($1, $2, $3, $1, $4, $5, 1, $4, $4)', id, scope.tenantId, scope.companyId, userId, pairs);
    return id;
  };
  const SCOPES = ['consultar', 'cadastrar', 'vender_cobrar', 'fiscal', 'financeiro', 'mensagens', 'configuracoes'].map((group) => `grupo:${group}`) as DispatchPrincipal['scopes'][number][];
  const principal = (who: Who): DispatchPrincipal => ({
    tokenId: 'token-SINTETICO', grantId: connections[who], clientId: 'https://x.exemplo/app', scopes: SCOPES, resource: API, expiresAt: new Date(Date.now() + 600_000), actor: { id: userOf(who) } as never, membershipContext: { ...scopeOf(who) } as never,
  });
  const call = (who: Who, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, token = tokens[who]) => app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
  const create = async (who: Who, url: string, payload: object): Promise<Json> => {
    const answer = await call(who, 'POST', url, { idempotencyKey: `k4-${randomUUID()}`, ...payload });
    expect(answer.statusCode, `${url}: ${answer.body}`).toBeLessThan(300);
    return answer.json().data;
  };
  const quote = async (cents: number, who: Who = 'ana', partyId = customer): Promise<string> => (await create(who, '/api/sales/documents', { kind: 'orcamento', partyId, validUntil: '2027-12-20', items: [{ itemId: product, quantity: '1', unitPriceCents: cents }] })).id;
  const installment = async (cents: number): Promise<string> => {
    await create('ana', '/api/finance/documents', { direction: 'receber', partyId: customer, description: 'Título SINTETICO', competenceDate: '2026-12-01', expectedBankAccountId: account, allocations: [{ categoryId: defaultCategoryId(A, 'vendas_produtos'), amountCents: cents }], installments: [{ dueDate: '2027-12-20', amountCents: cents }] });
    return (await rows('SELECT i.id::text AS id FROM public.fin_installments i JOIN public.fin_documents d ON d.id = i.document_id WHERE d.company_id = $1 ORDER BY d.created_at DESC LIMIT 1', A.companyId))[0].id;
  };
  const caller = () => ({ requestId: `envio-${randomUUID()}` });
  const prepare = (card: FunctionCard, input: object, who: Who = 'ana', key = `chave-${randomUUID()}`, through = one) => through.prepare(principal(who), card.key, input, key, caller());
  const asRead = ({ pedido, resumo, valorCents, previewHash }: OperationView): Confirmation => ({ pedido, resumo, valorCents, previewHash });
  const confirm = (view: OperationView, who: Who = 'ana', over: Partial<Confirmation> = {}, through = one) => through.confirm(principal(who), { ...asRead(view), ...over }, caller());
  const failure = (work: Promise<unknown>) => work.then((value) => { throw new Error(`devia ter falhado: ${JSON.stringify(value).slice(0, 300)}`); }, (error: { code?: string; statusCode?: number; message: string; details?: Json }) => error);
  const touch = (view: OperationView, token = tokens.ana, over: Partial<Confirmation> = {}) => { const { pedido, ...payload } = { ...asRead(view), ...over }; return app.inject({ method: 'POST', url: `/api/connection-operations/${pedido}/confirm`, headers: { authorization: `Bearer ${token}` }, payload }); };
  const toSale = (id: string) => ({ params: { id }, body: { to: 'venda' } });
  const salesOf = (quoteId: string) => count('sales_documents', `kind = 'venda' AND source_document_id::text = '${quoteId}'`);
  const trail = (operation: string) => rows('SELECT action, resource, via_connection_id::text AS conexao, via_client_name AS aplicativo, via_function_key AS funcao FROM public.audit_trail WHERE via_operation_id::text = $1', operation);
  const steps = async (operation: string) => (await rows('SELECT action FROM public.agent_tool_audit_events WHERE operation_id::text = $1 ORDER BY occurred_at', operation)).map(({ action }) => action.replace('connection.operation.', ''));
  /** Só o administrador, com os gatilhos da tabela desligados. F7-FIX-K4B: religa sempre, senão uma falha no meio deixaria os outros testes sem trava. */
  const withoutTriggers = async (table: string, work: () => Promise<unknown>) => {
    await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
    try { await work(); } finally { await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`); }
  };
  /** Como se tivessem passado os minutos. */
  const age = async (operation: string, minutes: number) => {
    await rows(`WITH a AS (UPDATE public.connection_daily_usage SET created_at = created_at - make_interval(mins => ${minutes}) WHERE operation_id::text = $1) SELECT 1`, operation).catch(() => withoutTriggers('connection_daily_usage', () => rows(`UPDATE public.connection_daily_usage SET created_at = created_at - make_interval(mins => ${minutes}) WHERE operation_id::text = $1`, operation)));
    await withoutTriggers('agent_tool_operations', () => rows(`UPDATE public.agent_tool_operations SET created_at = created_at - make_interval(mins => ${minutes}), expires_at = expires_at - make_interval(mins => ${minutes}), started_at = started_at - make_interval(mins => ${minutes}) WHERE id::text = $1`, operation));
  };
  const clean = () => rows('DELETE FROM public.connection_daily_usage WHERE company_id = $1', A.companyId).catch(() => withoutTriggers('connection_daily_usage', () => rows('DELETE FROM public.connection_daily_usage WHERE company_id = $1', A.companyId)));

  beforeAll(async () => {
    await admin.connect();
    [A, B] = (await createTenantWithCompanies(admin, 'f7-k4', 2)).scopes as [EstoqueScope, EstoqueScope];
    people = await seedPeopleAndPlan(admin, A, B);
    for (let index = 0; index < 2; index += 1) {
      const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'development', DATABASE_URL: appUrl, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '60000', DATABASE_STATEMENT_TIMEOUT: '30000', RATE_LIMIT_MAX: '100000' }));
      const database = new DatabaseService(config);
      databases.push(database);
      const built = await buildApp(config, database);
      const real = built.getFunctionCatalog.bind(built);
      Object.assign(built, { getFunctionCatalog: () => { const catalog = real(); return { ...catalog, get: (key: string) => FICHAS.get(key) ?? catalog.get(key) }; } });
      apps.push(built);
      await built.ready();
    }
    app = apps[0]!;
    [one, two] = apps.map((built) => built.connectionOperations) as [ConnectionOperations, ConnectionOperations];
    for (const scope of [A, B]) {
      await companyRows(admin, scope, 'SELECT dz23_private.provision_company_access_presets($1, $2)', scope.tenantId, scope.companyId);
      await databases[0]!.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    }
    for (const who of ['ana', 'ana2', 'beto', 'anaB'] as const) { tokens[who] = await openSession(who); connections[who] = await connect(who); }
    // Serviço: a venda não depende de estoque.
    product = await createCatalogProduct(admin, A, { name: 'Serviço K4', salePrice: '25.00', type: 'servico' });
    customer = (await create('ana', '/api/parties', { kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO' })).id;
    account = (await create('ana', '/api/finance/bank-accounts', { name: 'Banco SINTETICO', kind: 'corrente', openingDate: '2026-11-01', openingBalanceCents: 100_000 })).bankAccount.id;
  });

  afterAll(async () => {
    for (const built of apps) await built.close().catch(() => undefined);
    await admin.query('ROLLBACK').catch(() => undefined);
    const left = A ? await wipeTenant(admin, [A, B]) : [];
    await admin.query('DELETE FROM public.users WHERE id::text = ANY($1::text[])', [Object.values(people ?? {})]).catch(() => undefined);
    for (const database of databases) await database.shutdown().catch(() => undefined);
    await admin.end();
    expect(left).toEqual([]);
  });

  // Um teste que falha no meio não pode deixar a conexão pausada para os outros.
  afterEach(async () => { await rows('UPDATE public.connection_permissions SET paused_at = NULL, paused_by = NULL WHERE company_id = $1 AND paused_at IS NOT NULL', A.companyId); });

  it('nada abriu: o catálogo publicado não tem ação, e a ficha de prova não existe fora do teste', () => {
    const { cards } = app.getFunctionCatalog();
    expect(cards.length).toBeGreaterThan(100);
    expect(cards.filter(({ risk }) => !risk.startsWith('leitura'))).toEqual([]);
    expect(cards.some(({ key }) => FICHAS.has(key))).toBe(false);
  });

  it('preparar não muda nada na empresa, e o pedido fica cifrado', async () => {
    const id = await quote(12_345);
    const tables = ['sales_documents', 'fin_documents', 'parties', 'audit_trail', 'connection_daily_usage'];
    const counts = async () => { const found: number[] = []; for (const table of tables) found.push(await count(table)); return found; };
    const before = await counts();
    const view = await prepare(CONVERTER, toSale(id));
    expect(await counts()).toEqual(before);
    expect(view).toMatchObject({ situacao: 'aguardando', valorCents: 12_345, desfaz: true, comoDesfazer: 'Cancele a venda.' });
    // F7-FIX-K4 (achado 1): depois da frase da ficha, o servidor escreve cada campo enviado.
    expect(view.resumo).toMatch(/em venda de R\$ 123,45\. Dados enviados: Transformar em: "venda"\.$/u);
    const [stored] = await rows('SELECT * FROM public.agent_tool_operations WHERE id::text = $1', view.pedido);
    expect(JSON.stringify(stored)).not.toContain('123,45');
    expect(stored).toMatchObject({ connection_id: connections.ana, agent_id: connections.ana, function_key: CONVERTER.key, amount_cents: '12345', status: 'pending_approval' });
    expect(new Date(stored.expires_at).getTime() - new Date(stored.created_at).getTime()).toBe(600_000);
  });

  it('VENDAS: confirma e executa a rota da tela, com a origem gravada; repetir devolve o mesmo resultado', async () => {
    const id = await quote(10_000);
    const key = `chave-${randomUUID()}`;
    const view = await prepare(CONVERTER, toSale(id), 'ana', key);
    expect((await prepare(CONVERTER, toSale(id), 'ana', key)).pedido).toBe(view.pedido);
    expect(await failure(prepare(CONVERTER, { params: { id }, body: { to: 'pedido' } }, 'ana', key))).toMatchObject({ code: 'OPERATION_KEY_REUSED' });
    const done = await confirm(view);
    expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'concluida', resultado: { status: 200 } });
    expect(await confirm(view)).toEqual(done);
    expect(await one.status(principal('ana'), view.pedido)).toEqual(done);
    expect(await salesOf(id)).toBe(1);
    const origins = await trail(view.pedido);
    expect(origins.length).toBeGreaterThan(0);
    expect(origins.every((row) => row.conexao === connections.ana && row.aplicativo === 'Assistente SINTETICO' && row.funcao === CONVERTER.key)).toBe(true);
    expect(await steps(view.pedido)).toEqual(['prepare', 'confirm', 'effect', 'result']);
  });

  it('FINANCEIRO: a baixa entra uma vez, com valor, conta e origem certos', async () => {
    const id = await installment(7_531);
    const input = { params: { id }, body: { paidOn: '2026-12-15', bankAccountId: account, method: 'pix' } };
    const view = await prepare(BAIXAR, input);
    expect(view).toMatchObject({ situacao: 'aguardando', valorCents: 7_531 });
    const done = await confirm(view);
    expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'concluida' });
    await confirm(view);
    expect(await rows('SELECT total_cents::text AS cents, bank_account_id::text AS conta FROM public.fin_settlements WHERE installment_id::text = $1', id)).toEqual([{ cents: '7531', conta: account }]);
    expect((await trail(view.pedido)).length).toBeGreaterThan(0);
  });

  it('CADASTROS: a pessoa é criada uma vez; pedido igual em 24 horas avisa a hora', async () => {
    const body = { kind: 'pf', roles: ['customer'], name: 'Pessoa "K4"\u202E SINTETICO' };
    const view = await prepare(CADASTRAR, { body });
    expect(view).toMatchObject({ resumo: 'Cadastrar "Pessoa \'K4\' SINTETICO". Dados enviados: Tipo de pessoa: "pf"; Papel 1: "customer"; Nome: "Pessoa \'K4\' SINTETICO".', valorCents: null });
    const done = await confirm(view);
    expect(done, JSON.stringify(done)).toMatchObject({ situacao: 'concluida' });
    const again = await prepare(CADASTRAR, { body });
    expect(again.resumo).toMatch(/^Atenção: igual ao que foi feito às \d{2}:\d{2}\. Cadastrar /u);
    expect(await count('parties', "name LIKE 'Pessoa \"K4\"%'")).toBe(1);
  });

  it('confirmação exata: uma letra, um centavo, outro código, o mesmo envio do preparo, tudo recusado e nada feito', async () => {
    const id = await quote(3_000);
    const view = await prepare(CONVERTER, toSale(id));
    for (const over of [{ resumo: `${view.resumo} ` }, { resumo: view.resumo.replace('T', 't') }, { valorCents: 3_001 }, { valorCents: null }, { previewHash: 'a'.repeat(64) }]) expect(await failure(confirm(view, 'ana', over)), JSON.stringify(over)).toMatchObject({ code: 'OPERATION_CONFIRMATION_MISMATCH', statusCode: 409 });
    const requestId = 'mesmo-envio';
    const together = await one.prepare(principal('ana'), CONVERTER.key, toSale(id), 'mesmo-envio-1', { requestId });
    expect(await failure(one.confirm(principal('ana'), asRead(together), { requestId }))).toMatchObject({ code: 'OPERATION_SAME_REQUEST' });
    expect(await salesOf(id)).toBe(0);
    expect(await confirm(view)).toMatchObject({ situacao: 'concluida' });
  });

  it('outra conexão da mesma pessoa, outra pessoa e outra empresa: não encontrado, igual ao que não existe', async () => {
    const view = await prepare(CONVERTER, toSale(await quote(3_000)));
    const missing = await failure(one.status(principal('ana'), randomUUID()));
    for (const who of ['ana2', 'beto', 'anaB'] as const) for (const work of [() => confirm(view, who), () => one.status(principal(who), view.pedido), () => one.cancel(principal(who), view.pedido, caller())]) {
      const error = await failure(work());
      expect([error.code, error.statusCode, error.message]).toEqual([missing.code, 404, missing.message]);
    }
    for (const token of [tokens.beto, tokens.anaB]) for (const answer of [await call('ana', 'GET', `/api/connection-operations/${view.pedido}`, undefined, token), await touch(view, token)]) expect(answer.statusCode).toBe(404);
  });

  it('o preço mudou: nada é feito e volta a prévia nova, que confirma', async () => {
    const id = await quote(5_000);
    const view = await prepare(CONVERTER, toSale(id));
    const { version } = (await call('ana', 'GET', `/api/sales/documents/${id}`)).json().data;
    const edited = await call('ana', 'PATCH', `/api/sales/documents/${id}`, { version, items: [{ itemId: product, quantity: '1', unitPriceCents: 6_000 }] });
    expect(edited.statusCode, edited.body).toBe(200);
    const answer = await confirm(view);
    expect(answer).toMatchObject({ situacao: 'mudou', novoPedido: { situacao: 'aguardando', valorCents: 6_000 } });
    expect(answer.mudancas![0]).toBe('O valor era R$ 50,00 e agora é R$ 60,00.');
    expect(await salesOf(id)).toBe(0);
    expect(await confirm(view)).toMatchObject({ situacao: 'cancelado' });
    expect(await confirm(answer.novoPedido!)).toMatchObject({ situacao: 'concluida', valorCents: 6_000 });
    expect(await salesOf(id)).toBe(1);
  });

  it('o que vale é a hora da execução: grupo desligado, pausa, desligamento geral e pessoa sem acesso recusam', async () => {
    const id = await quote(3_000);
    const set = (column: string, value: string) => rows(`UPDATE public.connection_permissions SET ${column} = ${value} WHERE id::text = $1`, connections.ana);
    const [{ allowed }] = await rows('SELECT allowed FROM public.connection_permissions WHERE id::text = $1', connections.ana);
    const blocks: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ['funcao_nao_ligada', () => rows("UPDATE public.connection_permissions SET allowed = array_remove(allowed, 'vender_cobrar.vendas') WHERE id::text = $1", connections.ana), () => rows('UPDATE public.connection_permissions SET allowed = $2 WHERE id::text = $1', connections.ana, allowed)],
      ['conexao_pausada', () => set('paused_at', 'now(), paused_by = owner_id'), () => set('paused_at', 'NULL, paused_by = NULL')],
      ['desligamento_geral', () => rows("INSERT INTO public.agent_tool_kill_switches (id, tenant_id, company_id, disabled, reason, changed_by, changed_at) VALUES (gen_random_uuid(), $1, $2, true, 'SINTETICO', 'teste', now())", A.tenantId, A.companyId), () => rows('UPDATE public.agent_tool_kill_switches SET disabled = false WHERE company_id = $1', A.companyId)],
    ];
    const view = await prepare(CONVERTER, toSale(id));
    for (const [reason, block, unblock] of blocks) {
      await block();
      expect(await failure(confirm(view)), reason).toMatchObject({ code: 'OPERATION_CONNECTION_REFUSED', details: { motivo: reason } });
      expect(await failure(one.status(principal('ana'), view.pedido)), reason).toMatchObject({ code: 'OPERATION_CONNECTION_REFUSED' });
      expect((await touch(view)).statusCode, reason).toBe(403);
      await unblock();
    }
    // A pausa que chega DEPOIS de a prévia ser refeita: quem confere é a transação que começa a execução.
    const drafts = (one as unknown as { drafts: { build: (...args: unknown[]) => Promise<unknown> } }).drafts;
    const build = drafts.build.bind(drafts);
    const spy = vi.spyOn(drafts, 'build').mockImplementationOnce(async (...args) => { const draft = await build(...args); await set('paused_at', 'now(), paused_by = owner_id'); return draft; });
    expect(await failure(confirm(view))).toMatchObject({ details: { motivo: 'conexao_pausada' } });
    expect(spy).toHaveBeenCalledOnce();
    await set('paused_at', 'NULL, paused_by = NULL');

    // O perfil da pessoa, lido de novo: Beto deixa de vender.
    const own = (await create('beto', '/api/parties', { kind: 'pj', roles: ['customer'], name: 'Cliente do Beto SINTETICO' })).id;
    const betos = await quote(3_000, 'beto', own);
    const his = await prepare(CONVERTER, toSale(betos), 'beto');
    await rows("UPDATE public.company_memberships SET role = 'viewer', access_profile_id = NULL WHERE user_id::text = $1", people.beto);
    expect([403, 404]).toContain((await failure(confirm(his, 'beto'))).statusCode);
    await rows("UPDATE public.company_memberships SET status = 'suspended' WHERE user_id::text = $1", people.beto);
    expect((await failure(confirm(his, 'beto'))).statusCode).toBeGreaterThanOrEqual(401);
    await rows("UPDATE public.company_memberships SET role = 'sales', status = 'active' WHERE user_id::text = $1", people.beto);
    expect([await salesOf(id), await salesOf(betos)]).toEqual([0, 0]);
    expect(await confirm(view)).toMatchObject({ situacao: 'concluida' });
  });

  it('conexão desligada depois do preparo: não confirma, não consulta e não termina nem na tela', async () => {
    const id = await quote(3_000);
    const gone = { ...principal('ana'), grantId: await connect('ana') };
    const view = await one.prepare(gone, CONVERTER.key, toSale(id), `chave-${randomUUID()}`, caller());
    await rows("UPDATE public.oauth_grants SET revoked_at = now(), revoked_reason = 'pela_pessoa' WHERE id::text = $1", gone.grantId);
    for (const work of [() => one.confirm(gone, asRead(view), caller()), () => one.status(gone, view.pedido), () => one.cancel(gone, view.pedido, caller())]) expect(await failure(work())).toMatchObject({ code: 'OPERATION_CONNECTION_REFUSED', details: { motivo: 'conexao_encerrada' } });
    expect((await touch(view)).statusCode).toBe(403);
    expect(await salesOf(id)).toBe(0);
  });

  it('20 confirmações juntas, em duas instâncias: uma venda, um gasto, e as 20 recebem o mesmo resultado', async () => {
    await clean();
    const id = await quote(4_000);
    const view = await prepare(CONVERTER, toSale(id));
    const answers = await Promise.all(Array.from({ length: 20 }, (_item, index) => confirm(view, 'ana', {}, index % 2 === 0 ? one : two)));
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size, JSON.stringify(answers.map(({ situacao }) => situacao))).toBe(1);
    expect(answers[0]).toMatchObject({ situacao: 'concluida' });
    expect(await salesOf(id)).toBe(1);
    expect(await rows('SELECT amount_cents::text AS cents, status FROM public.connection_daily_usage WHERE company_id = $1', A.companyId)).toEqual([{ cents: '4000', status: 'concluida' }]);
  });

  it('o limite do dia soma as duas instâncias: de 8 vendas de R$ 4.000 juntas, 5 acontecem e 3 vão para a tela', async () => {
    await clean();
    const views = [];
    for (let index = 0; index < 8; index += 1) views.push(await prepare(CONVERTER, toSale(await quote(400_000))));
    const answers = await Promise.all(views.map((view, index) => confirm(view, 'ana', {}, index % 2 === 0 ? one : two)));
    expect(answers.map(({ situacao }) => situacao).sort()).toEqual([...Array(5).fill('concluida'), ...Array(3).fill('precisa_toque')]);
    expect(await rows('SELECT sum(amount_cents)::text AS total FROM public.connection_daily_usage WHERE company_id = $1', A.companyId)).toEqual([{ total: '2000000' }]);
    await clean();
  });

  it('R$ 5.000,00 passa; R$ 5.000,01 só com o toque da mesma pessoa, com sessão, sem gastar o limite da conexão', async () => {
    await clean();
    expect(await prepare(CONVERTER, toSale(await quote(500_000)))).toMatchObject({ situacao: 'aguardando' });
    const id = await quote(500_001);
    const view = await prepare(CONVERTER, toSale(id));
    expect(view).toMatchObject({ situacao: 'precisa_toque', link: `http://localhost:5173/confirmar/${view.pedido}` });
    expect(view.mensagem).toContain('limite por ação');
    expect(await confirm(view)).toMatchObject({ situacao: 'precisa_toque' });
    expect(await salesOf(id)).toBe(0);

    const url = `/api/connection-operations/${view.pedido}`;
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `${url}/confirm`, headers: { authorization: 'Bearer dz23at_token-de-conexao-SINTETICO' }, payload: {} })).statusCode).toBe(401);
    const shown = await call('ana', 'GET', url);
    expect(shown.json().data).toMatchObject({ pedido: view.pedido, resumo: view.resumo, valorCents: 500_001, conexao: 'Assistente SINTETICO' });
    expect((await touch(view, tokens.ana, { valorCents: 500_000 })).statusCode).toBe(409);

    const answers = await Promise.all([touch(view), touch(view), touch(view)]);
    expect(answers.map(({ statusCode }) => statusCode), answers[0]!.body).toEqual([200, 200, 200]);
    expect(answers.map((answer) => answer.json().data.situacao)).toEqual(['concluida', 'concluida', 'concluida']);
    expect(await salesOf(id)).toBe(1);
    expect(await count('connection_daily_usage')).toBe(0);
    const origins = await trail(view.pedido);
    expect(origins.length).toBeGreaterThan(0);
    expect(origins.every((row) => row.conexao === connections.ana && row.funcao === CONVERTER.key)).toBe(true);
    expect(await steps(view.pedido)).toEqual(['prepare', 'confirm', 'touch', 'effect', 'result']);
    // O `confirm` é a tentativa com um centavo a menos: recusada, e na trilha.
    expect(await rows("SELECT outcome, error_code FROM public.agent_tool_audit_events WHERE operation_id::text = $1 AND action = 'connection.operation.confirm'", view.pedido)).toEqual([{ outcome: 'rejected', error_code: 'OPERATION_CONFIRMATION_MISMATCH' }]);
    expect(await one.status(principal('ana'), view.pedido)).toMatchObject({ situacao: 'concluida' });
  });

  it('dinheiro para fora, acesso e aprovação: a conexão só prepara; acesso ainda pede entrada recente', async () => {
    // F7-FIX-K4B: o lote precisa existir. Antes o teste preparava com um código qualquer, e o serviço aceitava registro que não existe.
    const lot = async (number: number) => {
      const id = randomUUID();
      await rows(`INSERT INTO public.fin_payment_batches (id, tenant_id, company_id, number, bank_account_id, scheduled_for, total_cents, items_count, items_hash, required_approvals, items_updated_by, idempotency_key, created_by)
        VALUES ($1, $2, $3, $4, $5, '2026-12-20', 1000, 1, $6, 1, $7, $8, $7)`, id, A.tenantId, A.companyId, number, account, 'a'.repeat(64), people.ana, `lote-${id}`);
      return { params: { id } };
    };
    for (const [card, input] of [[PAGAR, await lot(9001)], [APROVAR, await lot(9002)], [PERFIL, { body: { name: 'x SINTETICO', grants: [], scopes: {} } }]] as const) {
      const view = await prepare(card, input);
      expect(view, card.key).toMatchObject({ situacao: 'precisa_toque' });
      expect(await confirm(view), card.key).toMatchObject({ situacao: 'precisa_toque' });
      expect(await steps(view.pedido), card.key).toEqual(['prepare']);
    }
    const [{ grants }] = await rows("SELECT grants FROM public.access_profiles WHERE company_id = $1 AND preset_key = 'estoquista'", A.companyId).catch(() => [{ grants: [] }]);
    const view = await prepare(PERFIL, { body: { name: 'Perfil K4 SINTETICO', grants: Array.isArray(grants) ? grants : [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } });
    const old = await touch(view, await openSession('ana', 16));
    expect([old.statusCode, old.json().error.code]).toEqual([403, 'OPERATION_SESSION_NOT_RECENT']);
    const done = await touch(view);
    expect(done.json().data, done.body).toMatchObject({ situacao: 'concluida' });
    expect(await count('access_profiles', "name = 'Perfil K4 SINTETICO'")).toBe(1);
    // A conexão fica sabendo que terminou, e não recebe a resposta de uma mudança de acesso.
    expect((await one.status(principal('ana'), view.pedido)).resultado).toMatchObject({ dados: null });
  });

  it('a tela recusou: falhou, com o motivo dela, e o limite volta', async () => {
    await clean();
    const view = await prepare(BAIXAR, { params: { id: await installment(1_000) }, body: { paidOn: '2026-12-15', bankAccountId: randomUUID(), method: 'pix' } });
    const done = await confirm(view);
    expect(done).toMatchObject({ situacao: 'falhou' });
    expect(done.mensagem.length).toBeGreaterThan('Não foi feito.'.length);
    expect(await confirm(view)).toMatchObject({ situacao: 'falhou' });
    expect(await rows('SELECT status FROM public.connection_daily_usage WHERE company_id = $1', A.companyId)).toEqual([{ status: 'devolvida' }]);
  });

  it('cancelar e vencer: nada roda depois', async () => {
    const id = await quote(3_000);
    const canceled = await prepare(CONVERTER, toSale(id));
    expect(await one.cancel(principal('ana'), canceled.pedido, caller())).toMatchObject({ situacao: 'cancelado' });
    expect(await confirm(canceled)).toMatchObject({ situacao: 'cancelado' });
    const late = await prepare(CONVERTER, toSale(id));
    await age(late.pedido, 10);
    expect(await one.status(principal('ana'), late.pedido)).toMatchObject({ situacao: 'expirado' });
    expect(await confirm(late)).toMatchObject({ situacao: 'expirado' });
    expect((await touch(late)).json().data).toMatchObject({ situacao: 'expirado' });
    expect(await salesOf(id)).toBe(0);
  });

  it('o processo cai depois de a rota gravar: em andamento, depois incerto, só consulta e nenhuma repetição', async () => {
    await clean();
    const id = await quote(9_000);
    const sale = await prepare(CONVERTER, toSale(id));
    const party = await prepare(CADASTRAR, { body: { kind: 'pf', roles: ['customer'], name: 'Queda SINTETICO' } });
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./helpers/f7-confirmacao-processo.ts', import.meta.url))], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, F7_K4_DATABASE_URL: appUrl, F7_K4_PEDIDOS: JSON.stringify({ principal: principal('ana'), confirmacoes: [asRead(sale), asRead(party)] }) },
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    const closed = new Promise((resolve) => child.once('close', resolve));
    await vi.waitFor(() => { if (output.split('\nGRAVOU\n').length < 3) throw new Error(`esperando: ${output.slice(-1500)}`); }, { timeout: 120_000, interval: 100 });
    child.kill('SIGKILL');
    await closed;
    const made = async () => [await salesOf(id), await count('parties', "name = 'Queda SINTETICO'")];
    expect(await made()).toEqual([1, 1]);

    const hurried = new ConnectionOperations(app, { cardOf: (key) => FICHAS.get(key), keyedRoutes: COM_CHAVE, waitMs: 500 });
    expect(await hurried.confirm(principal('ana'), asRead(sale), caller())).toMatchObject({ situacao: 'em_andamento' });
    for (const { pedido } of [sale, party]) await age(pedido, 11);
    // Confirmar de novo não executa nem consulta: diz que está incerto.
    expect(await confirm(party)).toMatchObject({ situacao: 'incerto' });
    expect(await one.status(principal('ana'), party.pedido)).toMatchObject({ situacao: 'incerto' });
    expect((await rows('SELECT status FROM public.agent_tool_operations WHERE id::text = $1', party.pedido))[0].status).toBe('uncertain');
    expect(await confirm(party)).toMatchObject({ situacao: 'incerto' });
    // A venda tem onde consultar: o orçamento virou venda.
    expect(await one.status(principal('ana'), sale.pedido)).toMatchObject({ situacao: 'concluida' });
    expect(await confirm(sale)).toMatchObject({ situacao: 'concluida' });
    expect(await made()).toEqual([1, 1]);
    // O gasto do que ficou incerto não volta.
    expect((await rows('SELECT status FROM public.connection_daily_usage WHERE operation_id::text = $1', party.pedido))[0].status).not.toBe('devolvida');
  });

  it('tempo esgotado no meio: incerto; "não aconteceu" só vale depois que ninguém mais pode estar rodando', async () => {
    await clean();
    const id = await quote(2_000);
    const never: FunctionCard = { ...CONVERTER, outcome: { route: CONVERTER.outcome!.route, judge: () => 'nao_aconteceu' } };
    const slow = new ConnectionOperations(app, { cardOf: () => never, keyedRoutes: COM_CHAVE, timeoutMs: 3_000 });
    const view = await slow.prepare(principal('ana'), never.key, toSale(id), `chave-${randomUUID()}`, caller());
    const held = segurarResposta(app, never);
    expect(await slow.confirm(principal('ana'), asRead(view), caller())).toMatchObject({ situacao: 'incerto' });
    held.mockRestore();
    expect(await slow.status(principal('ana'), view.pedido)).toMatchObject({ situacao: 'incerto' });
    await vi.waitFor(async () => { expect(await salesOf(id)).toBe(1); }, { timeout: 20_000 });
    expect(await one.status(principal('ana'), view.pedido)).toMatchObject({ situacao: 'concluida' });
    expect(await salesOf(id)).toBe(1);
  });

  it('sem vaga: a resposta diz que nada foi feito, e outro pedido funciona', async () => {
    const id = await quote(2_000);
    const view = await prepare(CONVERTER, toSale(id));
    const { dispatcher } = one as unknown as { dispatcher: ReturnType<typeof createFunctionDispatcher> };
    const full = createFunctionDispatcher(app, { cardOf: (key) => FICHAS.get(key), keyedRoutes: COM_CHAVE, maxPerConnection: 0 });
    vi.spyOn(dispatcher, 'dispatch').mockImplementationOnce((request) => full.dispatch(request));
    const answer = await confirm(view);
    expect(answer).toMatchObject({ situacao: 'falhou' });
    expect(answer.mensagem).toContain('Há pedidos demais em andamento');
    expect(await salesOf(id)).toBe(0);
    expect(await confirm(await prepare(CONVERTER, toSale(id)))).toMatchObject({ situacao: 'concluida' });
  });

  it('T5 a T7: contato solto recusado; contato mexido pela conexão e texto de fora mandam a mensagem para a tela', async () => {
    const mail = async (partyId: string, extra = {}) => prepare(AVISAR, { params: { id: await quote(1_000, 'ana', partyId) }, body: { message: 'Segue.', ...extra } });
    expect(await mail(customer)).toMatchObject({ situacao: 'aguardando' });
    expect(await failure(mail(customer, { to: 'golpe@exemplo.test' }))).toMatchObject({ code: 'OPERATION_INPUT_INVALID' });

    const made = await prepare(CADASTRAR, { body: { kind: 'pf', roles: ['customer'], name: 'Contato novo SINTETICO', email: 'novo@exemplo.test' } });
    const done = await confirm(made);
    const fresh = done.resultado!.dados as Json;
    const touched = await mail((fresh.data ?? fresh).id);
    expect(touched).toMatchObject({ situacao: 'precisa_toque' });
    expect(touched.mensagem).toContain('há menos de 24 horas');

    const waiting = await mail(customer);
    const dispatcher = createFunctionDispatcher(app, { cardOf: (key) => app.getFunctionCatalog().get(key) });
    const reading = app.getFunctionCatalog().cards.find(({ route }) => route === 'GET /api/fiscal/v2/received')!;
    await dispatcher.dispatch({ principal: principal('ana'), card: reading, input: {}, signal: new AbortController().signal });
    expect(await rows('SELECT source, foreign_text_at IS NOT NULL AS fora FROM public.connection_reads WHERE connection_id::text = $1', connections.ana)).toEqual([{ source: 'geral', fora: true }]);
    // Já estava preparada: a trava vale na confirmação.
    expect(await confirm(waiting)).toMatchObject({ situacao: 'precisa_toque' });
    expect((await mail(customer)).mensagem).toContain('gente de fora');
    // Vender não fala com ninguém: segue livre. E a outra conexão não leu nada.
    expect(await prepare(CONVERTER, toSale(await quote(1_000)))).toMatchObject({ situacao: 'aguardando' });
    expect(await prepare(AVISAR, { params: { id: await quote(1_000) }, body: {} }, 'ana2')).toMatchObject({ situacao: 'aguardando' });
  });

  it('T7: responder à conversa lida é livre; escrever para outra, não. T9: o teto do dia corta a leitura', async () => {
    const ref = { ...A, connectionId: connections.ana2 };
    const [first, second] = [randomUUID(), randomUUID()];
    const inScope = <T>(work: (tx: never) => Promise<T>) => databases[0]!.withTenantScope(A, work as never) as Promise<T>;
    expect(await recordRead(inScope as never, ref, { rows: 3, source: `conversa:${first}` })).toBe(true);
    const reply: FunctionCard = { ...AVISAR, route: 'POST /api/inbox/conversations/:id/messages' };
    const reason = (id: string) => inScope((tx) => guardReason(tx, ref, { card: reply, input: { params: { id } }, before: null, recipients: [], records: [{ table: 'parties', id: randomUUID() }] })); // F7-FIX-K4: ação que alcança alguém diz quem.
    expect([await reason(first), await reason(second)]).toEqual([null, 'texto_de_fora']);
    // F7-FIX-K4: a marca não volta no tempo nem para o teste; só o dono da tabela, com a trava desligada, simula a passagem de meia hora.
    await withoutTriggers('connection_reads', () => rows("UPDATE public.connection_reads SET foreign_text_at = now() - interval '31 minutes' WHERE connection_id::text = $1", connections.ana2));
    expect(await reason(second)).toBeNull();

    await rows("UPDATE public.connection_reads SET rows_read = $2 WHERE connection_id::text = $1 AND source = 'geral'", connections.ana2, DAY_ROWS - 1);
    const together = await Promise.all(Array.from({ length: 5 }, () => recordRead(inScope as never, ref, { rows: 1, source: null })));
    expect(together.filter(Boolean)).toHaveLength(1);
    const dispatcher = createFunctionDispatcher(app, { cardOf: (key) => app.getFunctionCatalog().get(key) });
    const card = app.getFunctionCatalog().get('cadastros.pessoas')!;
    expect(await failure(dispatcher.dispatch({ principal: principal('ana2'), card, input: { query: { role: 'customer' } }, signal: new AbortController().signal }))).toMatchObject({ code: 'FUNCTION_CONNECTION_REFUSED', reason: 'leituras_do_dia' });
  });

  it('a C5 não vê o pedido da conexão: não lista, não acha e não aprova por lá', async () => {
    const view = await prepare(CONVERTER, toSale(await quote(3_000)));
    const listed = await call('ana', 'GET', '/api/agent-tool-operations');
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.body).not.toContain(view.pedido);
    expect((await call('ana', 'POST', `/api/agent-tool-operations/${view.pedido}/approve`, { previewHash: view.previewHash })).statusCode).toBe(404);
    // Com o código de uma conexão, aprovar pedido alheio não passa nem da porta.
    for (const url of [`/api/agent-tool-operations/${view.pedido}/approve`, `/api/connection-operations/${view.pedido}/confirm`]) expect((await call('ana', 'POST', url, asRead(view), 'dz23at_token-de-conexao-SINTETICO')).statusCode, url).toBe(401);
  });

  it('o banco segura sozinho: conteúdo fixo, sem volta, sem apagar, e a empresa B não vê', async () => {
    const view = await prepare(CONVERTER, toSale(await quote(3_000)));
    const asApp = async (scope: EstoqueScope, text: string) => {
      const client = new Client({ connectionString: appUrl });
      await client.connect();
      try { return (await companyRows(client, scope, text)).length; } catch (error) { return (error as { code: string }).code; } finally { await client.end(); }
    };
    const where = `WHERE id::text = '${view.pedido}'`;
    for (const change of ["payload_hash = repeat('a', 64)", 'amount_cents = 1', "expires_at = expires_at + interval '1 minute'", "requested_by = 'outra'", "status = 'completed'", "status = 'approved'"]) expect(await asApp(A, `UPDATE public.agent_tool_operations SET ${change} ${where}`), change).toBe('23514');
    expect(await asApp(A, `DELETE FROM public.agent_tool_operations ${where}`)).toBe('42501');
    expect(await asApp(A, 'DELETE FROM public.connection_reads')).toBe('42501');
    expect([await asApp(A, `SELECT 1 FROM public.agent_tool_operations ${where}`), await asApp(B, `SELECT 1 FROM public.agent_tool_operations ${where}`), await asApp(B, 'SELECT 1 FROM public.connection_reads')]).toEqual([1, 0, 0]);
    expect(await asApp(B, `INSERT INTO public.connection_reads (tenant_id, company_id, connection_id, business_date, source) VALUES ('${A.tenantId}', '${A.companyId}', '${connections.ana}', '2026-12-01', 'geral')`)).toBe('42501');
    expect(await asApp(B, `INSERT INTO public.connection_reads (tenant_id, company_id, connection_id, business_date, source) VALUES ('${B.tenantId}', '${B.companyId}', '${connections.ana}', '2026-12-01', 'geral')`)).toBe('23503');
  });

  it('a volta da migração recusa com dado e fora de transação', async () => {
    await expect(admin.query(sqlOf('down/'))).rejects.toThrow(/DOWN_NOT_IN_TRANSACTION|DOWN_COM_DADOS/u);
    await admin.query('ROLLBACK').catch(() => undefined);
    await admin.query('BEGIN');
    await expect(admin.query(sqlOf('down/'))).rejects.toThrow('DZ23_F7_ACOES_CONEXAO_DOWN_COM_DADOS');
    await admin.query('ROLLBACK');
  });
});

describeWithIntegrationDatabase(['TENANT_MIGRATION_DATABASE_INTEGRATION_URL'])('F7-K4: a migração vai, volta e vai de novo', () => {
  it('up, down e up deixam o mesmo esquema', async () => {
    const admin = new Client({ connectionString: migrationUrl });
    await admin.connect();
    const shape = async () => (await admin.query(`SELECT (SELECT pg_catalog.string_agg(column_name || ':' || data_type || ':' || is_nullable, ',' ORDER BY column_name) FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('agent_tool_operations', 'connection_reads')) AS colunas,
      (SELECT pg_catalog.string_agg(conname || pg_catalog.pg_get_constraintdef(oid), ',' ORDER BY conname) FROM pg_catalog.pg_constraint WHERE conrelid IN (pg_catalog.to_regclass('public.agent_tool_operations'), pg_catalog.to_regclass('public.connection_reads'))) AS regras,
      (SELECT pg_catalog.string_agg(pg_catalog.pg_get_triggerdef(oid), ',' ORDER BY tgname) FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.agent_tool_operations'::regclass AND NOT tgisinternal) AS gatilhos,
      pg_catalog.has_table_privilege('dz23_app', 'public.agent_tool_operations', 'DELETE') AS apaga`)).rows[0];
    const run = async (sql: string) => { await admin.query('BEGIN'); try { await admin.query(sql); await admin.query('COMMIT'); } catch (error) { await admin.query('ROLLBACK'); throw error; } };
    try {
      const before = await shape();
      expect(before.apaga).toBe(false);
      await run(keepOf('down/'));
      await run(sqlOf('down/'));
      const middle = await shape();
      expect(middle.apaga).toBe(true);
      expect(middle.colunas).not.toContain('connection_id');
      await run(sqlOf(''));
      await run(keepOf(''));
      expect(await shape()).toEqual(before);
    } finally { await admin.end(); }
  });
});
