import Fastify from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { bankConnectionsRouteAccess } from '../api/src/access-control/route-inventory/f3-conexoes.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryBankConnectionsRepository } from '../api/src/banking/connections/index.js';
import { SimulatorBankingAdapter } from '../api/src/banking/open-finance/index.js';
import { InMemoryStatementsRepository } from '../api/src/banking/statements/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { InMemoryWebhookEventsRepository } from '../api/src/integrations/webhook-events/index.js';
import { registerBankingConnectionsRoutes } from '../api/src/plugins/banking-connections.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerOpenFinanceWebhookRoutes } from '../api/src/plugins/open-finance-webhook.js';
import { startOpenFinanceSimulator } from '../scripts/simuladores/open-finance-simulador.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessScopes, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { BankingProvider } from '../api/src/banking/open-finance/index.js';
import type { OpenFinanceSimulator } from '../scripts/simuladores/open-finance-simulador.js';
import '../api/src/plugins/auth.js';

/*
 * F3-D3: API das conexões de Open Finance (sem banco; o Postgres está em bank-connections.integration.test.ts),
 * contra o simulador local (127.0.0.1). Perfis: dono; financeiro; contador (contas: só ver); vendedor;
 * perfil vazio; "financeiro só da conta B" (escopo de conta); dono de OUTRA empresa do mesmo login.
 */
const tenant = 'tenant-d3';
const companyA = 'company-a';
const companyB = 'company-b';
const scopeA = { tenantId: tenant, companyId: companyA };
const scopeB = { tenantId: tenant, companyId: companyB };
const config = ConfigService.fromEnv(validEnv());
const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2027-01-31T15:00:00.000Z');

