import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { cashFlowRouteAccess } from '../api/src/access-control/route-inventory/f3-fluxo.js';
import { inMemoryCashFlowBackend } from '../api/src/finance/cash-flow/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { registerFinanceCashFlowRoutes } from '../api/src/plugins/finance-cash-flow.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F3-B6: GET /api/finance/balances e GET /api/finance/cash-flow no app de teste sem banco (razão em
 * memória da B2/B3; o Postgres real está em cash-flow.integration.test.ts). Pipeline: sessão → empresa da
 * sessão → RBAC → perfil (bank_accounts.view E ver a receber OU a pagar; 403 antes da query) → zod (400)
 * → serviço → resposta. Escopo de conta, de centro, "só os seus" e direção sem visão → partial: true.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const NOW = new Date('2027-03-20T15:00:00Z');

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

function custom(grants: Array<[string, boolean?]>, scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }): EffectiveAccess {
  return {
    profileId: 'perfil-teste', profileName: 'Perfil de teste', isOwner: false,
    grants: grants.map(([resource, ownOnly]) => ({ resource, actions: ['view'], ownOnly: ownOnly ?? false })) as EffectiveAccess['grants'],
    scopes,
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

const actor: FinanceActor = { actorId: 'financeiro-1', access: 'system', via: 'api' };

/** App de teste com o cenário da J2 na empresa da sessão (e um título na outra empresa). */
async function buildFixture(options: { empty?: boolean; access?: Partial<Record<string, EffectiveAccess>> } = {}) {
  const backend = inMemoryCashFlowBackend({ now: () => NOW });
  const { setup, ledger } = backend.memory;
  await setup.provisionDefaults(SCOPE);
  await setup.provisionDefaults(OTHER);
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties: new InMemoryFinancePartyReader(), audit: async () => undefined, now: () => NOW }));
  const account = await setup.saveBankAccount(undefined, SCOPE, { name: 'Conta J2', kind: 'corrente', openingDate: '2027-01-01', openingBalanceCents: 100_000 }, 'financeiro-1');
  const center = await setup.saveCostCenter(undefined, SCOPE, { name: 'Comercial' }, 'financeiro-1');
  const doc = await service.createDocument(undefined, actor, SCOPE, {
    direction: 'receber', description: 'Consultoria', competenceDate: '2027-03-01', origin: 'manual', ownerId: 'vendedor-1',
    allocations: [{ categoryId: defaultCategoryId(SCOPE, 'servicos'), costCenterId: center.id, amountCents: 120_000 }],
    installments: { count: 3, firstDueDate: '2027-03-10', every: 'mes' }, idempotencyKey: `titulo-${randomUUID()}`,
  });
  await service.settle(undefined, actor, SCOPE, { installmentId: doc.installments[0]!.id, paidOn: '2027-03-12', bankAccountId: account.id, method: 'pix',
    source: 'manual', idempotencyKey: `baixa-${randomUUID()}` });
  await service.createDocument(undefined, actor, SCOPE, {
    direction: 'pagar', description: 'Aluguel', competenceDate: '2027-03-01', origin: 'manual', ownerId: 'financeiro-1',
    allocations: [{ categoryId: defaultCategoryId(SCOPE, 'aluguel'), costCenterId: center.id, amountCents: 35_000 }],
    installments: [{ dueDate: '2027-03-15', amountCents: 35_000 }], idempotencyKey: `despesa-${randomUUID()}`,
    settleNow: { paidOn: '2027-03-15', bankAccountId: account.id, method: 'pix' },
  });
  const otherAccount = await setup.saveBankAccount(undefined, OTHER, { name: 'Conta da outra', kind: 'corrente', openingDate: '2027-01-01', openingBalanceCents: 999_900 }, 'x');

  // Junção pendente (helpers/app.ts ganha a opção `financeCashFlow`): enquanto o app de teste não registra
  // o plugin, o teste registra; depois da junção, o app de teste registra com este backend.
  const appOptions = { ...accessTestMemberData(), financeCashFlow: { backend } };
  const context = await buildTestApp({}, appOptions);
  if (!context.app.hasRoute({ method: 'GET', url: '/api/finance/balances' })) await registerFinanceCashFlowRoutes(context.app, { backend });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    const override = options.access?.[id];
    if (override) return override;
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const get = (member: string, url: string) => sendAs(context.app, member, { method: 'GET', url });
  return { app: context.app, get, account: account.id, center: center.id, otherAccount: otherAccount.id };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F3-B6: inventário de acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f3-fluxo e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(cashFlowRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && (/^\/api\/finance\/(balances|cash-flow)/u.test(route.path) || route.path === '/api/finance/bank-accounts/:id/ledger'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual(['GET /api/finance/balances', 'GET /api/finance/bank-accounts/:id/ledger', 'GET /api/finance/cash-flow']);
  });

  it('perfil vazio: as duas rotas negam com 403 ACCESS_* antes da query (query inválida não vira 400)', async () => {
    const { get } = await buildFixture({ empty: true });
    for (const url of ['/api/finance/balances?date=xx', '/api/finance/cash-flow?granularity=ano']) {
      const response = await get('admin-1', url);
      expect(response.statusCode, url).toBe(403);
      expect(errorCode(response.body)?.startsWith('ACCESS_'), url).toBe(true);
    }
  });
});

