import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inMemoryFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { staticDceRoleCapabilities } from '../api/src/fiscal/dce/dce-capabilities.js';
import { FiscalIssuanceError, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { fiscalIssuanceRouting } from '../api/src/fiscal/issuance/origin-routing.js';
import { TRANSPORT_TAX_NOT_AVAILABLE_MESSAGE } from '../api/src/fiscal/transport/index.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  accessTestMemberData,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cancelRegistered, eventProtocol } from './helpers/fiscal-cancellation-fakes.js';
import { MemoryArchiveStorage } from './helpers/fiscal-archive-fakes.js';
import { FakeFiscalProvider, SINTETICO_CNPJ, authorizedOutcome, calculations, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { dceHarness, declarationInput } from './helpers/dce-harness.js';
import { DCE_ESTABLISHMENT_ID } from './helpers/dce-fixtures.js';
import { EST_A, cargaInput, openNotasEmitterRuntime, syntheticTransportTax, transportBackend, transportSeed } from './helpers/transport-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { TransportTaxPort } from '../api/src/fiscal/transport/index.js';
import type { DceBackend } from '../api/src/fiscal/dce/index.js';
import type { FiscalDocumentComposer, FiscalOriginReader } from '../api/src/fiscal/issuance/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * Junção O4 da F4 (M1 + M4 + E1 + M2 + M3 no app): despachante único de origem e de compositor (`fiscal/issuance/origin-routing.ts`)
 * e o caminho de ponta a ponta no app de teste, em memória (sem banco, sem rede; provedor falso; dados SINTETICOS):
 *   - prestação de transporte → emissão do CT-e recusa 409 "Cálculo do transporte ainda não disponível" no app de teste (o
 *     padrão do helper) e, com a opção de imposto do transporte injetada (M2), vira CT-e autorizado;
 *   - declaração de conteúdo → prévia → DC-e autorizada pelo provedor falso → prévia do cancelamento → cancelada com o
 *     protocolo do evento.
 */

function reader(name: string): FiscalOriginReader & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async read(_tx, _scope, origin) {
      calls.push(`${name}:${origin.kind}`);
      return { kind: origin.kind, id: origin.id, ownerUserId: 'u', factDate: '2026-12-10', recipientPartyId: null, referencedDocumentId: null, payload: {} };
    },
  };
}

function composer(name: string, seen: string[]): FiscalDocumentComposer {
  return { compose: async (_tx, input) => { seen.push(`${name}:${input.type}`); throw new Error('só o roteamento interessa aqui'); } };
}

describe('Junção O4: despachante único de origem e de compositor', () => {
  const transport = reader('transporte');
  const dce = reader('dce');
  const manifest = reader('manifesto');
  const manual = reader('manual');
  const seen: string[] = [];
  const routing = fiscalIssuanceRouting({
    origins: { prestacao_transporte: transport, declaracao_conteudo: dce, manifesto: manifest },
    manual,
    transport: composer('cte', seen),
    dce: composer('dce', seen),
    mdfe: composer('mdfe', seen),
    base: composer('c5', seen),
  });
  const scope = { tenantId: 't', companyId: 'c' };

  it('cada origem vai ao leitor da sua tarefa; o resto cai na origem manual', async () => {
    for (const kind of ['prestacao_transporte', 'declaracao_conteudo', 'manual', 'manifesto', 'venda'] as const) {
      await routing.origins.read(undefined, scope, { kind, id: '00000000-0000-4000-8000-000000000001' }, { actorId: 'u' });
    }
    expect(transport.calls).toEqual(['transporte:prestacao_transporte']);
    expect(dce.calls).toEqual(['dce:declaracao_conteudo']);
    expect(manifest.calls).toEqual(['manifesto:manifesto']);
    expect(manual.calls).toEqual(['manual:manual', 'manual:venda']);
  });

  it('origem sem leitor próprio, pela origem manual padrão: 409 FISCAL_ORIGIN_KIND_NOT_AVAILABLE', async () => {
    const real = fiscalIssuanceRouting({ origins: {}, transport: composer('cte', []), dce: composer('dce', []), mdfe: composer('mdfe', []), base: composer('c5', []) });
    const failure = await real.origins.read(undefined, scope, { kind: 'venda', id: '00000000-0000-4000-8000-000000000001' }, { actorId: 'u' })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(FiscalIssuanceError);
    expect(failure).toMatchObject({ code: 'FISCAL_ORIGIN_KIND_NOT_AVAILABLE', statusCode: 409 });
  });

  it('CT-e, CT-e OS e CT-e Simplificado → transporte; DC-e → DC-e; MDF-e → manifesto; os outros modelos → C5', async () => {
    for (const type of ['cte', 'cteos', 'cte_simplificado', 'dce', 'nfe', 'nfce', 'nfse', 'mdfe'] as const) {
      await routing.composer.compose(undefined, { type } as never).catch(() => undefined);
    }
    expect(seen).toEqual(['cte:cte', 'cte:cteos', 'cte:cte_simplificado', 'dce:dce', 'c5:nfe', 'c5:nfce', 'c5:nfse', 'mdfe:mdfe']);
  });
});

