import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalReturnRouteAccess } from '../api/src/access-control/route-inventory/f4-devolucao.js';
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
import { FiscalReleaseBlockedError } from '../api/src/fiscal/release-gates/index.js';
import { buildTestApp } from './helpers/app.js';
import { fiscalReturnHarness } from './helpers/fiscal-return-harness.js';
import { receivedNfeXml, staticReceivedSource } from './helpers/fiscal-return-received.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-E4: rotas da devolução e da complementar no app de teste sem banco (emissão real da D4 + prévia real da C5 em memória,
 * provedor falso). Pipeline: sessão → empresa → RBAC → perfil (403 ANTES do corpo) → zod (400) → serviço → resposta.
 * O plugin entra pela opção `fiscalReturns` do app de teste (a mesma junção do app.ts). Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';
const BASE = '/api/fiscal/v2/documents';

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
  const xml = receivedNfeXml();
  const h = await fiscalReturnHarness(SCOPE, { received: staticReceivedSource(SCOPE, xml) });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(), fiscalReturns: { services: { returns: h.returns, complementary: h.complementary }, audit },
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
  return { app: context.app, h, xml, events, send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F4-E4: inventário e acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f4-devolucao e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(fiscalReturnRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && /^\/api\/fiscal\/v2\/.*\/(?:returns|complementary)(?:\/preview)?$|^\/api\/fiscal\/v2\/returns\//u.test(route.path))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual([
      'GET /api/fiscal/v2/documents/:id/returns',
      'POST /api/fiscal/v2/documents/:id/complementary',
      'POST /api/fiscal/v2/documents/:id/complementary/preview',
      'POST /api/fiscal/v2/documents/:id/returns',
      'POST /api/fiscal/v2/documents/:id/returns/preview',
      'POST /api/fiscal/v2/received/:id/returns',
      'POST /api/fiscal/v2/received/:id/returns/preview',
      'POST /api/fiscal/v2/returns/:id/cancel',
      'POST /api/fiscal/v2/returns/:id/issue',
      'POST /api/fiscal/v2/returns/:id/preview',
    ]);
  });

  it('sem perfil → 403 antes de ler o corpo; sem fiscal.create não devolve nem complementa', async () => {
    const empty = await buildFixture({ empty: true });
    for (const route of Object.keys(fiscalReturnRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await empty.send('admin-1', method, path.replace(':id', UNKNOWN_ID), method === 'GET' ? undefined : { campoQueNaoExiste: true });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
    const real = await buildFixture();
    const { document } = await real.h.invoicedSale();
    for (const member of ['dono-1', 'admin-1', 'financeiro-1', 'contador-1', 'vendedor-1', 'atendente-1', 'leitura-1'] as const) {
      if (presetAllows(member, 'fiscal', 'create')) continue;
      const post = await real.send(member, 'POST', `${BASE}/${document.id}/returns`, { campoQueNaoExiste: true });
      expect(post.statusCode, member).toBe(403);
    }
  });
});

