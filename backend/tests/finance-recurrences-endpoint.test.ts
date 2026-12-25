import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { financeRecurrencesRouteAccess } from '../api/src/access-control/route-inventory/f3-recorrencias.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { InMemoryFinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import { RecurrencesService, inMemoryRecurrencesBackend } from '../api/src/finance/recurrences/recurrences.service.js';
import { InMemoryFinanceSetupRepository, defaultCategoryId } from '../api/src/finance/setup/index.js';
import { registerFinanceRecurrencesRoutes } from '../api/src/plugins/finance-recurrences.js';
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
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { FinanceRecurrencesPluginDependencies } from '../api/src/plugins/finance-recurrences.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F3-B8: API dos lançamentos recorrentes no app de teste sem banco (recorrências, razão e cadastros em
 * memória; o Postgres real está em finance-recurrences.integration.test.ts). Pipeline: sessão (JWT) →
 * empresa da sessão → RBAC → perfil (403 ANTES do corpo) → zod (400) → serviço numa transação com a trilha.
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
  const now = () => new Date('2027-01-20T15:00:00Z');
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  for (const scope of [SCOPE, OTHER]) await setup.provisionDefaults(scope);
  const backend = inMemoryRecurrencesBackend({ setup, ledger, parties, now });
  const events: AuditEvent[] = [];
  const audit: AuditSink = options.audit ?? { record: async (_request, event) => { events.push(event); } };
  const financeRecurrences: FinanceRecurrencesPluginDependencies = { backend, audit, now };
  // Depois da junção, helpers/app.ts aceita `financeRecurrences`; antes dela, a rota é registrada aqui.
  const testOptions = { ...accessTestMemberData(), financeRecurrences };
  const context = await buildTestApp({}, testOptions);
  if (!context.app.hasRoute({ method: 'GET', url: '/api/finance/recurrences' })) await registerFinanceRecurrencesRoutes(context.app, financeRecurrences);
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
  const worker = new RecurrencesService({ backend, now });
  return { app: context.app, backend, ledger, events, send, worker };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const rentBody = (over: Record<string, unknown> = {}) => ({
  idempotencyKey: 'aluguel-loja-0001',
  direction: 'pagar',
  description: 'Aluguel da loja',
  frequency: 'mensal',
  dayOfMonth: 31,
  startDate: '2027-02-01',
  end: { mode: 'sem_fim' },
  template: { allocations: [{ categoryId: defaultCategoryId(SCOPE, 'aluguel'), amountCents: 250_000 }], paymentMethod: 'boleto' },
  ...over,
});