describe('F3-B6: saldos', () => {
  it('financeiro: saldo da conta 1058,27, total e sem parcial; nada da outra empresa', async () => {
    const { get, account, otherAccount } = await buildFixture();
    const response = await get('financeiro-1', '/api/finance/balances?date=2027-03-31');
    expect(response.statusCode, response.body).toBe(200);
    const body = data(response);
    expect(body.accounts.find((row: { bankAccountId: string }) => row.bankAccountId === account)).toMatchObject({ name: 'Conta J2', balanceCents: 105_827, asOf: '2027-03-31' });
    expect(body.accounts.some((row: { bankAccountId: string }) => row.bankAccountId === otherAccount)).toBe(false);
    expect(body).toMatchObject({ totalCents: 105_827, partial: false });
  });

  it('sem data usa hoje em Brasília', async () => {
    const { get } = await buildFixture();
    const body = data(await get('financeiro-1', '/api/finance/balances'));
    expect(body.accounts[0].asOf).toBe('2027-03-20');
  });

  it('contador (só ver) acessa; vendedor, atendente e comprador sem contas → 403', async () => {
    const { get } = await buildFixture();
    expect((await get('contador-1', '/api/finance/balances')).statusCode).toBe(200);
    for (const member of ['vendedor-1', 'atendente-1'] as const) {
      const response = await get(member, '/api/finance/balances');
      expect(response.statusCode, member).toBe(403);
      expect(errorCode(response.body), member).toBe('ACCESS_ACTION_DENIED');
    }
  });

  it('só contas (sem ver título nenhum) → 403', async () => {
    const { get } = await buildFixture({ access: { 'admin-1': custom([['bank_accounts']]) } });
    const response = await get('admin-1', '/api/finance/cash-flow?from=2027-03&to=2027-03&granularity=mes');
    expect(response.statusCode).toBe(403);
    expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
  });

  it('perfil restrito a outra conta: saldo sem a conta J2 e partial: true', async () => {
    const { get, account } = await buildFixture({ access: { 'admin-1': custom([['bank_accounts'], ['finance_receivables'], ['finance_payables']],
      { bankAccountIds: [defaultBankAccountId(SCOPE)], costCenterIds: 'all' }) } });
    const body = data(await get('admin-1', '/api/finance/balances?date=2027-03-31'));
    expect(body.accounts.map((row: { bankAccountId: string }) => row.bankAccountId)).toEqual([defaultBankAccountId(SCOPE)]);
    expect(body).toMatchObject({ totalCents: 0, partial: true });
    const flow = await get('admin-1', `/api/finance/cash-flow?from=2027-03&to=2027-03&granularity=mes&bankAccountIds=${account}`);
    expect(flow.statusCode).toBe(404);
    expect(errorCode(flow.body)).toBe('CASH_FLOW_ACCOUNT_NOT_FOUND');
  });
});

