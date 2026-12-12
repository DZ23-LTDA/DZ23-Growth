import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { DashboardService } from '../api/src/dashboard/dashboard.service.js';
import { createDashboardFinanceSource, dashboardFinanceLoader, dashboardFinanceVisibility } from '../api/src/dashboard/dashboard-finance.source.js';
import { inMemoryCashFlowBackend } from '../api/src/finance/cash-flow/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { inMemoryFinanceSetupBackend } from '../api/src/finance/setup/setup.service.js';
import { bankBalancesImportWriter } from '../api/src/imports/targets/bank-opening-balances.target.js';
import { financeTitlesImportWriter } from '../api/src/imports/targets/finance-titles.target.js';
import { AsaasAdapter } from '../api/src/payments/partner/index.js';
import { assertPixAutomaticoWindow } from '../api/src/payments/pix-bcb/pix-bcb.adapter.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { ownerAccess } from './helpers/finance-ledger-service-contract.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DashboardQuery, DashboardResource } from '../api/src/dashboard/dashboard.types.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';

/*
 * F4-H5 (REQ-F4-095; F3 RELATORIO §8, B1): os "hoje" que ainda eram o dia de São Paulo passam a ser o dia da EMPRESA
 * (`companies.timezone`). Os cinco pontos da revisão do branch da F3:
 *   1. saldo padrão (data padrão do saldo por conta, do fim do razão da conta e do saldo inicial da conta nova);
 *   2. previsão do Início (painel);
 *   3. Pix com vencimento (dias até o vencimento do Pix Automático);
 *   4. Asaas (Pix sem vencimento e pagamento "imediato × agendado");
 *   5. importações (o "hoje" dos alvos do financeiro e o dia da conferência fiscal).
 * Relógios: o do plano, 2027-01-01T02:30:00Z (empresa em Manaus: 31/12 às 22h30; o dia UTC já é 01/01), e
 * 2027-01-01T03:30:00Z, que separa Manaus (31/12 às 23h30) de São Paulo (01/01 às 00h30).
 */
const PLAN_CLOCK = new Date('2027-01-01T02:30:00.000Z');
const SPLIT_CLOCK = new Date('2027-01-01T03:30:00.000Z');
const MANAUS = 'America/Manaus';
const SAO_PAULO = 'America/Sao_Paulo';
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

const ownerProfile = (): EffectiveAccess => ({
  profileId: 'h5:dono', profileName: 'Dono', isOwner: true,
  grants: PRESET_PROFILES.dono.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});

describe('F4-H5: ponto 1 — saldo padrão no dia da empresa', () => {
  async function balancesAsOf(timeZone: string, at: Date): Promise<string> {
    const backend = inMemoryCashFlowBackend({ now: () => at });
    await backend.memory.setup.provisionDefaults(SCOPE);
    backend.memory.setup.setBusinessTimeZone(SCOPE, timeZone);
    await backend.memory.setup.saveBankAccount(undefined, SCOPE, { name: 'Conta H5', kind: 'corrente', openingDate: '2026-12-01', openingBalanceCents: 10_000 }, 'dono-1');
    const context = await buildTestApp({}, { ...accessTestMemberData(), financeCashFlow: { backend } } as Parameters<typeof buildTestApp>[1]);
    cleanups.push(() => context.close());
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(ownerProfile());
    const response = await sendAs(context.app, 'dono-1', { method: 'GET', url: '/api/finance/balances' });
    expect(response.statusCode, response.body).toBe(200);
    const accounts = (response.json() as { data: { accounts: Array<{ asOf: string }> } }).data.accounts;
    return accounts[0]!.asOf;
  }

  it('saldo por conta sem data: o dia da empresa (Manaus 31/12), não o dia UTC nem o de São Paulo', async () => {
    expect(await balancesAsOf(MANAUS, PLAN_CLOCK)).toBe('2026-12-31');
    expect(await balancesAsOf(MANAUS, SPLIT_CLOCK)).toBe('2026-12-31');
    expect(await balancesAsOf(SAO_PAULO, SPLIT_CLOCK)).toBe('2027-01-01');
  });

  async function openingDateOf(timeZone: string, at: Date): Promise<string> {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at);
    const backend = inMemoryFinanceSetupBackend({ now: () => at });
    await backend.repository.provisionDefaults(SCOPE);
    backend.repository.setBusinessTimeZone(SCOPE, timeZone);
    const context = await buildTestApp({}, { ...accessTestMemberData(), financeSetup: { backend } } as Parameters<typeof buildTestApp>[1]);
    cleanups.push(() => context.close());
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(ownerProfile());
    const response = await sendAs(context.app, 'dono-1', { method: 'POST', url: '/api/finance/bank-accounts',
      payload: { idempotencyKey: `h5-${randomUUID()}`, name: `Conta nova ${randomUUID().slice(0, 6)}`, kind: 'corrente' } });
    expect(response.statusCode, response.body).toBe(201);
    return (response.json() as { data: { bankAccount: { openingDate: string } } }).data.bankAccount.openingDate;
  }

  it('saldo inicial da conta nova sem data: o dia da empresa', async () => {
    expect(await openingDateOf(MANAUS, PLAN_CLOCK)).toBe('2026-12-31');
    expect(await openingDateOf(MANAUS, SPLIT_CLOCK)).toBe('2026-12-31');
    expect(await openingDateOf(SAO_PAULO, SPLIT_CLOCK)).toBe('2027-01-01');
  });
});

