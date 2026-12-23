import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { posTerminalsRouteAccess } from '../api/src/access-control/route-inventory/f5-pdv-terminais.js';
import { posSaleV2RouteAccess } from '../api/src/access-control/route-inventory/f5-pdv-venda.js';
import { TerminalError, TerminalService, inMemoryTerminalBackend } from '../api/src/pos/terminals/index.js';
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
import type { TerminalActorContext } from '../api/src/pos/terminals/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F5-D1: terminais do PDV (ADR-0008 §2.1, §2.2). Serviço em memória + rotas no app de teste sem banco:
 *   GET  /api/pos/v2/terminals              caixa: ver
 *   POST /api/pos/v2/terminals              caixa: aprovar (empresa inteira), idempotente
 *   PATCH /api/pos/v2/terminals/:id         caixa: aprovar (empresa inteira)
 * Pipeline: sessão → empresa → RBAC → perfil (403 ANTES do corpo) → módulo → zod (400) → serviço com a trilha na mesma
 * transação. Enquanto app.ts não registra o plugin (junção do coordenador), o teste o registra no app de teste.
 * O que depende do banco (gatilho do "Caixa 1", índice por terminal, RLS por unidade) está em
 * f5-pdv-centavos-terminais.integration.test.ts. Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const UNIT_A = '11111111-1111-4111-8111-111111111111';
const UNIT_B = '22222222-2222-4222-8222-222222222222';
const ESTABLISHMENT = '33333333-3333-4333-8333-333333333333';
const INACTIVE_ESTABLISHMENT = '55555555-5555-4555-8555-555555555555';
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';
const ENGLISH = /\b(the|is|was|not|already|required|invalid)\b/iu;

let seq = 0;
const key = () => `chave-terminal-d1-${++seq}-sintetico`;

function serviceFixture() {
  const backend = inMemoryTerminalBackend({ now: () => new Date('2026-12-13T12:00:00.000Z') });
  backend.memory.addBusinessUnit(SCOPE, UNIT_A);
  backend.memory.addBusinessUnit(SCOPE, UNIT_B);
  backend.memory.addEstablishment(SCOPE, ESTABLISHMENT);
  backend.memory.addEstablishment(SCOPE, INACTIVE_ESTABLISHMENT, false);
  const events: AuditEvent[] = [];
  const ctx = (actorId = 'admin-1', scope: typeof SCOPE = SCOPE): TerminalActorContext => ({
    scope, actorId, audit: async (event) => { events.push(event); },
  });
  return { backend, service: new TerminalService(backend), events, ctx };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof TerminalError ? error.code : `outro:${String(error)}`;
  }
  return 'sem-erro';
}

