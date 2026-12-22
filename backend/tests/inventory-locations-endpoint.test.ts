import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inventoryLocationsRouteAccess } from '../api/src/access-control/route-inventory/f5-depositos.js';
import { inMemoryInventoryLocationBackend } from '../api/src/inventory/locations/index.js';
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

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F5-B1: API dos depósitos no app de teste sem banco (repositório em memória). Pipeline: sessão → empresa da sessão →
 * RBAC → perfil (403 ANTES do corpo) → zod (400) → unidade do usuário → serviço com a trilha na mesma transação.
 *   GET   /api/inventory/v2/locations         estoque: ver     (só depósitos da empresa e das unidades do usuário)
 *   POST  /api/inventory/v2/locations         estoque: editar  (idempotente; unidade fora do acesso → 403)
 *   PATCH /api/inventory/v2/locations/:id     estoque: editar  (outra empresa ou unidade fora do acesso → 404)
 * Desde a junção da onda 1, o app de teste registra o plugin pelo app.ts real (opção `inventoryLocations`). Dados SINTETICOS.
 */
const UNIT_1 = '11111111-1111-4111-8111-111111111111';
const UNIT_2 = '22222222-2222-4222-8222-222222222222';
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';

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

async function buildFixture(options: { empty?: boolean; ownerUnits?: boolean } = {}) {
  const backend = inMemoryInventoryLocationBackend({
    businessUnits: [
      { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, id: UNIT_1 },
      { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, id: UNIT_2 },
    ],
  });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const members = accessTestMemberData();
  // Todos os membros na unidade 1; só o dono também na unidade 2.
  const businessUnitMemberships = [
    ...ACCESS_TEST_MEMBER_IDS.map((actorId) => ({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_1, actorId, status: 'ACTIVE' as const })),
    { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, businessUnitId: UNIT_2, actorId: 'dono-1', status: 'ACTIVE' as const },
  ].filter((row) => options.ownerUnits !== false || row.actorId !== 'dono-1'); // FIX-F5-O3 (M5): dono sem vínculo de unidade
  // Junção F5 onda 1: o app de teste registra o plugin (app.ts); o teste só troca o backend e a trilha.
  const context = await buildTestApp({}, {
    ...members, membershipFallbackData: { ...members.membershipFallbackData, businessUnitMemberships }, inventoryLocations: { backend, audit },
  });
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
  return { app: context.app, backend, events, send };
}

let seq = 0;
const key = () => `chave-endpoint-b1-${++seq}-sintetico`;
const data = (response: { body: string }) => JSON.parse(response.body).data;
const URL_BASE = '/api/inventory/v2/locations';