describe('F4-H5: ponto 2 — previsão do Início no dia da empresa', () => {
  const ALL = new Set<DashboardResource>(['finance', 'tasks']);

  async function forecastOf(timeZone: string, at: Date): Promise<number> {
    const now = () => at;
    const setup = new InMemoryFinanceSetupRepository({ now });
    const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
    const scope = { tenantId: 'tenant-h5', companyId: randomUUID() };
    await setup.provisionDefaults(scope);
    setup.setBusinessTimeZone(scope, timeZone);
    const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties: new InMemoryFinancePartyReader(), now, audit: async () => undefined }));
    const actor: FinanceActor = { actorId: 'usuario-h5', access: ownerAccess, via: 'api' };
    await service.createDocument(undefined, actor, scope, {
      direction: 'receber', description: 'Venda de 31/12', competenceDate: '2026-12-01', origin: 'manual', ownerId: 'usuario-h5',
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 50_000 }],
      installments: [{ dueDate: '2026-12-31', amountCents: 50_000 }], idempotencyKey: `h5-${randomUUID()}`,
    });
    const source = createDashboardFinanceSource({ backend: { ledger, transaction: (_scope, work) => work(undefined) }, now });
    const dashboard = new DashboardService({ listAll: async () => [] }, now, undefined,
      dashboardFinanceLoader(source, async () => dashboardFinanceVisibility('usuario-h5', ownerAccess)));
    // Dezembro inteiro no fuso da empresa.
    const offset = timeZone === MANAUS ? 4 : 3;
    const december: Pick<DashboardQuery, 'from' | 'to' | 'timezone' | 'page' | 'pageSize'> = {
      from: new Date(Date.UTC(2026, 11, 1, offset)), to: new Date(Date.UTC(2027, 0, 1, offset) - 1), timezone: timeZone, page: 1, pageSize: 25,
    };
    const summary = await dashboard.summary({ ...scope, ...december }, ALL);
    return summary.financeOverview?.receivableForecast ?? -1;
  }

  it('a parcela que vence hoje (31/12 em Manaus) está na previsão; em São Paulo o dia já virou', async () => {
    expect(await forecastOf(MANAUS, PLAN_CLOCK)).toBe(500);
    expect(await forecastOf(MANAUS, SPLIT_CLOCK)).toBe(500);
    expect(await forecastOf(SAO_PAULO, SPLIT_CLOCK)).toBe(0);
  });
});

describe('F4-H5: ponto 3 — Pix com vencimento (Pix Automático) conta os dias do dia da empresa', () => {
  it('vencimento 02/01: em Manaus faltam 2 dias (pode agendar); em São Paulo falta 1 (fora da janela)', () => {
    expect(() => assertPixAutomaticoWindow('2027-01-02', SPLIT_CLOCK, MANAUS)).not.toThrow();
    expect(() => assertPixAutomaticoWindow('2027-01-02', PLAN_CLOCK, MANAUS)).not.toThrow();
    expect(() => assertPixAutomaticoWindow('2027-01-02', SPLIT_CLOCK, SAO_PAULO)).toThrow(expect.objectContaining({ code: 'PIX_AUTOMATICO_WINDOW' }));
    // Sem fuso: o padrão de antes (São Paulo).
    expect(() => assertPixAutomaticoWindow('2027-01-02', SPLIT_CLOCK)).toThrow(expect.objectContaining({ code: 'PIX_AUTOMATICO_WINDOW' }));
  });
});

