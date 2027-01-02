import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { fiscalPreviewRouteAccess } from '../api/src/access-control/route-inventory/f4-previa-fiscal.js';
import { ROUTE_ACCESS_FRAGMENTS, mergeRouteAccessFragments } from '../api/src/access-control/route-inventory/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { registerFiscalPreviewRoutes } from '../api/src/plugins/fiscal-preview.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { createTaxFiscalDocumentComposer, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { FakeFiscalProvider, calculations, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { catalogRepository, fakePreviewContext, MATRIZ, officialCodeLookup, OPERATION_ID, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';
import type { ScenarioRule } from './helpers/fiscal-cenarios.js';

/*
 * F4-C5: API de prévia e simulação de impostos no app de teste (sem banco): catálogo nacional + reforma reais, tabelas
 * oficiais de códigos, contexto em memória e regra interna de ICMS SINTETICO. Pipeline: sessão → empresa da sessão →
 * RBAC → perfil (403 ANTES do corpo) → zod (400) → serviço (nada gravado) → resposta.
 *   POST /api/fiscal/preview      notas fiscais: criar (quem emite vê a prévia antes de emitir)
 *   POST /api/fiscal/simulation   configurações fiscais: ver (o contador confere as regras com itens soltos)
 * Enquanto app.ts não registra o plugin (junção do coordenador), o teste o registra no app de teste. Dados SINTETICOS.
 */
const OWNER = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const ICMS_SP: ScenarioRule = { id: 'empresa.icms.interna.sp.SINTETICO', sintetico: true, taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180000 };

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

async function buildFixture(options: { empty?: boolean; rules?: boolean } = {}) {
  let current = new Date('2026-12-20T12:00:00.000Z');
  const clock = { now: () => new Date(current.getTime()) };
  const repository = catalogRepository();
  if (options.rules !== false) recordScenarioRules(repository, [ICMS_SP], OWNER);
  const context = fakePreviewContext({}, ACCESS_TEST_COMPANY);
  const service = new FiscalPreviewService({ context, resolver: resolverOf(repository, '2026-12-31T23:00:00.000Z'), codes: () => officialCodeLookup(), clock });
  // Emissão (D4) com o compositor REAL da C5 sobre a mesma prévia; provedor e cota falsos, sem rede.
  const provider = new FakeFiscalProvider();
  const audit: AuditSink = { record: async () => {} };
  const fiscalDocuments = { backend: inMemoryFiscalIssuanceBackend(), composer: createTaxFiscalDocumentComposer(service), calculations: calculations(),
    providers: fakeResolver(provider), quota: fakeQuota(), clock, audit };
  const app = await buildTestApp({}, { ...accessTestMemberData(), fiscalPreview: { service, clock }, fiscalDocuments } as Parameters<typeof buildTestApp>[1]);
  if (!app.app.routePolicyInventory.some((route) => route.path === '/api/fiscal/preview')) {
    await registerFiscalPreviewRoutes(app.app, { service, clock });
  }
  await app.app.ready();
  vi.spyOn(app.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => app.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(app.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: app.app, context, provider, send, advance: (iso: string) => { current = new Date(iso); } };
}

const PREVIEW = '/api/fiscal/preview';
const SIMULATION = '/api/fiscal/simulation';
const data = (response: { body: string }) => JSON.parse(response.body).data;
const body = (overrides: Record<string, unknown> = {}) => ({
  establishmentId: MATRIZ, type: 'nfe', purpose: 'normal', factDate: '2026-12-10',
  draft: {
    operationRuleId: OPERATION_ID,
    recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false },
    items: [{ itemId: 'mesa', description: 'Mesa de madeira SINTETICO', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: null,
      indOp: null, quantity: '1', unitCents: 100000, selectiveTaxTrigger: false }],
  },
  ...overrides,
});

describe('F4-C5: inventário de acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f4-previa-fiscal e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(fiscalPreviewRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && (route.path === PREVIEW || route.path === SIMULATION))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(fiscalPreviewRouteAccess.name).toBe('f4-previa-fiscal');
    expect(fiscalPreviewRouteAccess.routes[`POST ${PREVIEW}`]).toMatchObject({ kind: 'profile', checks: [['fiscal', 'create']] });
    expect(fiscalPreviewRouteAccess.routes[`POST ${SIMULATION}`]).toMatchObject({ kind: 'profile', checks: [['fiscal_setup', 'view']] });
  });

  it('o fragmento não colide com nenhuma rota do inventário (antes ou depois da junção)', () => {
    const joined = ROUTE_ACCESS_FRAGMENTS.some((fragment) => fragment.name === fiscalPreviewRouteAccess.name);
    const base = joined
      ? Object.fromEntries(Object.entries(ROUTE_ACCESS_INVENTORY).filter(([route]) => !(route in fiscalPreviewRouteAccess.routes)))
      : { ...ROUTE_ACCESS_INVENTORY };
    expect(() => mergeRouteAccessFragments(base, [fiscalPreviewRouteAccess])).not.toThrow();
  });

  it('perfil sem a ação recebe 403 antes de ler o corpo', async () => {
    const { send, context } = await buildFixture({ empty: true });
    for (const url of [PREVIEW, SIMULATION]) {
      const response = await send('admin-1', 'POST', url, { campoQueNaoExiste: true });
      expect(response.statusCode, url).toBe(403);
      expect(errorCode(response.body) ?? '').toMatch(/^ACCESS_/u);
    }
    expect(context.state.calls).toBe(0);
  });

  it('vendedor (só ver notas) e contador (não emite) não abrem a prévia de emissão; contador simula; financeiro faz os dois', async () => {
    const { send } = await buildFixture();
    expect((await send('vendedor-1', 'POST', PREVIEW, body())).statusCode).toBe(403);
    expect((await send('vendedor-1', 'POST', SIMULATION, body())).statusCode).toBe(403);
    expect((await send('contador-1', 'POST', PREVIEW, body())).statusCode).toBe(403);
    expect((await send('contador-1', 'POST', SIMULATION, body())).statusCode).toBe(200);
    expect((await send('financeiro-1', 'POST', PREVIEW, body())).statusCode).toBe(200);
    expect((await send('financeiro-1', 'POST', SIMULATION, body())).statusCode).toBe(200);
  });
});