describe('F5-D1: serviço de terminais', () => {
  it('cadastra terminal da unidade com código em maiúsculas, estabelecimento e trilha na mesma transação', async () => {
    const { service, events, ctx } = serviceFixture();
    const created = await service.create(ctx(), { name: ' Caixa 2 ', code: 'caixa-2', businessUnitId: UNIT_A, establishmentId: ESTABLISHMENT }, key());
    expect(created.replayed).toBe(false);
    expect(created.terminal).toMatchObject({ name: 'Caixa 2', code: 'CAIXA-2', businessUnitId: UNIT_A, establishmentId: ESTABLISHMENT, active: true, isLegacyDefault: false });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'pos.terminal.created', resource: 'pos_terminals', recordId: created.terminal.id });
  });

  it('mesma chave e mesmo corpo devolve o mesmo terminal (replayed); outro corpo → 409 POS_TERMINAL_IDEMPOTENCY_CONFLICT', async () => {
    const { service, events, ctx } = serviceFixture();
    const idempotencyKey = key();
    const first = await service.create(ctx(), { name: 'Caixa 3', code: 'CX3', businessUnitId: UNIT_A }, idempotencyKey);
    const again = await service.create(ctx(), { name: 'Caixa 3', code: 'cx3', businessUnitId: UNIT_A }, idempotencyKey);
    expect(again).toEqual({ terminal: first.terminal, replayed: true });
    expect(events).toHaveLength(1);
    expect(await codeOf(service.create(ctx(), { name: 'Caixa 3B', code: 'CX3', businessUnitId: UNIT_A }, idempotencyKey))).toBe('POS_TERMINAL_IDEMPOTENCY_CONFLICT');
    // A chave é da pessoa: outra pessoa com a mesma chave cria outro terminal (e esbarra no código repetido).
    expect(await codeOf(service.create(ctx('dono-1'), { name: 'Caixa 3', code: 'CX3', businessUnitId: UNIT_A }, idempotencyKey))).toBe('POS_TERMINAL_CODE_TAKEN');
  });

  it('código reservado do Caixa 1, código fora do formato, nome vazio, unidade e estabelecimento inválidos são recusados', async () => {
    const { service, ctx } = serviceFixture();
    expect(await codeOf(service.create(ctx(), { name: 'Caixa', code: 'CAIXA-1' }, key()))).toBe('POS_TERMINAL_CODE_RESERVED');
    expect(await codeOf(service.create(ctx(), { name: 'Caixa', code: 'caixa-1-loja' }, key()))).toBe('POS_TERMINAL_CODE_RESERVED');
    expect(await codeOf(service.create(ctx(), { name: 'Caixa 10', code: 'CAIXA-10' }, key()))).toBe('sem-erro');
    expect(await codeOf(service.create(ctx(), { name: 'Caixa', code: '-X' }, key()))).toBe('POS_TERMINAL_INVALID');
    expect(await codeOf(service.create(ctx(), { name: 'Caixa', code: 'A'.repeat(41) }, key()))).toBe('POS_TERMINAL_INVALID');
    expect(await codeOf(service.create(ctx(), { name: '   ', code: 'CX9' }, key()))).toBe('POS_TERMINAL_INVALID');
    expect(await codeOf(service.create(ctx(), { name: 'Caixa', code: 'CX8', businessUnitId: UNKNOWN_ID }, key()))).toBe('POS_TERMINAL_BUSINESS_UNIT_INVALID');
    expect(await codeOf(service.create(ctx(), { name: 'Caixa', code: 'CX7', establishmentId: INACTIVE_ESTABLISHMENT }, key()))).toBe('POS_TERMINAL_ESTABLISHMENT_INVALID');
    expect(await codeOf(service.create(ctx(), { name: 'Caixa', code: 'CX6', establishmentId: 'nao-e-uuid' }, key()))).toBe('POS_TERMINAL_INVALID');
  });

  it('lista em ordem total (sem unidade primeiro, depois unidade, código e id) e só da empresa da sessão', async () => {
    const { backend, service, ctx } = serviceFixture();
    backend.memory.seed(SCOPE, { name: 'Caixa 1', code: `CAIXA-1-LOJA_B`, businessUnitId: UNIT_B });
    backend.memory.seed(SCOPE, { name: 'Caixa 1', code: 'CAIXA-1' });
    backend.memory.seed(OTHER, { name: 'Caixa da outra empresa', code: 'OUTRA' });
    await service.create(ctx(), { name: 'Caixa 2', code: 'B2', businessUnitId: UNIT_A }, key());
    await service.create(ctx(), { name: 'Caixa 3', code: 'A3', businessUnitId: UNIT_A }, key());
    await service.create(ctx(), { name: 'Balcão', code: 'BALCAO' }, key());
    const listed = await service.list(SCOPE);
    expect(listed.map((terminal) => terminal.code)).toEqual(['BALCAO', 'CAIXA-1', 'A3', 'B2', 'CAIXA-1-LOJA_B']);
    expect(listed.find((terminal) => terminal.code === 'CAIXA-1')?.isLegacyDefault).toBe(true);
    expect(await service.list(SCOPE)).toEqual(listed);
    // Unidades da sessão: quem só tem a unidade A não vê o terminal da unidade B.
    expect((await service.list({ ...SCOPE, businessUnitIds: [UNIT_A] })).map((terminal) => terminal.code)).toEqual(['BALCAO', 'CAIXA-1', 'A3', 'B2']);
  });

  it('altera nome e estabelecimento com trilha (antes e depois); desativar com turno aberto ou em fechamento → 409; outra empresa → 404', async () => {
    const { backend, service, events, ctx } = serviceFixture();
    const { terminal } = await service.create(ctx(), { name: 'Caixa 2', code: 'CX2', businessUnitId: UNIT_A }, key());
    const renamed = await service.update(ctx(), terminal.id, { name: 'Caixa da frente', establishmentId: ESTABLISHMENT });
    expect(renamed).toMatchObject({ name: 'Caixa da frente', establishmentId: ESTABLISHMENT, code: 'CX2', businessUnitId: UNIT_A });
    expect(events.at(-1)).toMatchObject({ action: 'pos.terminal.updated', before: { name: 'Caixa 2' }, after: { name: 'Caixa da frente' } });
    backend.memory.setOpenShift(SCOPE, terminal.id, true);
    expect(await codeOf(service.update(ctx(), terminal.id, { active: false }))).toBe('POS_TERMINAL_HAS_OPEN_SHIFT');
    backend.memory.setOpenShift(SCOPE, terminal.id, false);
    expect((await service.update(ctx(), terminal.id, { active: false })).active).toBe(false);
    expect(await codeOf(service.update(ctx('admin-1', OTHER), terminal.id, { name: 'Invasor' }))).toBe('POS_TERMINAL_NOT_FOUND');
    expect(await codeOf(service.get(OTHER, terminal.id))).toBe('POS_TERMINAL_NOT_FOUND');
    expect(await codeOf(service.update(ctx(), terminal.id, {}))).toBe('POS_TERMINAL_PATCH_EMPTY');
    expect(await codeOf(service.update(ctx(), terminal.id, { establishmentId: INACTIVE_ESTABLISHMENT }))).toBe('POS_TERMINAL_ESTABLISHMENT_INVALID');
  });

  it('mensagens em português, com a próxima ação', async () => {
    const { service, ctx } = serviceFixture();
    const errors: TerminalError[] = [];
    for (const attempt of [
      service.create(ctx(), { name: 'Caixa', code: 'CAIXA-1' }, key()),
      service.create(ctx(), { name: '', code: 'CX1' }, key()),
      service.update(ctx(), UNKNOWN_ID, { name: 'x' }),
      service.update(ctx(), UNKNOWN_ID, {}),
    ]) {
      try {
        await attempt;
      } catch (error) {
        errors.push(error as TerminalError);
      }
    }
    expect(errors).toHaveLength(4);
    for (const error of errors) {
      expect(error.message, error.code).not.toMatch(ENGLISH);
      expect(error.message.length, error.code).toBeGreaterThan(20);
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * Rotas no app de teste
 * ---------------------------------------------------------------------------------------------- */

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

/** Perfil com caixa: ver/criar/editar/aprovar SÓ OS SEUS (aprovar exige a empresa inteira). */
const OWN_ONLY_APPROVER: EffectiveAccess = {
  profileId: 'test:pos-own-only', profileName: 'Caixa só os seus', isOwner: false,
  grants: [{ resource: 'pos', actions: ['view', 'create', 'edit', 'approve'], ownOnly: true }],
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { access?: EffectiveAccess } = {}) {
  const backend = inMemoryTerminalBackend({ now: () => new Date('2026-12-13T12:00:00.000Z') });
  backend.memory.addBusinessUnit(SCOPE, UNIT_A);
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  // Junção F5 onda 1: o app.ts real registra o plugin; o teste só troca o backend e a trilha.
  const context = await buildTestApp({}, { ...accessTestMemberData(), posTerminals: { backend, audit } });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.access) return options.access;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, backend, events, send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F5-D1: rotas dos terminais', () => {
  it('toda rota do plugin tem decisão no fragmento f5-pdv-terminais e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(posTerminalsRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && (route.path.startsWith('/api/pos/v2/terminals') || route.path === '/api/pos/v2/settings'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    // FIX-F6-FINAL: o cabeçalho do comprovante de um terminal é do plugin da venda, com a decisão no fragmento dela.
    const fromSale = 'GET /api/pos/v2/terminals/:id/receipt-header';
    expect(Object.keys(posSaleV2RouteAccess.routes)).toContain(fromSale);
    expect(registered).toEqual([...declared, fromSale].sort());
    // Correção O8 (P-D7-c): + Configurações › Caixa (GET/PUT /api/pos/v2/settings) no mesmo plugin.
    expect(declared).toEqual(['GET /api/pos/v2/settings', 'GET /api/pos/v2/terminals', 'PATCH /api/pos/v2/terminals/:id', 'POST /api/pos/v2/terminals', 'PUT /api/pos/v2/settings']);
  });

  it('perfil sem caixa recebe 403 antes de ler o corpo; quem não aprova também (corpo inválido → 403, não 400)', async () => {
    const empty = await buildFixture({ access: EMPTY_ACCESS });
    const problems: string[] = [];
    for (const route of Object.keys(posTerminalsRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await empty.send('admin-1', method, path.replace(':id', UNKNOWN_ID), method === 'GET' ? undefined : { campoQueNaoExiste: true });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);

    const real = await buildFixture();
    for (const member of ['vendedor-1', 'atendente-1', 'financeiro-1', 'contador-1', 'leitura-1'] as const) {
      expect(presetAllows(member, 'pos', 'approve'), member).toBe(false);
      const post = await real.send(member, 'POST', '/api/pos/v2/terminals', { campoQueNaoExiste: true });
      expect(post.statusCode, member).toBe(403);
      const patch = await real.send(member, 'PATCH', `/api/pos/v2/terminals/${UNKNOWN_ID}`, { campoQueNaoExiste: true });
      expect(patch.statusCode, member).toBe(403);
    }
    expect(real.events).toEqual([]);
  });

  it('"só os seus" vê os terminais mas não configura (403 ACCESS_OWN_ONLY antes do corpo)', async () => {
    const { send } = await buildFixture({ access: OWN_ONLY_APPROVER });
    expect((await send('vendedor-1', 'GET', '/api/pos/v2/terminals')).statusCode).toBe(200);
    const post = await send('vendedor-1', 'POST', '/api/pos/v2/terminals', { campoQueNaoExiste: true });
    expect([post.statusCode, errorCode(post.body)]).toEqual([403, 'ACCESS_OWN_ONLY']);
  });

  it('dono cadastra (201), repete a chave (200, replayed), lista e altera; corpo inválido de quem pode → 400; id de outra empresa → 404', async () => {
    const { send, backend, events } = await buildFixture();
    const idempotencyKey = key();
    // A sessão de teste não tem unidade de negócio: terminal sem unidade (unidade fora da sessão → 422, abaixo).
    const body = { idempotencyKey, name: 'Caixa 2', code: 'cx-2' };
    const created = await send('dono-1', 'POST', '/api/pos/v2/terminals', body);
    expect(created.statusCode).toBe(201);
    expect(data(created)).toMatchObject({ replayed: false, terminal: { code: 'CX-2', businessUnitId: null } });
    const replay = await send('dono-1', 'POST', '/api/pos/v2/terminals', body);
    expect(replay.statusCode).toBe(200);
    expect(data(replay)).toMatchObject({ replayed: true, terminal: { id: data(created).terminal.id } });
    expect(events.map((event) => event.action)).toEqual(['pos.terminal.created']);

    const listed = await send('vendedor-1', 'GET', '/api/pos/v2/terminals');
    expect(listed.statusCode).toBe(200);
    expect(data(listed).items.map((terminal: { code: string }) => terminal.code)).toEqual(['CX-2']);

    const id = data(created).terminal.id as string;
    const patched = await send('admin-1', 'PATCH', `/api/pos/v2/terminals/${id}`, { name: 'Caixa da frente' });
    expect(patched.statusCode).toBe(200);
    expect(data(patched).terminal.name).toBe('Caixa da frente');
    expect((await send('admin-1', 'PATCH', `/api/pos/v2/terminals/${id}`, { code: 'OUTRO' })).statusCode).toBe(400);
    expect((await send('admin-1', 'POST', '/api/pos/v2/terminals', { idempotencyKey: key(), name: 'X', code: 'X', extra: 1 })).statusCode).toBe(400);

    const foreign = backend.memory.seed(OTHER, { name: 'Caixa da outra', code: 'OUTRA' });
    const notFound = await send('admin-1', 'PATCH', `/api/pos/v2/terminals/${foreign.id}`, { name: 'Invasor' });
    const unknown = await send('admin-1', 'PATCH', `/api/pos/v2/terminals/${UNKNOWN_ID}`, { name: 'Invasor' });
    expect([notFound.statusCode, errorCode(notFound.body)]).toEqual([404, 'POS_TERMINAL_NOT_FOUND']);
    expect(JSON.parse(notFound.body).error.message).toBe(JSON.parse(unknown.body).error.message);
  });

  it('código reservado → 422 e código repetido → 409, com mensagem em português', async () => {
    const { send } = await buildFixture();
    const reserved = await send('dono-1', 'POST', '/api/pos/v2/terminals', { idempotencyKey: key(), name: 'Caixa', code: 'CAIXA-1' });
    expect([reserved.statusCode, errorCode(reserved.body)]).toEqual([422, 'POS_TERMINAL_CODE_RESERVED']);
    await send('dono-1', 'POST', '/api/pos/v2/terminals', { idempotencyKey: key(), name: 'Caixa 2', code: 'CX2' });
    const taken = await send('dono-1', 'POST', '/api/pos/v2/terminals', { idempotencyKey: key(), name: 'Caixa 2 de novo', code: 'cx2' });
    expect([taken.statusCode, errorCode(taken.body)]).toEqual([409, 'POS_TERMINAL_CODE_TAKEN']);
    for (const response of [reserved, taken]) expect(JSON.parse(response.body).error.message).not.toMatch(ENGLISH);
  });
});