describe('F4-H5: ponto 4 — Asaas no dia da empresa', () => {
  function fakeAsaas(at: Date) {
    const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      if (method === 'POST') {
        posts.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
        if (url.pathname === '/v3/customers') return json({ id: 'cus_h5' });
        if (url.pathname === '/v3/transfers') return json({ id: 'tr_h5', status: 'PENDING', value: 10, externalReference: 'x' });
        return json({ id: 'pay_h5', status: 'PENDING', value: 10, billingType: 'PIX', externalReference: 'x' });
      }
      return json({ data: [], hasMore: false });
    }) as typeof fetch;
    const adapter = new AsaasAdapter({ baseUrl: 'http://127.0.0.1:4640', network: 'loopback', apiKey: 'chave-de-teste', webhookToken: 'token-de-teste', fetch: fetchImpl, now: () => at });
    return { adapter, posts };
  }

  async function pixDueDate(timeZone: string | undefined, at: Date): Promise<unknown> {
    const { adapter, posts } = fakeAsaas(at);
    await adapter.createCharge({
      chargeId: `cobranca-h5-${randomUUID()}`, kind: 'pix', amountCents: 1_000, dueDate: null, description: 'Pix H5',
      payer: { name: 'Pagador SINTETICO', document: { kind: 'cpf', value: '52998224725' }, email: null, phone: null, address: null },
      terms: { fineBp: 0, interestMonthlyBp: 0, discountCents: 0, discountUntil: null, graceDays: 0 },
      ...(timeZone ? { timeZone } : {}),
    } as Parameters<AsaasAdapter['createCharge']>[0]).catch(() => undefined);
    return posts.find((post) => post.path === '/v3/payments')?.body.dueDate;
  }

  it('Pix sem vencimento vence no dia da empresa', async () => {
    expect(await pixDueDate(MANAUS, PLAN_CLOCK)).toBe('2026-12-31');
    expect(await pixDueDate(MANAUS, SPLIT_CLOCK)).toBe('2026-12-31');
    expect(await pixDueDate(SAO_PAULO, SPLIT_CLOCK)).toBe('2027-01-01');
  });

  async function transferSchedule(timeZone: string, at: Date): Promise<unknown> {
    const { adapter, posts } = fakeAsaas(at);
    await adapter.payPix({ paymentId: `item-h5-${randomUUID()}`, pixKey: 'fornecedor@exemplo.test', amountCents: 1_000, scheduledFor: '2027-01-01',
      description: 'Lote H5', firstAttempt: true, timeZone });
    return posts.find((post) => post.path === '/v3/transfers')?.body.scheduleDate ?? null;
  }

  it('pagamento para 01/01: em Manaus (ainda 31/12) fica agendado; em São Paulo (já 01/01) sai na hora', async () => {
    expect(await transferSchedule(MANAUS, SPLIT_CLOCK)).toBe('2027-01-01');
    expect(await transferSchedule(MANAUS, PLAN_CLOCK)).toBe('2027-01-01');
    expect(await transferSchedule(SAO_PAULO, SPLIT_CLOCK)).toBeNull();
  });
});

describe('F4-H5: ponto 5 — importações no dia da empresa', () => {
  async function targetsToday(timeZone: string, at: Date): Promise<{ balances: string; titles: string }> {
    const setup = new InMemoryFinanceSetupRepository({ now: () => at });
    await setup.provisionDefaults(SCOPE);
    setup.setBusinessTimeZone(SCOPE, timeZone);
    const read = <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => work(undefined);
    const balances = bankBalancesImportWriter({ setup, read, pick: (tx: unknown) => tx, now: () => at, probe: { cashSummary: async () => ({ firstEntryDate: null }) } } as unknown as Parameters<typeof bankBalancesImportWriter>[0]);
    const titles = financeTitlesImportWriter({ setup, read, pick: (tx: unknown) => tx, now: () => at, parties: { search: async () => [], byDocuments: async () => [], all: async () => [] } } as unknown as Parameters<typeof financeTitlesImportWriter>[0]);
    const request = { actorId: 'dono-1' } as Parameters<NonNullable<typeof balances.context>>[2];
    const b = await balances.context!(SCOPE, [], request) as { today: string };
    const t = await titles.context!(SCOPE, [], request) as { today: string };
    return { balances: b.today, titles: t.today };
  }

  it('saldos iniciais e títulos importados contam do dia da empresa', async () => {
    expect(await targetsToday(MANAUS, PLAN_CLOCK)).toEqual({ balances: '2026-12-31', titles: '2026-12-31' });
    expect(await targetsToday(MANAUS, SPLIT_CLOCK)).toEqual({ balances: '2026-12-31', titles: '2026-12-31' });
    expect(await targetsToday(SAO_PAULO, SPLIT_CLOCK)).toEqual({ balances: '2027-01-01', titles: '2027-01-01' });
  });
});