describe('F4-C5: prévia e simulação', () => {
  it('devolve o cálculo, por item a regra que decidiu e a fonte, e o previewHash', async () => {
    const { send } = await buildFixture();
    const response = await send('financeiro-1', 'POST', PREVIEW, body());
    expect(response.statusCode, response.body).toBe(200);
    const preview = data(response).preview;
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(preview.result.totals.documentCents).toBe(100000);
    const pis = preview.items[0].taxes.find((tax: { taxKind: string }) => tax.taxKind === 'pis');
    expect(pis).toMatchObject({ baseCents: 82000, amountCents: 533, rule: 'nacional.pis.cumulativo.lucro-presumido@v1', source: { kind: 'catalogo', status: 'oficial' } });
    expect(pis.source.label).toContain('Lei nº 9.715');
    expect(preview.input).toBeUndefined();
  });

  it('mesmo previewHash para a mesma entrada (outro instante); outra entrada, outro hash', async () => {
    const { send, advance } = await buildFixture();
    const first = data(await send('financeiro-1', 'POST', PREVIEW, body())).preview.previewHash;
    advance('2026-12-21T08:00:00.000Z');
    expect(data(await send('financeiro-1', 'POST', PREVIEW, body())).preview.previewHash).toBe(first);
    const other = body();
    (other.draft as { items: Array<{ unitCents: number }> }).items[0]!.unitCents = 100100;
    expect(data(await send('financeiro-1', 'POST', PREVIEW, other)).preview.previewHash).not.toBe(first);
  });

  it('422 com a lista do que falta quando a regra não existe', async () => {
    const { send } = await buildFixture({ rules: false });
    const response = await send('financeiro-1', 'POST', PREVIEW, body());
    expect(response.statusCode).toBe(422);
    const parsed = JSON.parse(response.body);
    expect(parsed.error.code).toBe('TAX_CALCULATION_GAPS');
    expect(parsed.error.details.gaps).toEqual([expect.objectContaining({ itemId: 'mesa', taxKind: 'icms' })]);
    expect(parsed.error.details.items[0].missing[0]).toContain('Cadastre a alíquota interna de ICMS de SP');
  });

  it('simulação aceita knownAt do passado (recálculo) e recusa o do futuro', async () => {
    const { send } = await buildFixture();
    const past = await send('contador-1', 'POST', SIMULATION, body({ knownAt: '2026-12-15T00:00:00.000Z' }));
    expect(past.statusCode, past.body).toBe(200);
    expect(data(past).simulation.knownAt).toBe('2026-12-15T00:00:00.000Z');
    const future = await send('contador-1', 'POST', SIMULATION, body({ knownAt: '2027-06-01T00:00:00.000Z' }));
    expect(future.statusCode).toBe(422);
    expect(errorCode(future.body)).toBe('TAX_KNOWN_AT_IN_FUTURE');
  });

  it('400 com campo desconhecido, valor com vírgula ou modelo sem motor', async () => {
    const { send } = await buildFixture();
    expect((await send('financeiro-1', 'POST', PREVIEW, { ...body(), campoQueNaoExiste: 1 })).statusCode).toBe(400);
    const float = body();
    (float.draft as { items: Array<Record<string, unknown>> }).items[0]!.unitCents = 1000.5;
    expect((await send('financeiro-1', 'POST', PREVIEW, float)).statusCode).toBe(400);
    expect((await send('financeiro-1', 'POST', PREVIEW, body({ knownAt: '2026-12-15T00:00:00.000Z' }))).statusCode).toBe(400);
    const cte = await send('financeiro-1', 'POST', PREVIEW, body({ type: 'cte' }));
    expect(cte.statusCode).toBe(400);
  });
});

