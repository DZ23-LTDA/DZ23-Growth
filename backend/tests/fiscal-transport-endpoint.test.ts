import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalTransportRouteAccess } from '../api/src/access-control/route-inventory/f4-transporte.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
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
import { FakeFiscalProvider, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { EST_A, NFE_1, cargaInput, transportBackend, transportSeed } from './helpers/transport-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-M1: API da prestação de transporte no app de teste sem banco (repositório em memória, relógio injetado). Pipeline:
 * sessão → empresa → RBAC → perfil (403 ANTES do corpo) → zod (400) → serviço com a trilha na mesma transação.
 * Desde a junção O4 o app.ts registra o plugin; o teste passa as dependências pela opção do app de teste. Dados SINTETICOS
 * (empresa e pessoas do teste de acesso, estabelecimento SINTETICO).
 */
const BASE = '/api/fiscal/v2/transport-services';
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

/** As pessoas e o estabelecimento SINTETICOS, na empresa do teste de acesso. */
function seedForAccessCompany() {
  const seed = transportSeed();
  const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
  for (const item of Object.values(seed.establishments!)) Object.assign(item, scope);
  for (const item of Object.values(seed.parties!)) Object.assign(item, scope);
  return seed;
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { empty?: boolean } = {}) {
  const backend = transportBackend(seedForAccessCompany());
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); }, recordInTransaction: async (_request, event) => { events.push(event); } };
  const clock = { now: () => new Date('2026-12-10T15:00:00.000Z') };
  const fiscalTransport = { backend, clock, audit, documents: inMemoryFiscalIssuanceBackend(), providers: fakeResolver(new FakeFiscalProvider()) };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalTransport } as Parameters<typeof buildTestApp>[1]);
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
const key = () => `chave-endpoint-m1-${++seq}-SINTETICO`;
const data = (response: { body: string }) => JSON.parse(response.body).data;
const body = (overrides: Record<string, unknown> = {}) => ({ idempotencyKey: key(), ...cargaInput(), ...overrides });

describe('F4-M1: inventário de acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f4-transporte e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(fiscalTransportRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      // /tax-preview é da prévia de impostos (F4-M2, fragmento f4-transporte-previa).
      .filter((route) => route.method !== 'HEAD' && (route.path.startsWith(BASE) || route.path.includes('/delivery-proof')) && !route.path.endsWith('/tax-preview'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
  });

  it('perfil sem fiscal recebe 403 antes de ler o corpo; quem não cria também', async () => {
    const { send } = await buildFixture({ empty: true });
    const problems: string[] = [];
    for (const route of Object.keys(fiscalTransportRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await send('admin-1', method, path.replace(':id', UNKNOWN_ID), method === 'GET' ? undefined : { campoQueNaoExiste: true });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);
    const real = await buildFixture();
    for (const member of ['vendedor-1', 'contador-1', 'atendente-1'] as const) {
      expect(presetAllows(member, 'fiscal', 'create'), member).toBe(false);
      expect((await real.send(member, 'POST', BASE, { campoQueNaoExiste: true })).statusCode, member).toBe(403);
    }
  });
});

describe('F4-M1: prestações pela API', () => {
  it('cria (201), repete a mesma chave (200, a mesma), lê e lista; trilha fiscal.transport_service.create', async () => {
    const { send, events } = await buildFixture();
    const payload = body();
    const created = await send('financeiro-1', 'POST', BASE, payload);
    expect(created.statusCode).toBe(201);
    const service = data(created).transportService;
    expect(service).toMatchObject({ status: 'pronta', kind: 'carga', establishmentId: EST_A, transportedKeys: [NFE_1, expect.any(String)] });
    const again = await send('financeiro-1', 'POST', BASE, payload);
    expect(again.statusCode).toBe(200);
    expect(data(again).transportService.id).toBe(service.id);
    expect((await send('financeiro-1', 'GET', `${BASE}/${service.id}`)).statusCode).toBe(200);
    const list = await send('admin-1', 'GET', `${BASE}?kind=carga`);
    expect(data(list).total).toBe(1);
    expect(events.filter((event) => event.action === 'fiscal.transport_service.create')).toHaveLength(1);
  });

  it('campo desconhecido → 400; chave de NF-e inválida → 422 FISCAL_ACCESS_KEY_INVALID; CFOP fora da matriz → 422 com a fonte', async () => {
    const { send } = await buildFixture();
    expect((await send('financeiro-1', 'POST', BASE, body({ aliquotaIcms: 12 }))).statusCode).toBe(400);
    const badKey = await send('financeiro-1', 'POST', BASE, body({ transportedKeys: ['1'.repeat(44)] }));
    expect(badKey.statusCode).toBe(422);
    expect(errorCode(badKey.body)).toBe('FISCAL_ACCESS_KEY_INVALID');
    const badCfop = await send('financeiro-1', 'POST', BASE, body({ cfop: '6353' }));
    expect(badCfop.statusCode).toBe(422);
    expect(badCfop.body).toContain('MOC CT-e 4.00 Anexo I G049');
  });

  it('vendedor ("só os seus" em ver) não vê prestação de outra pessoa; alteração com CT-e vivo → 409 FISCAL_ORIGIN_LOCKED', async () => {
    const { send, backend } = await buildFixture();
    const created = data(await send('financeiro-1', 'POST', BASE, body())).transportService;
    expect((await send('vendedor-1', 'GET', `${BASE}/${created.id}`)).statusCode).toBe(404);
    expect(data(await send('vendedor-1', 'GET', BASE)).total).toBe(0);
    backend.repository.markLive({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY }, created.id);
    // F4-FIX-DS-C (C-04): sem a versão lida → 400 (antes do serviço).
    const blind = await send('financeiro-1', 'PATCH', `${BASE}/${created.id}`, { idempotencyKey: key(), receivableCents: 1 });
    expect(blind.statusCode).toBe(400);
    const locked = await send('financeiro-1', 'PATCH', `${BASE}/${created.id}`, { idempotencyKey: key(), receivableCents: 1, expectedRowVersion: 1 });
    expect(locked.statusCode).toBe(409);
    expect(errorCode(locked.body)).toBe('FISCAL_ORIGIN_LOCKED');
    backend.repository.markLive({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY }, created.id, false);
    const patched = await send('financeiro-1', 'PATCH', `${BASE}/${created.id}`, { idempotencyKey: key(), receivableCents: 1, expectedRowVersion: 1 });
    expect(patched.statusCode).toBe(200);
    expect(data(patched).transportService.receivableCents).toBe(1);
  });

  it('comprovante de entrega de nota inexistente → 404; corpo fora do formato → 400', async () => {
    const { send } = await buildFixture();
    const proof = { idempotencyKey: key(), deliveredAt: '2026-12-11T10:30:00-03:00', receiverDocument: '12345678909', receiverName: 'Recebedor SINTETICO',
      deliveryHash: 'A'.repeat(27) + '=', deliveryHashAt: '2026-12-11T10:31:00-03:00' };
    const missing = await send('financeiro-1', 'POST', `/api/fiscal/v2/documents/${UNKNOWN_ID}/delivery-proof`, proof);
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing.body)).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    expect((await send('financeiro-1', 'POST', `/api/fiscal/v2/documents/${UNKNOWN_ID}/delivery-proof`, { ...proof, extra: 1 })).statusCode).toBe(400);
  });
});
