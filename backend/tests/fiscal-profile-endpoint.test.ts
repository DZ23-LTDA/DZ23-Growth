import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { fiscalProfileRouteAccess } from '../api/src/access-control/route-inventory/f4-perfil-fiscal.js';
import { ROUTE_ACCESS_FRAGMENTS, mergeRouteAccessFragments } from '../api/src/access-control/route-inventory/index.js';
import { inMemoryFiscalProfileBackend } from '../api/src/fiscal/profile/index.js';
import { registerFiscalProfileRoutes } from '../api/src/plugins/fiscal-profile.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  presetAllows,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-C2: API do perfil fiscal e das regras por operação no app de teste sem banco (repositório em memória, relógio
 * injetado). Pipeline: sessão → empresa da sessão → RBAC → perfil (403 ANTES do corpo) → zod (400) → serviço com a
 * trilha fiscal_rule.* na mesma transação → resposta.
 *   GET  /api/fiscal/profile/:establishmentId/regime                     fiscal_setup: ver
 *   POST /api/fiscal/profile/:establishmentId/regime                     fiscal_setup: editar
 *   POST /api/fiscal/profile/:establishmentId/activation/preview         fiscal_setup: aprovar (produção / reserva Focus)
 *   POST /api/fiscal/profile/:establishmentId/activation                 fiscal_setup: aprovar + previewHash
 *   GET  /api/fiscal/operation-rules                                     fiscal_setup: ver
 *   POST /api/fiscal/operation-rules, POST /api/fiscal/operation-rules/defaults   fiscal_setup: editar
 * Enquanto app.ts não registra o plugin (junção do coordenador), o teste o registra no app de teste. Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const EST = '11111111-1111-4111-8111-111111111111';
const FOREIGN_EST = '33333333-3333-4333-8333-333333333333';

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

async function buildFixture(options: { empty?: boolean } = {}) {
  let current = new Date('2026-12-10T15:00:00.000Z');
  const clock = { now: () => new Date(current.getTime()) };
  const backend = inMemoryFiscalProfileBackend({ clock });
  backend.memory.addEstablishment(SCOPE, EST);
  backend.memory.addEstablishment({ tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' }, FOREIGN_EST);
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  // O papel em accessTestMemberData() é texto; aqui ele é um dos papéis de vínculo (mesmos dados do teste da A3).
  // `fiscalProfile` vale depois da junção em tests/helpers/app.ts; antes dela, o teste registra o plugin aqui.
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalProfile: { backend, audit, clock } } as Parameters<typeof buildTestApp>[1]);
  if (!context.app.routePolicyInventory.some((route) => route.path === '/api/fiscal/operation-rules')) {
    await registerFiscalProfileRoutes(context.app, { backend, audit, clock });
  }
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  const advance = (iso: string) => { current = new Date(iso); };
  return { app: context.app, backend, events, send, advance };
}

let seq = 0;
const key = () => `chave-endpoint-c2-${++seq}-sintetico`;
const data = (response: { body: string }) => JSON.parse(response.body).data;
const REGIME = `/api/fiscal/profile/${EST}/regime`;
const PREVIEW = `/api/fiscal/profile/${EST}/activation/preview`;
const ACTIVATION = `/api/fiscal/profile/${EST}/activation`;
const RULES = '/api/fiscal/operation-rules';

