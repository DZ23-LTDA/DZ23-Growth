import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalDceRouteAccess } from '../api/src/access-control/route-inventory/f4-dce.js';
import { staticDceRoleCapabilities } from '../api/src/fiscal/dce/dce-capabilities.js';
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
import { dceHarness, declarationInput } from './helpers/dce-harness.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { DceBackend } from '../api/src/fiscal/dce/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-M4: API da declaração de conteúdo (origem da DC-e) no app de teste sem banco (repositório em memória). Pipeline:
 * sessão → empresa → RBAC → perfil (403 ANTES do corpo) → zod (400) → serviço com a trilha fiscal.dce.declaration.* na
 * mesma transação → resposta. Recurso `fiscal` (recursos fiscais da A1). Desde a junção O4 o app.ts
 * registra o plugin; o teste passa as dependências pela opção do app de teste. Dados SINTETICOS.
 */
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';
const BASE = '/api/fiscal/v2/dce/declarations';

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

async function buildFixture(options: { empty?: boolean; roles?: Array<'marketplace' | 'transportadora' | 'proprio'> } = {}) {
  const harness = dceHarness({ scope: { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY } });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const fiscalDce = {
    backend: harness.backend as unknown as DceBackend<unknown>,
    capabilities: staticDceRoleCapabilities(options.roles ?? ['marketplace', 'transportadora', 'proprio']),
    clock: harness.clock, audit,
  };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalDce } as Parameters<typeof buildTestApp>[1]);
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
  return { app: context.app, harness, events, send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const body = (overrides: Record<string, unknown> = {}) => ({ ...declarationInput(), ...overrides });

describe('F4-M4: inventário de acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f4-dce e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(fiscalDceRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/fiscal/v2/dce'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual([
      'GET /api/fiscal/v2/dce/declarations', 'GET /api/fiscal/v2/dce/declarations/:id', 'POST /api/fiscal/v2/dce/declarations',
      'POST /api/fiscal/v2/dce/declarations/:id/preview', 'PUT /api/fiscal/v2/dce/declarations/:id',
    ]);
  });

  it('perfil sem fiscal recebe 403 antes de ler o corpo; quem não cria nota também', async () => {
    const { send } = await buildFixture({ empty: true });
    const problems: string[] = [];
    for (const route of Object.keys(fiscalDceRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await send('admin-1', method, path.replace(':id', UNKNOWN_ID), method === 'GET' ? undefined : { campoQueNaoExiste: true });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);

    const real = await buildFixture();
    for (const member of ['vendedor-1', 'contador-1', 'atendente-1'] as const) {
      expect(presetAllows(member, 'fiscal', 'create'), member).toBe(false);
      const post = await real.send(member, 'POST', BASE, { campoQueNaoExiste: true });
      expect(post.statusCode, member).toBe(403);
      expect(errorCode(post.body), member).toMatch(/^ACCESS_/u);
    }
    expect((await real.send('vendedor-1', 'PUT', `${BASE}/${UNKNOWN_ID}`, {})).statusCode).toBe(403);
  });
});

