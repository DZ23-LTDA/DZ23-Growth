import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalCancellationRouteAccess } from '../api/src/access-control/route-inventory/f4-cancelamento.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { cancelRegistered, cancelWithoutProtocol } from './helpers/fiscal-cancellation-fakes.js';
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
import {
  FakeFiscalProvider,
  SINTETICO_EST,
  authorizedOutcome,
  calculations,
  fakeComposer,
  fakeOrigins,
  fakeQuota,
  fakeResolver,
} from './helpers/fiscal-issuance-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-E1: rotas do cancelamento no app de teste sem banco (repositório em memória, provedor falso, relógio injetado).
 *   GET  /api/fiscal/v2/documents/:id/cancellation  fiscal: excluir (prévia: prazo, fonte, consequências, previewHash)
 *   POST /api/fiscal/v2/documents/:id/cancel        fiscal: excluir (justificativa 15–255, previewHash, idempotencyKey)
 * Pipeline: sessão → empresa → RBAC → perfil (403 ANTES do corpo) → zod (400) → serviço com a trilha fiscal.cancel.* →
 * resposta. Desde a junção O4 o app.ts registra o plugin; o teste passa as dependências pela opção do app de teste.
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';
const BASE = '/api/fiscal/v2/documents';
const JUST = 'Pedido SINTETICO cancelado a pedido do cliente';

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

