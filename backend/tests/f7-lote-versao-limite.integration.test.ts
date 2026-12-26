import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { buildApp } from '../api/src/app.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { reserveUsage, settleUsage } from '../api/src/connection-permissions/usage.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { OPERATIONS_JOBS } from '../api/src/scheduler/operations-jobs.js';
import { validEnv } from './helpers/env.js';
import { createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { companyRows, seedPeopleAndPlan } from './helpers/f7-api-v1-real.js';
import { wipeTenant } from './helpers/f7-consultas-dados.js';
import { CADASTRAR, GRUPOS } from './helpers/f7-fichas-acao.js';
import { COM_VERSAO, CONTRATO, RECORRENCIA, TABELA } from './helpers/f7-fichas-versao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance } from 'fastify';
import type { DispatchPrincipal } from '../api/src/function-catalog/dispatcher.js';
import type { OperationView } from '../api/src/function-catalog/outcome.service.js';
import type { FunctionCard } from '../api/src/function-catalog/types.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F7-LOTE-IA, parte 2, no app inteiro sobre o Postgres (papel da aplicação, RLS forçado): a ação que muda valor leva a versão que a prévia leu, e a
 * reserva de um processo que caiu é acertada pela rotina. Fichas só do teste, dados SINTETICOS, nenhuma rede.
 */
vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 });
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL'])('F7-LOTE-IA: versão e limite no Postgres', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;
  let app: FastifyInstance;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let ana = '';
  let session = '';
  let connection = '';
  let customer = '';
  let product = '';
  /** A ficha que vale no teste em curso. */
  let cards: ReadonlyMap<string, FunctionCard> = COM_VERSAO;

  const rows = (text: string, ...values: unknown[]) => companyRows(admin, A, text, ...values) as Promise<Json[]>;
  const screen = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: object) => {
    const answer = await app.inject({ method, url, headers: { authorization: `Bearer ${session}` }, ...(payload ? { payload } : {}) });
    return { status: answer.statusCode, text: answer.body, ...(answer.json() as { data: Json; error?: { code: string; details?: Json } }) };
  };
  /** Tabela de preço e recorrência vêm dentro do próprio nome. */
  const recordOf = (data: Json): Json => data.priceList ?? data.recurrence ?? data;
  const create = async (url: string, payload: object): Promise<Json> => {
    const answer = await screen('POST', url, { idempotencyKey: `lote-${randomUUID()}`, ...payload });
    expect(answer.status, `${url}: ${answer.text}`).toBeLessThan(300);
    return recordOf(answer.data);
  };
  const principal = (): DispatchPrincipal => ({
    tokenId: 'token-SINTETICO', grantId: connection, clientId: `api-key:${connection}`, scopes: ['consultar', 'cadastrar', 'vender_cobrar', 'financeiro'].map((group) => `grupo:${group}`) as never, resource: 'http://localhost:3333/api/v1',
    expiresAt: new Date(Date.now() + 600_000), actor: { id: ana } as never, membershipContext: { ...A } as never,
  });
  const prepare = (card: FunctionCard, input: object) => app.connectionOperations.prepare(principal(), card.key, input, `chave-${randomUUID()}`, { requestId: `envio-${randomUUID()}` });
  const read = ({ resumo, valorCents, previewHash }: OperationView) => ({ resumo, valorCents, previewHash });
  const touch = (view: OperationView) => screen('POST', `/api/connection-operations/${view.pedido}/confirm`, read(view));
  /** Outra pessoa salva depois da conferência e antes de a rota rodar. */
  const betweenCheckAndRoute = (work: () => Promise<unknown>) => {
    const { repository } = app.connectionOperations as unknown as { repository: { start: (...args: unknown[]) => Promise<boolean> } };
    const start = repository.start.bind(repository);
    vi.spyOn(repository, 'start').mockImplementationOnce(async (...args) => { const won = await start(...args); await work(); return won; });
  };

  beforeAll(async () => {
    await admin.connect();
    [A, B] = (await createTenantWithCompanies(admin, 'f7-lote2', 2)).scopes as [EstoqueScope, EstoqueScope];
    ({ ana } = await seedPeopleAndPlan(admin, A, B));
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'development', DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL!, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '60000', DATABASE_STATEMENT_TIMEOUT: '30000', RATE_LIMIT_MAX: '100000' }));
    database = new DatabaseService(config);
    app = await buildApp(config, database);
    const real = app.getFunctionCatalog.bind(app);
    Object.assign(app, { getFunctionCatalog: () => { const catalog = real(); return { ...catalog, get: (key: string) => cards.get(key) ?? catalog.get(key) }; } });
    await app.ready();
    await rows('SELECT dz23_private.provision_company_access_presets($1, $2)', A.tenantId, A.companyId);
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    const { id } = await app.sessions.createSession({ userId: ana, tenantId: A.tenantId, companyIds: [A.companyId], allowedBusinessUnitIds: [], role: 'tenant_owner', metadata: {}, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    session = await new SignJWT({ tenantId: A.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [A], sessionId: id })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(ana).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    product = await createCatalogProduct(admin, A, { name: 'Serviço LOTE', salePrice: '25.00', type: 'servico' });
    customer = (await create('/api/parties', { kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO' })).id;
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    cards = COM_VERSAO;
    const { record } = await app.developerApiKeys.create({ ...A, actorId: ana, requestId: 'semente', name: 'Assistente SINTETICO', environment: 'production', permissions: ['contacts:read'], ipAllowlist: [] });
    connection = record.id;
    await rows(`INSERT INTO public.connection_permissions (id, tenant_id, company_id, api_key_id, owner_id, allowed, catalog_version, created_by, updated_by) VALUES ($1, $2, $3, $1, $4, $5, 1, $4, $4)
      ON CONFLICT (id) DO UPDATE SET allowed = EXCLUDED.allowed`, connection, A.tenantId, A.companyId, ana, [...new Set([...GRUPOS, 'vender_cobrar.vendas', 'cadastrar.cadastros', 'financeiro.financeiro', 'consultar.vendas', 'consultar.financeiro', 'consultar.cadastros'])].sort());
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close().catch(() => undefined);
    await admin.query('ROLLBACK').catch(() => undefined);
    const left = A ? await wipeTenant(admin, [A, B]) : [];
    await database?.shutdown().catch(() => undefined);
    await admin.end();
    expect(left).toEqual([]);
  });

  /* ------------------------------------------------------------------------------------------------ PEND-179 e 181 */

  const contract = async () => (await create('/api/sales/contracts', { partyId: customer, items: [{ itemId: product, quantity: '1', unitPriceCents: 10_000 }], billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10' }, adjustment: { mode: 'percentual_fixo', percentBp: 1_000, month: 1 } })).id as string;
  const list = async () => (await create('/api/price-lists', { name: `Tabela ${randomUUID().slice(0, 8)}`, kind: 'percentual', adjustmentBp: -500 })).id as string;
  const template = (amountCents: number) => ({ allocations: [{ categoryId: defaultCategoryId(A, 'vendas_produtos'), amountCents }] });
  const recurrence = async () => (await create('/api/finance/recurrences', { direction: 'receber', partyId: customer, description: 'Mensalidade SINTETICA', frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, template: template(10_000) })).id as string;
  const cases: Array<[string, FunctionCard, string, () => Promise<string>, () => object, () => object, (record: Json) => unknown, unknown, unknown]> = [
    ['contrato', CONTRATO, '/api/sales/contracts', contract, () => ({ adjustment: { mode: 'percentual_fixo', percentBp: 200, month: 1 } }), () => ({ adjustment: { mode: 'percentual_fixo', percentBp: 700, month: 1 } }), (record) => record.adjustment.percentBp, 200, 700],
    ['tabela de preço', TABELA, '/api/price-lists', list, () => ({ adjustmentBp: -200 }), () => ({ adjustmentBp: -700 }), (record) => record.adjustmentBp, -200, -700],
    ['recorrência', RECORRENCIA, '/api/finance/recurrences', recurrence, () => ({ template: template(20_000) }), () => ({ template: template(70_000) }), (record) => record.template.allocations[0].amountCents, 20_000, 70_000],
  ];

  it.each(cases)('%s: a versão que a prévia leu vai na confirmação; se outra pessoa salvou no meio, vale o dela', async (_name, card, path, make, mine, theirs, valueOf, wanted, other) => {
    const current = async (id: string) => recordOf((await screen('GET', `${path}/${id}`)).data);
    const input = (id: string) => ({ params: { id }, body: mine() });
    const id = await make();
    const view = await prepare(card, input(id));
    expect(view).toMatchObject({ situacao: 'precisa_toque' });
    // A versão não é assunto da pessoa nem da IA.
    expect(JSON.stringify(view)).not.toContain((await current(id)).version);
    await expect(prepare(card, { params: { id }, body: { ...mine(), version: '2026-01-01T00:00:00.000000Z' } }).then((made) => app.connectionOperations.status(principal(), made.pedido).then((shown) => shown.resumo))).resolves.not.toContain('2026-01-01');
    expect((await touch(view)).data).toMatchObject({ situacao: 'concluida' });
    expect(valueOf(await current(id))).toBe(wanted);

    const second = await make();
    const late = await prepare(card, input(second));
    betweenCheckAndRoute(async () => { const saved = await screen('PATCH', `${path}/${second}`, { ...theirs(), version: (await current(second)).version }); expect(saved.status, saved.text).toBe(200); });
    expect((await touch(late)).data).toMatchObject({ situacao: 'falhou' });
    expect(valueOf(await current(second))).toBe(other);
  });

  it.each(cases)('%s: ficha cuja prévia não traz a versão é recusada, e nada muda', async (_name, card, path, make, mine, _theirs, valueOf) => {
    cards = new Map([[card.key, { ...card, fromBefore: () => ({ version: undefined }) }]]);
    const id = await make();
    const before = recordOf((await screen('GET', `${path}/${id}`)).data);
    await expect(prepare(card, { params: { id }, body: mine() })).rejects.toMatchObject({ code: 'OPERATION_FUNCTION_UNKNOWN' });
    expect(valueOf(recordOf((await screen('GET', `${path}/${id}`)).data))).toBe(valueOf(before));
  });

  it('a rota recusa trocar ou tirar a regra de reajuste do contrato sem a versão lida', async () => {
    const id = await contract();
    for (const adjustment of [null, { mode: 'percentual_fixo', percentBp: 200, month: 1 }]) {
      const refused = await screen('PATCH', `/api/sales/contracts/${id}`, { adjustment });
      expect([refused.status, refused.error?.code, refused.error?.details], refused.text).toEqual([400, 'CONTRACT_VERSION_REQUIRED', { fields: ['version'] }]);
    }
    const { version, adjustment } = (await screen('GET', `/api/sales/contracts/${id}`)).data;
    expect(adjustment.percentBp).toBe(1_000);
    expect((await screen('PATCH', `/api/sales/contracts/${id}`, { adjustment: null, version })).status).toBe(200);
  });

  /* ------------------------------------------------------------------------------------------------ PEND-175 */

  const card = { key: CADASTRAR.key, groups: CADASTRAR.groups, area: CADASTRAR.area, risk: CADASTRAR.risk, since: 1, route: CADASTRAR.route, amountCents: () => 0, countItems: 'um' } as unknown as FunctionCard;
  const reserve = async (operationId: string = randomUUID()) => {
    const made = await database.withTenantScope(A, (tx) => reserveUsage(tx, { ...A, connectionId: connection, tokenScopes: principal().scopes as never, operationId, card, amountCents: 5_000 }));
    expect(made).toMatchObject({ status: 'ok' });
    return operationId;
  };
  const older = async (operationId: string, change = "created_at = created_at - interval '11 minutes'") => {
    await admin.query('ALTER TABLE public.connection_daily_usage DISABLE TRIGGER USER');
    try { expect(await rows(`UPDATE public.connection_daily_usage SET ${change} WHERE operation_id = $1::uuid RETURNING 1`, operationId)).toHaveLength(1); } finally { await admin.query('ALTER TABLE public.connection_daily_usage ENABLE TRIGGER USER'); }
  };
  const statusOf = async (operationId: string) => (await rows('SELECT status FROM public.connection_daily_usage WHERE operation_id = $1::uuid', operationId))[0]?.status;
  const spent = async () => Number((await rows("SELECT COALESCE(sum(amount_cents), 0) AS cents FROM public.connection_daily_usage WHERE connection_id::text = $1 AND status <> 'devolvida'", connection))[0].cents);
  const sweep = async (scope = A) => {
    const job = OPERATIONS_JOBS.find(({ name }) => name === 'acerto-limite-ia');
    expect(job, 'a rotina de acerto está no worker de operações').toBeDefined();
    return job!.run({ database, scope, checkpoint: async () => undefined } as Json);
  };
  /** O pedido por trás da reserva, no estado que a conferência deixou. */
  const operationIn = async (status: 'completed' | 'failed' | 'uncertain'): Promise<string> => {
    cards = new Map([[CADASTRAR.key, CADASTRAR]]);
    const { pedido } = await prepare(CADASTRAR, { body: { kind: 'pf', roles: ['customer'], name: `Pessoa ${randomUUID().slice(0, 8)} SINTETICO` } });
    await admin.query('ALTER TABLE public.agent_tool_operations DISABLE TRIGGER USER');
    try { await rows(`UPDATE public.agent_tool_operations SET status = $2, started_at = created_at, completed_at = CASE WHEN $2 = 'uncertain' THEN NULL ELSE clock_timestamp() END WHERE id::text = $1`, pedido, status); } finally { await admin.query('ALTER TABLE public.agent_tool_operations ENABLE TRIGGER USER'); }
    return pedido;
  };

  it('reserva de quem caiu há mais de 10 minutos vira incerta e continua gastando; a recente e a da outra empresa não mudam', async () => {
    const [stuck, recent] = [await reserve(), await reserve()];
    await older(stuck);
    await sweep(B);
    expect(await statusOf(stuck)).toBe('reservada');
    await sweep();
    expect([await statusOf(stuck), await statusOf(recent), await spent()]).toEqual(['incerta', 'reservada', 10_000]);
    // Rodar de novo não devolve nada sozinho.
    await sweep();
    expect([await statusOf(stuck), await spent()]).toEqual(['incerta', 10_000]);
  });

  it('com o resultado já conferido no pedido, o limite acompanha: não aconteceu devolve, aconteceu gasta, incerto fica', async () => {
    const [failed, done, doubt, answeredLater] = [await operationIn('failed'), await operationIn('completed'), await operationIn('uncertain'), await operationIn('failed')];
    for (const id of [failed, done, doubt, answeredLater]) { await reserve(id); await older(id); }
    await older(answeredLater, "status = 'incerta', settled_at = clock_timestamp()");
    await sweep();
    expect([await statusOf(failed), await statusOf(done), await statusOf(doubt), await statusOf(answeredLater), await spent()]).toEqual(['devolvida', 'concluida', 'incerta', 'devolvida', 10_000]);
  });

  it('a ação que termina na mesma hora da rotina fica concluída; duas rotinas juntas não se atrapalham', async () => {
    for (let round = 0; round < 6; round += 1) {
      const id = await reserve();
      await older(id);
      await Promise.all([sweep(), database.withTenantScope(A, (tx) => settleUsage(tx, { ...A, operationId: id, outcome: 'concluida' })), sweep()]);
      expect(await statusOf(id)).toBe('concluida');
    }
  });
});