describe('F3-B8: inventário de acesso', { timeout: 60_000 }, () => {
  it('toda rota do plugin tem decisão no fragmento f3-recorrencias e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(financeRecurrencesRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && /^\/api\/finance\/recurrences/u.test(route.path))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toHaveLength(7);
  });

  it('perfil vazio recebe 403 ACCESS_* em todas, antes de ler o corpo', async () => {
    const { send } = await buildFixture({ empty: true });
    for (const route of Object.keys(financeRecurrencesRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(':id', '00000000-0000-4000-8000-000000000001');
      const response = await send('financeiro-1', method, url, method === 'GET' ? undefined : { qualquer: 'coisa' });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
  });
});

describe('F3-B8: /api/finance/recurrences', { timeout: 60_000 }, () => {
  it('cria (201), repete a chave (200, a mesma), corpo diferente (422) e lista com a prévia das datas', async () => {
    const { send, events } = await buildFixture();
    const created = await send('financeiro-1', 'POST', '/api/finance/recurrences', rentBody());
    expect(created.statusCode).toBe(201);
    const recurrence = data(created).recurrence;
    expect(recurrence).toMatchObject({ direction: 'pagar', frequency: 'mensal', dayOfMonth: 31, status: 'ativa', nextDate: '2027-02-28', totalCents: 250_000,
      generateDaysBefore: 5, ownerId: 'financeiro-1', upcoming: ['2027-02-28', '2027-03-31', '2027-04-30'] });
    expect(recurrence).not.toHaveProperty('idempotencyKey');
    const again = await send('financeiro-1', 'POST', '/api/finance/recurrences', rentBody());
    expect([again.statusCode, data(again).recurrence.id]).toEqual([200, recurrence.id]);
    const reused = await send('financeiro-1', 'POST', '/api/finance/recurrences', rentBody({ description: 'Outro' }));
    expect([reused.statusCode, errorCode(reused.body)]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    const list = await send('contador-1', 'GET', '/api/finance/recurrences?direction=pagar');
    expect(list.statusCode).toBe(200);
    expect(data(list)).toMatchObject({ items: [{ id: recurrence.id }], partial: false });
    expect(events.filter((event) => event.action === 'finance.recurrence.create')).toHaveLength(1);
  });

  it('corpo inválido → 400 (campo desconhecido, formato) ou 422 (regra); outra empresa no rateio → 422', async () => {
    const { send } = await buildFixture();
    expect((await send('financeiro-1', 'POST', '/api/finance/recurrences', rentBody({ extra: 1 }))).statusCode).toBe(400);
    expect((await send('financeiro-1', 'POST', '/api/finance/recurrences', rentBody({ frequency: 'diaria' }))).statusCode).toBe(400);
    expect((await send('financeiro-1', 'POST', '/api/finance/recurrences', rentBody({ startDate: '01/02/2027' }))).statusCode).toBe(400);
    const noDay = await send('financeiro-1', 'POST', '/api/finance/recurrences', rentBody({ idempotencyKey: 'sem-dia-0001', dayOfMonth: null }));
    expect([noDay.statusCode, errorCode(noDay.body)]).toEqual([422, 'RECURRENCE_INVALID']);
    const foreign = await send('financeiro-1', 'POST', '/api/finance/recurrences', rentBody({ idempotencyKey: 'outra-empresa-01',
      template: { allocations: [{ categoryId: defaultCategoryId(OTHER, 'aluguel'), amountCents: 100 }] } }));
    expect([foreign.statusCode, errorCode(foreign.body)]).toEqual([422, 'RECURRENCE_REF_INVALID']);
  });

  it('acesso pela direção: comprador cria a pagar mas não a receber; vendedor ("só os seus") não cria; contador só lê', async () => {
    const buyer: EffectiveAccess = { profileId: 'comprador', profileName: 'Comprador', isOwner: false,
      grants: [{ resource: 'finance_payables', actions: ['view', 'create'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    const { send } = await buildFixture({ access: { 'admin-1': buyer } });
    expect((await send('admin-1', 'POST', '/api/finance/recurrences', rentBody())).statusCode).toBe(201);
    const income = await send('admin-1', 'POST', '/api/finance/recurrences', rentBody({ idempotencyKey: 'receita-fixa-01', direction: 'receber',
      template: { allocations: [{ categoryId: defaultCategoryId(SCOPE, 'servicos'), amountCents: 9_900 }] } }));
    expect([income.statusCode, errorCode(income.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
    expect((await send('vendedor-1', 'POST', '/api/finance/recurrences', rentBody({ idempotencyKey: 'vendedor-0001' }))).statusCode).toBe(403);
    expect((await send('contador-1', 'POST', '/api/finance/recurrences', rentBody({ idempotencyKey: 'contador-0001' }))).statusCode).toBe(403);
    const sellerList = await send('vendedor-1', 'GET', '/api/finance/recurrences?direction=pagar');
    expect([sellerList.statusCode, errorCode(sellerList.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
    // O vendedor só enxerga a receber (e só as dele): a despesa não aparece e o detalhe é 404.
    const sellerAll = await send('vendedor-1', 'GET', '/api/finance/recurrences');
    expect(data(sellerAll)).toMatchObject({ items: [], partial: true });
  });

  it('detalhe com as ocorrências geradas pelo worker; pausar, retomar, editar e encerrar com a trilha', async () => {
    const { send, worker, events } = await buildFixture();
    const id = data(await send('financeiro-1', 'POST', '/api/finance/recurrences', rentBody())).recurrence.id;
    await worker.generateDue(SCOPE, { now: new Date('2027-03-31T15:00:00Z'), audit: async () => undefined });
    const detail = await send('contador-1', 'GET', `/api/finance/recurrences/${id}`);
    expect(detail.statusCode).toBe(200);
    expect(data(detail).recurrence).toMatchObject({ generatedCount: 2, nextDate: '2027-04-30' });
    expect(data(detail).recurrence.runs.map((run: { dueDate: string }) => run.dueDate)).toEqual(['2027-02-28', '2027-03-31']);

    const paused = await send('financeiro-1', 'POST', `/api/finance/recurrences/${id}/pause`, { reason: 'Negociando com o dono' });
    expect([paused.statusCode, data(paused).recurrence.status]).toEqual([200, 'pausada']);
    const again = await send('financeiro-1', 'POST', `/api/finance/recurrences/${id}/pause`);
    expect([again.statusCode, errorCode(again.body)]).toEqual([409, 'RECURRENCE_STATUS_INVALID']);
    expect((await send('financeiro-1', 'POST', `/api/finance/recurrences/${id}/resume`, {})).statusCode).toBe(200);
    const edited = await send('financeiro-1', 'PATCH', `/api/finance/recurrences/${id}`, { dayOfMonth: 10, generateDaysBefore: 3 });
    expect(data(edited).recurrence).toMatchObject({ dayOfMonth: 10, generateDaysBefore: 3, nextDate: '2027-04-10' });
    expect((await send('financeiro-1', 'PATCH', `/api/finance/recurrences/${id}`, {})).statusCode).toBe(400);
    expect((await send('contador-1', 'PATCH', `/api/finance/recurrences/${id}`, { description: 'x' })).statusCode).toBe(403);
    const ended = await send('financeiro-1', 'POST', `/api/finance/recurrences/${id}/end`, { reason: 'Saímos do imóvel' });
    expect(data(ended).recurrence).toMatchObject({ status: 'encerrada', nextDate: null, upcoming: [] });
    const late = await send('financeiro-1', 'PATCH', `/api/finance/recurrences/${id}`, { description: 'Novo' });
    expect([late.statusCode, errorCode(late.body)]).toEqual([409, 'RECURRENCE_ENDED']);
    expect(events.map((event) => event.action)).toEqual(['finance.recurrence.create', 'finance.recurrence.pause', 'finance.recurrence.resume',
      'finance.recurrence.update', 'finance.recurrence.end']);
  });

  it('FIX-REV-E: trocar o valor sem versão → 400; com a versão velha → 409 com o que vale agora no corpo da resposta', async () => {
    const { send } = await buildFixture();
    const created = data(await send('financeiro-1', 'POST', '/api/finance/recurrences', rentBody())).recurrence;
    const url = `/api/finance/recurrences/${created.id}`;
    const template = (amountCents: number) => ({ allocations: [{ categoryId: defaultCategoryId(SCOPE, 'aluguel'), amountCents }] });
    const missing = await send('financeiro-1', 'PATCH', url, { template: template(1) });
    expect([missing.statusCode, errorCode(missing.body)]).toEqual([400, 'RECURRENCE_VERSION_REQUIRED']);
    const raised = await send('financeiro-1', 'PATCH', url, { template: template(260_000), version: created.version });
    expect(raised.statusCode, raised.body).toBe(200);
    const stale = await send('financeiro-1', 'PATCH', url, { template: template(250_000), version: created.version });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'RECURRENCE_CHANGED']);
    expect(JSON.parse(stale.body).error.details).toMatchObject({ current: { version: data(raised).recurrence.version, amountCents: 260_000 } });
    expect(data(await send('financeiro-1', 'GET', url)).recurrence.totalCents).toBe(260_000);
  });

  it('id de outra empresa ou inexistente → 404; id malformado → 400', async () => {
    const { send, worker } = await buildFixture();
    const foreign = await worker.create({ scope: OTHER, actorId: 'dono-1', access: preset('dono-1'), audit: async () => undefined }, {
      idempotencyKey: 'outra-empresa-02', direction: 'pagar', description: 'Aluguel de B', frequency: 'mensal', dayOfMonth: 5, startDate: '2027-02-01',
      end: { mode: 'sem_fim' }, template: { allocations: [{ categoryId: defaultCategoryId(OTHER, 'aluguel'), amountCents: 100 }] } });
    const response = await send('dono-1', 'GET', `/api/finance/recurrences/${foreign.recurrence.id}`);
    expect([response.statusCode, errorCode(response.body)]).toEqual([404, 'RECURRENCE_NOT_FOUND']);
    expect((await send('dono-1', 'POST', `/api/finance/recurrences/${foreign.recurrence.id}/end`, {})).statusCode).toBe(404);
    expect((await send('dono-1', 'GET', '/api/finance/recurrences/nao-e-uuid')).statusCode).toBe(400);
  });

  it('trilha fora do ar → 503 e nada fica gravado', async () => {
    const failing: AuditSink = { record: async () => { throw new Error('trilha fora do ar'); } };
    const { send, backend } = await buildFixture({ audit: failing });
    const response = await send('financeiro-1', 'POST', '/api/finance/recurrences', rentBody());
    expect(response.statusCode).toBe(503);
    expect(await backend.repository.list(undefined, SCOPE, {})).toEqual([]);
  });
});
