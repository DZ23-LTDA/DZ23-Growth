import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { financeDreRouteAccess } from '../api/src/access-control/route-inventory/f3-dre.js';
import { DEFAULT_DRE_LAYOUT_NAME, defaultDreLayoutId } from '../api/src/finance/dre/default-layout.js';
import { inMemoryDreBackend } from '../api/src/finance/dre/dre.service.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository, defaultCategoryId } from '../api/src/finance/setup/index.js';
import { registerFinanceDreRoutes } from '../api/src/plugins/finance-dre.js';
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
import { j2Scenario } from './helpers/dre-service-contract.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { DreService } from '../api/src/finance/dre/dre.service.js';
import type { FinanceDrePluginDependencies } from '../api/src/plugins/finance-dre.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';
import type { DreHarness } from './helpers/dre-service-contract.js';

/*
 * F3-B7: API do DRE e dos modelos no app de teste sem banco (razão e cadastros em memória; o Postgres
 * real está em dre.integration.test.ts). Pipeline: sessão (JWT) → empresa da sessão → RBAC → perfil
 * (403 ANTES do corpo) → zod (400) → serviço numa transação com a trilha → resposta.
 *   - DRE: relatórios: ver + ver as duas direções de título, sem "só os seus"; escopo de centro → partial;
 *   - modelos: ler com relatórios: ver OU configurações do financeiro: ver; gravar com financeiro: editar.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { empty?: boolean; access?: Partial<Record<string, EffectiveAccess>>; audit?: AuditSink } = {}) {
  const now = () => new Date('2027-03-31T15:00:00Z');
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const backend = inMemoryDreBackend({ setup, ledger, now });
  for (const scope of [SCOPE, OTHER]) {
    await setup.provisionDefaults(scope);
    backend.memory.repository.provisionDefault(scope);
  }
  const events: AuditEvent[] = [];
  const audit: AuditSink = options.audit ?? { record: async (_request, event) => { events.push(event); } };
  const financeDre: FinanceDrePluginDependencies = { backend, audit };
  // Depois da junção, helpers/app.ts aceita `financeDre`; antes dela, a rota é registrada aqui.
  const testOptions = { ...accessTestMemberData(), financeDre };
  const context = await buildTestApp({}, testOptions);
  if (!context.app.hasRoute({ method: 'GET', url: '/api/finance/dre' })) await registerFinanceDreRoutes(context.app, financeDre);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    const custom = options.access?.[id];
    if (custom) return custom;
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: string, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor as AccessTestMember, { method, url, ...(payload === undefined ? {} : { payload }) });
  // Cenário fixo da J2 na empresa da sessão, lançado pelo serviço da B3 em memória.
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties, now, audit: async () => undefined }));
  const harness = {
    service, ledger, setup, dre: undefined as unknown as DreService<unknown>,
    run: (_scope, work) => work(undefined),
    freshScope: async () => SCOPE,
    addParty: async (scope, kind) => {
      const id = randomUUID();
      parties.add(scope, { id, kind, documentKind: kind === 'pf' ? 'cpf' : 'cnpj' });
      return id;
    },
    auditActions: async () => [],
    context: (scope) => ({ scope, actorId: 'x', audit: async () => undefined }),
  } satisfies DreHarness;
  return { app: context.app, backend, events, send, scenario: () => j2Scenario(harness) };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const totals = (report: { lines: Array<{ key: string; totalCents: number }> }) => Object.fromEntries(report.lines.map((line) => [line.key, line.totalCents]));
const restricted = (over: Partial<EffectiveAccess> = {}): EffectiveAccess => ({
  profileId: 'perfil-restrito', profileName: 'Financeiro restrito', isOwner: false,
  grants: [{ resource: 'reports', actions: ['view'], ownOnly: false }, { resource: 'finance_receivables', actions: ['view'], ownOnly: false },
    { resource: 'finance_payables', actions: ['view'], ownOnly: false }],
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  ...over,
});

describe('F3-B7: inventário de acesso', { timeout: 60_000 }, () => {
  it('toda rota do plugin tem decisão no fragmento f3-dre e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(financeDreRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && /^\/api\/finance\/dre/u.test(route.path))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toHaveLength(7);
  });

  it('perfil vazio recebe 403 ACCESS_* em todas, antes de ler o corpo', async () => {
    const { send } = await buildFixture({ empty: true });
    for (const route of Object.keys(financeDreRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(':id', defaultDreLayoutId(SCOPE));
      const response = await send('financeiro-1', method, url, method === 'GET' || method === 'DELETE' ? undefined : { qualquer: 'coisa' });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
  });
});

describe('F3-B7: GET /api/finance/dre', { timeout: 60_000 }, () => {
  it('cenário fixo da J2: competência 85827 e caixa 5827, conferidos com o razão; estorno volta o caixa a −35000', async () => {
    const { send, scenario } = await buildFixture();
    await scenario();
    const competencia = await send('financeiro-1', 'GET', '/api/finance/dre?from=2027-03&to=2027-03&basis=competencia');
    expect(competencia.statusCode).toBe(200);
    const report = data(competencia).report;
    expect(totals(report)).toMatchObject({ receita_bruta: 120_000, despesas_operacionais: -35_000, receitas_financeiras: 827, lucro_liquido: 85_827 });
    expect(report.ledgerCheck).toEqual({ ledgerResultCents: 85_827, reportResultCents: 85_827, differenceCents: 0 });
    expect(report.partial).toBe(false);
    const caixa = data(await send('contador-1', 'GET', '/api/finance/dre?from=2027-03&to=2027-03&basis=caixa')).report;
    expect(totals(caixa)).toMatchObject({ receita_bruta: 40_000, despesas_operacionais: -35_000, receitas_financeiras: 827, lucro_liquido: 5_827 });
  });

  it('padrão: base competência; modelo pedido pelo layoutId; modelo de outra empresa → 404', async () => {
    const { send } = await buildFixture();
    const response = await send('dono-1', 'GET', '/api/finance/dre?from=2027-01&to=2027-03');
    expect(response.statusCode).toBe(200);
    expect(data(response).report).toMatchObject({ basis: 'competencia', from: '2027-01', to: '2027-03', layoutId: defaultDreLayoutId(SCOPE) });
    const foreign = await send('dono-1', 'GET', `/api/finance/dre?from=2027-03&to=2027-03&layoutId=${defaultDreLayoutId(OTHER)}`);
    expect(foreign.statusCode).toBe(404);
    expect(errorCode(foreign.body)).toBe('DRE_LAYOUT_NOT_FOUND');
  });

  it('período inválido → 400 (formato) ou 422 (fora de ordem, mais de 24 meses)', async () => {
    const { send } = await buildFixture();
    expect((await send('dono-1', 'GET', '/api/finance/dre?from=2027-3&to=2027-03')).statusCode).toBe(400);
    expect((await send('dono-1', 'GET', '/api/finance/dre?from=2027-03&to=2027-03&basis=mensal')).statusCode).toBe(400);
    expect((await send('dono-1', 'GET', '/api/finance/dre?from=2027-03&to=2027-03&extra=1')).statusCode).toBe(400);
    const order = await send('dono-1', 'GET', '/api/finance/dre?from=2027-03&to=2027-01');
    expect([order.statusCode, errorCode(order.body)]).toEqual([422, 'DRE_RANGE_INVALID']);
    const large = await send('dono-1', 'GET', '/api/finance/dre?from=2025-01&to=2027-01');
    expect([large.statusCode, errorCode(large.body)]).toEqual([422, 'DRE_RANGE_TOO_LARGE']);
  });

  it('sem relatórios: ver (vendedor) → 403; só os seus nos títulos → 403 ACCESS_OWN_ONLY; uma direção só → 403', async () => {
    const own = restricted({ grants: [{ resource: 'reports', actions: ['view'], ownOnly: false }, { resource: 'finance_receivables', actions: ['view'], ownOnly: true },
      { resource: 'finance_payables', actions: ['view'], ownOnly: false }] });
    const oneSide = restricted({ grants: [{ resource: 'reports', actions: ['view'], ownOnly: false }, { resource: 'finance_receivables', actions: ['view'], ownOnly: false }] });
    const { send } = await buildFixture({ access: { 'admin-1': own, 'leitura-1': oneSide } });
    const seller = await send('vendedor-1', 'GET', '/api/finance/dre?from=2027-03&to=2027-03');
    expect([seller.statusCode, errorCode(seller.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
    const ownOnly = await send('admin-1', 'GET', '/api/finance/dre?from=2027-03&to=2027-03');
    expect([ownOnly.statusCode, errorCode(ownOnly.body)]).toEqual([403, 'ACCESS_OWN_ONLY']);
    const single = await send('leitura-1', 'GET', '/api/finance/dre?from=2027-03&to=2027-03');
    expect([single.statusCode, errorCode(single.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
  });

  it('perfil restrito ao centro A: soma só o visível e partial = true; filtrar por centro fora do escopo → 403 ACCESS_SCOPE_DENIED', async () => {
    const profiles: Partial<Record<string, EffectiveAccess>> = {};
    const { send, scenario } = await buildFixture({ access: profiles });
    const { fx } = await scenario();
    profiles['financeiro-1'] = restricted({ scopes: { bankAccountIds: 'all', costCenterIds: [fx.centerA] } });
    const report = await send('financeiro-1', 'GET', '/api/finance/dre?from=2027-03&to=2027-03&basis=competencia');
    expect(report.statusCode).toBe(200);
    expect(data(report).report).toMatchObject({ partial: true, ledgerCheck: { differenceCents: 0 } });
    expect(totals(data(report).report).lucro_liquido).toBe(85_827);
    const mine = await send('financeiro-1', 'GET', `/api/finance/dre?from=2027-03&to=2027-03&costCenterIds=${fx.centerA}`);
    expect(mine.statusCode).toBe(200);
    const outside = await send('financeiro-1', 'GET', `/api/finance/dre?from=2027-03&to=2027-03&costCenterIds=${fx.centerA},${fx.centerB}`);
    expect([outside.statusCode, errorCode(outside.body)]).toEqual([403, 'ACCESS_SCOPE_DENIED']);
    // Dono filtra pelo centro B: só a parte de B; sem restrição, partial = false.
    const owner = data(await send('dono-1', 'GET', `/api/finance/dre?from=2027-03&to=2027-03&costCenterIds=${fx.centerB}`)).report;
    expect(owner.partial).toBe(false);
    expect(totals(owner).lucro_liquido).toBe(0);
    // Conta restrita: no caixa, partial.
    profiles['contador-1'] = restricted({ scopes: { bankAccountIds: [fx.accountY], costCenterIds: 'all' } });
    const account = data(await send('contador-1', 'GET', '/api/finance/dre?from=2027-03&to=2027-03&basis=caixa')).report;
    expect(account.partial).toBe(true);
    expect(totals(account).lucro_liquido).toBe(0);
  });
});

describe('F3-B7: modelos de DRE', { timeout: 60_000 }, () => {
  it('lista com o padrão; contador lê; financeiro duplica, renomeia, marca padrão e apaga o antigo, com trilha', async () => {
    const { send, events } = await buildFixture();
    const list = await send('contador-1', 'GET', '/api/finance/dre-layouts');
    expect(list.statusCode).toBe(200);
    expect(data(list).items.map((layout: { name: string }) => layout.name)).toEqual([DEFAULT_DRE_LAYOUT_NAME]);
    const one = await send('leitura-1', 'GET', `/api/finance/dre-layouts/${defaultDreLayoutId(SCOPE)}`);
    expect(one.statusCode).toBe(200);
    expect(data(one).layout.lines).toHaveLength(15);

    const key = `copia-${randomUUID()}`;
    const copy = await send('financeiro-1', 'POST', `/api/finance/dre-layouts/${defaultDreLayoutId(SCOPE)}/duplicate`, { idempotencyKey: key });
    expect(copy.statusCode).toBe(201);
    const copied = data(copy).layout;
    expect(copied).toMatchObject({ name: `Cópia de ${DEFAULT_DRE_LAYOUT_NAME}`, isDefault: false });
    const again = await send('financeiro-1', 'POST', `/api/finance/dre-layouts/${defaultDreLayoutId(SCOPE)}/duplicate`, { idempotencyKey: key });
    expect([again.statusCode, data(again).layout.id]).toEqual([200, copied.id]);

    const lines = copied.lines.map(({ id: _id, position: _position, ...line }: Record<string, unknown>) => line);
    const patched = await send('financeiro-1', 'PATCH', `/api/finance/dre-layouts/${copied.id}`, { name: 'Gerencial', isDefault: true, lines: [...lines].reverse() });
    expect(patched.statusCode).toBe(200);
    expect(data(patched).layout).toMatchObject({ name: 'Gerencial', isDefault: true });
    const locked = await send('financeiro-1', 'DELETE', `/api/finance/dre-layouts/${copied.id}`);
    expect([locked.statusCode, errorCode(locked.body)]).toEqual([409, 'DRE_LAYOUT_DEFAULT_LOCKED']);
    const removed = await send('financeiro-1', 'DELETE', `/api/finance/dre-layouts/${defaultDreLayoutId(SCOPE)}`);
    expect(removed.statusCode).toBe(200);
    expect(events.map((event) => event.action)).toEqual(['finance.dre_layout.duplicate', 'finance.dre_layout.update', 'finance.dre_layout.delete']);
  });

  it('criar: modelo circular → 422 com os erros; categoria de outra empresa → 422; corpo fora do formato → 400; contador → 403', async () => {
    const { send } = await buildFixture();
    const formula = (key: string, other: string) => ({ key, label: key, kind: 'formula', formula: { op: 'soma', terms: [{ key: other, sign: 1 }] }, showPercent: false });
    const cycle = await send('financeiro-1', 'POST', '/api/finance/dre-layouts', { idempotencyKey: `l-${randomUUID()}`, name: 'Circular', lines: [formula('a', 'b'), formula('b', 'a')] });
    expect([cycle.statusCode, errorCode(cycle.body)]).toEqual([422, 'DRE_LAYOUT_INVALID']);
    expect(JSON.parse(cycle.body).error.details.errors).toEqual([{ key: 'a', code: 'FORMULA_CYCLE' }, { key: 'b', code: 'FORMULA_CYCLE' }]);
    const foreign = await send('financeiro-1', 'POST', '/api/finance/dre-layouts', { idempotencyKey: `l-${randomUUID()}`, name: 'De fora',
      lines: [{ key: 'x', label: 'X', kind: 'categorias', categoryIds: [defaultCategoryId(OTHER, 'aluguel')], showPercent: false }] });
    expect([foreign.statusCode, errorCode(foreign.body)]).toEqual([422, 'DRE_LAYOUT_CATEGORY_UNKNOWN']);
    const shape = await send('financeiro-1', 'POST', '/api/finance/dre-layouts', { idempotencyKey: `l-${randomUUID()}`, name: 'Forma',
      lines: [{ key: 'x', label: 'X', kind: 'grupos', categoryIds: [defaultCategoryId(SCOPE, 'aluguel')], showPercent: false }] });
    expect(shape.statusCode).toBe(400);
    const badKey = await send('financeiro-1', 'POST', '/api/finance/dre-layouts', { idempotencyKey: `l-${randomUUID()}`, name: 'Chave',
      lines: [{ key: 'Linha 1', label: 'X', kind: 'titulo', showPercent: false }] });
    expect(badKey.statusCode).toBe(400);
    const accountant = await send('contador-1', 'POST', '/api/finance/dre-layouts', { idempotencyKey: `l-${randomUUID()}`, name: 'X', lines: [] });
    expect([accountant.statusCode, errorCode(accountant.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
    const ok = await send('financeiro-1', 'POST', '/api/finance/dre-layouts', { idempotencyKey: `l-${randomUUID()}`, name: 'Enxuto',
      lines: [{ key: 'receita', label: 'Receita', kind: 'grupos', dreGroups: ['receita_bruta'], showPercent: true },
        { key: 'lucro_liquido', label: '= Resultado', kind: 'formula', formula: { op: 'soma', terms: [{ key: 'receita', sign: 1 }] } }] });
    expect(ok.statusCode).toBe(201);
    expect(data(ok).layout.lines.map((line: { key: string; showPercent: boolean }) => [line.key, line.showPercent])).toEqual([['receita', true], ['lucro_liquido', false]]);
  });

  it('PATCH vazio → 400 DRE_LAYOUT_PATCH_EMPTY; desmarcar o padrão → 409; trilha que falha → 503', async () => {
    const failing: AuditSink = {
      record: async () => { throw new Error('trilha fora'); },
      recordInTransaction: async () => { throw new Error('trilha fora'); },
    } as unknown as AuditSink;
    const { send } = await buildFixture({ audit: failing });
    const empty = await send('financeiro-1', 'PATCH', `/api/finance/dre-layouts/${defaultDreLayoutId(SCOPE)}`, {});
    expect([empty.statusCode, errorCode(empty.body)]).toEqual([400, 'DRE_LAYOUT_PATCH_EMPTY']);
    const unset = await send('financeiro-1', 'PATCH', `/api/finance/dre-layouts/${defaultDreLayoutId(SCOPE)}`, { isDefault: false });
    expect([unset.statusCode, errorCode(unset.body)]).toEqual([409, 'DRE_LAYOUT_DEFAULT_REQUIRED']);
    // Sem trilha, a escrita é recusada (503); o desfazer da gravação junto está no Postgres (dre.integration.test.ts).
    const rename = await send('financeiro-1', 'PATCH', `/api/finance/dre-layouts/${defaultDreLayoutId(SCOPE)}`, { name: 'Outro nome' });
    expect([rename.statusCode, errorCode(rename.body)]).toEqual([503, 'AUDIT_WRITE_FAILED']);
  });
});
