import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalCorrectionLetterRouteAccess } from '../api/src/access-control/route-inventory/f4-carta-correcao.js';
import { inMemoryCorrectionLetterBackend } from '../api/src/fiscal/events/index.js';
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
import { cceFakeProvider, cceProtocol, cceRejected } from './helpers/fiscal-correction-letter-fakes.js';
import { SINTETICO_EST, authorizedOutcome, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-E2: rotas da carta de correção no app de teste sem banco (repositório em memória, provedor falso, relógio injetado).
 *   POST /api/fiscal/v2/documents/:id/correction-letters/preview  fiscal: editar (texto no corpo; condição de uso, avisos, previewHash)
 *   POST /api/fiscal/v2/documents/:id/correction-letters          fiscal: editar (text 15–1000, changes? do CT-e, previewHash, idempotencyKey)
 * Pipeline: sessão → empresa → RBAC → perfil (403 ANTES do corpo) → zod (400) → serviço com a trilha fiscal.cce.* → resposta.
 * O `app.ts` registra o plugin (junção O5); o teste injeta backend, provedores, relógio e trilha pela opção do helper.
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';
const BASE = '/api/fiscal/v2/documents';
const TEXT = 'Corrigir o endereço de entrega: Rua SINTETICA, 100, bairro Centro';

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
  const backend = inMemoryCorrectionLetterBackend(documents);
  const provider = cceFakeProvider();
  const providers = fakeResolver(provider);
  const composer = fakeComposer();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    fiscalCorrectionLetter: { backend, providers, clock, audit },
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    const access = preset(id as AccessTestMember);
    // "Só os seus" para editar: o vendedor de teste ganha `fiscal: ver e editar` só das próprias vendas.
    if (options.ownOnlySeller && id === 'vendedor-1') {
      return { ...access, grants: [...access.grants.filter((grant) => grant.resource !== 'fiscal'), { resource: 'fiscal', actions: ['view', 'edit'], ownOnly: true }] } as EffectiveAccess;
    }
    return access;
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  const issuance = new FiscalIssuanceService({
    backend: documents, origins: fakeOrigins({ 'origem-endpoint-de-outro': 'vendedor-2', 'origem-endpoint-do-vendedor': 'vendedor-1' }), composer, calculations: calculations(), providers,
    quota: fakeQuota(), clock,
  });
  let seq = 0;
  const authorized = async (type: 'nfe' | 'nfce' | 'cte' = 'nfe', originId?: string) => {
    provider.issueScript = (_reference, kind) => authorizedOutcome(kind);
    const ctx: FiscalActorContext = { ...SCOPE, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    const { document } = await issuance.issue(ctx, {
      origin: { kind: 'manual', id: originId ?? `origem-endpoint-e2-${++seq}` }, type, establishmentId: SINTETICO_EST, previewHash: composer.previewHash(),
      idempotencyKey: `chave-emissao-endpoint-e2-${++seq}`,
    });
    return document;
  };
  return { app: context.app, backend, documents, provider, events, send, authorized };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F4-E2: inventário e acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f4-carta-correcao e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(fiscalCorrectionLetterRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && /\/api\/fiscal\/v2\/documents\/:id\/correction-letters(\/preview)?$/u.test(route.path))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual([
      'POST /api/fiscal/v2/documents/:id/correction-letters', 'POST /api/fiscal/v2/documents/:id/correction-letters/preview',
    ]);
    for (const decision of Object.values(fiscalCorrectionLetterRouteAccess.routes)) {
      expect(decision).toMatchObject({ kind: 'profile', probe: 'deny', checks: [['fiscal', 'edit']] });
    }
  });

  it('sem fiscal.edit → 403 antes de ler o corpo (perfil vazio e os perfis prontos sem a ação)', async () => {
    const empty = await buildFixture({ empty: true });
    for (const route of Object.keys(fiscalCorrectionLetterRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await empty.send('admin-1', method, path.replace(':id', UNKNOWN_ID), { campoQueNaoExiste: true });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
    const real = await buildFixture();
    const document = await real.authorized();
    const denied = ACCESS_TEST_MEMBER_IDS.filter((member) => !presetAllows(member, 'fiscal', 'edit'));
    expect(denied).toEqual(expect.arrayContaining(['vendedor-1', 'atendente-1', 'leitura-1']));
    for (const member of denied) {
      for (const url of [`${BASE}/${document.id}/correction-letters`, `${BASE}/${document.id}/correction-letters/preview`]) {
        const post = await real.send(member, 'POST', url, { campoQueNaoExiste: true });
        expect(post.statusCode, `${member} ${url}`).toBe(403);
        // Somente leitura já para no RBAC de escrita (AUTH_PERMISSION_DENIED); os outros, no perfil (ACCESS_*).
        expect(errorCode(post.body), member).toMatch(member === 'leitura-1' ? /^AUTH_PERMISSION_DENIED$/u : /^ACCESS_/u);
      }
    }
    expect(real.provider.cceCalls).toHaveLength(0);
    // Quem tem a ação passa do perfil: dono, administrador, financeiro e contador (o contador "corrige").
    for (const member of ['dono-1', 'admin-1', 'financeiro-1', 'contador-1'] as const) {
      expect(presetAllows(member, 'fiscal', 'edit'), member).toBe(true);
      expect((await real.send(member, 'POST', `${BASE}/${document.id}/correction-letters/preview`, { text: TEXT })).statusCode, member).toBe(200);
    }
  });
});