describe('F3-B6: fluxo de caixa', () => {
  it('financeiro: março realizado +408,27/−350,00, previsto 800,00 e differenceCents = 0', async () => {
    const { get } = await buildFixture();
    const response = await get('financeiro-1', '/api/finance/cash-flow?from=2027-03&to=2027-05&granularity=mes');
    expect(response.statusCode, response.body).toBe(200);
    const report = data(response);
    expect(report.rows[0]).toEqual({ period: '2027-03', openingCents: 100_000, realizedInCents: 40_827, realizedOutCents: 35_000, plannedInCents: 0,
      plannedOutCents: 0, closingRealizedCents: 105_827, closingProjectedCents: 105_827 });
    expect(report.rows.reduce((total: number, row: { plannedInCents: number }) => total + row.plannedInCents, 0)).toBe(80_000);
    expect(report).toMatchObject({ granularity: 'mes', from: '2027-03-01', to: '2027-05-31', partial: false, ledgerCheck: { ledgerCashCents: 5_827, differenceCents: 0 } });
  });

  it('diário com filtro de contas (lista separada por vírgula)', async () => {
    const { get, account } = await buildFixture();
    const response = await get('financeiro-1', `/api/finance/cash-flow?from=2027-03-12&to=2027-03-15&granularity=dia&bankAccountIds=${account},${account}`);
    expect(response.statusCode, response.body).toBe(200);
    expect(data(response).rows.map((row: { period: string; closingRealizedCents: number }) => [row.period, row.closingRealizedCents])).toEqual([
      ['2027-03-12', 140_827], ['2027-03-13', 140_827], ['2027-03-14', 140_827], ['2027-03-15', 105_827],
    ]);
  });

  it('quem vê só a receber recebe as saídas zeradas e partial: true; "só os seus" vê só a própria parcela', async () => {
    const { get } = await buildFixture({ access: {
      'admin-1': custom([['bank_accounts'], ['finance_receivables']]),
      'contador-1': custom([['bank_accounts'], ['finance_receivables', true]]),
    } });
    const onlyIn = data(await get('admin-1', '/api/finance/cash-flow?from=2027-03&to=2027-03&granularity=mes'));
    expect(onlyIn.rows[0]).toMatchObject({ realizedInCents: 40_827, realizedOutCents: 0 });
    expect(onlyIn).toMatchObject({ partial: true, ledgerCheck: { differenceCents: 0 } });
    // O título é do vendedor-1: "só os seus" do contador-1 não vê a entrada.
    const own = data(await get('contador-1', '/api/finance/cash-flow?from=2027-03&to=2027-05&granularity=mes'));
    expect(own.rows[0]).toMatchObject({ realizedInCents: 0, realizedOutCents: 0 });
    expect(own.rows.every((row: { plannedInCents: number }) => row.plannedInCents === 0)).toBe(true);
    expect(own.partial).toBe(true);
  });

  it('escopo de centro de custo sem o "Comercial" esconde os dois títulos e marca parcial', async () => {
    const { get } = await buildFixture({ access: { 'admin-1': custom([['bank_accounts'], ['finance_receivables'], ['finance_payables']],
      { bankAccountIds: 'all', costCenterIds: [] }) } });
    const report = data(await get('admin-1', '/api/finance/cash-flow?from=2027-03&to=2027-03&granularity=mes'));
    expect(report.rows[0]).toMatchObject({ openingCents: 100_000, realizedInCents: 0, realizedOutCents: 0 });
    expect(report.partial).toBe(true);
  });

  it('validação: granularidade, datas e campo desconhecido → 400; intervalo grande → 422', async () => {
    const { get } = await buildFixture();
    for (const url of [
      '/api/finance/cash-flow?from=2027-03&to=2027-03&granularity=ano',
      '/api/finance/cash-flow?from=2027-03&granularity=mes',
      '/api/finance/cash-flow?from=2027-03&to=2027-03&granularity=mes&extra=1',
      '/api/finance/cash-flow?from=2027-03&to=2027-03&granularity=mes&bankAccountIds=nao-e-uuid',
      '/api/finance/balances?date=31-03-2027',
    ]) {
      const response = await get('financeiro-1', url);
      expect(response.statusCode, url).toBe(400);
    }
    const large = await get('financeiro-1', '/api/finance/cash-flow?from=2027-01-01&to=2028-12-31&granularity=dia');
    expect(large.statusCode).toBe(422);
    expect(errorCode(large.body)).toBe('CASH_FLOW_RANGE_TOO_LARGE');
  });
});