type ActorKey = 'dono' | 'financeiro' | 'contador' | 'vendedor' | 'vazio' | 'contaB' | 'donoOutraEmpresa';
const actors: Record<ActorKey, { id: string; companyId: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' | 'contaB' }> = {
  dono: { id: 'user-dono', companyId: companyA, companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  financeiro: { id: 'user-fin', companyId: companyA, companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro' },
  contador: { id: 'user-contador', companyId: companyA, companyRole: 'operator', tenantRole: 'operator', preset: 'contador' },
  vendedor: { id: 'user-vendedor', companyId: companyA, companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  vazio: { id: 'user-vazio', companyId: companyA, companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
  contaB: { id: 'user-conta-b', companyId: companyA, companyRole: 'operator', tenantRole: 'operator', preset: 'contaB' },
  // A mesma pessoa (user-dono) com a sessão na empresa B.
  donoOutraEmpresa: { id: 'user-dono', companyId: companyB, companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
};

let simulator: OpenFinanceSimulator;
let adapter: SimulatorBankingAdapter;
beforeAll(async () => {
  simulator = await startOpenFinanceSimulator({ now: () => NOW });
  adapter = new SimulatorBankingAdapter({ baseUrl: simulator.url, clientId: 'dz23-simulador-open-finance', clientSecret: 'segredo-do-simulador-open-finance', webhookSecret: 'segredo-de-aviso-do-simulador-open-finance', now: () => NOW });
});
afterAll(async () => {
  await simulator?.close();
});

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(options: { audit?: AuditSink; provider?: BankingProvider | null } = {}) {
  const access = new InMemoryAccessRepository();
  const presetsA = access.seedPresets(scopeA);
  const presetsB = access.seedPresets(scopeB);
  const empty = access.addProfile(scopeA, { name: 'Sem nada', grants: [] });
  const onlyB: AccessScopes = { bankAccountIds: [ACCOUNT_B], costCenterIds: 'all' };
  const accountB = access.addProfile(scopeA, {
    name: 'Financeiro da conta B',
    grants: [
      { resource: 'bank_accounts', actions: ['view', 'create', 'edit', 'delete'], ownOnly: false },
      { resource: 'reconciliation', actions: ['view', 'create'], ownOnly: false },
    ],
    scopes: onlyB,
  });
  for (const actor of Object.values(actors)) {
    const scope = actor.companyId === companyA ? scopeA : scopeB;
    const profile = actor.preset === 'vazio' ? empty : actor.preset === 'contaB' ? accountB : (actor.companyId === companyA ? presetsA : presetsB)[actor.preset];
    access.addMember(scope, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const statementsRepository = new InMemoryStatementsRepository({
    accounts: [
      { scope: scopeA, id: ACCOUNT_A, bankCode: '999', branch: '0001', accountNumber: '123456-7', active: true },
      { scope: scopeA, id: ACCOUNT_B, bankCode: null, branch: null, accountNumber: null, active: true },
    ],
  });
  const repository = new InMemoryBankConnectionsRepository({
    now: () => NOW,
    accounts: [{ scope: scopeA, id: ACCOUNT_A, active: true }, { scope: scopeA, id: ACCOUNT_B, active: true }],
    onAccountCreated: (scope, account) => statementsRepository.putAccount({ scope, id: account.id, bankCode: account.bankCode, branch: account.branch, accountNumber: account.accountNumber, active: true }),
  });
  const auditStore = new InMemoryAuditTrailStore();

  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name as ActorKey] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: tenant, companyId: actor.companyId, companyIds: [actor.companyId] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: tenant,
      companyId: actor.companyId,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: actor.companyId, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [actor.companyId],
      allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  const routes: string[] = [];
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) if (method !== 'HEAD') routes.push(`${method} ${route.url}`);
  });
  await registerErrorHandlerPlugin(app);
  const dependencies = {
    repository,
    statementsRepository,
    provider: options.provider === undefined ? adapter : options.provider,
    stateSecret: 'segredo-do-state-de-teste-com-mais-de-32-caracteres',
    redirectUrl: 'http://127.0.0.1:5173/dashboard/bancos/retorno',
    audit: options.audit ?? new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }),
    now: () => NOW,
    webhookEvents: new InMemoryWebhookEventsRepository(),
  };
  await registerBankingConnectionsRoutes(app, dependencies);
  await registerOpenFinanceWebhookRoutes(app, dependencies);
  await app.ready();
  return { app, repository, statementsRepository, auditStore, routes };
}

type Body = { data: any; error: { code: string; message: string } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function call(app: FastifyInstance, actor: ActorKey | null, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {}, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

/** Começa como `actor`, autoriza no simulador e devolve state e code do retorno. */
async function startAndApprove(app: FastifyInstance, actor: ActorKey = 'dono') {
  const started = await call(app, actor, 'POST', '/api/finance/bank-connections', {});
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const approval = await simulator.approve(started.body.data.url, { bank: 'banco-simulado' });
  const redirect = new URL(approval.redirectTo);
  return { connectionId: started.body.data.connectionId as string, itemId: approval.itemId, state: redirect.searchParams.get('state')!, code: redirect.searchParams.get('code')! };
}

describe('F3-D3: API das conexões de Open Finance', () => {
  it('toda rota dos plugins tem decisão no fragmento f3-conexoes e o fragmento não tem rota sobrando', async () => {
    const { routes } = await buildFixture();
    expect([...routes].sort()).toEqual(Object.keys(bankConnectionsRouteAccess.routes).sort());
    expect(bankConnectionsRouteAccess.routes['POST /api/webhooks/open-finance/:token']).toMatchObject({ kind: 'public' });
  });

  it('sem sessão → 401; perfil vazio ou vendedor → 403 em toda rota, antes de ler o corpo (corpo inválido não vira 400)', async () => {
    const { app } = await buildFixture();
    const id = '22222222-2222-4222-8222-222222222222';
    const requests: Array<['GET' | 'POST' | 'DELETE', string, unknown?]> = [
      ['GET', '/api/finance/bank-connections'],
      ['POST', '/api/finance/bank-connections', { lixo: true }],
      ['POST', '/api/finance/bank-connections/callback', { lixo: true }],
      ['POST', `/api/finance/bank-connections/${id}/accounts`, { lixo: true }],
      ['POST', `/api/finance/bank-connections/${id}/sync`, { lixo: true }],
      ['DELETE', `/api/finance/bank-connections/${id}`],
    ];
    for (const [method, url, payload] of requests) {
      expect((await call(app, null, method, url, payload)).status, `${method} ${url}`).toBe(401);
      for (const actor of ['vazio', 'vendedor'] as const) {
        const response = await call(app, actor, method, url, payload);
        expect(response.status, `${actor} ${method} ${url}`).toBe(403);
        expect(response.body.error?.code).toMatch(/^ACCESS_/u);
      }
    }
    // Contador vê a lista, mas não conecta.
    expect((await call(app, 'contador', 'GET', '/api/finance/bank-connections')).status).toBe(200);
    expect((await call(app, 'contador', 'POST', '/api/finance/bank-connections', {})).status).toBe(403);
  });

  it('fluxo completo pela API: começar → retorno → ligar (existente + nova) → sincronizar → lista com a próxima ação → revogar', async () => {
    const { app, statementsRepository, auditStore } = await buildFixture();
    const { connectionId, itemId, state, code } = await startAndApprove(app);
    const callback = await call(app, 'dono', 'POST', '/api/finance/bank-connections/callback', { state, code });
    expect(callback.status, JSON.stringify(callback.body)).toBe(200);
    expect(callback.body.data).toMatchObject({ connectionId, redirectTo: `/dashboard/bancos?conexao=${connectionId}` });
    expect(callback.body.data.accounts).toHaveLength(2);

    const before = await call(app, 'dono', 'GET', '/api/finance/bank-connections');
    expect(before.body.data.items).toHaveLength(1);
    expect(before.body.data.items[0]).toMatchObject({ id: connectionId, status: 'ativa', consentGrantedBy: 'user-dono', nextAction: expect.stringMatching(/Escolha a conta/u) });
    expect(JSON.stringify(before.body.data)).not.toMatch(/nonce|syncCursor|providerItemId/u);

    const linked = await call(app, 'dono', 'POST', `/api/finance/bank-connections/${connectionId}/accounts`, { links: [
      { providerAccountId: `${itemId}-cc`, bankAccountId: ACCOUNT_A },
      { providerAccountId: `${itemId}-pp`, bankAccountId: 'nova' },
    ] });
    expect(linked.status, JSON.stringify(linked.body)).toBe(200);
    expect(linked.body.data.accounts).toHaveLength(2);

    const synced = await call(app, 'financeiro', 'POST', `/api/finance/bank-connections/${connectionId}/sync`, {});
    expect(synced.status, JSON.stringify(synced.body)).toBe(200);
    expect(synced.body.data).toEqual({ inserted: 4, duplicates: 0, probableDuplicates: 0 });
    const again = await call(app, 'financeiro', 'POST', `/api/finance/bank-connections/${connectionId}/sync`, { from: '2026-11-01' });
    expect(again.body.data).toEqual({ inserted: 0, duplicates: 4, probableDuplicates: 0 });
    const lines = await statementsRepository.transaction(scopeA, (tx) => statementsRepository.listTransactions(tx, scopeA, { bankAccountIds: 'all', page: 1, pageSize: 50 }));
    expect(lines.total).toBe(4);

    const revoked = await call(app, 'dono', 'DELETE', `/api/finance/bank-connections/${connectionId}`);
    expect(revoked.status).toBe(200);
    expect(revoked.body.data).toMatchObject({ revoked: true, connection: { status: 'revogada', accounts: [] } });
    const actions = auditStore.rows.map((event) => event.action);
    for (const action of ['bank.connection_started', 'bank.connection_authorized', 'bank.connection_accounts_linked', 'bank.connection_synced', 'bank.connection_revoked']) {
      expect(actions, action).toContain(action);
    }
  });

  it('retorno com sessão de OUTRA empresa (mesma pessoa) ou de outra pessoa → 403 e nada ligado; state adulterado → 403', async () => {
    const { app, repository } = await buildFixture();
    const { connectionId, state, code } = await startAndApprove(app);
    const otherCompany = await call(app, 'donoOutraEmpresa', 'POST', '/api/finance/bank-connections/callback', { state, code });
    expect(otherCompany.status).toBe(403);
    expect(otherCompany.body.error?.code).toBe('BANK_CONNECTION_SESSION_MISMATCH');
    const otherPerson = await call(app, 'financeiro', 'POST', '/api/finance/bank-connections/callback', { state, code });
    expect(otherPerson.status).toBe(403);
    expect(otherPerson.body.error?.code).toBe('BANK_CONNECTION_SESSION_MISMATCH');
    const forged = await call(app, 'dono', 'POST', '/api/finance/bank-connections/callback', { state: `${state.slice(0, -2)}xx`, code });
    expect(forged.status).toBe(403);
    expect(forged.body.error?.code).toBe('CONNECT_STATE_INVALID');
    const stillPending = await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, connectionId));
    expect(stillPending).toMatchObject({ status: 'pendente', providerItemId: null });
    expect(await repository.transaction(scopeB, (tx) => repository.list(tx, scopeB))).toEqual([]);
  });

  it('escopo de conta: quem só vê a conta B não vê nem sincroniza nem revoga a conexão ligada à conta A (404); não liga à conta A (404) nem cria "nova" (403)', async () => {
    const { app } = await buildFixture();
    const { connectionId, itemId, state, code } = await startAndApprove(app, 'contaB');
    expect((await call(app, 'contaB', 'POST', '/api/finance/bank-connections/callback', { state, code })).status).toBe(200);
    const intoA = await call(app, 'contaB', 'POST', `/api/finance/bank-connections/${connectionId}/accounts`, { links: [{ providerAccountId: `${itemId}-cc`, bankAccountId: ACCOUNT_A }] });
    expect(intoA.status).toBe(404);
    expect(intoA.body.error?.code).toBe('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    const newAccount = await call(app, 'contaB', 'POST', `/api/finance/bank-connections/${connectionId}/accounts`, { links: [{ providerAccountId: `${itemId}-cc`, bankAccountId: 'nova' }] });
    expect(newAccount.status).toBe(403);
    expect(newAccount.body.error?.code).toBe('BANK_CONNECTION_NEW_ACCOUNT_SCOPE');
    // O dono liga à conta A: a conexão some para quem só vê a B.
    expect((await call(app, 'dono', 'POST', `/api/finance/bank-connections/${connectionId}/accounts`, { links: [{ providerAccountId: `${itemId}-cc`, bankAccountId: ACCOUNT_A }] })).status).toBe(200);
    expect((await call(app, 'contaB', 'GET', '/api/finance/bank-connections')).body.data.items).toEqual([]);
    for (const [method, url] of [['POST', `/api/finance/bank-connections/${connectionId}/sync`], ['DELETE', `/api/finance/bank-connections/${connectionId}`]] as const) {
      const response = await call(app, 'contaB', method, url, method === 'POST' ? {} : undefined);
      expect(response.status, url).toBe(404);
      expect(response.body.error?.code).toBe('BANK_CONNECTION_NOT_FOUND');
    }
    expect((await call(app, 'dono', 'GET', '/api/finance/bank-connections')).body.data.items).toHaveLength(1);
  });

  it('provedor não configurado → 503 BANKING_NOT_CONFIGURED com a próxima ação; auditoria que falha → 503 e nada gravado', async () => {
    const none = await buildFixture({ provider: null });
    const response = await call(none.app, 'dono', 'POST', '/api/finance/bank-connections', {});
    expect(response.status).toBe(503);
    expect(response.body.error).toMatchObject({ code: 'BANKING_NOT_CONFIGURED', message: expect.stringMatching(/aguardando credencial/u) });

    const failing: AuditSink = { record: async () => { throw new Error('trilha fora do ar'); }, recordInTransaction: async () => { throw new Error('trilha fora do ar'); } };
    const broken = await buildFixture({ audit: failing });
    const start = await call(broken.app, 'dono', 'POST', '/api/finance/bank-connections', {});
    expect(start.status).toBe(503);
    expect(start.body.error?.code).toBe('AUDIT_WRITE_FAILED');
    expect(await broken.repository.transaction(scopeA, (tx) => broken.repository.list(tx, scopeA))).toEqual([]);
  });

  it('corpo inválido (dono) → 400; id que não é UUID → 404', async () => {
    const { app } = await buildFixture();
    expect((await call(app, 'dono', 'POST', '/api/finance/bank-connections', { holder: { cpf: 'abc' } })).status).toBe(400);
    expect((await call(app, 'dono', 'POST', '/api/finance/bank-connections/callback', { state: 'curto' })).status).toBe(400);
    expect((await call(app, 'dono', 'POST', '/api/finance/bank-connections/nao-e-uuid/sync', {})).status).toBe(404);
  });
});
