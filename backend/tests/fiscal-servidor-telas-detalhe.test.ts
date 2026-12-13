import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalDocumentsRouteAccess } from '../api/src/access-control/route-inventory/f4-documentos-fiscais.js';
import { FiscalCancellationService } from '../api/src/fiscal/events/cancellation.service.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { FakeFiscalProvider, SINTETICO_EST, authorizedOutcome, calculations, fakeComposer, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { FiscalProviderClientV2, ProviderCapabilities } from '../api/src/fiscal/providers/fiscal-provider.port.js';
import type { RuleSourceView } from '../api/src/fiscal/tax-engine/preview.service.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F4-SRV-TELAS (C): o detalhe da nota entrega o que a tela pediu, lido do SERVIDOR — impostos por item com a fonte de
 * cada alíquota (do snapshot do cálculo), nome de quem fez cada evento (pessoa sem nome de exibição → sem nome; sistema →
 * sem nome), protocolo do cancelamento, capacidades por modelo do emissor que atende o estabelecimento (ponte da Focus por
 * modelo) e, na prévia do cancelamento, se dá para desfazer. Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const BASE = '/api/fiscal/v2/documents';

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const CATALOG_SOURCE: RuleSourceView = {
  kind: 'catalogo', status: 'oficial', act: 'Lei SINTETICA nº 1/2026', article: 'art. 1º', url: 'https://exemplo.test/lei-sintetica',
  documentSha256: 'a'.repeat(64), validatedBy: null, label: 'Lei SINTETICA nº 1/2026, art. 1º',
};

/** O que as rotas devolvem (só o que os testes leem). */
type DetailData = {
  calculation: { id: string; items: unknown; totals: unknown; rules: unknown };
  document: { id: string; calculationId: string; status: string; timeline: Array<{ actorId: string; actorName: string | null }>; cancellationProtocol: string | null };
  items: Array<{ model: string; issuer: unknown; actions: unknown }>;
};

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(extra: { fiscalModels?: Record<string, unknown> } = {}) {
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  provider.issueScript = (_reference, type) => authorizedOutcome(type);
  const composer = fakeComposer();
  const audit: AuditSink = { record: async () => undefined };
  const ruleCalls: Array<Array<{ id: string; version: number }>> = [];
  const deps = {
    backend, composer, calculations: calculations(), providers: fakeResolver(provider), quota: fakeQuota(),
    clock: { now: () => new Date('2026-12-10T15:00:00.000Z') }, audit,
    actorNames: async (ids: readonly string[]) => new Map(ids.map((id) => [id, id === 'admin-1' ? 'Ana Admin SINTETICO' : id === 'financeiro-1' ? 'fin@exemplo.test' : null])),
    ruleSources: { async sources(_tx: unknown, _scope: unknown, rules: Array<{ id: string; version: number }>) {
      ruleCalls.push(rules);
      return new Map(rules.filter((rule) => rule.id === 'regra-sintetico').map((rule) => [`${rule.id}@${rule.version}`, CATALOG_SOURCE]));
    } },
  };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalDocuments: deps, ...extra } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const send = async (actor: AccessTestMember, method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const response = await sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
    return { status: response.statusCode, body: JSON.parse(response.body) as { data: DetailData; error?: { code: string } } };
  };
  let seq = 0;
  const issue = async (actor: AccessTestMember = 'admin-1') => {
    seq += 1;
    const response = await send(actor, 'POST', BASE, {
      idempotencyKey: `chave-srv-telas-detalhe-${seq}-sintetico`, previewHash: composer.previewHash(), type: 'nfe', establishmentId: SINTETICO_EST,
      manualOperationId: `77777777-7777-4777-8777-77777777${String(seq).padStart(4, '0')}`,
      manual: { factDate: '2026-12-10', recipientPartyId: null, items: [{ itemId: '1', description: 'Produto SINTETICO', quantity: '1.0000', unitPriceCents: 10_000, productId: null }] },
    });
    expect(response.status).toBe(201);
    return response.body.data.document;
  };
  return { backend, provider, send, issue, ruleCalls };
}

