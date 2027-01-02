import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { lgpdTitularRouteAccess } from '../api/src/access-control/route-inventory/f2-lgpd-titular.js';
import { inMemoryPartiesStore } from '../api/src/parties/index.js';
import { registerPrivacySubjectsRoutes } from '../api/src/plugins/privacy-subjects.js';
import { inMemoryPrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { InMemoryAuditTrailStore } from '../api/src/audit-trail/in-memory-audit-trail.repository.js';
import type { ContractSnapshot, FinanceSnapshot, ReceivableSnapshot } from '../api/src/privacy/subject-requests/index.js';

/*
 * F2-H3: API da LGPD do titular no app de teste (pessoas e pedidos em memória; o Postgres real está em
 * privacy-subjects.integration.test.ts). Pipeline de produção: sessão → empresa da sessão → RBAC →
 * perfil (privacy_requests.<ação>) ANTES do corpo → zod → serviço numa transação → auditoria na
 * transação. Atendente registra e acompanha pedidos, mas não exporta nem anonimiza (approve).
 *
 * Junção: o app de teste ainda não liga as rotas (app.ts é do coordenador); o teste as registra no
 * app montado, antes do ready, exatamente como o trecho de junção fará.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };

function preset(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const PROFILES: Record<string, EffectiveAccess> = {
  'dono-1': preset('dono'),
  'admin-1': preset('administrador'),
  'atendente-1': preset('atendente'),
  'vendedor-1': preset('vendedor'),
  'leitura-1': preset('somente_leitura'),
  'financeiro-1': preset('financeiro'),
  // Aprova pedidos de privacidade mas não vê clientes: não exporta nem anonimiza quem não vê.
  'contador-1': { profileId: 'custom', profileName: 'Personalizado', isOwner: false, grants: [{ resource: 'privacy_requests', actions: ['view', 'create', 'approve'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } },
};

type Fixture = Awaited<ReturnType<typeof buildFixture>>;
type AppOptions = NonNullable<Parameters<typeof buildTestApp>[1]>;
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

async function buildFixture(options: { profiles?: Record<string, EffectiveAccess> } = {}) {
  const partiesStore = inMemoryPartiesStore();
  const receivables = new Map<string, ReceivableSnapshot[]>();
  const contracts = new Map<string, ContractSnapshot[]>();
  // F3-FIX7a: a anonimização lê os títulos do razão (`finance`); `receivables` só alimenta a exportação em memória.
  const finance = new Map<string, FinanceSnapshot>();
  const clock = { now: new Date('2026-12-10T12:00:00.000Z') };
  const store = inMemoryPrivacySubjectsStore({
    parties: partiesStore.repository,
    receivables: async (_scope, partyId) => receivables.get(partyId) ?? [],
    contracts: async (_scope, partyId) => contracts.get(partyId) ?? [],
    finance: async (_scope, partyId) => finance.get(partyId) ?? { documents: [], activeCharges: 0, activePixMandates: 0, pendingUnappliedPayments: 0, bankTransactions: [], pixMandates: [] },
  });
  // SEG-13: as conversas saem no mesmo pedido (aqui o resultado é fixo; a limpeza no banco tem teste próprio).
  const erasersBeforeParty = [async () => ({ resource: 'conversations', anonymized: 1, doubtful: 0 })];
  const privacySubjects = { store, now: () => new Date(clock.now), erasersBeforeParty };
  // Depois da junção, `buildTestApp` liga as rotas com `privacySubjects`; antes, o teste as liga aqui.
  const appOptions = { ...accessTestMemberData(), parties: { store: partiesStore } } as AppOptions;
  Object.assign(appOptions, { privacySubjects });
  const context = await buildTestApp({}, appOptions);
  closers.push(() => context.close());
  if (!context.app.hasRoute({ method: 'POST', url: REQUESTS })) await registerPrivacySubjectsRoutes(context.app, privacySubjects);
  await context.app.ready();
  const profiles = options.profiles ?? PROFILES;
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    const profile = profiles[request.actor?.id ?? ''];
    if (!profile) throw new Error(`perfil de teste ausente para ${request.actor?.id ?? '(sem ator)'}`);
    return profile;
  });
  const maria = await partiesStore.repository.create(undefined, SCOPE, {
    kind: 'pf', roles: ['customer'], name: 'Maria Titular Souza', document: { kind: 'cpf', value: '52998224725' },
    email: 'maria@exemplo.test', phone: '1133334444', birthDate: '1990-05-01', notes: 'prefere contato por e-mail', tags: ['vip'],
    addresses: [{ kind: 'principal', street: 'Rua das Flores', number: '10', city: 'Campinas', state: 'SP', postalCode: '13010000' }],
    contacts: [{ name: 'Pedro Parente', phone: '11999990000' }],
  }, 'dono-1');
  const outra = await partiesStore.repository.create(undefined, SCOPE, {
    kind: 'pf', roles: ['customer'], name: 'Outra Pessoa Lima', document: { kind: 'cpf', value: '11144477735' },
    addresses: [{ kind: 'principal', street: 'Avenida Secreta', number: '99', city: 'Santos', state: 'SP' }],
  }, 'dono-1');
  const fixture = { context, app: context.app, store, partiesStore, receivables, contracts, finance, clock, maria, outra };
  return fixture;
}

type Body = { success: boolean; data: any; error: { code: string; message: string; details: Record<string, unknown> } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
const body = (response: { body: string }) => JSON.parse(response.body) as Body;

const REQUESTS = '/api/privacy/subject-requests';
let keySeq = 0;
const key = () => `chave-lgpd-${(keySeq += 1)}-${Date.now()}`;

async function openRequest(fixture: Fixture, payload: Record<string, unknown> = {}, actor = 'atendente-1') {
  const response = await sendAs(fixture.app, actor, {
    method: 'POST', url: REQUESTS,
    payload: { requesterName: 'Maria Titular Souza', channel: 'email', type: 'anonimizacao', partyId: fixture.maria.id, ...payload },
  });
  return response;
}

// O app de teste usa a trilha em memória (padrão de buildTestApp).
const auditOf = (fixture: Fixture, action: string) => (fixture.context.auditTrail as InMemoryAuditTrailStore).rows.filter((row) => row.action === action);

describe('F2-H3: pedidos do titular (POST/GET /api/privacy/subject-requests)', () => {
  it('sem sessão: 401', async () => {
    const fixture = await buildFixture();
    const response = await fixture.app.inject({ method: 'POST', url: REQUESTS, payload: { requesterName: 'x', channel: 'email', type: 'acesso' } });
    expect(response.statusCode).toBe(401);
  });

  it('perfil vazio: 403 antes de validar o corpo', async () => {
    const fixture = await buildFixture({ profiles: { ...PROFILES, 'atendente-1': EMPTY_ACCESS } });
    const response = await sendAs(fixture.app, 'atendente-1', { method: 'POST', url: REQUESTS, payload: { corpo: 'inválido' } });
    expect(response.statusCode).toBe(403);
    const list = await sendAs(fixture.app, 'atendente-1', { method: 'GET', url: REQUESTS });
    expect(list.statusCode).toBe(403);
  });

  it('atendente registra: protocolo sequencial por empresa, prazo de 15 dias, auditoria sem dado pessoal', async () => {
    const fixture = await buildFixture();
    const first = await openRequest(fixture);
    expect(first.statusCode).toBe(201);
    const second = await openRequest(fixture, { type: 'acesso', requesterName: 'Outra Pessoa Lima', partyId: fixture.outra.id });
    expect(second.statusCode).toBe(201);
    const a = body(first).data;
    const b = body(second).data;
    expect(a.protocol).toBe('LGPD-2026-000001');
    expect(b.protocol).toBe('LGPD-2026-000002');
    expect(a).toMatchObject({ status: 'aberto', type: 'anonimizacao', channel: 'email', partyId: fixture.maria.id, openedAt: '2026-12-10T12:00:00.000Z', dueAt: '2026-12-25T12:00:00.000Z', createdBy: 'atendente-1' });
    const events = auditOf(fixture, 'privacy.subject.request');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ resource: 'privacy_requests', recordId: a.id });
    expect(JSON.stringify(events)).not.toMatch(/Maria|Outra Pessoa|52998224725/u);
  });

  it('a mesma idempotencyKey devolve o mesmo pedido (200) sem novo protocolo', async () => {
    const fixture = await buildFixture();
    const idempotencyKey = key();
    const first = await openRequest(fixture, { idempotencyKey });
    const again = await openRequest(fixture, { idempotencyKey });
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(200);
    expect(body(again).data.id).toBe(body(first).data.id);
    expect(auditOf(fixture, 'privacy.subject.request')).toHaveLength(1);
  });

  it('F2-FIX9: repetir a chave de outra pessoa sem ver o titular → 404 (o replay não devolve o pedido sem reautorizar)', async () => {
    const fixture = await buildFixture();
    const idempotencyKey = key();
    expect((await openRequest(fixture, { idempotencyKey, details: 'cliente pediu por telefone' })).statusCode).toBe(201);
    // contador-1 registra pedidos de privacidade, mas não vê clientes.
    const replay = await openRequest(fixture, { idempotencyKey }, 'contador-1');
    expect(replay.statusCode).toBe(404);
    expect(replay.body).not.toContain('cliente pediu por telefone');
  });

  it('pessoa de outro id (inexistente) → 404; tipo fora da lista → 400', async () => {
    const fixture = await buildFixture();
    expect(errorCode((await openRequest(fixture, { partyId: '00000000-0000-4000-8000-000000000000' })).body)).toBe('PARTY_NOT_FOUND');
    const invalid = await openRequest(fixture, { type: 'apagar_tudo' });
    expect(invalid.statusCode).toBe(400);
  });

  it('lista com filtros: vencendo em até 3 dias destaca só os próximos do prazo; vendedor sem privacy_requests: 403', async () => {
    const fixture = await buildFixture();
    fixture.clock.now = new Date('2026-11-27T12:00:00.000Z');
    const old = body(await openRequest(fixture)).data;
    fixture.clock.now = new Date('2026-12-10T12:00:00.000Z');
    const fresh = body(await openRequest(fixture, { type: 'acesso' })).data;
    const all = body(await sendAs(fixture.app, 'atendente-1', { method: 'GET', url: REQUESTS })).data;
    expect(all.total).toBe(2);
    const oldItem = all.items.find((item: { id: string }) => item.id === old.id);
    expect(oldItem).toMatchObject({ daysToDue: 2, dueSoon: true });
    expect(all.items.find((item: { id: string }) => item.id === fresh.id)).toMatchObject({ daysToDue: 15, dueSoon: false });
    const soon = body(await sendAs(fixture.app, 'atendente-1', { method: 'GET', url: `${REQUESTS}?dueWithinDays=3` })).data;
    expect(soon.items.map((item: { id: string }) => item.id)).toEqual([old.id]);
    const byType = body(await sendAs(fixture.app, 'atendente-1', { method: 'GET', url: `${REQUESTS}?type=acesso` })).data;
    expect(byType.items.map((item: { id: string }) => item.id)).toEqual([fresh.id]);
    expect((await sendAs(fixture.app, 'vendedor-1', { method: 'GET', url: REQUESTS })).statusCode).toBe(403);
  });

  it('SEG-13: apagamentos incompletos: o filtro conta todos, não só os da primeira página, e respeita "só os seus"', async () => {
    const ownOnly: EffectiveAccess = { profileId: 'custom', profileName: 'Personalizado', isOwner: false, grants: [{ resource: 'privacy_requests', actions: ['view', 'create'], ownOnly: true }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    const fixture = await buildFixture({ profiles: { ...PROFILES, 'vendedor-1': ownOnly } });
    for (let index = 0; index < 3; index += 1) await openRequest(fixture, { type: 'acesso', partyId: undefined });
    const pending = [body(await openRequest(fixture)).data.id, body(await openRequest(fixture)).data.id];
    for (const row of fixture.store.memory.requests) if (pending.includes(row.request.id)) row.request = { ...row.request, status: 'em_andamento', erasePending: true };
    const list = async (query: string, actor = 'atendente-1') => body(await sendAs(fixture.app, actor, { method: 'GET', url: `${REQUESTS}?${query}` })).data;
    const first = await list('erasePending=true&page=1&pageSize=1');
    expect([first.items.length, first.total]).toEqual([1, 2]);
    expect(pending).toContain(first.items[0].id);
    expect((await list('erasePending=false')).total).toBe(3);
    expect((await list('erasePending=true', 'vendedor-1')).total).toBe(0);
    expect((await sendAs(fixture.app, 'atendente-1', { method: 'GET', url: `${REQUESTS}?erasePending=sim` })).statusCode).toBe(400);
  });

  it('um pedido pelo id: vem em qualquer situação, e "só os seus" continua valendo', async () => {
    const ownOnly: EffectiveAccess = { profileId: 'custom', profileName: 'Personalizado', isOwner: false, grants: [{ resource: 'privacy_requests', actions: ['view', 'create'], ownOnly: true }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    const fixture = await buildFixture({ profiles: { ...PROFILES, 'vendedor-1': ownOnly } });
    await openRequest(fixture, { type: 'acesso', partyId: undefined });
    const one = body(await openRequest(fixture)).data;
    for (const row of fixture.store.memory.requests) if (row.request.id === one.id) row.request = { ...row.request, status: 'em_andamento' };
    const ids = async (query: string, actor = 'atendente-1') => body(await sendAs(fixture.app, actor, { method: 'GET', url: `${REQUESTS}?${query}` })).data.items.map((item: { id: string }) => item.id);
    expect(await ids(`id=${one.id}`)).toEqual([one.id]);
    expect(await ids(`id=${one.id}&status=aberto`)).toEqual([]);
    expect(await ids(`id=${one.id}`, 'vendedor-1')).toEqual([]);
    expect(await ids('id=nao-existe')).toEqual([]);
  });

  it('"só os seus" em privacy_requests: lista só os pedidos que a pessoa registrou', async () => {
    const ownOnly: EffectiveAccess = { profileId: 'custom', profileName: 'Personalizado', isOwner: false, grants: [{ resource: 'privacy_requests', actions: ['view', 'create'], ownOnly: true }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    const fixture = await buildFixture({ profiles: { ...PROFILES, 'vendedor-1': ownOnly } });
    await openRequest(fixture, { type: 'acesso', partyId: undefined });
    const mine = body(await openRequest(fixture, { type: 'acesso', partyId: undefined }, 'vendedor-1')).data;
    const list = body(await sendAs(fixture.app, 'vendedor-1', { method: 'GET', url: REQUESTS })).data;
    expect(list.items.map((item: { id: string }) => item.id)).toEqual([mine.id]);
    expect(list.total).toBe(1);
    expect(body(await sendAs(fixture.app, 'atendente-1', { method: 'GET', url: REQUESTS })).data.total).toBe(2);
  });

  it('"só os seus" em privacy_requests: decidir só vale para o pedido que a pessoa registrou; o de outra pessoa responde como inexistente', async () => {
    const ownOnly: EffectiveAccess = { profileId: 'custom', profileName: 'Personalizado', isOwner: false, grants: [{ resource: 'privacy_requests', actions: ['view', 'create', 'approve'], ownOnly: true }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    const fixture = await buildFixture({ profiles: { ...PROFILES, 'vendedor-1': ownOnly } });
    const theirs = body(await openRequest(fixture, { type: 'acesso', partyId: undefined })).data;
    const mine = body(await openRequest(fixture, { type: 'acesso', partyId: undefined }, 'vendedor-1')).data;
    const ghost = '00000000-0000-4000-8000-0000000000ff';
    const ask = async (id: string, suffix: string, method: 'GET' | 'POST', payload?: Record<string, unknown>) => {
      const response = await sendAs(fixture.app, 'vendedor-1', { method, url: `${REQUESTS}/${id}/${suffix}`, ...(payload ? { payload } : {}) });
      return `${response.statusCode} ${errorCode(response.body)}`;
    };
    for (const [suffix, method, payload] of [
      ['complete', 'POST', { response: 'Dados enviados.' }], ['refuse', 'POST', { reason: 'Não se aplica.' }], ['doubts', 'GET', undefined],
      [`doubts/${ghost}`, 'POST', { decision: 'manter' }], ['legal-decision', 'POST', { reason: 'Seguir com o apagamento.', holdIds: [ghost] }],
    ] as const) {
      expect(await ask(theirs.id, suffix, method, payload), suffix).toBe('404 PRIVACY_REQUEST_NOT_FOUND');
      expect(await ask(ghost, suffix, method, payload), suffix).toBe('404 PRIVACY_REQUEST_NOT_FOUND');
    }
    expect((await sendAs(fixture.app, 'vendedor-1', { method: 'POST', url: `${REQUESTS}/${mine.id}/complete`, payload: { response: 'Dados enviados.' } })).statusCode).toBe(200);
    expect(fixture.store.memory.requests.find((row) => row.request.id === theirs.id)?.request.status).toBe('aberto');
  });

  it('"só os seus" em privacy_requests: apagar a pessoa só vale com o pedido que quem apaga registrou', async () => {
    const grants = [
      { resource: 'privacy_requests' as const, actions: ['view', 'create', 'approve'] as const, ownOnly: true },
      ...(['customers', 'suppliers'] as const).map((resource) => ({ resource, actions: ['view', 'edit', 'delete'] as const, ownOnly: false })),
    ].map((grant) => ({ ...grant, actions: [...grant.actions] }));
    const ownOnly: EffectiveAccess = { profileId: 'custom', profileName: 'Personalizado', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    const fixture = await buildFixture({ profiles: { ...PROFILES, 'vendedor-1': ownOnly } });
    const theirs = body(await openRequest(fixture)).data;
    const erase = async (requestId: string) => {
      const response = await sendAs(fixture.app, 'vendedor-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId, confirm: true } });
      return `${response.statusCode} ${errorCode(response.body)}`;
    };
    expect(await erase(theirs.id)).toBe('404 PRIVACY_REQUEST_NOT_FOUND');
    expect(await erase(randomUUID())).toBe('404 PRIVACY_REQUEST_NOT_FOUND');
    expect(auditOf(fixture, 'privacy.subject.anonymize')).toHaveLength(0);
    const mine = body(await openRequest(fixture, {}, 'vendedor-1')).data;
    expect(await erase(mine.id)).toMatch(/^200 /u);
  });

  it('concluir e recusar exigem privacy_requests.approve; fechado não reabre (409)', async () => {
    const fixture = await buildFixture();
    const request = body(await openRequest(fixture, { type: 'acesso' })).data;
    const denied = await sendAs(fixture.app, 'atendente-1', { method: 'POST', url: `${REQUESTS}/${request.id}/complete`, payload: { response: 'Dados enviados.' } });
    expect(denied.statusCode).toBe(403);
    const done = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `${REQUESTS}/${request.id}/complete`, payload: { response: 'Dados enviados por e-mail.' } });
    expect(done.statusCode).toBe(200);
    expect(body(done).data).toMatchObject({ status: 'concluido', response: 'Dados enviados por e-mail.', completedBy: 'admin-1', completedAt: '2026-12-10T12:00:00.000Z' });
    const again = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `${REQUESTS}/${request.id}/refuse`, payload: { reason: 'tarde demais' } });
    expect(again.statusCode).toBe(409);
    expect(errorCode(again.body)).toBe('PRIVACY_REQUEST_CLOSED');

    const other = body(await openRequest(fixture, { type: 'correcao' })).data;
    const refused = await sendAs(fixture.app, 'dono-1', { method: 'POST', url: `${REQUESTS}/${other.id}/refuse`, payload: { reason: 'Titular não confirmou a identidade.' } });
    expect(body(refused).data).toMatchObject({ status: 'recusado', response: 'Titular não confirmou a identidade.' });
    expect(auditOf(fixture, 'privacy.subject.complete')).toHaveLength(1);
    expect(auditOf(fixture, 'privacy.subject.refuse')).toHaveLength(1);
    expect(JSON.stringify(auditOf(fixture, 'privacy.subject.refuse'))).not.toMatch(/identidade/u);
  });
});

describe('F2-H3: exportação (GET /api/parties/:id/personal-data)', () => {
  it('approve + ver a pessoa: JSON com endereços e contatos dela, nada da outra pessoa; auditoria sem dado pessoal', async () => {
    const fixture = await buildFixture();
    const response = await sendAs(fixture.app, 'admin-1', { method: 'GET', url: `/api/parties/${fixture.maria.id}/personal-data` });
    expect(response.statusCode).toBe(200);
    const data = body(response).data;
    expect(data.subject).toMatchObject({ id: fixture.maria.id, name: 'Maria Titular Souza', email: 'maria@exemplo.test', birthDate: '1990-05-01' });
    expect(data.addresses).toEqual([expect.objectContaining({ street: 'Rua das Flores', city: 'Campinas' })]);
    expect(data.contacts).toEqual([expect.objectContaining({ name: 'Pedro Parente' })]);
    expect(response.body).not.toMatch(/Outra Pessoa|Avenida Secreta|11144477735/u);
    const events = auditOf(fixture, 'privacy.subject.export');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ resource: 'privacy_requests', recordId: fixture.maria.id });
    expect(JSON.stringify(events)).not.toMatch(/Maria|Rua das Flores|52998224725/u);
  });

  it('atendente (sem approve) e quem aprova mas não vê clientes: 404; inexistente: 404', async () => {
    const fixture = await buildFixture();
    expect((await sendAs(fixture.app, 'atendente-1', { method: 'GET', url: `/api/parties/${fixture.maria.id}/personal-data` })).statusCode).toBe(403);
    expect((await sendAs(fixture.app, 'contador-1', { method: 'GET', url: `/api/parties/${fixture.maria.id}/personal-data` })).statusCode).toBe(404);
    expect((await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties/00000000-0000-4000-8000-000000000000/personal-data' })).statusCode).toBe(404);
  });
});

describe('F2-H3: anonimização (POST /api/parties/:id/anonymize)', () => {
  it('atendente registra o pedido mas não anonimiza (403)', async () => {
    const fixture = await buildFixture();
    const request = body(await openRequest(fixture)).data;
    const response = await sendAs(fixture.app, 'atendente-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: request.id, confirm: true } });
    expect(response.statusCode).toBe(403);
    expect((await fixture.partiesStore.repository.get(SCOPE, fixture.maria.id))?.name).toBe('Maria Titular Souza');
  });

  it('sem confirm: true → 400; pedido de outro tipo → 422; pedido de outra pessoa → 422', async () => {
    const fixture = await buildFixture();
    const request = body(await openRequest(fixture)).data;
    const noConfirm = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: request.id } });
    expect(noConfirm.statusCode).toBe(400);
    expect(errorCode(noConfirm.body)).toBe('PRIVACY_CONFIRMATION_REQUIRED');
    const access = body(await openRequest(fixture, { type: 'acesso' })).data;
    const wrongType = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: access.id, confirm: true } });
    expect(errorCode(wrongType.body)).toBe('PRIVACY_REQUEST_TYPE_MISMATCH');
    const wrongParty = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `/api/parties/${fixture.outra.id}/anonymize`, payload: { requestId: request.id, confirm: true } });
    expect(wrongParty.statusCode).toBe(422);
    expect(errorCode(wrongParty.body)).toBe('PRIVACY_REQUEST_PARTY_MISMATCH');
  });

  // F3-FIX7a: o título em aberto vem do razão (`finance`); a leitura antiga (`receivablesOf`) saiu do serviço.
  it('com título em aberto (razão): 409 PARTY_HAS_OPEN_FINANCE e nada muda', async () => {
    const fixture = await buildFixture();
    fixture.finance.set(fixture.maria.id, { documents: [{ id: 'd-1', direction: 'receber', status: 'ativo', openInstallments: 1, factDate: '2026-12-20' }],
      activeCharges: 0, activePixMandates: 0, pendingUnappliedPayments: 0, bankTransactions: [], pixMandates: [] });
    // O título antigo em aberto não decide mais nada (só a exportação em memória o lê).
    fixture.receivables.set(fixture.outra.id, [{ id: 't-velho', status: 'aberta', dueDate: '2026-12-20', createdAt: null }]);
    const request = body(await openRequest(fixture)).data;
    const response = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: request.id, confirm: true } });
    expect(response.statusCode).toBe(409);
    expect(body(response).error).toMatchObject({ code: 'PARTY_HAS_OPEN_FINANCE', details: { openReceivables: 1 } });
    expect((await fixture.partiesStore.repository.get(SCOPE, fixture.maria.id))?.name).toBe('Maria Titular Souza');
    expect(auditOf(fixture, 'privacy.subject.anonymize')).toHaveLength(0);
  });

  it('F2-FIX12: com contrato recorrente ativo ou suspenso: 409 PARTY_HAS_ACTIVE_CONTRACTS com os números em details e nada muda', async () => {
    const fixture = await buildFixture();
    fixture.contracts.set(fixture.maria.id, [
      { id: 'c-1', number: 15, status: 'suspenso', deleted: false, billings: 0, lastBillingDate: null },
      { id: 'c-2', number: 12, status: 'ativo', deleted: false, billings: 2, lastBillingDate: '2026-11-05' },
      { id: 'c-3', number: 3, status: 'encerrado', deleted: false, billings: 9, lastBillingDate: '2026-01-05' },
    ]);
    const request = body(await openRequest(fixture)).data;
    const response = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: request.id, confirm: true } });
    expect(response.statusCode).toBe(409);
    expect(body(response).error).toMatchObject({
      code: 'PARTY_HAS_ACTIVE_CONTRACTS',
      message: 'Há contratos recorrentes ativos deste cliente. Encerre os contratos antes de anonimizar.',
      details: { contracts: [12, 15] },
    });
    expect((await fixture.partiesStore.repository.get(SCOPE, fixture.maria.id))?.name).toBe('Maria Titular Souza');
    expect(auditOf(fixture, 'privacy.subject.anonymize')).toHaveLength(0);
  });

  it('sem título: apaga contatos, endereços, e-mail, telefones, nascimento, observações e tags; some da busca pelo nome antigo; pedido concluído com a base legal', async () => {
    const fixture = await buildFixture();
    fixture.finance.set(fixture.maria.id, { documents: [{ id: 't-pago', direction: 'receber', status: 'pago', openInstallments: 0, factDate: '2026-06-01' }],
      activeCharges: 0, activePixMandates: 0, pendingUnappliedPayments: 0, bankTransactions: [], pixMandates: [] });
    const request = body(await openRequest(fixture)).data;
    const response = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: request.id, confirm: true } });
    expect(response.statusCode).toBe(200);
    const data = body(response).data;
    expect(data.party).toMatchObject({ id: fixture.maria.id, name: 'Titular anonimizado LGPD-2026-000001', retentionUntil: '2031-12-31' });
    expect(data.request).toMatchObject({ status: 'concluido', legalBasis: expect.stringMatching(/art\. 16, I/u) });
    // Das conversas a resposta só fala depois de apagar e conferir (seg13-duvidas-do-titular, com banco).
    expect(data.request.response).toContain('Cadastro anonimizado.');
    expect(data.request.response).not.toMatch(/Conversas|ainda não são limpas/u);
    expect(data.retention).toEqual({ count: 1 });

    const party = await fixture.partiesStore.repository.get(SCOPE, fixture.maria.id);
    expect(party).toMatchObject({ name: 'Titular anonimizado LGPD-2026-000001', addresses: [], contacts: [], tags: [], active: false });
    for (const field of ['email', 'phone', 'mobile', 'birthDate', 'notes', 'document', 'tradeName']) expect(party, field).not.toHaveProperty(field);

    const search = body(await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties?role=customer&q=Maria%20Titular' })).data;
    expect(search.items).toEqual([]);
    const outra = body(await sendAs(fixture.app, 'admin-1', { method: 'GET', url: '/api/parties?role=customer&q=Outra%20Pessoa' })).data;
    expect(outra.items).toHaveLength(1);

    // O mínimo legal guardado: nome e documento do título pago, com a retenção.
    expect(fixture.store.memory.retention).toEqual([expect.objectContaining({
      source: 'fin_document', sourceId: 't-pago', retainedName: 'Maria Titular Souza', retainedDocument: { kind: 'cpf', value: '52998224725' }, retentionUntil: '2031-12-31', requestId: request.id,
    })]);

    const events = auditOf(fixture, 'privacy.subject.anonymize');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ resource: 'privacy_requests', recordId: request.id });
    expect(JSON.stringify(events)).not.toMatch(/Maria|52998224725|Rua das Flores/u);

    // Anonimizar de novo: pedido já fechado.
    const again = await sendAs(fixture.app, 'admin-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: request.id, confirm: true } });
    expect(again.statusCode).toBe(409);
  });

  it('pedido sem pessoa (registrado antes do cadastro) passa a apontar para a pessoa anonimizada', async () => {
    const fixture = await buildFixture();
    const request = body(await openRequest(fixture, { partyId: undefined })).data;
    expect(request.partyId).toBeNull();
    const response = await sendAs(fixture.app, 'dono-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: request.id, confirm: true } });
    expect(response.statusCode).toBe(200);
    expect(body(response).data.request.partyId).toBe(fixture.maria.id);
  });
});

describe('R-SEG-19: apagamento à espera de um processo', () => {
  const holds = (id: string) => `/api/parties/${id}/legal-holds`;

  it('telefones antigos do processo: com DDD e no máximo dez', async () => {
    const fixture = await buildFixture();
    const open = async (previousPhones: string[]) => (await sendAs(fixture.app, 'dono-1', { method: 'POST', url: holds(fixture.maria.id), payload: { reason: 'fiscalizacao', previousPhones } })).statusCode;
    expect([await open(['93333-0001']), await open(['abc']), await open(Array<string>(11).fill('(11) 93333-0001')), await open(['(11) 93333-0001', '+55 11 93333-0002'])]).toEqual([400, 400, 400, 201]);
  });

  it('com processo aberto o pedido fica aguardando; encerrado o processo, o apagamento sai na hora', async () => {
    const fixture = await buildFixture();
    const request = body(await openRequest(fixture)).data;
    const opened = await sendAs(fixture.app, 'dono-1', { method: 'POST', url: holds(fixture.maria.id), payload: { reason: 'processo_judicial', reference: 'autos 1' } });
    expect(opened.statusCode).toBe(201);
    const waiting = await sendAs(fixture.app, 'dono-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: request.id, confirm: true } });
    expect(waiting.statusCode).toBe(200);
    expect(body(waiting).data).toMatchObject({ party: { name: 'Maria Titular Souza', anonymizedAt: null }, request: { status: 'em_andamento', legalHold: { reasons: ['processo_judicial'], holds: [{ id: body(opened).data.id, reason: 'processo_judicial', reference: 'autos 1' }], notice: expect.stringContaining(request.protocol) } } });
    const complete = await sendAs(fixture.app, 'dono-1', { method: 'POST', url: `${REQUESTS}/${request.id}/complete`, payload: { response: 'Dados apagados.' } });
    expect([complete.statusCode, errorCode(complete.body)]).toEqual([409, 'PRIVACY_LEGAL_HOLD']);
    const released = await sendAs(fixture.app, 'dono-1', { method: 'POST', url: `/api/privacy/legal-holds/${body(opened).data.id}/release` });
    expect(body(released).data).toMatchObject({ hold: { releasedBy: 'dono-1' }, resumed: [{ request: { id: request.id, status: 'concluido' } }] });
    expect(body(released).data.resumed[0].request.legalHold).toBeUndefined();
    expect(body(await sendAs(fixture.app, 'dono-1', { method: 'GET', url: holds(fixture.maria.id) })).data.items).toMatchObject([{ reason: 'processo_judicial', releasedBy: 'dono-1' }]);
    expect(['privacy.legal_hold.open', 'privacy.subject.hold_started', 'privacy.legal_hold.release', 'privacy.subject.hold_ended'].map((action) => auditOf(fixture, action).length)).toEqual([1, 1, 1, 1]);
  });

  it('seguir mesmo com o processo exige motivo, que fica na trilha; sem espera, recusa', async () => {
    const fixture = await buildFixture();
    const request = body(await openRequest(fixture)).data;
    let seen = [randomUUID()];
    const decide = (reason: string) => sendAs(fixture.app, 'dono-1', { method: 'POST', url: `${REQUESTS}/${request.id}/legal-decision`, payload: { reason, holdIds: seen } });
    const early = await decide('O advogado liberou o apagamento');
    expect([early.statusCode, errorCode(early.body)]).toEqual([409, 'PRIVACY_REQUEST_NOT_SUSPENDED']);
    seen = [body(await sendAs(fixture.app, 'dono-1', { method: 'POST', url: holds(fixture.maria.id), payload: { reason: 'fiscalizacao' } })).data.id];
    await sendAs(fixture.app, 'dono-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: request.id, confirm: true } });
    expect((await decide('curto')).statusCode).toBe(400);
    expect(body(await decide('O advogado liberou o apagamento')).data).toMatchObject({ request: { status: 'concluido' } });
    expect(JSON.stringify(auditOf(fixture, 'privacy.subject.hold_decision'))).toContain('O advogado liberou o apagamento');
  });

  it('a decisão vale só para os processos mostrados: lista diferente volta 409 com a de agora, e a trilha cita cada um', async () => {
    const fixture = await buildFixture();
    const request = body(await openRequest(fixture)).data;
    const open = async (reference: string) => body(await sendAs(fixture.app, 'dono-1', { method: 'POST', url: holds(fixture.maria.id), payload: { reason: 'processo_judicial', reference } })).data.id as string;
    const first = await open('autos 1');
    await sendAs(fixture.app, 'dono-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: request.id, confirm: true } });
    const second = await open('autos 2');
    const decide = (holdIds?: string[]) => sendAs(fixture.app, 'dono-1', { method: 'POST', url: `${REQUESTS}/${request.id}/legal-decision`, payload: { reason: 'O advogado liberou o apagamento', ...(holdIds ? { holdIds } : {}) } });
    expect((await decide()).statusCode).toBe(400);
    for (const holdIds of [[first], [first, second, randomUUID()], [randomUUID()]]) {
      const refused = await decide(holdIds);
      expect([refused.statusCode, errorCode(refused.body)]).toEqual([409, 'PRIVACY_LEGAL_HOLDS_CHANGED']);
      expect(JSON.parse(refused.body).error.details.holds).toMatchObject([{ id: first, reference: 'autos 1' }, { id: second, reference: 'autos 2' }]);
    }
    expect(auditOf(fixture, 'privacy.subject.hold_decision')).toEqual([]);
    expect(body(await sendAs(fixture.app, 'dono-1', { method: 'GET', url: REQUESTS })).data.items[0]).toMatchObject({ status: 'em_andamento', legalHold: { holds: [{ id: first }, { id: second }] } });
    expect(body(await decide([second, first])).data).toMatchObject({ request: { status: 'concluido' } });
    const trail = JSON.stringify(auditOf(fixture, 'privacy.subject.hold_decision'));
    expect([first, second].every((id) => trail.includes(id))).toBe(true);
  });

  it('quem só acompanha os pedidos vê que está aguardando, sem dizer por qual processo', async () => {
    const fixture = await buildFixture();
    const request = body(await openRequest(fixture)).data;
    await sendAs(fixture.app, 'dono-1', { method: 'POST', url: holds(fixture.maria.id), payload: { reason: 'processo_judicial', reference: 'autos 1' } });
    await sendAs(fixture.app, 'dono-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: request.id, confirm: true } });
    const seenBy = async (actor: string) => body(await sendAs(fixture.app, actor, { method: 'GET', url: REQUESTS })).data.items[0].legalHold;
    expect(Object.keys(await seenBy('atendente-1')).sort()).toEqual(['notice', 'since']);
    expect(Object.keys(await seenBy('dono-1')).sort()).toEqual(['holds', 'notice', 'reasons', 'since']);
  });

  it('só quem aprova pedidos e vê a pessoa registra, encerra ou decide', async () => {
    const fixture = await buildFixture();
    const request = body(await openRequest(fixture)).data;
    const hold = body(await sendAs(fixture.app, 'dono-1', { method: 'POST', url: holds(fixture.maria.id), payload: { reason: 'outro' } })).data;
    await sendAs(fixture.app, 'dono-1', { method: 'POST', url: `/api/parties/${fixture.maria.id}/anonymize`, payload: { requestId: request.id, confirm: true } });
    // O contador do cenário aprova pedidos mas não vê a pessoa: para ele, ela não existe.
    for (const actor of ['atendente-1', 'vendedor-1', 'contador-1']) {
      const answers = [
        await sendAs(fixture.app, actor, { method: 'GET', url: holds(fixture.maria.id) }),
        await sendAs(fixture.app, actor, { method: 'POST', url: holds(fixture.maria.id), payload: { reason: 'outro' } }),
        await sendAs(fixture.app, actor, { method: 'POST', url: `/api/privacy/legal-holds/${hold.id}/release` }),
        await sendAs(fixture.app, actor, { method: 'POST', url: `${REQUESTS}/${request.id}/legal-decision`, payload: { reason: 'O advogado liberou o apagamento', holdIds: [hold.id] } }),
      ];
      expect(answers.map((answer) => answer.statusCode), actor).toEqual(Array(4).fill(actor === 'contador-1' ? 404 : 403));
    }
    const answer = async (id: string) => {
      const response = await sendAs(fixture.app, 'contador-1', { method: 'POST', url: `/api/privacy/legal-holds/${id}/release` });
      return [response.statusCode, errorCode(response.body), JSON.parse(response.body).error.message];
    };
    expect(await answer(hold.id), 'igual a um processo inexistente').toEqual(await answer(randomUUID()));
    expect(body(await sendAs(fixture.app, 'dono-1', { method: 'GET', url: REQUESTS })).data.items).toMatchObject([{ id: request.id, legalHold: { reasons: ['outro'] } }]);
  });
});

describe('F2-H3: fragmento do inventário', () => {
  it('cada rota registrada tem decisão no fragmento f2-lgpd-titular, com privacy_requests', async () => {
    const fixture = await buildFixture();
    const registered = fixture.app.routePolicyInventory
      .filter((route) => /^\/api\/privacy\/(subject-requests|legal-holds)/u.test(route.path) || /\/api\/parties\/:id\/(personal-data|anonymize|legal-holds)$/u.test(route.path))
      .map((route) => `${route.method} ${route.path}`)
      .filter((route) => !route.startsWith('HEAD '));
    expect(new Set(registered)).toEqual(new Set(Object.keys(lgpdTitularRouteAccess.routes)));
    for (const decision of Object.values(lgpdTitularRouteAccess.routes)) {
      expect(JSON.stringify(decision)).toContain('privacy_requests');
    }
  });
});