/* ------------------------------------------------ ponta a ponta no app ------------------------------------------------ */

const DOCS = '/api/fiscal/v2/documents';
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };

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

async function buildApp(options: { taxes?: TransportTaxPort } = {}) {
  const clock = { now: () => new Date('2026-12-10T15:00:00.000Z') };
  const events: AuditEvent[] = [];
  const audit: AuditSink = {
    record: async (_request, event) => { events.push(event); },
    recordInTransaction: async (_request, event) => { events.push(event); },
  };
  const provider = new FakeFiscalProvider();
  provider.issueScript = (_reference, type) => authorizedOutcome(type);
  provider.cancelScript = (_reference, type) => cancelRegistered(type);
  const providers = fakeResolver(provider);
  const documents = inMemoryFiscalIssuanceBackend();

  // Prestações e declarações SINTETICAS na empresa do teste de acesso.
  const seed = transportSeed();
  for (const item of Object.values(seed.establishments!)) Object.assign(item, SCOPE);
  for (const item of Object.values(seed.parties!)) Object.assign(item, SCOPE);
  const transport = transportBackend(seed);
  const dce = dceHarness({ scope: SCOPE });
  const archiveBackend = inMemoryFiscalArchiveBackend({ issuance: documents, establishments: { [DCE_ESTABLISHMENT_ID]: SINTETICO_CNPJ } });

  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    fiscalDocuments: { backend: documents, providers, calculations: calculations(), quota: fakeQuota(), clock, audit },
    fiscalTransport: { backend: transport, clock, audit },
    fiscalDce: { backend: dce.backend as unknown as DceBackend<unknown>, capabilities: staticDceRoleCapabilities(['marketplace', 'transportadora', 'proprio']), clock: dce.clock, audit },
    fiscalCancellation: { clock, audit },
    fiscalFiles: { backend: archiveBackend, storage: new MemoryArchiveStorage(clock), clock, audit },
    fiscalWebhooks: openNotasEmitterRuntime(),
    ...(options.taxes ? { fiscalTransportPreview: { taxes: options.taxes } } : {}),
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { send, provider, events };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const error = (response: { body: string }) => JSON.parse(response.body).error;

describe('Junção O4: ponta a ponta em memória (M1 + M4 + E1 + M2 + M3 no app)', () => {
  it('prestação de transporte → CT-e recusado com "cálculo do transporte ainda não disponível" (sem a M2), nada enviado', async () => {
    const { send, provider } = await buildApp();
    const created = await send('financeiro-1', 'POST', '/api/fiscal/v2/transport-services', { idempotencyKey: 'chave-o4-prestacao-SINTETICO-1', ...cargaInput() });
    expect(created.statusCode, created.body).toBe(201);
    const service = data(created).transportService;

    const issued = await send('financeiro-1', 'POST', DOCS, {
      idempotencyKey: 'chave-o4-emissao-cte-SINTETICO-1', previewHash: 'a'.repeat(64), type: 'cte', establishmentId: EST_A,
      origin: { kind: 'prestacao_transporte', id: service.id },
    });
    expect(issued.statusCode, issued.body).toBe(409);
    expect(error(issued)).toMatchObject({ code: 'FISCAL_ENGINE_NOT_READY', message: TRANSPORT_TAX_NOT_AVAILABLE_MESSAGE });
    expect(error(issued).message).toMatch(/Cálculo do transporte ainda não disponível/u);
    expect(provider.issued).toHaveLength(0);
  });

  it('M2: com a opção de imposto do transporte, a prestação vira CT-e autorizado pelo provedor falso (previewHash do cálculo)', async () => {
    const { send, provider } = await buildApp({ taxes: syntheticTransportTax() });
    const created = await send('financeiro-1', 'POST', '/api/fiscal/v2/transport-services', { idempotencyKey: 'chave-o5-prestacao-SINTETICO-1', ...cargaInput() });
    expect(created.statusCode, created.body).toBe(201);
    const service = data(created).transportService;
    const body = { type: 'cte', establishmentId: EST_A, origin: { kind: 'prestacao_transporte', id: service.id } };

    // O cálculo entra: o hash errado deixa de ser "motor não pronto" e vira prévia velha; nada vai ao provedor.
    const stale = await send('financeiro-1', 'POST', DOCS, { ...body, idempotencyKey: 'chave-o5-emissao-cte-SINTETICO-0', previewHash: 'cd'.repeat(32) });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(error(stale).code).toBe('FISCAL_PREVIEW_STALE');
    expect(provider.issued).toHaveLength(0);

    const issued = await send('financeiro-1', 'POST', DOCS, { ...body, idempotencyKey: 'chave-o5-emissao-cte-SINTETICO-1', previewHash: 'ab'.repeat(32) });
    expect(issued.statusCode, issued.body).toBe(201);
    expect(data(issued).document).toMatchObject({ type: 'cte', status: 'autorizada' });
    expect(provider.issued).toHaveLength(1);
    expect(provider.issued[0]!.type).toBe('cte');
  });
  it('origem desconhecida no corpo → 400; manifesto inexistente (leitor da M3) → 404 FISCAL_ORIGIN_NOT_FOUND', async () => {
    const { send } = await buildApp();
    const base = { idempotencyKey: 'chave-o4-emissao-SINTETICO-9', previewHash: 'b'.repeat(64), establishmentId: EST_A };
    const unknownKind = await send('financeiro-1', 'POST', DOCS, { ...base, type: 'nfe', origin: { kind: 'venda', id: EST_A } });
    expect(unknownKind.statusCode).toBe(400);
    const manifest = await send('financeiro-1', 'POST', DOCS, { ...base, type: 'mdfe', origin: { kind: 'manifesto', id: EST_A } });
    expect(manifest.statusCode, manifest.body).toBe(404);
    expect(error(manifest).code).toBe('FISCAL_ORIGIN_NOT_FOUND');
  });

  it('declaração de conteúdo → DC-e autorizada pelo provedor falso → cancelada com o protocolo do evento', async () => {
    const { send, provider, events } = await buildApp();
    const created = await send('financeiro-1', 'POST', '/api/fiscal/v2/dce/declarations', declarationInput());
    expect(created.statusCode, created.body).toBe(201);
    const declaration = data(created).declaration;
    const preview = await send('financeiro-1', 'POST', `/api/fiscal/v2/dce/declarations/${declaration.id}/preview`, {});
    expect(preview.statusCode, preview.body).toBe(200);

    const issued = await send('financeiro-1', 'POST', DOCS, {
      idempotencyKey: 'chave-o4-emissao-dce-SINTETICO-1', previewHash: data(preview).preview.previewHash, type: 'dce',
      establishmentId: DCE_ESTABLISHMENT_ID, origin: { kind: 'declaracao_conteudo', id: declaration.id },
    });
    expect(issued.statusCode, issued.body).toBe(201);
    const document = data(issued).document;
    expect(document).toMatchObject({ type: 'dce', status: 'autorizada' });
    expect(provider.issued).toHaveLength(1);
    expect(provider.issued[0]!.type).toBe('dce');

    // Uma nota viva por origem: a mesma declaração não emite outra DC-e (a trava da edição da declaração é do banco —
    // `fiscal_documents` — e está provada na integração da M4; o repositório em memória da DC-e não enxerga as notas).
    const again = await send('financeiro-1', 'POST', DOCS, {
      idempotencyKey: 'chave-o4-emissao-dce-SINTETICO-2', previewHash: data(preview).preview.previewHash, type: 'dce',
      establishmentId: DCE_ESTABLISHMENT_ID, origin: { kind: 'declaracao_conteudo', id: declaration.id },
    });
    expect(again.statusCode, again.body).toBe(409);
    expect(provider.issued).toHaveLength(1);

    const cancelPreview = await send('dono-1', 'GET', `${DOCS}/${document.id}/cancellation`);
    expect(cancelPreview.statusCode, cancelPreview.body).toBe(200);
    expect(data(cancelPreview).preview).toMatchObject({ allowed: true });
    const cancelled = await send('dono-1', 'POST', `${DOCS}/${document.id}/cancel`, {
      justification: 'Declaração SINTETICA emitida em duplicidade', previewHash: data(cancelPreview).preview.previewHash,
      idempotencyKey: 'chave-o4-cancelamento-dce-SINTETICO-1',
    });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(data(cancelled).document).toMatchObject({ id: document.id, status: 'cancelada', cancelledAt: '2026-12-10T16:00:00.000Z' });
    expect(provider.cancelled).toHaveLength(1);
    // O protocolo do EVENTO fica na linha do tempo da nota (evento `cancelamento`).
    const detail = await send('financeiro-1', 'GET', `${DOCS}/${document.id}`);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.body).toContain(String(eventProtocol('dce')));
    expect(events.map((event) => event.action)).toEqual(expect.arrayContaining(['fiscal.issue.reserve', 'fiscal.cancel.request', 'fiscal.cancel.result']));
  });
});