describe('F5-B1: inventário de acesso dos depósitos', () => {
  it('toda rota do plugin tem decisão no fragmento f5-depositos e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(inventoryLocationsRouteAccess.routes).sort();
    // FIX-O7 (P-e): o plugin dos depósitos também registra as configurações do estoque (GET/PUT /api/inventory/v2/settings).
    const SETTINGS = '/api/inventory/v2/settings';
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && (route.path.startsWith(URL_BASE) || route.path === SETTINGS))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual([`GET ${URL_BASE}`, `GET ${SETTINGS}`, `PATCH ${URL_BASE}/:id`, `POST ${URL_BASE}`, `PUT ${SETTINGS}`]);
    expect(inventoryLocationsRouteAccess.routes[`GET ${URL_BASE}`]).toMatchObject({ kind: 'profile', checks: [['inventory', 'view']], probe: 'deny' });
    expect(inventoryLocationsRouteAccess.routes[`POST ${URL_BASE}`]).toMatchObject({ kind: 'profile', checks: [['inventory', 'edit']], probe: 'deny' });
    expect(inventoryLocationsRouteAccess.routes[`PATCH ${URL_BASE}/:id`]).toMatchObject({ kind: 'profile', checks: [['inventory', 'edit']], probe: 'deny' });
  });

  it('perfil sem inventory recebe 403 antes de ler o corpo', async () => {
    const { send } = await buildFixture({ empty: true });
    const problems: string[] = [];
    for (const route of Object.keys(inventoryLocationsRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await send('admin-1', method, path.replace(':id', UNKNOWN_ID), method === 'GET' ? undefined : { campoQueNaoExiste: true });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);

    // Perfis prontos sem estoque: editar param antes do corpo (corpo inválido → 403, não 400).
    const real = await buildFixture();
    for (const member of ['vendedor-1', 'financeiro-1', 'contador-1', 'atendente-1', 'leitura-1'] as const) {
      expect(presetAllows(member, 'inventory', 'edit'), member).toBe(false);
      for (const [method, url] of [['POST', URL_BASE], ['PATCH', `${URL_BASE}/${UNKNOWN_ID}`]] as const) {
        const response = await real.send(member, method, url, { campoQueNaoExiste: true });
        expect(response.statusCode, `${member} ${method}`).toBe(403);
        expect(errorCode(response.body), `${member} ${method}`).toMatch(member === 'leitura-1' ? /^(AUTH_PERMISSION_DENIED|ACCESS_\w+)$/u : /^ACCESS_/u);
      }
    }
    // Atendente nem vê estoque.
    expect(presetAllows('atendente-1', 'inventory', 'view')).toBe(false);
    expect((await real.send('atendente-1', 'GET', URL_BASE)).statusCode).toBe(403);
  });
});

