import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { financePeriodLockRouteAccess } from '../api/src/access-control/route-inventory/r27-trava-do-mes.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { InMemoryFinancePeriodRepository } from '../api/src/finance/period-lock/index.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/* R27 DIN-1: rotas de fechar e reabrir o mês e das pendências, no app de teste sem banco. O Postgres real está em r27-din1-trava-do-mes.integration.test.ts. */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const BASE = '/api/finance/period-lock';
const now = () => new Date('2026-01-10T15:00:00.000Z');
const key = () => `din1-${randomUUID()}`;
const data = (response: { body: string }) => JSON.parse(response.body).data;

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return { profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })) };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

async function fixture(access: Partial<Record<AccessTestMember, EffectiveAccess>> = {}) {
  const ledger = new InMemoryFinanceLedgerRepository({ setup: new InMemoryFinanceSetupRepository({ now }), now });
  const events: AuditEvent[] = [];
  const context = await buildTestApp({}, { ...accessTestMemberData(), financePeriodLock: { now, audit: { record: async (_request, event) => { events.push(event); } },
    backend: { repository: new InMemoryFinancePeriodRepository(ledger, now), transaction: (_scope, work) => work('tx'), auditTransaction: () => undefined } } });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => access[request.actor!.id as AccessTestMember] ?? preset(request.actor!.id as AccessTestMember));
  closers.push(() => context.close());
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  const change = async (action: 'fechar' | 'reabrir', closedThrough: string | null, extra: object = {}) => {
    const { preview } = data(await send('dono-1', 'POST', `${BASE}/preview`, { action, closedThrough }));
    return send('dono-1', 'POST', `${BASE}/${action === 'fechar' ? 'close' : 'reopen'}`, { closedThrough, previewHash: preview.previewHash, idempotencyKey: key(), ...extra });
  };
  return { app: context.app, ledger, events, send, change };
}