describe('F4-C5: da prévia à emissão (compositor ligado à D4)', () => {
  const issueBody = (previewHash: string, draft: unknown, operation: string) => ({
    idempotencyKey: `chave-c5-emissao-${operation.slice(-4)}-sintetico`, previewHash, type: 'nfe', establishmentId: MATRIZ, manualOperationId: operation,
    manual: { factDate: '2026-12-10', recipientPartyId: null, items: [{ itemId: 'mesa', description: 'Mesa SINTETICO', quantity: '1', unitPriceCents: 100000, productId: null }],
      fiscal: draft },
  });

  it('prévia → emitir com o previewHash: a nota sai com os totais do cálculo e o corpo do provedor em centavos; venda mudada → 409', async () => {
    const { send, provider } = await buildFixture();
    const previewed = data(await send('financeiro-1', 'POST', PREVIEW, body())).preview;
    const issued = await send('financeiro-1', 'POST', '/api/fiscal/v2/documents', issueBody(previewed.previewHash, body().draft, '55555555-5555-4555-8555-555555555551'));
    expect(issued.statusCode, issued.body).toBe(201);
    expect(data(issued).document).toMatchObject({ previewHash: previewed.previewHash, totals: { documentCents: 100000, withheldCents: 0, expectedNetCents: 100000 } });
    expect(provider.issued[0]!.document).toMatchObject({ formato: 'dz23-documento-fiscal/1', totais: { documentoCents: 100000 } });

    const changed = body().draft as { items: Array<{ unitCents: number }> };
    changed.items[0]!.unitCents = 90000;
    const stale = await send('financeiro-1', 'POST', '/api/fiscal/v2/documents', issueBody(previewed.previewHash, changed, '55555555-5555-4555-8555-555555555552'));
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale.body)).toBe('FISCAL_PREVIEW_STALE');

    const missing = await send('financeiro-1', 'POST', '/api/fiscal/v2/documents', issueBody(previewed.previewHash, undefined, '55555555-5555-4555-8555-555555555553'));
    expect(missing.statusCode).toBe(422);
    expect(errorCode(missing.body)).toBe('FISCAL_CALCULATION_DRAFT_MISSING');
  });
});