/* F3-FIX11 item 4 (FIX10 §6.2): extrato do razão da conta — movimentos com saldo acumulado que bate com /balances. */
describe('F3-FIX11: GET /api/finance/bank-accounts/:id/ledger', () => {
  type Line = { entryId: string; on: string; amountCents: number; kind: string; runningBalanceCents: number; documentId: string | null; settlementId: string | null };
  const balanceOn = async (fx: Awaited<ReturnType<typeof buildFixture>>, member: string, date: string, account: string) =>
    (data(await fx.get(member, `/api/finance/balances?date=${date}`)).accounts as Array<{ bankAccountId: string; balanceCents: number }>)
      .find((row) => row.bankAccountId === account)?.balanceCents ?? 0;

  it('março: abertura 1.000,00, baixa e despesa em ordem com o saldo corrido; o fechamento bate com /balances', async () => {
    const fx = await buildFixture();
    const response = await fx.get('financeiro-1', `/api/finance/bank-accounts/${fx.account}/ledger?from=2027-03-01&to=2027-03-31`);
    expect(response.statusCode, response.body).toBe(200);
    const body = data(response) as { account: { id: string; name: string }; openingBalanceCents: number; accountOpening: unknown; items: Line[]; total: number;
      closingBalanceCents: number; periodCents: number; partial: boolean; from: string; to: string };
    expect(body).toMatchObject({ account: { id: fx.account, name: 'Conta J2' }, from: '2027-03-01', to: '2027-03-31', openingBalanceCents: 100_000, accountOpening: null,
      partial: false });
    expect(body.items.length).toBe(body.total);
    expect(body.items.map((line) => line.on)).toEqual([...body.items.map((line) => line.on)].sort());
    let running = body.openingBalanceCents;
    for (const line of body.items) {
      running += line.amountCents;
      expect(line.runningBalanceCents, line.entryId).toBe(running);
    }
    expect(body.periodCents).toBe(40_827 - 35_000);
    expect(body.closingBalanceCents).toBe(running);
    expect(body.closingBalanceCents).toBe(105_827);
    expect(body.closingBalanceCents).toBe(await balanceOn(fx, 'financeiro-1', '2027-03-31', fx.account));
    // A baixa entra no razão por componente (principal, multa, juros): o tipo vem do razão (`baixa`, `baixa_juros`…).
    expect(body.items.every((line) => line.kind.startsWith('baixa'))).toBe(true);
    expect(body.items.every((line) => line.documentId !== null && line.settlementId !== null)).toBe(true);
  });

  it('paginação: o saldo corrido da página 2 continua o da página 1 (mesmo resultado que sem paginar)', async () => {
    const fx = await buildFixture();
    const all = data(await fx.get('financeiro-1', `/api/finance/bank-accounts/${fx.account}/ledger?from=2027-03-01&to=2027-03-31`)).items as Line[];
    const paged: Line[] = [];
    for (let page = 1; page <= all.length; page += 1) {
      paged.push(...(data(await fx.get('financeiro-1', `/api/finance/bank-accounts/${fx.account}/ledger?from=2027-03-01&to=2027-03-31&page=${page}&pageSize=1`)).items as Line[]));
    }
    expect(paged).toEqual(all);
  });

  it('período que começa antes da abertura: abertura 0 e o saldo inicial da conta em accountOpening; fecha igual a /balances', async () => {
    const fx = await buildFixture();
    const body = data(await fx.get('financeiro-1', `/api/finance/bank-accounts/${fx.account}/ledger?from=2026-12-01&to=2027-01-31`));
    expect(body).toMatchObject({ openingBalanceCents: 0, accountOpening: { on: '2027-01-01', amountCents: 100_000 }, items: [], closingBalanceCents: 100_000 });
    expect(body.closingBalanceCents).toBe(await balanceOn(fx, 'financeiro-1', '2027-01-31', fx.account));
  });

  it('quem vê só a receber: a despesa não aparece, partial: true, e o fechamento bate com o /balances do mesmo perfil', async () => {
    const onlyReceivables = custom([['finance_receivables'], ['bank_accounts']]);
    const fx = await buildFixture({ access: { 'contador-1': onlyReceivables } });
    const body = data(await fx.get('contador-1', `/api/finance/bank-accounts/${fx.account}/ledger?from=2027-03-01&to=2027-03-31`));
    expect(body.partial).toBe(true);
    expect(body.periodCents).toBe(40_827);
    expect(body.closingBalanceCents).toBe(await balanceOn(fx, 'contador-1', '2027-03-31', fx.account));
  });

  it('conta fora do escopo, de outra empresa ou inexistente → 404; vendedor → 403; datas inválidas → 400; período grande → 422', async () => {
    const restricted = custom([['finance_receivables'], ['finance_payables'], ['bank_accounts']], { bankAccountIds: [randomUUID()], costCenterIds: 'all' });
    const fx = await buildFixture({ access: { 'contador-1': restricted } });
    for (const [member, account] of [['contador-1', fx.account], ['financeiro-1', fx.otherAccount], ['financeiro-1', randomUUID()]] as const) {
      const response = await fx.get(member, `/api/finance/bank-accounts/${account}/ledger?from=2027-03-01&to=2027-03-31`);
      expect(response.statusCode, `${member} ${account}`).toBe(404);
      expect(errorCode(response.body)).toBe('CASH_FLOW_ACCOUNT_NOT_FOUND');
    }
    const seller = await fx.get('vendedor-1', `/api/finance/bank-accounts/${fx.account}/ledger?from=2027-03-01&to=2027-03-31`);
    expect(seller.statusCode).toBe(403);
    expect(errorCode(seller.body)).toMatch(/^ACCESS_/u);
    expect((await fx.get('financeiro-1', `/api/finance/bank-accounts/${fx.account}/ledger?from=01/03/2027`)).statusCode).toBe(400);
    expect((await fx.get('financeiro-1', `/api/finance/bank-accounts/${fx.account}/ledger?from=2027-03-01&to=2027-03-31&extra=1`)).statusCode).toBe(400);
    const big = await fx.get('financeiro-1', `/api/finance/bank-accounts/${fx.account}/ledger?from=2025-01-01&to=2027-03-31`);
    expect(big.statusCode).toBe(422);
    expect(errorCode(big.body)).toBe('CASH_FLOW_RANGE_TOO_LARGE');
    expect((await fx.get('financeiro-1', `/api/finance/bank-accounts/${fx.account}/ledger?from=2027-03-31&to=2027-03-01`)).statusCode).toBe(422);
  });
});
