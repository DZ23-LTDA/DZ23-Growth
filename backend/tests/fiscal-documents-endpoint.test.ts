import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalDocumentsRouteAccess } from '../api/src/access-control/route-inventory/f4-documentos-fiscais.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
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
  outcome,
  rejectedOutcome,
} from './helpers/fiscal-issuance-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-D4: API dos documentos fiscais v2 no app de teste sem banco (repositório em memória, provedor e compositor
 * falsos, relógio injetado). Pipeline: sessão → empresa → RBAC → perfil (403 ANTES do corpo) → zod (400) → serviço com
 * a trilha fiscal.issue.* na mesma transação → resposta.
 *   POST /api/fiscal/v2/documents              fiscal: criar (emissão manual)
 *   GET  /api/fiscal/v2/documents              fiscal: ver ("só os seus" pelo dono da origem)
 *   GET  /api/fiscal/v2/documents/:id          fiscal: ver
 *   POST /api/fiscal/v2/documents/:id/refresh  fiscal: editar (reconsulta; nunca reenvia)
 *   POST /api/fiscal/v2/documents/:id/retry    fiscal: criar (nova tentativa depois de rejeição)
 * Enquanto app.ts não registra o plugin (junção do coordenador), o teste o registra no app de teste. Dados SINTETICOS.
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
  const now = new Date('2026-12-10T15:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  const composer = fakeComposer();
  const providers = fakeResolver(provider);
  const quota = fakeQuota();
  const calcs = calculations();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const deps = { backend, composer, calculations: calcs, providers, quota, clock, audit };
  // O papel em accessTestMemberData() é texto; aqui ele é um dos papéis de vínculo (mesmos dados dos testes da A3 e da C2).
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalDocuments: deps } as Parameters<typeof buildTestApp>[1]);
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
  // Serviço paralelo sobre o MESMO armazenamento, com origens SINTETICAS cujo dono é outra pessoa (venda do vendedor).
  const sellerOrigins = (owners: Record<string, string>) => new FiscalIssuanceService({ ...deps, origins: fakeOrigins(owners) });
  return { app: context.app, backend, provider, composer, events, send, sellerOrigins };
}

let seq = 0;
const key = () => `chave-endpoint-d4-${++seq}-sintetico`;
const data = (response: { body: string }) => JSON.parse(response.body).data;
const manualBody = (composer: { previewHash(): string }, overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: key(),
  previewHash: composer.previewHash(),
  type: 'nfe',
  establishmentId: SINTETICO_EST,
  manualOperationId: '77777777-7777-4777-8777-777777777771',
  manual: {
    factDate: '2026-12-10',
    recipientPartyId: null,
    items: [{ itemId: '1', description: 'Serviço SINTETICO', quantity: '1.0000', unitPriceCents: 10_000, productId: null }],
  },
  ...overrides,
});

describe('F4-D4: inventário de acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f4-documentos-fiscais e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(fiscalDocumentsRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      // /files é do plugin de arquivos (F4-G1); /cancel e /cancellation, do plugin de cancelamento (F4-E1); /delivery-proof,
      // do plugin do transporte (F4-M1, fragmento f4-transporte); /correction-letters, do plugin da carta de correção (F4-E2); /mdfe, do plugin do manifesto (F4-M3);
      // /deliveries e /download-selection, do plugin do envio (F4-G2 e F4-SRV-TELAS, fragmento f4-envio-fiscal); /returns e /complementary,
      // do plugin da devolução e da complementar (F4-E4, fragmento f4-devolucao); /settlement-links, do vínculo nota × liquidação (F4-H4, fragmento f4-recebidas-a-pagar).
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith(BASE) && !route.path.endsWith('/files')
        && !/\/:id\/(cancel|cancellation|delivery-proof|delivery-proof\/cancel)$/u.test(route.path) && !route.path.includes('/correction-letters') && !route.path.includes('/mdfe')
        && !route.path.endsWith('/deliveries') && !route.path.endsWith('/download-selection') && !/\/:id\/(returns|complementary)(\/preview)?$/u.test(route.path) && !route.path.endsWith('/settlement-links'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual([
      'GET /api/fiscal/v2/documents', 'GET /api/fiscal/v2/documents/:id', 'GET /api/fiscal/v2/documents/:id/calculation', 'POST /api/fiscal/v2/documents',
      'POST /api/fiscal/v2/documents/:id/authority-divergences/review', 'POST /api/fiscal/v2/documents/:id/refresh', 'POST /api/fiscal/v2/documents/:id/retry',
    ]);
  });

  it('perfil sem fiscal recebe 403 antes de ler o corpo; quem não emite também', async () => {
    const { send } = await buildFixture({ empty: true });
    const problems: string[] = [];
    for (const route of Object.keys(fiscalDocumentsRouteAccess.routes)) {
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
    // Reconsultar exige fiscal: editar (vendedor só vê).
    expect((await real.send('vendedor-1', 'POST', `${BASE}/${UNKNOWN_ID}/refresh`, {})).statusCode).toBe(403);
  });
});