describe('F4-SRV-TELAS C1: impostos por item com a fonte, do snapshot do cálculo', () => {
  it('GET /:id/calculation devolve itens, linhas, totais e a fonte de cada regra (catálogo, desconhecida)', async () => {
    const fixture = await buildFixture();
    const document = await fixture.issue();
    const response = await fixture.send('admin-1', 'GET', `${BASE}/${document.id}/calculation`);
    expect(response.status).toBe(200);
    const calculation = response.body.data.calculation;
    expect(calculation.id).toBe(document.calculationId);
    expect(calculation.items).toEqual([{
      // FIX-O13 (item 6): o compositor SINTETICO não grava a descrição do item no cálculo → null (a tela mostra "Item 1").
      itemId: '1', description: null, cfop: null,
      taxes: [{ taxKind: 'icms', cst: '00', baseCents: 10_000, ratePpm: 180_000, amountCents: 1_800, informative: false, withheld: false,
        rule: 'regra-sintetico@v1', source: CATALOG_SOURCE }],
    }]);
    expect(calculation.totals).toEqual({ icms: { amountCents: 1_800 } });
    expect(calculation.rules).toEqual([{ id: 'regra-sintetico', version: 1, source: CATALOG_SOURCE }]);
    expect(fixture.ruleCalls).toEqual([[{ id: 'regra-sintetico', version: 1 }]]);
  });

  it('mesma permissão e escopo da nota: atendente 403 antes de ler; nota de outra pessoa para "só os seus" → 404', async () => {
    const fixture = await buildFixture();
    const document = await fixture.issue();
    expect((await fixture.send('atendente-1', 'GET', `${BASE}/${document.id}/calculation`)).status).toBe(403);
    expect((await fixture.send('vendedor-1', 'GET', `${BASE}/${document.id}/calculation`)).status).toBe(404);
    expect(Object.keys(fiscalDocumentsRouteAccess.routes)).toContain('GET /api/fiscal/v2/documents/:id/calculation');
  });
});

describe('F4-SRV-TELAS C2/C3: quem fez cada evento e o protocolo do cancelamento', () => {
  it('evento de pessoa traz o nome de exibição; e-mail como nome, pessoa sem nome e sistema não mostram nome', async () => {
    const fixture = await buildFixture();
    const document = await fixture.issue();
    await fixture.backend.transaction(SCOPE, (tx) => fixture.backend.repository.appendEvent(tx, SCOPE, {
      documentId: document.id, kind: 'consulta', result: 'sucesso', statusBefore: 'autorizada', statusAfter: 'autorizada', protocol: null, providerStatus: 'autorizado',
      httpStatus: 200, errorCode: null, message: null, actorId: 'sistema:reconsulta-fiscal', actorKind: 'sistema', occurredAt: '2026-12-10T15:05:00.000Z',
    }));
    await fixture.backend.transaction(SCOPE, (tx) => fixture.backend.repository.appendEvent(tx, SCOPE, {
      documentId: document.id, kind: 'consulta', result: 'sucesso', statusBefore: 'autorizada', statusAfter: 'autorizada', protocol: null, providerStatus: 'autorizado',
      httpStatus: 200, errorCode: null, message: null, actorId: 'financeiro-1', actorKind: 'pessoa', occurredAt: '2026-12-10T15:06:00.000Z',
    }));
    const response = await fixture.send('admin-1', 'GET', `${BASE}/${document.id}`);
    expect(response.status).toBe(200);
    const names = response.body.data.document.timeline.map((event) => [event.actorId, event.actorName]);
    expect(names).toEqual(expect.arrayContaining([['admin-1', 'Ana Admin SINTETICO'], ['sistema:reconsulta-fiscal', null], ['financeiro-1', null]]));
    expect(response.body.data.document.cancellationProtocol).toBeNull();
  });

  it('nota cancelada mostra o protocolo do evento de cancelamento', async () => {
    const fixture = await buildFixture();
    const document = await fixture.issue();
    const row = fixture.backend.memory.documents().find((item) => item.id === document.id)!;
    fixture.backend.memory.put({ ...row, status: 'cancelada', cancelledAt: '2026-12-10T16:00:00.000Z' });
    await fixture.backend.transaction(SCOPE, (tx) => fixture.backend.repository.appendEvent(tx, SCOPE, {
      documentId: document.id, kind: 'cancelamento', result: 'sucesso', statusBefore: 'cancelamento_pendente', statusAfter: 'cancelada', protocol: '135260000009999',
      providerStatus: 'cancelado', httpStatus: 200, errorCode: null, message: null, actorId: 'admin-1', actorKind: 'pessoa', occurredAt: '2026-12-10T16:00:00.000Z',
    }));
    const response = await fixture.send('admin-1', 'GET', `${BASE}/${document.id}`);
    expect(response.body.data.document.cancellationProtocol).toBe('135260000009999');
  });
});

