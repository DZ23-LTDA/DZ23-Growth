import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalNumberVoidRouteAccess } from '../api/src/access-control/route-inventory/f4-inutilizacao.js';
import { inMemoryNumberVoidBackend } from '../api/src/fiscal/events/void-numbers.index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_MEMBER_IDS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  presetAllows,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { voidFakeProvider, voidProtocol } from './helpers/fiscal-number-void-fakes.js';
import { SINTETICO_EST, authorizedOutcome, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-E3: rotas da inutilização de numeração no app de teste sem banco (repositório em memória, provedor falso, relógio injetado).
 *   GET  /api/fiscal/v2/number-voids               fiscal: ver      (histórico)
 *   GET  /api/fiscal/v2/number-voids/availability  fiscal: ver      (o emissor ainda faz inutilização do modelo?)
 *   GET  /api/fiscal/v2/number-voids/gaps          fiscal: ver      (lacunas da série informadas pelo emissor)
 *   POST /api/fiscal/v2/number-voids/preview       fiscal: excluir  (prévia com previewHash)
 *   POST /api/fiscal/v2/number-voids               fiscal: excluir  (justificativa 15–255, previewHash, idempotencyKey)
 * Pipeline: sessão → empresa → RBAC → perfil (403 ANTES do corpo) → zod (400) → serviço com a trilha fiscal.void.* → resposta.
 * O app.ts ainda não registra o plugin (junção do coordenador): o teste o registra no app de teste antes do `ready`.
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const BASE = '/api/fiscal/v2/number-voids';
const JUST = 'Numeração SINTETICA pulada por falha de energia no caixa';
const NOT_AN_ID = 'nao-e-um-id';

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

async function buildFixture(options: { empty?: boolean; ownOnlySeller?: boolean } = {}) {
  const now = new Date('2026-12-10T15:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };
  const documents = inMemoryFiscalIssuanceBackend();
  const backend = inMemoryNumberVoidBackend(documents, { establishments: [SINTETICO_EST] });
  const provider = voidFakeProvider();
  const providers = fakeResolver(provider);
  const composer = fakeComposer();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    fiscalVoidNumbers: { backend, providers, clock, audit },
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    const access = preset(id as AccessTestMember);
    // "Só os seus" para inutilizar: o vendedor de teste ganha `fiscal: ver e excluir` só das próprias vendas.
    if (options.ownOnlySeller && id === 'vendedor-1') {
      return { ...access, grants: [...access.grants.filter((grant) => grant.resource !== 'fiscal'), { resource: 'fiscal', actions: ['view', 'delete'], ownOnly: true }] } as EffectiveAccess;
    }
    return access;
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  const issuance = new FiscalIssuanceService({
    backend: documents, origins: fakeOrigins(), composer, calculations: calculations(), providers, quota: fakeQuota(), clock,
  });
  let seq = 0;
  const issueNumber = async (number: number) => {
    provider.issueScript = (_reference, kind) => authorizedOutcome(kind, number, { series: '1' });
    const ctx: FiscalActorContext = { ...SCOPE, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    const { document } = await issuance.issue(ctx, {
      origin: { kind: 'manual', id: `origem-endpoint-e3-${++seq}` }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: composer.previewHash(),
      idempotencyKey: `chave-emissao-endpoint-e3-${seq}`,
    });
    return document;
  };
  return { app: context.app, backend, provider, events, send, issueNumber };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const range = (overrides: Record<string, unknown> = {}) => ({ establishmentId: SINTETICO_EST, type: 'nfe', series: '1', from: 10, to: 12, ...overrides });

describe('F4-E3: inventário e acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f4-inutilizacao e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(fiscalNumberVoidRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && /^\/api\/fiscal\/v2\/number-voids(\/(availability|gaps|preview))?$/u.test(route.path))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual([
      'GET /api/fiscal/v2/number-voids', 'GET /api/fiscal/v2/number-voids/availability', 'GET /api/fiscal/v2/number-voids/gaps',
      'POST /api/fiscal/v2/number-voids', 'POST /api/fiscal/v2/number-voids/preview',
    ]);
    for (const [route, decision] of Object.entries(fiscalNumberVoidRouteAccess.routes)) {
      expect(decision, route).toMatchObject({ kind: 'profile', probe: 'deny', checks: [['fiscal', route.startsWith('GET') ? 'view' : 'delete']] });
    }
  });

  it('sem a ação no perfil → 403 antes de ler o corpo (perfil vazio e os perfis prontos)', async () => {
    const empty = await buildFixture({ empty: true });
    for (const route of Object.keys(fiscalNumberVoidRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await empty.send('admin-1', method, path, method === 'GET' ? undefined : { campoQueNaoExiste: true });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
    const real = await buildFixture();
    const denied = ACCESS_TEST_MEMBER_IDS.filter((member) => !presetAllows(member, 'fiscal', 'delete'));
    expect(denied).toEqual(expect.arrayContaining(['financeiro-1', 'contador-1', 'vendedor-1', 'atendente-1', 'leitura-1']));
    for (const member of denied) {
      for (const url of [BASE, `${BASE}/preview`]) {
        const post = await real.send(member, 'POST', url, { campoQueNaoExiste: true });
        expect(post.statusCode, `${member} ${url}`).toBe(403);
        // Somente leitura já para no RBAC de escrita (AUTH_PERMISSION_DENIED); os outros, no perfil (ACCESS_*).
        expect(errorCode(post.body), member).toMatch(member === 'leitura-1' ? /^AUTH_PERMISSION_DENIED$/u : /^ACCESS_/u);
      }
    }
    expect(real.provider.voidCalls).toHaveLength(0);
    // Quem tem `fiscal: excluir` (dono e administrador) passa do perfil.
    for (const member of ['dono-1', 'admin-1'] as const) {
      expect(presetAllows(member, 'fiscal', 'delete'), member).toBe(true);
      expect((await real.send(member, 'POST', `${BASE}/preview`, range())).statusCode, member).toBe(200);
    }
  });

  it('leituras pedem fiscal: ver (quem não tem recebe 403 ACCESS_*)', async () => {
    const real = await buildFixture();
    const cannotView = ACCESS_TEST_MEMBER_IDS.filter((member) => !presetAllows(member, 'fiscal', 'view'));
    for (const member of cannotView) {
      const response = await real.send(member, 'GET', BASE);
      expect(response.statusCode, member).toBe(403);
      expect(errorCode(response.body), member).toMatch(/^ACCESS_/u);
    }
    // Quem vê: 200 — e o perfil "só os seus" (vendedor) fica de fora, porque o histórico é da empresa inteira (falha fechada).
    for (const member of ACCESS_TEST_MEMBER_IDS.filter((item) => presetAllows(item, 'fiscal', 'view'))) {
      const ownOnly = preset(member).grants.filter((grant) => grant.resource === 'fiscal' && grant.actions.includes('view')).every((grant) => grant.ownOnly === true);
      const response = await real.send(member, 'GET', BASE);
      expect(response.statusCode, member).toBe(ownOnly ? 403 : 200);
      // FIX-O9 (item 2): a leitura recusa "só os seus" no portão da empresa inteira (antes de validar a consulta).
      if (ownOnly) expect(errorCode(response.body), member).toBe('ACCESS_OWN_ONLY');
    }
  });
});

describe('F4-E3: rotas', () => {
  it('disponibilidade, prévia, inutilização com o protocolo, repetir a chave (mesmo resultado), histórico; trilha fiscal.void.*', async () => {
    const fixture = await buildFixture();
    const availability = await fixture.send('dono-1', 'GET', `${BASE}/availability?establishmentId=${SINTETICO_EST}&type=nfe`);
    expect(availability.statusCode).toBe(200);
    expect(data(availability).availability).toMatchObject({ available: true, until: null });

    const preview = await fixture.send('dono-1', 'POST', `${BASE}/preview`, range());
    expect(preview.statusCode).toBe(200);
    const view = data(preview).preview;
    expect(view).toMatchObject({ allowed: true, model: '55', series: '1', from: 10, to: 12, count: 3, environment: 'simulacao', liveNumbers: [], overlaps: [] });
    expect(view.notice).toMatch(/NT 2023\.002 v1\.02/u);

    const body = { ...range(), justification: JUST, previewHash: view.previewHash, idempotencyKey: 'chave-endpoint-inutilizacao-1' };
    const first = await fixture.send('dono-1', 'POST', BASE, body);
    expect(first.statusCode).toBe(200);
    expect(data(first).numberVoid).toMatchObject({ state: 'homologada', protocol: voidProtocol(1), series: '1', from: 10, to: 12, model: '55', requestedBy: 'dono-1' });
    expect(data(first).numberVoid).not.toHaveProperty('keyHash');
    const second = await fixture.send('admin-1', 'POST', BASE, body);
    expect(second.statusCode).toBe(200);
    expect(data(second).numberVoid).toEqual(data(first).numberVoid);
    expect(fixture.provider.voidCalls).toHaveLength(1);

    const list = await fixture.send('financeiro-1', 'GET', `${BASE}?type=nfe&series=1&limit=10`);
    expect(list.statusCode).toBe(200);
    expect(data(list)).toMatchObject({ total: 1, items: [{ state: 'homologada', protocol: voidProtocol(1), from: 10, to: 12 }] });

    expect(fixture.events.map((event) => event.action)).toEqual(expect.arrayContaining(['fiscal.void.request', 'fiscal.void.result']));
    expect(JSON.stringify(fixture.events)).not.toContain('chave-endpoint-inutilizacao-1');
    expect(JSON.stringify(fixture.events)).not.toContain(JUST);
  });

  it('faixa com nota viva → 409 FISCAL_VOID_RANGE_HAS_DOCUMENT; sobreposta → 409 FISCAL_VOID_RANGE_OVERLAP; prévia velha → 409', async () => {
    const fixture = await buildFixture();
    await fixture.issueNumber(11);
    const alive = await fixture.send('dono-1', 'POST', `${BASE}/preview`, range());
    expect(data(alive).preview).toMatchObject({ allowed: false, code: 'FISCAL_VOID_RANGE_HAS_DOCUMENT', liveNumbers: [11] });
    const blocked = await fixture.send('dono-1', 'POST', BASE, { ...range(), justification: JUST, previewHash: data(alive).preview.previewHash, idempotencyKey: 'chave-endpoint-inutilizacao-2' });
    expect(blocked.statusCode).toBe(409);
    expect(errorCode(blocked.body)).toBe('FISCAL_VOID_RANGE_HAS_DOCUMENT');

    const free = range({ from: 20, to: 22 });
    const freePreview = data(await fixture.send('dono-1', 'POST', `${BASE}/preview`, free)).preview;
    expect((await fixture.send('dono-1', 'POST', BASE, { ...free, justification: JUST, previewHash: freePreview.previewHash, idempotencyKey: 'chave-endpoint-inutilizacao-3' })).statusCode).toBe(200);
    const overlap = range({ from: 22, to: 25 });
    const overlapPreview = data(await fixture.send('dono-1', 'POST', `${BASE}/preview`, overlap)).preview;
    expect(overlapPreview).toMatchObject({ allowed: false, code: 'FISCAL_VOID_RANGE_OVERLAP' });
    const refused = await fixture.send('dono-1', 'POST', BASE, { ...overlap, justification: JUST, previewHash: overlapPreview.previewHash, idempotencyKey: 'chave-endpoint-inutilizacao-4' });
    expect(refused.statusCode).toBe(409);
    expect(errorCode(refused.body)).toBe('FISCAL_VOID_RANGE_OVERLAP');
    const stale = await fixture.send('dono-1', 'POST', BASE, { ...range({ from: 30, to: 31 }), justification: JUST, previewHash: freePreview.previewHash, idempotencyKey: 'chave-endpoint-inutilizacao-5' });
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale.body)).toBe('FISCAL_VOID_PREVIEW_STALE');
    expect(fixture.provider.voidCalls).toHaveLength(1);
  });

  it('CT-e e MDF-e → 409 FISCAL_VOID_NOT_AVAILABLE com a fonte; emissor sem inutilização → 409 com o motivo; nada é enviado', async () => {
    const fixture = await buildFixture();
    for (const type of ['cte', 'mdfe']) {
      const preview = await fixture.send('dono-1', 'POST', `${BASE}/preview`, range({ type }));
      expect(preview.statusCode, type).toBe(200);
      expect(data(preview).preview, type).toMatchObject({ allowed: false, code: 'FISCAL_VOID_NOT_AVAILABLE', previewHash: null });
      const response = await fixture.send('dono-1', 'POST', BASE, { ...range({ type }), justification: JUST, previewHash: 'a'.repeat(64), idempotencyKey: `chave-endpoint-${type}-sem-servico` });
      expect(response.statusCode, type).toBe(409);
      expect(errorCode(response.body), type).toBe('FISCAL_VOID_NOT_AVAILABLE');
      expect(JSON.parse(response.body).error.message, type).toMatch(type === 'cte' ? /MOC CT-e 4\.00/u : /MOC MDF-e 3\.00b/u);
    }
    fixture.provider.capabilityOptions = { nfe: { available: false, until: null } };
    const off = await fixture.send('dono-1', 'GET', `${BASE}/availability?establishmentId=${SINTETICO_EST}&type=nfe`);
    expect(data(off).availability).toMatchObject({ available: false });
    expect(data(off).availability.reason).toContain('NT 2023.002');
    const refused = await fixture.send('dono-1', 'POST', BASE, { ...range(), justification: JUST, previewHash: 'b'.repeat(64), idempotencyKey: 'chave-endpoint-sem-servico-2' });
    expect(refused.statusCode).toBe(409);
    expect(errorCode(refused.body)).toBe('FISCAL_VOID_NOT_AVAILABLE');
    expect(fixture.provider.voidCalls).toHaveLength(0);
    expect(fixture.backend.memory.voids()).toEqual([]);
  });

  it('recusa da autoridade → 422; sem o protocolo → 200 pendente; não chegou → 503; justificativa curta → 400', async () => {
    const fixture = await buildFixture();
    const post = async (key: string, overrides: Record<string, unknown> = {}) => {
      const payload = range(overrides);
      const preview = data(await fixture.send('dono-1', 'POST', `${BASE}/preview`, payload)).preview;
      return fixture.send('dono-1', 'POST', BASE, { ...payload, justification: JUST, previewHash: preview.previewHash, idempotencyKey: key });
    };
    fixture.provider.voidScript = () => ({ status: 'rejeitado', rejection: { code: '998', message: 'Rejeição: Serviço Desativado' }, raw: {} });
    const disabled = await post('chave-endpoint-inutilizacao-998');
    expect(disabled.statusCode).toBe(422);
    expect(errorCode(disabled.body)).toBe('FISCAL_VOID_SERVICE_DISABLED');
    fixture.provider.voidScript = () => ({ status: 'registrado', raw: {} });
    const pending = await post('chave-endpoint-inutilizacao-pendente', { from: 40, to: 41 });
    expect(pending.statusCode).toBe(200);
    expect(data(pending).numberVoid).toMatchObject({ state: 'pendente', protocol: null });
    fixture.provider.voidScript = () => { throw Object.assign(new Error('rede'), { code: 'FISCAL_PROVIDER_UNREACHABLE' }); };
    const preview = data(await fixture.send('dono-1', 'POST', `${BASE}/preview`, range({ from: 50, to: 51 }))).preview;
    const short = await fixture.send('dono-1', 'POST', BASE, { ...range({ from: 50, to: 51 }), justification: 'curta', previewHash: preview.previewHash, idempotencyKey: 'chave-endpoint-inutilizacao-curta' });
    expect(short.statusCode).toBe(400);
    expect(errorCode(short.body)).toBe('FISCAL_VOID_JUSTIFICATION_INVALID');
  });

  it('campo desconhecido, id fora do formato e tipo inexistente → 400 VALIDATION_ERROR; estabelecimento de outra empresa → 404', async () => {
    const fixture = await buildFixture();
    for (const payload of [{ ...range(), campoQueNaoExiste: true }, range({ establishmentId: NOT_AN_ID }), range({ type: 'xyz' }), range({ from: 0 }), range({ series: '1000' })]) {
      const response = await fixture.send('dono-1', 'POST', `${BASE}/preview`, payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
    }
    expect((await fixture.send('dono-1', 'GET', `${BASE}/availability?establishmentId=${NOT_AN_ID}&type=nfe`)).statusCode).toBe(400);
    const stranger = await fixture.send('dono-1', 'POST', `${BASE}/preview`, range({ establishmentId: '33333333-3333-4333-8333-333333333333' }));
    expect(stranger.statusCode).toBe(404);
    expect(errorCode(stranger.body)).toBe('FISCAL_VOID_ESTABLISHMENT_NOT_FOUND');
  });

  it('lacunas informadas pelo emissor; perfil "só os seus" → 403 FISCAL_VOID_OWN_ONLY', async () => {
    const fixture = await buildFixture({ ownOnlySeller: true });
    fixture.provider.gapNumbers = [7, 8, 9];
    const gaps = await fixture.send('dono-1', 'GET', `${BASE}/gaps?establishmentId=${SINTETICO_EST}&type=nfe&series=1`);
    expect(gaps.statusCode).toBe(200);
    expect(data(gaps).gaps.ranges).toEqual([{ from: 7, to: 9, count: 3 }]);
    const own = await fixture.send('vendedor-1', 'POST', `${BASE}/preview`, range());
    expect(own.statusCode).toBe(403);
    expect(errorCode(own.body)).toBe('FISCAL_VOID_OWN_ONLY');
    expect(fixture.provider.voidCalls).toHaveLength(0);
  });
});