describe('F4-C2: inventário de acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f4-perfil-fiscal e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(fiscalProfileRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && (route.path.startsWith('/api/fiscal/profile/') || route.path.startsWith('/api/fiscal/operation-rules')))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(fiscalProfileRouteAccess.name).toBe('f4-perfil-fiscal');
    for (const decision of Object.values(fiscalProfileRouteAccess.routes)) expect(decision.kind).toBe('profile');
    expect(fiscalProfileRouteAccess.routes['POST /api/fiscal/profile/:establishmentId/activation']).toMatchObject({ checks: [['fiscal_setup', 'approve']] });
  });

  it('o fragmento não colide com nenhuma rota do inventário (antes ou depois da junção)', () => {
    const joined = ROUTE_ACCESS_FRAGMENTS.some((fragment) => fragment.name === fiscalProfileRouteAccess.name);
    const base = joined
      ? Object.fromEntries(Object.entries(ROUTE_ACCESS_INVENTORY).filter(([route]) => !(route in fiscalProfileRouteAccess.routes)))
      : { ...ROUTE_ACCESS_INVENTORY };
    expect(() => mergeRouteAccessFragments(base, [fiscalProfileRouteAccess])).not.toThrow();
  });

  it('perfil sem fiscal_setup recebe 403 antes de ler o corpo', async () => {
    const { send } = await buildFixture({ empty: true });
    const problems: string[] = [];
    for (const route of Object.keys(fiscalProfileRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(':establishmentId', EST);
      const response = await send('admin-1', method, url, method === 'GET' ? undefined : { campoQueNaoExiste: true });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);
  });
});