describe('F4-D4: rotas', () => {
  it('financeiro emite (201), repete a chave (200), lista, abre com a linha do tempo; trilha fiscal.issue.*', async () => {
    const fixture = await buildFixture();
    const body = manualBody(fixture.composer);
    const created = await fixture.send('financeiro-1', 'POST', BASE, body);
    expect(created.statusCode, created.body).toBe(201);
    const document = data(created).document;
    expect(document).toMatchObject({
      status: 'autorizada', type: 'nfe', environment: 'simulacao', authority: 'simulador', legallyValid: false, attempt: 1,
      origin: { kind: 'manual', id: body.manualOperationId }, originOwnerId: 'financeiro-1', establishmentId: SINTETICO_EST,
      totals: { documentCents: 10_000, withheldCents: 0, expectedNetCents: 10_000 },
    });
    const again = await fixture.send('financeiro-1', 'POST', BASE, body);
    expect(again.statusCode).toBe(200);
    expect(data(again).document.id).toBe(document.id);
    expect(fixture.provider.issued).toHaveLength(1);

    const list = await fixture.send('contador-1', 'GET', `${BASE}?status=autorizada&type=nfe`);
    expect(list.statusCode, list.body).toBe(200);
    expect(data(list)).toMatchObject({ total: 1, counters: { autorizadas: 1, pendentes: 0, canceladas: 0, rejeitadas: 0 } });
    const detail = await fixture.send('contador-1', 'GET', `${BASE}/${document.id}`);
    expect(detail.statusCode).toBe(200);
    expect(data(detail).document.timeline).toHaveLength(1);
    expect(fixture.events.map((event) => event.action)).toEqual(['fiscal.issue.reserve', 'fiscal.issue.result']);
    expect(JSON.stringify(fixture.events)).not.toContain('chave-SINTETICO-nao-real');
  });

  it('outra chave para a mesma operação → 409 FISCAL_DOCUMENT_ALREADY_ISSUED; prévia velha → 409 FISCAL_PREVIEW_STALE', async () => {
    const fixture = await buildFixture();
    const created = await fixture.send('financeiro-1', 'POST', BASE, manualBody(fixture.composer));
    const conflict = await fixture.send('financeiro-1', 'POST', BASE, manualBody(fixture.composer));
    expect(conflict.statusCode).toBe(409);
    expect(errorCode(conflict.body)).toBe('FISCAL_DOCUMENT_ALREADY_ISSUED');
    expect(JSON.parse(conflict.body).error.details).toEqual({ documentId: data(created).document.id });
    const stale = await fixture.send('financeiro-1', 'POST', BASE, manualBody(fixture.composer, {
      manualOperationId: '77777777-7777-4777-8777-777777777772', previewHash: 'f'.repeat(64),
    }));
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale.body)).toBe('FISCAL_PREVIEW_STALE');
  });

  it('timeout vira situação incerta (201); contador reconsulta e resolve sem reemitir', async () => {
    const fixture = await buildFixture();
    fixture.provider.issueScript = () => outcome('situacao_incerta');
    const created = await fixture.send('financeiro-1', 'POST', BASE, manualBody(fixture.composer));
    expect(created.statusCode).toBe(201);
    const id = data(created).document.id;
    expect(data(created).document.status).toBe('situacao_incerta');
    fixture.provider.consultScript = (_reference, type) => authorizedOutcome(type, 9);
    const refreshed = await fixture.send('contador-1', 'POST', `${BASE}/${id}/refresh`, {});
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    expect(data(refreshed).document.status).toBe('autorizada');
    expect(fixture.provider.issued).toHaveLength(1);
  });

  it('rejeitada → nova tentativa com attempt 2 e substitui_referencia', async () => {
    const fixture = await buildFixture();
    fixture.provider.issueScript = () => rejectedOutcome('215', 'Rejeição SINTETICO');
    const created = await fixture.send('financeiro-1', 'POST', BASE, manualBody(fixture.composer));
    const first = data(created).document;
    expect(first).toMatchObject({ status: 'rejeitada', rejection: { code: '215', message: 'Rejeição SINTETICO' } });
    fixture.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
    // A operação manual não fica guardada fora da nota: sem os dados de novo, 404 com a próxima ação.
    const withoutDraft = await fixture.send('financeiro-1', 'POST', `${BASE}/${first.id}/retry`, { idempotencyKey: key(), previewHash: fixture.composer.previewHash() });
    expect(withoutDraft.statusCode).toBe(404);
    expect(errorCode(withoutDraft.body)).toBe('FISCAL_ORIGIN_NOT_FOUND');
    const retry = await fixture.send('financeiro-1', 'POST', `${BASE}/${first.id}/retry`, {
      idempotencyKey: key(), previewHash: fixture.composer.previewHash(), manual: manualBody(fixture.composer).manual,
    });
    expect(retry.statusCode, retry.body).toBe(201);
    expect(data(retry).document).toMatchObject({ attempt: 2, replacesReference: first.reference, status: 'autorizada' });
    expect(fixture.provider.issued[1]!.replacesReference).toBe(first.reference);
  });

  it('vendedor ownOnly lista só notas das próprias vendas; nota de outro → 404', async () => {
    const fixture = await buildFixture();
    const own = '88888888-8888-4888-8888-888888888881';
    const other = '88888888-8888-4888-8888-888888888882';
    const service = fixture.sellerOrigins({ [own]: 'vendedor-1', [other]: 'vendedor-2' });
    const ctx = { ...SCOPE, actorId: 'financeiro-1', actorKind: 'pessoa' as const, ownOnly: false, audit: async () => undefined };
    const issue = (originId: string) => service.issue(ctx, {
      origin: { kind: 'manual', id: originId }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: fixture.composer.previewHash(), idempotencyKey: key(),
    });
    const mine = await issue(own);
    const theirs = await issue(other);
    const list = await fixture.send('vendedor-1', 'GET', BASE);
    expect(list.statusCode, list.body).toBe(200);
    expect(data(list).items.map((item: { id: string }) => item.id)).toEqual([mine.document.id]);
    expect(data(list).total).toBe(1);
    expect((await fixture.send('vendedor-1', 'GET', `${BASE}/${mine.document.id}`)).statusCode).toBe(200);
    const foreign = await fixture.send('vendedor-1', 'GET', `${BASE}/${theirs.document.id}`);
    expect(foreign.statusCode).toBe(404);
    expect(errorCode(foreign.body)).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    expect(data(await fixture.send('dono-1', 'GET', BASE)).total).toBe(2);
  });

  it('F4-102: conferir o valor da autoridade exige editar notas; nota de fora → 404, corpo com campo → 400', async () => {
    const fixture = await buildFixture();
    const note = data(await fixture.send('financeiro-1', 'POST', BASE, manualBody(fixture.composer))).document;
    expect(data(await fixture.send('financeiro-1', 'GET', `${BASE}/${note.id}`)).document.authorityDivergences).toEqual([]);
    const review = (actor: AccessTestMember, id: string, body: unknown = {}) => fixture.send(actor, 'POST', `${BASE}/${id}/authority-divergences/review`, body);
    const done = await review('financeiro-1', note.id);
    expect(done.statusCode, done.body).toBe(200);
    expect(data(done)).toEqual({ authorityDivergences: [] });
    expect((await review('financeiro-1', UNKNOWN_ID)).statusCode).toBe(404);
    expect((await review('financeiro-1', note.id, { valor: 1 })).statusCode).toBe(400);
    const denied = await review('atendente-1', note.id, { valor: 1 });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toMatch(/^ACCESS_/u);
  });

  it('validação: campo desconhecido 400; id malformado 400; modelo sem motor 409; id de fora 404', async () => {
    const fixture = await buildFixture();
    const unknownField = await fixture.send('financeiro-1', 'POST', BASE, { ...manualBody(fixture.composer), campoQueNaoExiste: 1 });
    expect(unknownField.statusCode).toBe(400);
    const floatPrice = await fixture.send('financeiro-1', 'POST', BASE, manualBody(fixture.composer, {
      manual: { factDate: '2026-12-10', recipientPartyId: null, items: [{ itemId: '1', description: 'x', quantity: '1', unitPriceCents: 10.5, productId: null }] },
    }));
    expect(floatPrice.statusCode).toBe(400);
    expect((await fixture.send('contador-1', 'GET', `${BASE}/nao-e-uuid`)).statusCode).toBe(400);
    const noEngine = await fixture.send('financeiro-1', 'POST', BASE, manualBody(fixture.composer, { type: 'nf3e' }));
    expect(noEngine.statusCode).toBe(409);
    expect(errorCode(noEngine.body)).toBe('FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE');
    const missing = await fixture.send('contador-1', 'GET', `${BASE}/${UNKNOWN_ID}`);
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing.body)).toBe('FISCAL_DOCUMENT_NOT_FOUND');
  });
});