describe('F4-E4: rotas', () => {
  it('saldo, prévia, emissão e repetição com a mesma chave; trilha fiscal.devolucao.request', async () => {
    const fixture = await buildFixture();
    const { document, items: [mesa] } = await fixture.h.invoicedSale();
    const balance = await fixture.send('dono-1', 'GET', `${BASE}/${document.id}/returns`);
    expect(balance.statusCode).toBe(200);
    expect(data(balance)).toMatchObject({ items: [], balance: [{ itemId: mesa, invoiced: '5', returned: '0', available: '5' }] });
    const lines = [{ itemId: mesa, quantity: '2' }];
    const preview = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/returns/preview`, { lines });
    expect(preview.statusCode).toBe(200);
    const view = data(preview).preview;
    expect(view).toMatchObject({ capability: { available: true }, items: [{ itemId: mesa, quantity: '2' }] });
    const body = { lines, previewHash: view.previewHash, idempotencyKey: 'chave-endpoint-devolucao-e4-01' };
    const first = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/returns`, body);
    expect(first.statusCode).toBe(200);
    expect(data(first)).toMatchObject({ document: { purpose: 'devolucao', status: 'autorizada', referencedDocumentId: document.id }, replayed: false });
    const again = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/returns`, body);
    expect(data(again)).toMatchObject({ document: { id: data(first).document.id }, replayed: true });
    expect(fixture.events.map((event) => event.action)).toContain('fiscal.devolucao.request');
    expect(JSON.stringify(fixture.events)).not.toContain('chave-endpoint-devolucao-e4-01');
  });

  it('corpo fora do formato → 400; nota de outra empresa → 404; acima do faturado → 409', async () => {
    const fixture = await buildFixture();
    const { document, items: [mesa] } = await fixture.h.invoicedSale();
    const unknown = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/returns/preview`, { lines: [{ itemId: mesa, quantity: '1' }], extra: 1 });
    expect(unknown.statusCode).toBe(400);
    const badQuantity = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/returns/preview`, { lines: [{ itemId: mesa, quantity: '1,5' }] });
    expect(badQuantity.statusCode).toBe(400);
    const missing = await fixture.send('dono-1', 'POST', `${BASE}/${UNKNOWN_ID}/returns/preview`, { lines: [{ itemId: mesa, quantity: '1' }] });
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing.body)).toBe('FISCAL_RETURN_ORIGINAL_NOT_FOUND');
    const over = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/returns/preview`, { lines: [{ itemId: mesa, quantity: '6' }] });
    expect(over.statusCode).toBe(409);
    expect(errorCode(over.body)).toBe('FISCAL_RETURN_EXCEEDS_ORIGINAL');
  });

  it('R27: devolução guardada pela rota: 409 com o que foi feito e o que falta, desfazer uma vez só, trilha com quem fez', async () => {
    const fixture = await buildFixture();
    const { document, items: [mesa] } = await fixture.h.invoicedSale();
    const held = { requestId: UNKNOWN_ID, taskId: UNKNOWN_ID, done: ['feito'], missing: ['falta'], waiting: true };
    vi.spyOn(fixture.h.returns, 'issue').mockRejectedValueOnce(new FiscalReleaseBlockedError({ open: false, gateId: 'x', message: 'Travada.', nextStep: 'Espere.' } as never,
      { model: 'nfe', factDate: '2027-01-15' } as never, { taskId: UNKNOWN_ID, notice: 'Guardada.', held }));
    const refused = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/returns`, { lines: [{ itemId: mesa, quantity: '1' }], previewHash: 'a'.repeat(64), idempotencyKey: 'chave-endpoint-guardada-01', settledByHandCents: 100 });
    expect(refused.statusCode).toBe(409);
    expect(JSON.parse(refused.body).error).toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED', details: { held } });
    const guardada = `/api/fiscal/v2/returns/${UNKNOWN_ID}`;
    for (const [path, payload] of [['preview', {}], ['issue', { previewHash: 'a'.repeat(64), idempotencyKey: 'chave-endpoint-guardada-02' }], ['cancel', { reason: 'Engano do pedido' }]] as const) {
      const missing = await fixture.send('dono-1', 'POST', `${guardada}/${path}`, payload);
      expect([missing.statusCode, errorCode(missing.body)], path).toEqual([404, 'FISCAL_RETURN_HOLD_NOT_FOUND']);
      expect((await fixture.send('dono-1', 'POST', `${guardada}/${path}`, { ...payload, tenantId: SCOPE.tenantId })).statusCode, path).toBe(400);
    }
    expect((await fixture.send('dono-1', 'POST', `${guardada}/cancel`, { reason: 'abc' })).statusCode).toBe(400);
  });

  it('R27: valor já acertado por fora só em centavos inteiros, e só na devolução de nota emitida', async () => {
    const fixture = await buildFixture();
    const body = { lines: [{ itemId: '1', quantity: '1' }], previewHash: 'a'.repeat(64), idempotencyKey: 'chave-endpoint-guardada-03' };
    for (const settledByHandCents of [1.5, -1, '100']) expect((await fixture.send('dono-1', 'POST', `${BASE}/${UNKNOWN_ID}/returns`, { ...body, settledByHandCents })).statusCode).toBe(400);
    expect((await fixture.send('dono-1', 'POST', `/api/fiscal/v2/received/${UNKNOWN_ID}/returns`, { ...body, settledByHandCents: 100 })).statusCode).toBe(400);
  });

  it('R27: desfazer a devolução guardada exige notas fiscais: excluir', async () => {
    const fixture = await buildFixture();
    const access = preset('dono-1');
    vi.spyOn(fixture.app.access, 'forRequest').mockResolvedValue({ ...access, isOwner: false, grants: [{ resource: 'fiscal', actions: ['view', 'create', 'edit'], ownOnly: false }] } as EffectiveAccess);
    const answer = (path: string, payload: unknown) => fixture.send('dono-1', 'POST', `/api/fiscal/v2/returns/${UNKNOWN_ID}/${path}`, payload);
    expect((await answer('cancel', { reason: 'Engano do pedido' })).statusCode).toBe(403);
    expect((await answer('preview', {})).statusCode).toBe(404);
  });

  it('complementar: prévia e emissão; valor zero → 400 do esquema (só aumenta)', async () => {
    const fixture = await buildFixture();
    const { document, items: [mesa] } = await fixture.h.invoicedSale();
    const zero = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/complementary/preview`, { kind: 'valor', itemId: mesa, amountCents: 0, reason: 'Reajuste SINTETICO' });
    expect(zero.statusCode).toBe(400);
    const input = { kind: 'valor', itemId: mesa, amountCents: 5000, reason: 'Reajuste SINTETICO de preço' };
    const preview = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/complementary/preview`, input);
    expect(preview.statusCode).toBe(200);
    const issued = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/complementary`, { ...input, previewHash: data(preview).preview.previewHash,
      idempotencyKey: 'chave-endpoint-complementar-e4-01' });
    expect(issued.statusCode).toBe(200);
    expect(data(issued).document).toMatchObject({ purpose: 'complementar', status: 'autorizada' });
  });

  it('devolução de nota recebida pela rota da recebida', async () => {
    const fixture = await buildFixture();
    const preview = await fixture.send('dono-1', 'POST', `/api/fiscal/v2/received/${fixture.xml.receivedId}/returns/preview`, { lines: [{ itemId: '2', quantity: '1' }] });
    expect(preview.statusCode).toBe(200);
    const view = data(preview).preview;
    const issued = await fixture.send('dono-1', 'POST', `/api/fiscal/v2/received/${fixture.xml.receivedId}/returns`, { lines: [{ itemId: '2', quantity: '1' }],
      previewHash: view.previewHash, idempotencyKey: 'chave-endpoint-devolucao-compra-e4-01' });
    expect(issued.statusCode).toBe(200);
    expect(data(issued).document).toMatchObject({ purpose: 'devolucao', status: 'autorizada' });
  });
});