describe('F5-B1: rotas dos depósitos', () => {
  it('administrador cria (201), repete a chave (200), lista e altera; vendedor só lê', async () => {
    const { send, events } = await buildFixture();
    const payload = { idempotencyKey: key(), businessUnitId: null, name: 'Depósito principal', code: 'principal', isDefaultForSales: true };
    const created = await send('admin-1', 'POST', URL_BASE, payload);
    expect(created.statusCode, created.body).toBe(201);
    const location = data(created).location;
    expect(location).toEqual({ id: location.id, businessUnitId: null, name: 'Depósito principal', code: 'PRINCIPAL', isDefaultForSales: true, active: true });
    const replay = await send('admin-1', 'POST', URL_BASE, payload);
    expect(replay.statusCode).toBe(200);
    expect(data(replay).location).toEqual(location);
    const conflict = await send('admin-1', 'POST', URL_BASE, { ...payload, name: 'Outro nome' });
    expect(conflict.statusCode).toBe(409);
    expect(errorCode(conflict.body)).toBe('INVENTORY_LOCATION_IDEMPOTENCY_CONFLICT');

    const store = await send('admin-1', 'POST', URL_BASE, { idempotencyKey: key(), businessUnitId: UNIT_1, name: 'Loja', code: 'LOJA', isDefaultForSales: true });
    expect(store.statusCode).toBe(201);
    const listed = await send('vendedor-1', 'GET', URL_BASE);
    expect(listed.statusCode).toBe(200);
    expect(data(listed).items.map((item: { code: string }) => item.code)).toEqual(['PRINCIPAL', 'LOJA']);

    const patched = await send('admin-1', 'PATCH', `${URL_BASE}/${data(store).location.id}`, { name: 'Loja do centro' });
    expect(patched.statusCode).toBe(200);
    expect(data(patched).location).toMatchObject({ name: 'Loja do centro', businessUnitId: UNIT_1 });
    expect(events.map((event) => event.action)).toEqual(['inventory.location.create', 'inventory.location.create', 'inventory.location.update']);
  });

  it('segundo padrão de venda na mesma unidade → 409; desativar com saldo → 409; corpo inválido → 400 depois do acesso', async () => {
    const { send, backend } = await buildFixture();
    const first = await send('admin-1', 'POST', URL_BASE, { idempotencyKey: key(), businessUnitId: UNIT_1, name: 'Loja', code: 'LOJA', isDefaultForSales: true });
    const second = await send('admin-1', 'POST', URL_BASE, { idempotencyKey: key(), businessUnitId: UNIT_1, name: 'Fundos', code: 'FUNDOS', isDefaultForSales: true });
    expect(second.statusCode).toBe(409);
    expect(errorCode(second.body)).toBe('INVENTORY_LOCATION_DEFAULT_EXISTS');
    expect(JSON.parse(second.body).error.message).toMatch(/padrão de venda/u);

    const plain = await send('admin-1', 'POST', URL_BASE, { idempotencyKey: key(), businessUnitId: UNIT_1, name: 'Fundos', code: 'FUNDOS' });
    backend.memory.repository.setHasStock(data(plain).location.id, true);
    const deactivate = await send('admin-1', 'PATCH', `${URL_BASE}/${data(plain).location.id}`, { active: false });
    expect(deactivate.statusCode).toBe(409);
    expect(errorCode(deactivate.body)).toBe('INVENTORY_LOCATION_HAS_STOCK');

    for (const body of [{ idempotencyKey: 'curta', businessUnitId: null, name: 'X', code: 'X' }, { idempotencyKey: key(), name: 'X', code: 'X', campo: 1 }]) {
      const invalid = await send('admin-1', 'POST', URL_BASE, body);
      expect(invalid.statusCode).toBe(400);
    }
    const unitInPatch = await send('admin-1', 'PATCH', `${URL_BASE}/${data(first).location.id}`, { businessUnitId: UNIT_2 });
    expect(unitInPatch.statusCode).toBe(400);
  });

  it('id de outra empresa ou inexistente → 404; unidade fora do acesso do usuário: 403 ao criar, some da lista e 404 no PATCH', async () => {
    const { send } = await buildFixture();
    const unknown = await send('admin-1', 'PATCH', `${URL_BASE}/${UNKNOWN_ID}`, { name: 'Nada' });
    expect(unknown.statusCode).toBe(404);
    expect(errorCode(unknown.body)).toBe('INVENTORY_LOCATION_NOT_FOUND');

    const denied = await send('admin-1', 'POST', URL_BASE, { idempotencyKey: key(), businessUnitId: UNIT_2, name: 'Loja 2', code: 'LOJA-2' });
    expect(denied.statusCode).toBe(403);
    const byOwner = await send('dono-1', 'POST', URL_BASE, { idempotencyKey: key(), businessUnitId: UNIT_2, name: 'Loja 2', code: 'LOJA-2' });
    expect(byOwner.statusCode).toBe(201);
    const hidden = await send('admin-1', 'GET', URL_BASE);
    expect(data(hidden).items.map((item: { code: string }) => item.code)).toEqual([]);
    expect(data(await send('dono-1', 'GET', URL_BASE)).items.map((item: { code: string }) => item.code)).toEqual(['LOJA-2']);
    const patchHidden = await send('admin-1', 'PATCH', `${URL_BASE}/${data(byOwner).location.id}`, { name: 'Invasão' });
    expect(patchHidden.statusCode).toBe(404);
    expect({ code: errorCode(patchHidden.body), message: JSON.parse(patchHidden.body).error.message })
      .toEqual({ code: errorCode(unknown.body), message: JSON.parse(unknown.body).error.message });
  });

  it('FIX-F5-O3 (M5): dono SEM vínculo de unidade cria, lista e altera depósito de unidade (o dono vê todas as unidades)', async () => {
    const { send } = await buildFixture({ ownerUnits: false });
    const created = await send('dono-1', 'POST', URL_BASE, { idempotencyKey: key(), businessUnitId: UNIT_2, name: 'Loja 2', code: 'LOJA-2' });
    expect(created.statusCode, created.body).toBe(201);
    expect(data(await send('dono-1', 'GET', URL_BASE)).items.map((item: { code: string }) => item.code)).toEqual(['LOJA-2']);
    expect((await send('dono-1', 'PATCH', `${URL_BASE}/${data(created).location.id}`, { name: 'Loja dois' })).statusCode).toBe(200);
    // Quem não é dono continua sem ver a unidade 2.
    expect(data(await send('admin-1', 'GET', URL_BASE)).items).toEqual([]);
  });
});