describe('F4-E2: rotas', () => {
  it('prévia (condição de uso, número da próxima carta, avisos) e envio com a prova do evento; repetir a chave devolve o mesmo; trilha fiscal.cce.*', async () => {
    const fixture = await buildFixture();
    const document = await fixture.authorized();
    const preview = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters/preview`, { text: TEXT });
    expect(preview.statusCode).toBe(200);
    const view = data(preview).preview;
    expect(view).toMatchObject({ allowed: true, model: 'nfe', nextSequence: 1, maxSequence: 20, requiresChanges: false, textLimits: { min: 15, max: 1000 }, warnings: [] });
    expect(view.conditionOfUse.text).toMatch(/^A Carta de Correção é disciplinada pelo § 1º-A do art\. 7º/u);
    const body = { text: TEXT, previewHash: view.previewHash, idempotencyKey: 'chave-endpoint-cce-1-sintetico' };
    const first = await fixture.send('contador-1', 'POST', `${BASE}/${document.id}/correction-letters`, body);
    expect(first.statusCode).toBe(200);
    expect(data(first).letter).toMatchObject({ sequence: 1, state: 'registrada', protocol: cceProtocol('nfe', 1), text: TEXT });
    expect(data(first).letter).not.toHaveProperty('keyHash');
    expect(data(first).letter).not.toHaveProperty('requestHash');
    expect(data(first).document).toMatchObject({ id: document.id, status: 'autorizada' });
    const second = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters`, body);
    expect(second.statusCode).toBe(200);
    expect(data(second).letter).toEqual(data(first).letter);
    expect(fixture.provider.cceCalls).toHaveLength(1);
    expect(fixture.events.map((event) => event.action)).toEqual(expect.arrayContaining(['fiscal.cce.request', 'fiscal.cce.result']));
    expect(JSON.stringify(fixture.events)).not.toContain('chave-endpoint-cce-1-sintetico');
    expect(JSON.stringify(fixture.events)).not.toContain('Rua SINTETICA');
    // Depois da carta 1, a prévia já mostra a 2 e a anterior.
    const again = data(await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters/preview`, {})).preview;
    expect(again).toMatchObject({ nextSequence: 2 });
    expect(again.previousLetters).toHaveLength(1);
  });

  it('NFC-e → 409 FISCAL_CCE_NOT_AVAILABLE com a orientação; o emissor nem é chamado', async () => {
    const fixture = await buildFixture();
    const document = await fixture.authorized('nfce');
    const preview = data(await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters/preview`, { text: TEXT })).preview;
    expect(preview).toMatchObject({ allowed: false, code: 'FISCAL_CCE_NOT_AVAILABLE' });
    const response = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters`, { text: TEXT, previewHash: preview.previewHash, idempotencyKey: 'chave-endpoint-cce-2-sintetico' });
    expect(response.statusCode).toBe(409);
    const error = JSON.parse(response.body).error;
    expect(error.code).toBe('FISCAL_CCE_NOT_AVAILABLE');
    expect(error.message).toMatch(/NFC-e não tem carta de correção/u);
    expect(error.details.source).toMatch(/784/u);
    expect(fixture.provider.cceCalls).toHaveLength(0);
  });

  it('texto fora do tamanho → 422; CT-e com campo impedido → 422 com o campo; recusa da autoridade → 422', async () => {
    const fixture = await buildFixture();
    const document = await fixture.authorized();
    const cte = await fixture.authorized('cte');
    const short = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters`, { text: 'curta', previewHash: 'a'.repeat(64), idempotencyKey: 'chave-endpoint-cce-3-sintetico' });
    expect(short.statusCode).toBe(422);
    expect(errorCode(short.body)).toBe('FISCAL_CCE_TEXT_INVALID');
    const blocked = await fixture.send('dono-1', 'POST', `${BASE}/${cte.id}/correction-letters`, {
      text: TEXT, changes: [{ group: 'vPrest', field: 'vTPrest', value: '1.00' }], previewHash: 'a'.repeat(64), idempotencyKey: 'chave-endpoint-cce-4-sintetico',
    });
    expect(blocked.statusCode).toBe(422);
    expect(JSON.parse(blocked.body).error).toMatchObject({ code: 'FISCAL_CCE_FIELD_NOT_ALLOWED', details: { group: 'vPrest', field: 'vTPrest' } });
    fixture.provider.cceScript = () => cceRejected();
    const previewHash = data(await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters/preview`, { text: TEXT })).preview.previewHash;
    const rejected = await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters`, { text: TEXT, previewHash, idempotencyKey: 'chave-endpoint-cce-5-sintetico' });
    expect(rejected.statusCode).toBe(422);
    expect(JSON.parse(rejected.body).error).toMatchObject({ code: 'FISCAL_CCE_REJECTED', details: { authorityCode: '594' } });
  });

  it('CT-e: grupo, campo e valor vão ao emissor pelo registerEvent', async () => {
    const fixture = await buildFixture();
    const cte = await fixture.authorized('cte');
    const changes = [{ group: 'infCarga', field: 'proPred', value: 'Produto SINTETICO corrigido' }];
    const preview = data(await fixture.send('dono-1', 'POST', `${BASE}/${cte.id}/correction-letters/preview`, { text: TEXT, changes })).preview;
    expect(preview).toMatchObject({ allowed: true, model: 'cte', requiresChanges: true });
    const response = await fixture.send('dono-1', 'POST', `${BASE}/${cte.id}/correction-letters`, { text: TEXT, changes, previewHash: preview.previewHash, idempotencyKey: 'chave-endpoint-cce-6-sintetico' });
    expect(response.statusCode).toBe(200);
    expect(data(response).letter).toMatchObject({ state: 'registrada', protocol: cceProtocol('cte', 1) });
    expect(fixture.provider.cceCalls[0]).toMatchObject({ via: 'registerEvent', kind: 'carta_correcao' });
  });

  it('corpo fora do formato → 400 (campo desconhecido, chave curta, hash inválido) e nota inexistente → 404', async () => {
    const fixture = await buildFixture();
    const document = await fixture.authorized();
    const previewHash = data(await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters/preview`, { text: TEXT })).preview.previewHash;
    const base = { text: TEXT, previewHash, idempotencyKey: 'chave-endpoint-cce-7-sintetico' };
    expect((await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters`, { ...base, extra: 1 })).statusCode).toBe(400);
    expect((await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters`, { ...base, idempotencyKey: 'curta' })).statusCode).toBe(400);
    expect((await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters`, { ...base, previewHash: 'xyz' })).statusCode).toBe(400);
    expect((await fixture.send('dono-1', 'POST', `${BASE}/${document.id}/correction-letters/preview`, { text: TEXT, extra: 1 })).statusCode).toBe(400);
    const missing = await fixture.send('dono-1', 'POST', `${BASE}/${UNKNOWN_ID}/correction-letters/preview`, { text: TEXT });
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing.body)).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    expect(fixture.provider.cceCalls).toHaveLength(0);
  });

  it('"só os seus": quem edita só as próprias notas não vê a nota de outro vendedor (404) e carta nenhuma é enviada', async () => {
    const fixture = await buildFixture({ ownOnlySeller: true });
    const others = await fixture.authorized('nfe', 'origem-endpoint-de-outro');
    const mine = await fixture.authorized('nfe', 'origem-endpoint-do-vendedor');
    const hidden = await fixture.send('vendedor-1', 'POST', `${BASE}/${others.id}/correction-letters/preview`, { text: TEXT });
    expect(hidden.statusCode).toBe(404);
    expect(errorCode(hidden.body)).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    const own = await fixture.send('vendedor-1', 'POST', `${BASE}/${mine.id}/correction-letters/preview`, { text: TEXT });
    expect(own.statusCode).toBe(200);
    const sent = await fixture.send('vendedor-1', 'POST', `${BASE}/${mine.id}/correction-letters`, { text: TEXT, previewHash: data(own).preview.previewHash, idempotencyKey: 'chave-endpoint-cce-8-sintetico' });
    expect(sent.statusCode).toBe(200);
    expect(fixture.provider.cceCalls).toHaveLength(1);
  });
});