describe('R27 DIN-1: rotas da trava do mês', () => {
  it('toda rota do plugin tem decisão no inventário e vice-versa', async () => {
    const { app } = await fixture();
    const registered = [...new Set(app.routePolicyInventory.filter((route) => route.method !== 'HEAD' && /^\/api\/finance\/(period-lock|late-facts|cancelled-returns)/u.test(route.path)).map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(Object.keys(financePeriodLockRouteAccess.routes).sort());
    expect(registered).toHaveLength(8);
  });

  it('perfil vazio: toda rota nega com 403 antes de olhar o corpo', async () => {
    const { send } = await fixture({ 'leitura-1': EMPTY_ACCESS });
    for (const route of Object.keys(financePeriodLockRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await send('leitura-1', method, path.replace(':id', randomUUID()), method === 'GET' ? undefined : { campo: true });
      expect(response.statusCode, `${route} ${response.body}`).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_|^AUTH_PERMISSION_DENIED$/u);
    }
  });

  it('fechar com a prévia, repetir a chave, reabrir com motivo: histórico, trilha e situação', async () => {
    const { send, change, events } = await fixture();
    expect(data(await send('dono-1', 'GET', BASE))).toMatchObject({ closedThrough: null, nextMonthEnd: '2025-12-31', history: [] });
    const { preview } = data(await send('dono-1', 'POST', `${BASE}/preview`, { action: 'fechar', closedThrough: '2025-12-31' }));
    const body = { closedThrough: '2025-12-31', previewHash: preview.previewHash, idempotencyKey: key() };
    const closed = await send('dono-1', 'POST', `${BASE}/close`, body);
    expect(closed.statusCode, closed.body).toBe(201);
    const again = await send('dono-1', 'POST', `${BASE}/close`, body);
    expect([again.statusCode, data(again).event.id]).toEqual([200, data(closed).event.id]);
    const reused = await send('dono-1', 'POST', `${BASE}/close`, { ...body, closedThrough: '2025-11-30' });
    expect([reused.statusCode, errorCode(reused.body)]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);

    const noReason = await change('reabrir', '2025-11-30');
    expect([noReason.statusCode, errorCode(noReason.body)]).toEqual([400, 'VALIDATION_ERROR']);
    expect((await change('reabrir', '2025-11-30', { reason: '   ' })).statusCode).toBe(400);
    expect((await change('reabrir', '2025-11-30', { reason: 'Nota esquecida' })).statusCode).toBe(201);
    const state = data(await send('dono-1', 'GET', BASE));
    expect(state).toMatchObject({ closedThrough: '2025-11-30', history: [{ action: 'reabrir', reason: 'Nota esquecida', createdBy: 'dono-1' }, { action: 'fechar', reason: null }] });
    expect(events.map((event) => event.action)).toEqual(['finance.period.close', 'finance.period.reopen']);
  });

  it('prévia velha → 409; mês não terminado → 422; data ou campo fora do contrato → 400', async () => {
    const { send, ledger } = await fixture();
    const { preview } = data(await send('dono-1', 'POST', `${BASE}/preview`, { action: 'fechar', closedThrough: '2025-12-31' }));
    ledger.setClosedThrough(SCOPE, '2025-10-31');
    const stale = await send('dono-1', 'POST', `${BASE}/close`, { closedThrough: '2025-12-31', previewHash: preview.previewHash, idempotencyKey: key() });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'FINANCE_PERIOD_CHANGED']);
    const early = await send('dono-1', 'POST', `${BASE}/preview`, { action: 'fechar', closedThrough: '2026-01-31' });
    expect([early.statusCode, errorCode(early.body)]).toEqual([422, 'FINANCE_PERIOD_INVALID']);
    for (const payload of [{ action: 'fechar', closedThrough: '31/12/2025' }, { action: 'fechar', closedThrough: '2025-12-31', outro: 1 }, { action: 'apagar', closedThrough: null }]) {
      expect((await send('dono-1', 'POST', `${BASE}/preview`, payload)).statusCode).toBe(400);
    }
  });

  it('quem só edita fecha mas não reabre; quem só vê não faz a prévia', async () => {
    const only = (...actions: Array<'view' | 'edit' | 'approve'>): EffectiveAccess => ({ ...EMPTY_ACCESS, scopes: { bankAccountIds: 'all', costCenterIds: 'all' }, grants: [{ resource: 'finance_setup', actions, ownOnly: false }] });
    const { send } = await fixture({ 'admin-1': only('view', 'edit'), 'financeiro-1': only('view') });
    const { preview } = data(await send('admin-1', 'POST', `${BASE}/preview`, { action: 'fechar', closedThrough: '2025-12-31' }));
    expect((await send('admin-1', 'POST', `${BASE}/close`, { closedThrough: '2025-12-31', previewHash: preview.previewHash, idempotencyKey: key() })).statusCode).toBe(201);
    expect((await send('admin-1', 'POST', `${BASE}/reopen`, { closedThrough: null, previewHash: preview.previewHash, idempotencyKey: key(), reason: 'Motivo' })).statusCode).toBe(403);
    expect((await send('financeiro-1', 'POST', `${BASE}/preview`, { action: 'fechar', closedThrough: '2025-12-31' })).statusCode).toBe(403);
    expect((await send('financeiro-1', 'GET', BASE)).statusCode).toBe(200);
  });

  it('pendências: cada perfil vê só a sua direção; fora do que vê → 404; resolver pede observação e vale uma vez', async () => {
    const seesReceivables: EffectiveAccess = { ...EMPTY_ACCESS, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
      grants: [{ resource: 'finance_setup', actions: ['view', 'edit'], ownOnly: false }, { resource: 'finance_receivables', actions: ['view'], ownOnly: true }] };
    const { send, ledger, events } = await fixture({ 'admin-1': seesReceivables, 'financeiro-1': { ...seesReceivables, scopes: { bankAccountIds: 'all', costCenterIds: [randomUUID()] } } });
    const add = (direction: 'receber' | 'pagar', ownerId: string, amountCents: number) => ledger.insertLateFact('tx', SCOPE, { source: 'cobranca', subjectKind: 'baixa', subjectId: randomUUID(), documentId: null,
      factDate: '2025-12-20', postedOn: '2026-01-10', direction, amountCents, ownerId, createdBy: 'sistema:cobranca' });
    await add('receber', 'admin-1', 101);
    await add('receber', 'outra', 202);
    await add('pagar', 'admin-1', 303);
    const seen = async (actor: AccessTestMember, query = '') => data(await send(actor, 'GET', `/api/finance/late-facts${query}`)).items.map((row: { amountCents: number }) => row.amountCents);
    expect(await seen('dono-1')).toEqual([303, 202, 101]);
    expect(await seen('dono-1', '?page=2&pageSize=2')).toEqual([101]);
    expect(await seen('admin-1')).toEqual([101]);
    expect(await seen('financeiro-1')).toEqual([]);
    const [payable, , mine] = data(await send('dono-1', 'GET', '/api/finance/late-facts')).items;
    const resolve = (id: string, note: unknown) => send('admin-1', 'POST', `/api/finance/late-facts/${id}/resolve`, { note });
    const hidden = await resolve(payable.id, 'Conferi');
    expect([hidden.statusCode, errorCode(hidden.body)]).toEqual([404, 'FINANCE_LATE_FACT_NOT_FOUND']);
    expect((await resolve(mine.id, '')).statusCode).toBe(400);
    const done = await resolve(mine.id, 'Conferi com o banco');
    expect(data(done).lateFact).toMatchObject({ status: 'resolvida', resolvedBy: 'admin-1', resolutionNote: 'Conferi com o banco', amountCents: 101 });
    const twice = await resolve(mine.id, 'De novo');
    expect([twice.statusCode, errorCode(twice.body)]).toEqual([409, 'FINANCE_LATE_FACT_RESOLVED']);
    expect(await seen('dono-1', '?status=resolvida')).toEqual([101]);
    expect(events.map((event) => event.action)).toEqual(['finance.late_fact.resolve']);
  });
});