describe('F4-SRV-TELAS C4: capacidades por modelo do emissor que atende o estabelecimento', () => {
  const caps = (overrides: Partial<ProviderCapabilities['byModel']>, types: ProviderCapabilities['documentTypes']): ProviderCapabilities => ({
    documentTypes: types, cancel: true, correctionLetter: true, voidNumbers: true, manifest: false, receivedDistribution: false, contingency: 'manual', webhook: true,
    byModel: overrides,
  });
  const onb = { capabilities: () => caps({
    nfe: { events: ['cancelamento', 'carta_correcao'], voidNumbers: { available: true, until: null }, received: true, contingency: [], pdf: true },
    nfse: { events: ['cancelamento'], voidNumbers: { available: false, until: null }, received: false, contingency: [], pdf: true },
  }, ['nfe', 'nfse']) } as unknown as FiscalProviderClientV2;
  const focus = { capabilities: () => caps({
    nfse: { events: [], voidNumbers: { available: false, until: null }, received: false, contingency: [], pdf: false },
  }, ['nfse']) } as unknown as FiscalProviderClientV2;
  const providers = { get: (id: string) => (id === 'focus_nfe' ? focus : onb), isSimulator: () => true };
  const profiles = { current: async () => ({ fiscalProviderOverride: 'focus_nfe' as const, fiscalProviderModels: ['nfse' as const], emissionEnvironment: 'homologacao' as const }) };

  it('com estabelecimento: NF-e pelo open_notas_br (carta de correção, cancelamento, PDF); NFS-e pela ponte da Focus', async () => {
    const fixture = await buildFixture({ fiscalModels: { providers, profiles } });
    const response = await fixture.send('admin-1', 'GET', `/api/fiscal/v2/models?establishmentId=${SINTETICO_EST}`);
    expect(response.status).toBe(200);
    const byModel = new Map(response.body.data.items.map((item) => [item.model, item]));
    expect(byModel.get('nfe')).toMatchObject({ issuer: { id: 'open_notas_br', simulated: true },
      actions: { cancel: true, correctionLetter: true, voidNumbers: true, pdf: true, eventXml: true } });
    expect(byModel.get('nfse')).toMatchObject({ issuer: { id: 'focus_nfe', simulated: true },
      actions: { cancel: false, correctionLetter: false, voidNumbers: false, pdf: false, eventXml: false } });
    expect(byModel.get('nf3e')).toMatchObject({ issuer: null, actions: null });
  });
});

describe('F4-SRV-TELAS C5: prévia do cancelamento diz se dá para desfazer', () => {
  it('reversible = false com a frase do servidor', async () => {
    const fixture = await buildFixture();
    const document = await fixture.issue();
    const service = new FiscalCancellationService({ backend: fixture.backend, providers: fakeResolver(fixture.provider), clock: { now: () => new Date('2026-12-10T15:30:00.000Z') } });
    const ctx: FiscalActorContext = { ...SCOPE, actorId: 'admin-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    const preview = await service.preview(ctx, document.id);
    expect(preview.reversible).toBe(false);
    expect(preview.reversibility).toMatch(/não pode ser desfeito/u);
  });
});