describe('F4-C2: rotas', () => {
  it('contador edita regra; vendedor recebe 403', async () => {
    const { send, events } = await buildFixture();
    const body = {
      idempotencyKey: key(), name: 'Venda SINTETICO', documentType: 'nfe', purpose: 'normal', cfopInternal: '5102', cfopInterstate: '6102',
      icms: { csosn: '102' }, validFrom: '2026-01-01',
    };
    const created = await send('contador-1', 'POST', RULES, body);
    expect(created.statusCode, created.body).toBe(201);
    const rule = data(created).rule;
    expect(rule).toMatchObject({ version: 1, cfopInternal: '5102', icms: { csosn: '102', ratePpm: null } });
    expect((await send('contador-1', 'POST', RULES, body)).statusCode).toBe(200);

    const edited = await send('contador-1', 'POST', RULES, { ...body, idempotencyKey: key(), ruleId: rule.id, expectedVersion: 1, name: 'Venda SINTETICO 2' });
    expect(edited.statusCode, edited.body).toBe(201);
    expect(data(edited).rule).toMatchObject({ id: rule.id, version: 2 });

    for (const member of ['vendedor-1', 'atendente-1'] as const) {
      expect(presetAllows(member, 'fiscal_setup', 'edit'), member).toBe(false);
      const denied = await send(member, 'POST', RULES, { ...body, idempotencyKey: key() });
      expect(denied.statusCode, member).toBe(403);
      expect(errorCode(denied.body), member).toMatch(/^ACCESS_/u);
      expect((await send(member, 'GET', RULES)).statusCode, member).toBe(403);
    }
    const list = await send('financeiro-1', 'GET', `${RULES}?on=2026-12-10`);
    expect(list.statusCode).toBe(200);
    expect(data(list).items.map((item: { version: number }) => item.version)).toEqual([2]);
    expect(events.map((event) => event.action)).toEqual(['fiscal_rule.operation_rule.create', 'fiscal_rule.operation_rule.version']);
  });

  it('regras padrão pela rota, sem alíquota; campo desconhecido 400; alíquota quebrada 400/422', async () => {
    const { send } = await buildFixture();
    const installed = await send('contador-1', 'POST', `${RULES}/defaults`, {});
    expect(installed.statusCode, installed.body).toBe(200);
    expect(data(installed).created).toBeGreaterThanOrEqual(8);
    const list = data(await send('contador-1', 'GET', `${RULES}?on=2026-12-10`)).items as Array<{ icms: { ratePpm: null }; iss: { ratePpm: null } }>;
    expect(list.every((rule) => rule.icms.ratePpm === null && rule.iss.ratePpm === null)).toBe(true);
    expect((await send('contador-1', 'POST', RULES, { idempotencyKey: key(), name: 'X', documentType: 'nfe', purpose: 'normal', validFrom: '2026-01-01', extra: 1 })).statusCode).toBe(400);
    const wrongScope = await send('contador-1', 'POST', RULES, { idempotencyKey: key(), name: 'X SINTETICO', documentType: 'nfe', purpose: 'normal', cfopInternal: '6102', validFrom: '2026-01-01' });
    expect(wrongScope.statusCode).toBe(422);
    expect(errorCode(wrongScope.body)).toBe('FISCAL_OPERATION_RULE_INVALID');
  });

  it('regime: contador grava (201) e repete a chave (200); GET mostra a versão da data e a linha do tempo', async () => {
    const { send, events } = await buildFixture();
    const empty = await send('financeiro-1', 'GET', `${REGIME}?on=2026-12-10`);
    expect(empty.statusCode, empty.body).toBe(200);
    expect(data(empty)).toMatchObject({ profile: null, versions: [], missing: { code: 'FISCAL_PROFILE_MISSING' }, chargeStartsOn: '2027-03-01' });
    expect(data(empty).missing.message).toContain('Configure o regime tributário');

    const body = { idempotencyKey: key(), regime: 'simples_nacional', validFrom: '2026-01-01', reason: 'Cadastro SINTETICO' };
    const created = await send('contador-1', 'POST', REGIME, body);
    expect(created.statusCode, created.body).toBe(201);
    expect(data(created).profile).toMatchObject({ regime: 'simples_nacional', crt: '1', emissionEnvironment: 'homologacao', fiscalProviderOverride: null });
    expect((await send('contador-1', 'POST', REGIME, body)).statusCode).toBe(200);

    const read = await send('financeiro-1', 'GET', `${REGIME}?on=2026-12-10`);
    expect(data(read).profile).toMatchObject({ regime: 'simples_nacional' });
    expect(data(read).versions).toHaveLength(1);
    expect(events.map((event) => event.action)).toEqual(['fiscal_rule.profile.change']);
    expect((await send('vendedor-1', 'GET', REGIME)).statusCode).toBe(403);
  });

  it('ligar produção: contador recebe 403 (só approve); dono faz a prévia e confirma; prévia vencida → 409', async () => {
    const { send, advance } = await buildFixture();
    expect((await send('contador-1', 'POST', REGIME, { idempotencyKey: key(), regime: 'lucro_presumido', validFrom: '2026-01-01', reason: 'SINTETICO' })).statusCode).toBe(201);
    const request = { emissionEnvironment: 'producao', validFrom: '2026-12-10', reason: 'Dono liga a produção SINTETICO' };

    expect(presetAllows('contador-1', 'fiscal_setup', 'approve')).toBe(false);
    const denied = await send('contador-1', 'POST', PREVIEW, request);
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toMatch(/^ACCESS_/u);

    const preview = await send('dono-1', 'POST', PREVIEW, request);
    expect(preview.statusCode, preview.body).toBe(200);
    const { previewHash } = data(preview).preview;
    expect(previewHash).toMatch(/^[0-9a-f]{64}$/u);
    const missingHash = await send('dono-1', 'POST', ACTIVATION, { ...request, idempotencyKey: key() });
    expect(missingHash.statusCode).toBe(400);
    const stale = await send('dono-1', 'POST', ACTIVATION, { ...request, previewHash: '0'.repeat(64), idempotencyKey: key() });
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale.body)).toBe('FISCAL_PREVIEW_STALE');

    advance('2026-12-10T15:05:00.000Z');
    const on = await send('dono-1', 'POST', ACTIVATION, { ...request, previewHash, idempotencyKey: key() });
    expect(on.statusCode, on.body).toBe(201);
    expect(data(on).profile).toMatchObject({ emissionEnvironment: 'producao', regime: 'lucro_presumido' });
  });

  it('estabelecimento de outra empresa → 404; id malformado → 400; data torta → 400', async () => {
    const { send } = await buildFixture();
    const foreign = await send('dono-1', 'POST', `/api/fiscal/profile/${FOREIGN_EST}/regime`, { idempotencyKey: key(), regime: 'mei', validFrom: '2026-01-01', reason: 'SINTETICO' });
    expect(foreign.statusCode).toBe(404);
    expect(errorCode(foreign.body)).toBe('FISCAL_PROFILE_ESTABLISHMENT_NOT_FOUND');
    expect((await send('dono-1', 'GET', '/api/fiscal/profile/nao-e-uuid/regime')).statusCode).toBe(400);
    expect((await send('dono-1', 'GET', `${REGIME}?on=2026-13-01`)).statusCode).toBe(400);
  });
});
