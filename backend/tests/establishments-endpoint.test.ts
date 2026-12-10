import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { establishmentsRouteAccess } from '../api/src/access-control/route-inventory/f4-estabelecimentos.js';
import { inMemoryEstablishmentBackend } from '../api/src/establishments/index.js';
import {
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
 * F4-A3: API dos estabelecimentos no app de teste sem banco (repositório em memória). Pipeline: sessão → empresa da
 * sessão → RBAC → perfil (403 ANTES do corpo) → zod (400) → serviço com a trilha na mesma transação → resposta.
 *   GET  /api/establishments, GET /api/establishments/:id        fiscal_setup: ver
 *   POST /api/establishments, PATCH /api/establishments/:id      fiscal_setup: editar
 * Enquanto app.ts não registra o plugin (junção do coordenador), o teste o registra no app de teste.
 * Dados SINTETICOS.
 */
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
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

async function buildFixture(options: { empty?: boolean } = {}) {
  const backend = inMemoryEstablishmentBackend({ now: () => new Date('2026-12-10T15:00:00.000Z') });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, { ...accessTestMemberData(), establishments: { backend, audit } });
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
const key = () => `chave-endpoint-a3-${++seq}-sintetico`;
const data = (response: { body: string }) => JSON.parse(response.body).data;
const body = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: key(),
  name: 'Matriz SINTETICO',
  cnpj: '12.ABC.345/01DE-35',
  isHeadOffice: true,
  stateRegistration: 'ISENTO',
  municipalRegistration: null,
  cityIbge: '3550308',
  uf: 'SP',
  address: { street: 'Rua SINTETICO', number: '100', district: 'Centro', postalCode: '01001000', complement: null },
  ...overrides,
});

describe('F4-A3: inventário de acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f4-estabelecimentos e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(establishmentsRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/establishments'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual(['GET /api/establishments', 'GET /api/establishments/:id', 'PATCH /api/establishments/:id', 'POST /api/establishments']);
  });

  it('perfil sem fiscal_setup recebe 403 antes de ler o corpo', async () => {
    const { send } = await buildFixture({ empty: true });
    const problems: string[] = [];
    for (const route of Object.keys(establishmentsRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(':id', UNKNOWN_ID);
      const response = await send('admin-1', method, url, method === 'GET' ? undefined : { campoQueNaoExiste: true });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);

    // Com os perfis prontos: quem não tem fiscal_setup:editar também para antes do corpo (corpo inválido → 403, não 400).
    // Somente leitura nem tem escrita no RBAC da empresa (AUTH_PERMISSION_DENIED, também antes do corpo).
    const real = await buildFixture();
    for (const member of ['vendedor-1', 'atendente-1', 'financeiro-1', 'leitura-1'] as const) {
      expect(presetAllows(member, 'fiscal_setup', 'edit'), member).toBe(false);
      const post = await real.send(member, 'POST', '/api/establishments', { campoQueNaoExiste: true });
      expect(post.statusCode, member).toBe(403);
      expect(errorCode(post.body), member).toMatch(member === 'leitura-1' ? /^AUTH_PERMISSION_DENIED$/u : /^ACCESS_/u);
    }
  });
});

describe('F4-A3: rotas', () => {
  it('contador cria a matriz (201), repete a chave (200), lista e altera; financeiro só lê; vendedor nem lê', async () => {
    const { send, events } = await buildFixture();
    const payload = body();
    const created = await send('contador-1', 'POST', '/api/establishments', payload);
    expect(created.statusCode, created.body).toBe(201);
    const establishment = data(created).establishment;
    expect(establishment).toMatchObject({ cnpj: '12ABC34501DE35', isHeadOffice: true, stateRegistration: 'ISENTO', timeZone: 'America/Sao_Paulo', active: true });
    const again = await send('contador-1', 'POST', '/api/establishments', payload);
    expect(again.statusCode).toBe(200);
    expect(data(again).establishment.id).toBe(establishment.id);

    const list = await send('financeiro-1', 'GET', '/api/establishments');
    expect(list.statusCode).toBe(200);
    expect(data(list).items.map((item: { id: string }) => item.id)).toEqual([establishment.id]);
    expect((await send('financeiro-1', 'GET', `/api/establishments/${establishment.id}`)).statusCode).toBe(200);
    expect((await send('vendedor-1', 'GET', '/api/establishments')).statusCode).toBe(403);

    const patched = await send('dono-1', 'PATCH', `/api/establishments/${establishment.id}`, { municipalRegistration: 'IM-SINTETICO', timeZone: 'America/Manaus' });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(data(patched).establishment).toMatchObject({ municipalRegistration: 'IM-SINTETICO', timeZone: 'America/Manaus' });
    expect(events.map((event) => event.action)).toEqual(['fiscal_setup.establishment.create', 'fiscal_setup.establishment.update']);
  });

  it('erros: campo desconhecido 400; CNPJ inválido 422; segunda matriz 409; id de fora 404; id malformado 400', async () => {
    const { send, backend } = await buildFixture();
    expect((await send('dono-1', 'POST', '/api/establishments', { ...body(), extra: 1 })).statusCode).toBe(400);
    const invalid = await send('dono-1', 'POST', '/api/establishments', body({ cnpj: '12.ABC.345/01DE-36' }));
    expect(invalid.statusCode).toBe(422);
    expect(errorCode(invalid.body)).toBe('ESTABLISHMENT_CNPJ_INVALID');
    expect((await send('dono-1', 'POST', '/api/establishments', body())).statusCode).toBe(201);
    const second = await send('dono-1', 'POST', '/api/establishments', body({ cnpj: '12ABC345000269' }));
    expect(second.statusCode).toBe(409);
    expect(errorCode(second.body)).toBe('ESTABLISHMENT_HEAD_OFFICE_EXISTS');

    const foreign = await backend.memory.repository.seed(OTHER, { name: 'Matriz B', cnpj: '98765432000198', isHeadOffice: true, timeZone: 'America/Sao_Paulo' });
    const notFound = await send('dono-1', 'GET', `/api/establishments/${foreign.id}`);
    expect(notFound.statusCode).toBe(404);
    expect(errorCode(notFound.body)).toBe('ESTABLISHMENT_NOT_FOUND');
    expect((await send('dono-1', 'PATCH', `/api/establishments/${foreign.id}`, { name: 'Invadido' })).statusCode).toBe(404);
    expect((await send('dono-1', 'GET', '/api/establishments/nao-e-uuid')).statusCode).toBe(400);
  });
});