async function buildFixture(options: { empty?: boolean; hoursLater?: number } = {}) {
  let now = new Date('2026-12-10T15:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  provider.cancelScript = (_reference, type) => cancelRegistered(type);
  const providers = fakeResolver(provider);
  const composer = fakeComposer();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const deps = { backend, providers, clock, audit };
  // F4-H3: o MESMO repositório de cálculo da emissão abaixo (o estorno contábil do cancelamento lê o snapshot da nota).
  const calculationRepository = calculations();
  const context = await buildTestApp({}, {
    ...accessTestMemberData(), fiscalCancellation: deps, fiscalDocuments: { calculations: calculationRepository },
  } as Parameters<typeof buildTestApp>[1]);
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
  // Nota autorizada SINTETICA gravada pelo serviço de emissão sobre o MESMO armazenamento.
  const issuance = new FiscalIssuanceService({
    backend, origins: fakeOrigins(), composer, calculations: calculationRepository, providers, quota: fakeQuota(), clock,
  });
  let seq = 0;
  const authorized = async (type: 'nfe' | 'cte' = 'nfe') => {
    provider.issueScript = (_reference, kind) => authorizedOutcome(kind);
    const ctx: FiscalActorContext = { ...SCOPE, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    const { document } = await issuance.issue(ctx, {
      origin: { kind: 'manual', id: `origem-endpoint-e1-${++seq}` }, type, establishmentId: SINTETICO_EST, previewHash: composer.previewHash(),
      idempotencyKey: `chave-emissao-endpoint-e1-${seq}`,
    });
    return document;
  };
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  return { app: context.app, backend, provider, events, send, authorized, advance };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F4-E1: inventário e acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f4-cancelamento e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(fiscalCancellationRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && /\/api\/fiscal\/v2\/documents\/:id\/(cancel|cancellation)$/u.test(route.path))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual(['GET /api/fiscal/v2/documents/:id/cancellation', 'POST /api/fiscal/v2/documents/:id/cancel']);
  });

  it('sem fiscal.delete → 403 antes de ler o corpo', async () => {
    const empty = await buildFixture({ empty: true });
    for (const route of Object.keys(fiscalCancellationRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await empty.send('admin-1', method, path.replace(':id', UNKNOWN_ID), method === 'GET' ? undefined : { campoQueNaoExiste: true });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
    const real = await buildFixture();
    const document = await real.authorized();
    for (const member of ['financeiro-1', 'contador-1', 'vendedor-1', 'atendente-1', 'leitura-1'] as const) {
      expect(presetAllows(member, 'fiscal', 'delete'), member).toBe(false);
      const post = await real.send(member, 'POST', `${BASE}/${document.id}/cancel`, { campoQueNaoExiste: true });
      expect(post.statusCode, member).toBe(403);
      // Somente leitura já para no RBAC de escrita (AUTH_PERMISSION_DENIED); os outros, no perfil (ACCESS_*).
      expect(errorCode(post.body), member).toMatch(member === 'leitura-1' ? /^AUTH_PERMISSION_DENIED$/u : /^ACCESS_/u);
      const get = await real.send(member, 'GET', `${BASE}/${document.id}/cancellation`);
      expect(get.statusCode, member).toBe(403);
    }
    expect(real.provider.cancelled).toHaveLength(0);
  });
});

describe('F4-E1: rotas', () => {
  it('dono vê a prévia, cancela com o protocolo do evento, repete a chave (mesmo resultado); trilha fiscal.cancel.*', async () => {
    const fixture = await buildFixture();
    const document = await fixture.authorized();
    const preview = await fixture.send('dono-1', 'GET', `${BASE}/${document.id}/cancellation`);
    expect(preview.statusCode).toBe(200);
    const view = data(preview).preview;
    expect(view).toMatchObject({ allowed: true, deadline: '2026-12-11T15:00:01.000Z' });
    const body = { justification: JUST, previewHash: view.previewHash, idempotencyKey: 'chave-endpoint-cancelamento-1' };
    const first = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/cancel`, body);
    expect(first.statusCode).toBe(200);
    expect(data(first).document).toMatchObject({ id: document.id, status: 'cancelada', cancelledAt: '2026-12-10T16:00:00.000Z' });
    expect(data(first).document).not.toHaveProperty('cancelIdempotencyKeyHash');
    const second = await fixture.send('admin-1', 'POST', `${BASE}/${document.id}/cancel`, body);
    expect(second.statusCode).toBe(200);
    expect(data(second).document).toEqual(data(first).document);
    expect(fixture.provider.cancelled).toHaveLength(1);
    const actions = fixture.events.map((event) => event.action);
    expect(actions).toEqual(expect.arrayContaining(['fiscal.cancel.request', 'fiscal.cancel.result']));
    expect(JSON.stringify(fixture.events)).not.toContain('chave-endpoint-cancelamento-1');
  });

  it('2xx sem protocolo do evento → 200 com cancelamento_pendente (nunca cancelada)', async () => {
    const fixture = await buildFixture();
    const document = await fixture.authorized();
    fixture.provider.cancelScript = () => cancelWithoutProtocol();
    const previewHash = data(await fixture.send('dono-1', 'GET', `${BASE}/${document.id}/cancellation`)).preview.previewHash;
    const response = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/cancel`, { justification: JUST, previewHash, idempotencyKey: 'chave-endpoint-cancelamento-2' });
    expect(response.statusCode).toBe(200);
    expect(data(response).document).toMatchObject({ status: 'cancelamento_pendente', cancelledAt: null });
  });

  it('prazo vencido → 409 FISCAL_CANCEL_DEADLINE_PASSED com o prazo, a fonte e a orientação', async () => {
    const fixture = await buildFixture();
    const document = await fixture.authorized();
    fixture.advance(25 * 3_600_000);
    const previewHash = data(await fixture.send('dono-1', 'GET', `${BASE}/${document.id}/cancellation`)).preview.previewHash;
    const response = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/cancel`, { justification: JUST, previewHash, idempotencyKey: 'chave-endpoint-cancelamento-3' });
    expect(response.statusCode).toBe(409);
    const error = JSON.parse(response.body).error;
    expect(error.code).toBe('FISCAL_CANCEL_DEADLINE_PASSED');
    expect(error.details).toMatchObject({ deadline: '2026-12-11T15:00:01.000Z', hours: 24 });
    expect(error.details.source).toMatch(/Ajuste SINIEF 07\/05/u);
    expect(fixture.provider.cancelled).toHaveLength(0);
  });

  it('corpo fora do formato → 400 (campo desconhecido, justificativa curta) e nota de outra empresa → 404', async () => {
    const fixture = await buildFixture();
    const document = await fixture.authorized();
    const previewHash = data(await fixture.send('dono-1', 'GET', `${BASE}/${document.id}/cancellation`)).preview.previewHash;
    const unknown = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/cancel`, { justification: JUST, previewHash, idempotencyKey: 'chave-endpoint-cancelamento-4', extra: 1 });
    expect(unknown.statusCode).toBe(400);
    const short = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/cancel`, { justification: 'curta', previewHash, idempotencyKey: 'chave-endpoint-cancelamento-5' });
    expect(short.statusCode).toBe(400);
    const missing = await fixture.send('dono-1', 'GET', `${BASE}/${UNKNOWN_ID}/cancellation`);
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing.body)).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    expect(fixture.provider.cancelled).toHaveLength(0);
  });
});
