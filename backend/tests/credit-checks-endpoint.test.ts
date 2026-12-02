import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { creditRouteAccess } from '../api/src/access-control/route-inventory/f2-credito.js';
import { ROUTE_ACCESS_FRAGMENTS, mergeRouteAccessFragments } from '../api/src/access-control/route-inventory/index.js';
import { inMemoryCreditChecksStore } from '../api/src/credit/index.js';
import { inMemoryPartiesStore } from '../api/src/parties/index.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { creditChecksForTestApp } from './helpers/credit-checks.js';
import { cnpjEndingWith } from './helpers/credit-documents.js';

import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { CreditCheckProvider, CreditReport } from '../api/src/credit/index.js';

/*
 * F2-B5: POST e GET /api/parties/:id/credit-checks no app de teste (pessoas e consultas em memória;
 * o Postgres real está em credit-checks.integration.test.ts). Pipeline de produção: sessão → empresa
 * da sessão → RBAC → perfil (credit_checks.create|view) ANTES do corpo → zod → serviço numa transação
 * → auditoria na transação. Vendedor e atendente (sem credit_checks; o vendedor perdeu o view na F2-FIX18)
 * não consultam nem leem o histórico — o vendedor vê só a situação na pessoa; ninguém consulta pessoa que
 * não pode ver.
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

function grants(list: ReadonlyArray<readonly [AccessGrant['resource'], AccessGrant['actions'], boolean?]>): EffectiveAccess {
  return {
    profileId: 'custom', profileName: 'Personalizado', isOwner: false,
    grants: list.map(([resource, actions, ownOnly = false]) => ({ resource, actions: [...actions], ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const PROFILES: Record<string, EffectiveAccess> = {
  'dono-1': preset('dono'),
  'financeiro-1': preset('financeiro'),
  'vendedor-1': preset('vendedor'),
  'atendente-1': preset('atendente'),
  'leitura-1': preset('somente_leitura'),
  // Consulta crédito, mas não vê clientes: não consulta nem lê o histórico de quem não vê.
  'contador-1': grants([['credit_checks', ['view', 'create']], ['suppliers', ['view']]]),
  'admin-1': preset('administrador'),
};

function report(overrides: Partial<CreditReport> = {}): CreditReport {
  return {
    provider: 'simulador', protocol: 'protocolo-endpoint', checkedAt: '2026-12-01T12:00:00.000Z', score: 830,
    riskBand: 'baixo', negativeRecords: { count: 0, totalCents: 0 }, protests: { count: 0, totalCents: 0 },
    lawsuits: { count: 0 }, bankruptcy: false, recommendation: 'aprovar', ...overrides,
  };
}

type Fixture = Awaited<ReturnType<typeof buildFixture>>;
const fixtures: Fixture[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.context.close();
});

async function buildFixture(options: { provider?: CreditCheckProvider | null; profiles?: Record<string, EffectiveAccess> } = {}) {
  const partiesStore = inMemoryPartiesStore();
  const store = inMemoryCreditChecksStore(partiesStore);
  const calls = { count: 0 };
  const provider: CreditCheckProvider | null = options.provider === undefined
    ? { id: 'simulador', check: async () => { calls.count += 1; return report(); } }
    : options.provider;
  const credit = { store, provider, costHintCents: 1_290 };
  const context = await buildTestApp({}, { ...accessTestMemberData(), parties: { store: partiesStore }, creditChecks: credit });
  await context.app.ready();
  const profiles = options.profiles ?? PROFILES;
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    const profile = profiles[request.actor?.id ?? ''];
    if (!profile) throw new Error(`perfil de teste ausente para ${request.actor?.id ?? '(sem ator)'}`);
    return profile;
  });
  const customer = await partiesStore.repository.create(undefined, SCOPE, {
    kind: 'pj', roles: ['customer'], name: 'Cliente Endpoint Ltda', document: { kind: 'cnpj', value: cnpjEndingWith(0) },
  }, 'dono-1');
  const fixture = { context, app: context.app, store, partiesStore, customer, calls };
  fixtures.push(fixture);
  return fixture;
}

type Body = { success: boolean; data: Record<string, unknown>; error: { code: string; message: string; details: Record<string, unknown> } | null };
const body = (response: { body: string }) => JSON.parse(response.body) as Body;

let keySeq = 0;
const key = () => `chave-endpoint-${(keySeq += 1)}-${Date.now()}`;

const url = (id: string) => `/api/parties/${id}/credit-checks`;
const post = (fixture: Fixture, actor: string, payload: Record<string, unknown>, id = fixture.customer.id) =>
  sendAs(fixture.app, actor, { method: 'POST', url: url(id), payload });

describe('F2-B5: POST /api/parties/:id/credit-checks', () => {
  it('sem sessão: 401 e o provedor não é chamado', async () => {
    const fixture = await buildFixture();
    const response = await fixture.app.inject({ method: 'POST', url: url(fixture.customer.id), payload: { confirmCost: true, idempotencyKey: key() } });
    expect(response.statusCode).toBe(401);
    expect(fixture.calls.count).toBe(0);
  });

  it('perfil vazio: 403 antes de validar o corpo', async () => {
    const fixture = await buildFixture({ profiles: { ...PROFILES, 'financeiro-1': EMPTY_ACCESS } });
    const response = await post(fixture, 'financeiro-1', { qualquer: 'coisa' });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
  });

  it('vendedor (credit_checks só view) não consulta: 403, nada cobrado', async () => {
    const fixture = await buildFixture();
    const response = await post(fixture, 'vendedor-1', { confirmCost: true, idempotencyKey: key() });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
    expect(fixture.calls.count).toBe(0);
    expect(fixture.store.checks()).toHaveLength(0);
  });

  it('quem consulta crédito mas não vê a pessoa: 403, nada cobrado', async () => {
    const fixture = await buildFixture();
    const response = await post(fixture, 'contador-1', { confirmCost: true, idempotencyKey: key() });
    expect(response.statusCode).toBe(403);
    expect(fixture.calls.count).toBe(0);
  });

  it('sem confirmCost: 400 CREDIT_COST_CONFIRMATION_REQUIRED com costHintCents; nada cobrado', async () => {
    const fixture = await buildFixture();
    const response = await post(fixture, 'financeiro-1', { idempotencyKey: key() });
    expect(response.statusCode).toBe(400);
    expect(body(response).error).toMatchObject({ code: 'CREDIT_COST_CONFIRMATION_REQUIRED', details: { costHintCents: 1_290 } });
    expect(fixture.calls.count).toBe(0);
  });

  it('sem idempotencyKey (ou curta): 400 e nada cobrado', async () => {
    const fixture = await buildFixture();
    expect((await post(fixture, 'financeiro-1', { confirmCost: true })).statusCode).toBe(400);
    expect((await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: 'curta' })).statusCode).toBe(400);
    expect(fixture.calls.count).toBe(0);
  });

  it('financeiro consulta: 201 com o relatório; a pessoa fica "ok"; auditoria credit.check sem o resultado', async () => {
    const fixture = await buildFixture();
    const response = await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: key() });
    expect(response.statusCode).toBe(201);
    expect(body(response).data).toMatchObject({
      reused: false,
      check: { partyId: fixture.customer.id, provider: 'simulador', score: 830, recommendation: 'aprovar', riskBand: 'baixo', legalBasis: 'protecao_credito_lgpd_art7_x', requestedBy: 'financeiro-1' },
    });
    expect(fixture.calls.count).toBe(1);
    expect((await fixture.partiesStore.repository.get(SCOPE, fixture.customer.id))?.creditStatus).toBe('ok');
    const events = fixture.context.auditTrail.rows.filter((row) => row.action === 'credit.check');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ resource: 'parties', recordId: fixture.customer.id, actorId: 'financeiro-1', companyId: ACCESS_TEST_COMPANY });
    expect(events[0]!.summary).not.toMatch(/830|aprovar|baixo/u);
    expect(JSON.stringify(events[0])).not.toContain('"score"');
    expect(JSON.stringify(events[0])).not.toContain('recommendation');
  });

  it('segunda consulta em menos de 30 dias: 200 reused: true, nada cobrado; force: true consulta de novo', async () => {
    const fixture = await buildFixture();
    const first = body(await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: key() })).data;
    const again = await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: key() });
    expect(again.statusCode).toBe(200);
    expect(body(again).data).toEqual({ ...first, reused: true });
    expect(fixture.calls.count).toBe(1);
    const forced = await post(fixture, 'financeiro-1', { confirmCost: true, force: true, idempotencyKey: key() });
    expect(forced.statusCode).toBe(201);
    expect(fixture.calls.count).toBe(2);
  });

  it('a mesma idempotencyKey devolve a mesma consulta (sem segunda cobrança nem segunda auditoria)', async () => {
    const fixture = await buildFixture();
    const payload = { confirmCost: true, force: true, idempotencyKey: key() };
    const first = await post(fixture, 'financeiro-1', payload);
    const second = await post(fixture, 'financeiro-1', payload);
    expect(second.statusCode).toBe(first.statusCode);
    expect(body(second).data).toEqual(body(first).data);
    expect(fixture.calls.count).toBe(1);
    expect(fixture.context.auditTrail.rows.filter((row) => row.action === 'credit.check')).toHaveLength(1);
  });

  it('provedor desligado: 503 CREDIT_PROVIDER_NOT_CONFIGURED "pronta, aguardando credencial"', async () => {
    const fixture = await buildFixture({ provider: null });
    const response = await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: key() });
    expect(response.statusCode).toBe(503);
    expect(body(response).error?.code).toBe('CREDIT_PROVIDER_NOT_CONFIGURED');
    expect(body(response).error?.message).toContain('A consulta de crédito está pronta e aguarda a credencial do provedor.');
  });

  it('pessoa inexistente (ou id fora do formato): 404 PARTY_NOT_FOUND, como na API de pessoas', async () => {
    const fixture = await buildFixture();
    const missing = await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: key() }, '00000000-0000-4000-8000-000000000000');
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing.body)).toBe('PARTY_NOT_FOUND');
    expect((await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: key() }, 'nao-e-uuid')).statusCode).toBe(404);
  });
});

describe('F2-B5: GET /api/parties/:id/credit-checks', () => {
  it('F2-FIX18: vendedor (sem credit_checks) não lê o histórico (403), mas a situação de crédito continua vindo na pessoa', async () => {
    const fixture = await buildFixture();
    await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: key() });
    const response = await sendAs(fixture.app, 'vendedor-1', { method: 'GET', url: url(fixture.customer.id) });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
    expect(response.body).not.toContain('aprovar');
    const party = await sendAs(fixture.app, 'vendedor-1', { method: 'GET', url: `/api/parties/${fixture.customer.id}` });
    expect(party.statusCode).toBe(200);
    expect(body(party).data).toMatchObject({ id: fixture.customer.id, creditStatus: 'ok' });
  });

  it('quem tem credit_checks.view (financeiro) lê o histórico da pessoa que vê', async () => {
    const fixture = await buildFixture();
    await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: key() });
    const response = await sendAs(fixture.app, 'financeiro-1', { method: 'GET', url: url(fixture.customer.id) });
    expect(response.statusCode).toBe(200);
    const items = body(response).data.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ recommendation: 'aprovar', partyId: fixture.customer.id });
  });

  it('atendente (sem credit_checks.view) e somente leitura não leem o histórico: 403', async () => {
    const fixture = await buildFixture();
    await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: key() });
    for (const actor of ['atendente-1', 'leitura-1']) {
      const response = await sendAs(fixture.app, actor, { method: 'GET', url: url(fixture.customer.id) });
      expect(response.statusCode).toBe(403);
      expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
    }
  });

  it('quem tem credit_checks.view mas não vê a pessoa: 403; a situação resumida continua na pessoa para quem vê clientes', async () => {
    const fixture = await buildFixture();
    await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: key() });
    expect((await sendAs(fixture.app, 'contador-1', { method: 'GET', url: url(fixture.customer.id) })).statusCode).toBe(403);
    const party = await sendAs(fixture.app, 'atendente-1', { method: 'GET', url: `/api/parties/${fixture.customer.id}` });
    expect(party.statusCode).toBe(200);
    expect(body(party).data.creditStatus).toBe('ok');
  });
});

describe('F2-B5: inventário de rotas (fragmento f2-credito)', () => {
  it('as duas rotas têm decisão pelo perfil: perfil vazio recebe 403', () => {
    expect(creditRouteAccess.name).toBe('f2-credito');
    expect(creditRouteAccess.routes['POST /api/parties/:id/credit-checks']).toMatchObject({ kind: 'profile', probe: 'deny', checks: [['credit_checks', 'create']] });
    expect(creditRouteAccess.routes['GET /api/parties/:id/credit-checks']).toMatchObject({ kind: 'profile', probe: 'deny', checks: [['credit_checks', 'view']] });
    expect(Object.keys(creditRouteAccess.routes)).toHaveLength(2);
  });

  it('o fragmento não colide com o inventário (antes da junção: soma sem repetir; depois: é o mesmo objeto)', () => {
    if (ROUTE_ACCESS_FRAGMENTS.includes(creditRouteAccess)) {
      for (const [route, decision] of Object.entries(creditRouteAccess.routes)) expect(ROUTE_ACCESS_INVENTORY[route]).toBe(decision);
    } else {
      const merged = mergeRouteAccessFragments(ROUTE_ACCESS_INVENTORY, [creditRouteAccess]);
      expect(Object.keys(merged)).toHaveLength(Object.keys(ROUTE_ACCESS_INVENTORY).length + 2);
    }
  });

  it('perfil vazio também recebe 403 no GET do histórico', async () => {
    const fixture = await buildFixture({ profiles: { ...PROFILES, 'financeiro-1': EMPTY_ACCESS } });
    const response = await sendAs(fixture.app, 'financeiro-1', { method: 'GET', url: url(fixture.customer.id) });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
  });
});

describe('F2-B5: dependências do app de teste (junção helpers/app.ts)', () => {
  it('pessoas em memória → consultas em memória sobre as MESMAS pessoas e sem provedor; pessoas no Postgres → padrão do plugin', async () => {
    const partiesStore = inMemoryPartiesStore();
    const dependencies = creditChecksForTestApp({ store: partiesStore });
    expect(dependencies.provider).toBeNull();
    const party = await partiesStore.repository.create(undefined, SCOPE, { kind: 'pj', roles: ['customer'], name: 'Mesma pessoa', document: { kind: 'cnpj', value: cnpjEndingWith(0) } }, 'dono-1');
    expect(await dependencies.store!.getParty(SCOPE, party.id)).toMatchObject({ id: party.id, name: 'Mesma pessoa' });
    expect(creditChecksForTestApp({})).toEqual({});
  });
});

describe('F2-FIX1: consulta de crédito (achados 4 e 5 da auditoria da onda 3)', () => {
  it('chave de envio já usada em consulta de OUTRA pessoa: 409 ANTES de chamar o provedor (nada cobrado, nada gravado)', async () => {
    const fixture = await buildFixture();
    const other = await fixture.partiesStore.repository.create(undefined, SCOPE, {
      kind: 'pj', roles: ['customer'], name: 'Outro Cliente Ltda', document: { kind: 'cnpj', value: cnpjEndingWith(1) },
    }, 'dono-1');
    const shared = key();
    expect((await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: shared })).statusCode).toBe(201);
    expect(fixture.calls.count).toBe(1);

    for (const payload of [{ confirmCost: true, idempotencyKey: shared }, { confirmCost: true, force: true, idempotencyKey: shared }]) {
      const reused = await post(fixture, 'financeiro-1', payload, other.id);
      expect(reused.statusCode, JSON.stringify(payload)).toBe(409);
      expect(errorCode(reused.body)).toBe('CREDIT_IDEMPOTENCY_KEY_REUSED');
    }
    // Outra pessoa que pede, mesma chave e mesma pessoa consultada: também é outra consulta → 409 sem cobrar.
    expect((await post(fixture, 'dono-1', { confirmCost: true, force: true, idempotencyKey: shared })).statusCode).toBe(409);
    expect(fixture.calls.count).toBe(1);
    expect(fixture.store.checks()).toHaveLength(1);
  });

  it('pessoa anonimizada (LGPD): histórico não é servido, consulta recente não é reaproveitada e nova consulta é recusada (nada cobrado)', async () => {
    const fixture = await buildFixture();
    const replayKey = key();
    expect((await post(fixture, 'financeiro-1', { confirmCost: true, idempotencyKey: replayKey })).statusCode).toBe(201);
    expect(fixture.calls.count).toBe(1);

    const realGet = fixture.store.getParty.bind(fixture.store);
    const realLock = fixture.store.lockParty.bind(fixture.store);
    const anonymize = <T extends { anonymized: boolean; document: unknown } | null>(party: T): T => (party ? { ...party, anonymized: true, document: null } : party);
    // Pessoa anonimizada (H3): a mesma pessoa, agora com anonymized_at e sem documento.
    Object.assign(fixture.store, {
      getParty: async (scope: typeof SCOPE, id: string) => anonymize(await realGet(scope, id)),
      lockParty: async (tx: unknown, scope: typeof SCOPE, id: string) => anonymize(await realLock(tx, scope, id)),
    });

    const history = await sendAs(fixture.app, 'financeiro-1', { method: 'GET', url: url(fixture.customer.id) });
    expect(history.statusCode).toBe(200);
    expect(body(history).data.items).toEqual([]);

    for (const payload of [
      { confirmCost: true, idempotencyKey: key() },
      { confirmCost: true, idempotencyKey: replayKey },
      { confirmCost: true, force: true, idempotencyKey: key() },
    ]) {
      const response = await post(fixture, 'financeiro-1', payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(422);
      expect(errorCode(response.body)).toBe('CREDIT_PARTY_ANONYMIZED');
      expect(body(response).data).toBeNull();
    }
    expect(fixture.calls.count).toBe(1);
    expect(fixture.store.checks()).toHaveLength(1);
  });
});