describe('F4-M4: rotas da declaração de conteúdo', () => {
  it('financeiro cria (201), lê, lista, troca o conteúdo e faz a prévia; trilha fiscal.dce.declaration.* sem CPF', async () => {
    const { send, events } = await buildFixture();
    const created = await send('financeiro-1', 'POST', BASE, body());
    expect(created.statusCode, created.body).toBe(201);
    const declaration = data(created).declaration;
    expect(declaration).toMatchObject({ totalCents: 7666, emitterRole: 'marketplace', createdBy: 'financeiro-1', locked: false });

    const read = await send('contador-1', 'GET', `${BASE}/${declaration.id}`);
    expect(read.statusCode, read.body).toBe(200);
    expect(data(read).declaration.items).toHaveLength(2);
    const list = await send('contador-1', 'GET', `${BASE}?limit=10`);
    expect(data(list)).toMatchObject({ total: 1 });
    expect(data(list).items[0].id).toBe(declaration.id);

    const replaced = await send('financeiro-1', 'PUT', `${BASE}/${declaration.id}`, body({ additionalInfo: 'Presente' }));
    expect(replaced.statusCode, replaced.body).toBe(200);
    expect(data(replaced).declaration.additionalInfo).toBe('Presente');

    const preview = await send('financeiro-1', 'POST', `${BASE}/${declaration.id}/preview`, {});
    expect(preview.statusCode, preview.body).toBe(200);
    expect(data(preview).preview).toMatchObject({ canEmit: true, totalCents: 7666, sender: { document: '529.***.***-25' }, role: { role: 'marketplace', credentialed: true } });
    expect(data(preview).preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(data(preview).preview.notice).toMatch(/não substitui/u);

    expect(events.map((event) => event.action)).toEqual(['fiscal.dce.declaration.create', 'fiscal.dce.declaration.replace']);
    expect(JSON.stringify(events)).not.toMatch(/52998224725|11144477735|Remetente|Destinatario/u);
  });

  it('declaração fora das regras da fonte → 422 com a lista de erros e a fonte; campo desconhecido → 400', async () => {
    const { send, harness } = await buildFixture();
    harness.backend.memory.parties.set('22222222-2222-4222-8222-222222222222', {
      ...harness.backend.memory.parties.get('22222222-2222-4222-8222-222222222222')!, kind: 'pj', documentKind: 'cnpj', documentValue: '11222333000181', taxpayer: 'contribuinte',
    });
    const refused = await send('financeiro-1', 'POST', BASE, body());
    expect(refused.statusCode, refused.body).toBe(422);
    expect(errorCode(refused.body)).toBe('DCE_DECLARATION_INVALID');
    const issues = JSON.parse(refused.body).error.details.issues as Array<{ code: string; source: string }>;
    expect(issues.map((issue) => issue.code)).toEqual(['DCE_SENDER_ICMS_TAXPAYER']);
    expect(issues[0]!.source).toMatch(/C02-30/u);

    const unknown = await send('financeiro-1', 'POST', BASE, { ...body(), campoQueNaoExiste: true });
    expect(unknown.statusCode).toBe(400);
    const invalidRole = await send('financeiro-1', 'POST', BASE, body({ emitterRole: 'fisco' }));
    expect(invalidRole.statusCode).toBe(400);
  });

  it('papel não credenciado: a prévia diz o passo do credenciamento e não libera a emissão', async () => {
    const { send } = await buildFixture({ roles: ['transportadora'] });
    const created = await send('financeiro-1', 'POST', BASE, body());
    const preview = await send('financeiro-1', 'POST', `${BASE}/${data(created).declaration.id}/preview`, {});
    expect(preview.statusCode, preview.body).toBe(200);
    expect(data(preview).preview).toMatchObject({ canEmit: false, role: { role: 'marketplace', credentialed: false } });
    expect(data(preview).preview.role.step).toContain('Marketplace');
  });

  it('com DC-e emitida a declaração não troca (409 DCE_DECLARATION_LOCKED); outra pessoa e outra empresa → 404', async () => {
    const { send, harness } = await buildFixture();
    const created = await send('financeiro-1', 'POST', BASE, body());
    const id = data(created).declaration.id as string;
    harness.backend.memory.lock(id);
    const locked = await send('financeiro-1', 'PUT', `${BASE}/${id}`, body());
    expect(locked.statusCode).toBe(409);
    expect(errorCode(locked.body)).toBe('DCE_DECLARATION_LOCKED');
    expect(data(await send('financeiro-1', 'GET', `${BASE}/${id}`)).declaration.locked).toBe(true);
    const missing = await send('financeiro-1', 'GET', `${BASE}/${UNKNOWN_ID}`);
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing.body)).toBe('DCE_DECLARATION_NOT_FOUND');
    const badId = await send('financeiro-1', 'GET', `${BASE}/nao-e-uuid`);
    expect(badId.statusCode).toBe(400);
  });

  it('vendedor "só os seus": não vê a declaração de outro (lista vazia e 404)', async () => {
    const { send } = await buildFixture();
    const created = await send('financeiro-1', 'POST', BASE, body());
    const id = data(created).declaration.id as string;
    expect(presetAllows('vendedor-1', 'fiscal', 'view')).toBe(true);
    const list = await send('vendedor-1', 'GET', BASE);
    expect(list.statusCode, list.body).toBe(200);
    expect(data(list).total).toBe(0);
    const other = await send('vendedor-1', 'GET', `${BASE}/${id}`);
    expect(other.statusCode).toBe(404);
    expect(errorCode(other.body)).toBe('DCE_DECLARATION_NOT_FOUND');
  });
});
