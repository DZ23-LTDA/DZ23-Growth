import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { assertDceRoleCredentialed, dceRoleStatus, liveDceRoleCapabilities } from '../api/src/fiscal/dce/dce-capabilities.js';
import { createDceFiscalDocumentComposer } from '../api/src/fiscal/dce/dce-composer.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { fiscalIssuanceRouting } from '../api/src/fiscal/issuance/origin-routing.js';
import { createMdfeDocumentComposer, createMdfeOriginReader, previewMdfeIssue } from '../api/src/fiscal/manifest/index.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { EMITTER_UNAVAILABLE } from '../api/src/fiscal/providers/capability-error-code.js';
import { CarrierSettingsService, inMemoryCarrierSettingsStore, liveOpenNotasRntrc } from '../api/src/fiscal/transport/carrier-settings.js';
import { TransportServiceService, createCteDocumentComposer, createCteOriginReader } from '../api/src/fiscal/transport/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { CNPJ_SINTETICO, clone, documentoV2 } from './fixtures/open-notas/documentos-v2.js';
import { declarationInput, dceHarness } from './helpers/dce-harness.js';
import { FakeFiscalProvider, calculations, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import {
  COMPANY_A as MANIFEST_COMPANY_A, EST_A as MANIFEST_EST_A, TENANT as MANIFEST_TENANT, manifestCtx, manifestSeed, mdfeHarness, prestadorInput, seedFleet,
} from './helpers/manifest-fixtures.js';
import { COMPANY_A, EST_A, TENANT, actor, cargaInput, syntheticTransportTax, transportBackend, transportSeed } from './helpers/transport-fixtures.js';

import type { FiscalOriginSnapshot } from '../api/src/fiscal/issuance/index.js';
import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * F4-FIX-O16 (itens 1 e 2): "o emissor não declarou" e "não consegui falar com o emissor" deixam de ser a mesma coisa.
 * - Leitura das capacidades (RNTRC do transportador; papéis da DC-e) que falha = INDISPONÍVEL, não "não declarado".
 * - Falha fechada continua: indisponível bloqueia o CT-e/MDF-e de prestador e a DC-e, mas com mensagem própria em português
 *   ("não foi possível confirmar agora"; "tente de novo em instantes"; "nada foi enviado") e código próprio.
 * - A regra da Focus não muda.
 * - Replay idempotente da emissão devolve o resultado gravado SEM perguntar ao emissor (nem com ele fora do ar).
 * Dados SINTETICOS; nenhuma rede real (a porta 9 do 127.0.0.1 não responde).
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'empresa-o16' };
const OFFLINE_CTX: ProviderContext = {
  tenantId: SCOPE.tenantId, companyId: SCOPE.companyId, establishmentId: 'estab-o16', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao',
  credential: { apiKey: 'onb-SINTETICO-o16-fora-do-ar-0001' },
};
const offlineRouter = () => ({
  forIssue: vi.fn(async () => ({ providerId: 'open_notas_br' as const, client: new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:9' }), context: OFFLINE_CTX })),
});
const refusingRouter = () => ({ forIssue: async () => { throw Object.assign(new Error('desligado'), { code: 'FISCAL_PROVIDER_NOT_CONNECTED' }); } });

const codeOf = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string }) => error.code);
const failureOf = (promise: Promise<unknown>) => promise.then(() => null, (error: { code?: string; message: string; statusCode?: number }) => error);

function expectUnavailableMessage(message: string | undefined) {
  expect(message).toMatch(/Não foi possível confirmar agora com o emissor fiscal/u);
  expect(message).toMatch(/[Tt]ente de novo em instantes/u);
  expect(message).toContain('Nada foi enviado.');
  expect(message).not.toMatch(/suporte do emissor/u);
  expect(message).not.toMatch(/[Cc]redenciamento da DC-e pendente/u);
}

describe('FIX-O16 (1): leitores das capacidades separam "não declarado" de "indisponível"', () => {
  it('RNTRC: emissor fora do ar ou roteador que recusa = indisponível (com aviso no log só com o código)', async () => {
    const warnings: Array<{ code: string }> = [];
    const warn = (payload: { code: string }) => { warnings.push(payload); };
    expect(await liveOpenNotasRntrc(offlineRouter(), { warn })(SCOPE, 'estab-o16', 'cte')).toBe(EMITTER_UNAVAILABLE);
    expect(await liveOpenNotasRntrc(refusingRouter(), { warn })(SCOPE, 'estab-o16', 'mdfe')).toBe(EMITTER_UNAVAILABLE);
    expect(warnings).toHaveLength(2);
    expect(JSON.stringify(warnings)).not.toContain('onb-SINTETICO');
  });

  it('RNTRC: outro emissor (Focus) continua "não" (não é indisponibilidade)', async () => {
    const focus = { forIssue: async () => ({ providerId: 'focus_nfe', client: {}, context: {} }) };
    expect(await liveOpenNotasRntrc(focus)(SCOPE, 'estab-o16', 'cte')).toBe(false);
  });

  it('DC-e: leitura dos papéis que falha = indisponível; emissor que não informa = pendente (null)', async () => {
    expect(await liveDceRoleCapabilities(refusingRouter()).rolesFor(SCOPE, 'estab-o16')).toBe(EMITTER_UNAVAILABLE);
    expect(await liveDceRoleCapabilities(offlineRouter()).rolesFor(SCOPE, 'estab-o16')).toBe(EMITTER_UNAVAILABLE);
    const silent = { forIssue: async () => ({ providerId: 'open_notas_br', client: { loadCapabilities: async () => ({}) }, context: {} }) };
    expect(await liveDceRoleCapabilities(silent).rolesFor(SCOPE, 'estab-o16')).toBeNull();
    const unavailable = { rolesFor: async () => EMITTER_UNAVAILABLE };
    expect(await dceRoleStatus(unavailable, SCOPE, 'estab-o16', 'proprio')).toBe(EMITTER_UNAVAILABLE);
  });

  it('DC-e: indisponível → DCE_EMITTER_UNAVAILABLE (409) com a mensagem própria; pendente continua FISCAL_CAPABILITY_UNAVAILABLE', async () => {
    const unavailable = await failureOf(assertDceRoleCredentialed({ rolesFor: async () => EMITTER_UNAVAILABLE }, SCOPE, 'estab-o16', 'proprio'));
    expect(unavailable?.code).toBe('DCE_EMITTER_UNAVAILABLE');
    expect(unavailable?.statusCode).toBe(409);
    expectUnavailableMessage(unavailable?.message);
    expect(await codeOf(assertDceRoleCredentialed({ rolesFor: async () => null }, SCOPE, 'estab-o16', 'proprio'))).toBe('FISCAL_CAPABILITY_UNAVAILABLE');
  });
});

describe('FIX-O16 (1): CT-e — indisponível bloqueia com mensagem própria; a Focus não muda', () => {
  const scope = { tenantId: TENANT, companyId: COMPANY_A };
  const knownAt = new Date('2026-12-12T15:00:00.000Z');
  let seq = 0;
  async function origin(carrier: { rntrcConfigured: boolean; rntrcRegistered?: boolean } = { rntrcConfigured: false }): Promise<FiscalOriginSnapshot> {
    const backend = transportBackend(transportSeed({ carrier: { [EST_A]: { ...carrier, osRegistrationConfigured: true } } }));
    const svc = new TransportServiceService({ backend, clock: { now: () => knownAt } });
    const { service } = await svc.create(actor(), { ...cargaInput(), idempotencyKey: `chave-fix-o16-cte-${++seq}-SINTETICO` });
    return createCteOriginReader(backend.repository).read(undefined, scope, { kind: 'prestacao_transporte', id: service.id }, { actorId: 'financeiro-1' });
  }
  const input = (snapshot: FiscalOriginSnapshot, preflight?: { openNotasRntrcConfigured?: boolean | typeof EMITTER_UNAVAILABLE }) => ({
    scope, actorId: 'financeiro-1', origin: snapshot, type: 'cte' as const, purpose: 'normal' as const, establishmentId: EST_A, knownAt, ...(preflight ? { preflight } : {}),
  });
  const unavailableEmitter = () => ({ providerFor: vi.fn(async () => 'open_notas_br' as const), openNotasRntrcConfigured: vi.fn(async () => EMITTER_UNAVAILABLE) });

  it('emissor indisponível (lido na hora) → 409 FISCAL_TRANSPORT_EMITTER_UNAVAILABLE com "não foi possível confirmar agora"', async () => {
    const failure = await failureOf(createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter: unavailableEmitter() }).compose(undefined, input(await origin())));
    expect(failure?.code).toBe('FISCAL_TRANSPORT_EMITTER_UNAVAILABLE');
    expect(failure?.statusCode).toBe(409);
    expectUnavailableMessage(failure?.message);
  });

  it('preflight devolve "indisponível" e a composição recusa com o código próprio sem perguntar de novo', async () => {
    const emitter = unavailableEmitter();
    const composer = createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter });
    expect(await composer.preflight?.(scope, { type: 'cte', establishmentId: EST_A })).toEqual({ openNotasRntrcConfigured: EMITTER_UNAVAILABLE });
    emitter.openNotasRntrcConfigured.mockClear();
    expect(await codeOf(composer.compose(undefined, input(await origin(), { openNotasRntrcConfigured: EMITTER_UNAVAILABLE })))).toBe('FISCAL_TRANSPORT_EMITTER_UNAVAILABLE');
    expect(emitter.openNotasRntrcConfigured).not.toHaveBeenCalled();
  });

  it('não declarado continua FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED; pela Focus nada muda', async () => {
    const notDeclared = { providerFor: async () => 'open_notas_br' as const, openNotasRntrcConfigured: async () => false };
    expect(await codeOf(createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter: notDeclared }).compose(undefined, input(await origin()))))
      .toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
    const focus = { providerFor: vi.fn(async () => 'focus_nfe' as const), openNotasRntrcConfigured: vi.fn(async () => EMITTER_UNAVAILABLE) };
    expect(await codeOf(createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter: focus }).compose(undefined, input(await origin()))))
      .toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
    expect(await codeOf(createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter: focus }).compose(undefined, input(await origin({ rntrcConfigured: false, rntrcRegistered: true })))))
      .toBe('ok');
    expect(focus.openNotasRntrcConfigured).not.toHaveBeenCalled();
  });
});

describe('FIX-O16 (1): MDF-e de prestador — indisponível bloqueia com mensagem própria (prévia e emissão)', () => {
  const scope = { tenantId: MANIFEST_TENANT, companyId: MANIFEST_COMPANY_A };
  async function prestador() {
    const harness = mdfeHarness({ seed: manifestSeed({ carrier: { [MANIFEST_EST_A]: { rntrcConfigured: false } } }) });
    const fleet = await seedFleet(harness.manifests);
    const { manifest } = await harness.service.create(manifestCtx(), {
      ...prestadorInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id, trailer: fleet.trailer.id }), idempotencyKey: `manifesto-fix-o16-${Math.random()}-SINTETICO`,
    });
    return { harness, manifest };
  }
  const emitter = { providerFor: async () => 'open_notas_br' as const, openNotasRntrcConfigured: async () => EMITTER_UNAVAILABLE };

  it('prévia: indisponível → 409 MDFE_EMITTER_UNAVAILABLE com "não foi possível confirmar agora"', async () => {
    const { harness, manifest } = await prestador();
    const failure = await failureOf(previewMdfeIssue(harness.manifests, manifestCtx(), manifest.id, { emitter }));
    expect(failure?.code).toBe('MDFE_EMITTER_UNAVAILABLE');
    expect(failure?.statusCode).toBe(409);
    expectUnavailableMessage(failure?.message);
  });

  it('emissão: preflight "indisponível" → MDFE_EMITTER_UNAVAILABLE', async () => {
    const { harness, manifest } = await prestador();
    const composer = createMdfeDocumentComposer({ emitter });
    expect(await composer.preflight?.(scope, { type: 'mdfe', establishmentId: MANIFEST_EST_A })).toEqual({ openNotasRntrcConfigured: EMITTER_UNAVAILABLE });
    const origin = await createMdfeOriginReader(harness.manifests).read(undefined, scope, { kind: 'manifesto', id: manifest.id }, { actorId: 'x' });
    await expect(composer.compose(undefined, {
      scope, actorId: 'x', origin, type: 'mdfe', purpose: 'normal', establishmentId: MANIFEST_EST_A, knownAt: new Date('2026-12-12T15:00:00.000Z'),
      preflight: { openNotasRntrcConfigured: EMITTER_UNAVAILABLE },
    } as Parameters<typeof composer.compose>[1])).rejects.toMatchObject({ code: 'MDFE_EMITTER_UNAVAILABLE' });
  });
});

describe('FIX-O16 (1): DC-e — prévia e emissão separam indisponível de credenciamento pendente', () => {
  it('prévia com o emissor fora do ar: role.emitterUnavailable, sem passo de credenciamento, e não oferece emitir', async () => {
    const { service, actor: dceActor } = dceHarness({ capabilities: { rolesFor: async () => EMITTER_UNAVAILABLE } });
    const created = await service.create(dceActor(), declarationInput());
    const preview = await service.preview(dceActor(), created.id);
    expect(preview.canEmit).toBe(false);
    expect(preview.role).toMatchObject({ credentialed: null, emitterUnavailable: true, step: null });
  });

  it('prévia com o papel pendente: emitterUnavailable false e o passo do credenciamento como antes', async () => {
    const { service, actor: dceActor } = dceHarness({ capabilities: { rolesFor: async () => null } });
    const created = await service.create(dceActor(), declarationInput());
    const preview = await service.preview(dceActor(), created.id);
    expect(preview.role).toMatchObject({ credentialed: null, emitterUnavailable: false, step: expect.any(String) });
  });

  it('emissão: preflight "indisponível" → DCE_EMITTER_UNAVAILABLE', async () => {
    const composer = createDceFiscalDocumentComposer({ capabilities: { rolesFor: async () => EMITTER_UNAVAILABLE }, environment: { environmentFor: async () => 'simulacao' } });
    expect(await composer.preflight?.(SCOPE, { type: 'dce', establishmentId: 'estab-o16' })).toEqual({ dceRoles: EMITTER_UNAVAILABLE });
  });
});

describe('FIX-O16 (1): tela do transportador — indisponível ≠ não declarado', () => {
  const scope = { tenantId: 't', companyId: 'c' };
  const ESTAB = '0a000000-0000-4000-8000-0000000016a1';

  it('leitor indisponível → rntrcConfiguredAtEmitter false e rntrcEmitterUnavailable true; declarado/não → false', async () => {
    const store = inMemoryCarrierSettingsStore();
    store.seedEstablishment(scope, ESTAB);
    expect(await new CarrierSettingsService(store, { emitterRntrc: async () => EMITTER_UNAVAILABLE }).view(scope, ESTAB))
      .toMatchObject({ rntrcConfiguredAtEmitter: false, rntrcEmitterUnavailable: true });
    expect(await new CarrierSettingsService(store, { emitterRntrc: async () => false }).view(scope, ESTAB))
      .toMatchObject({ rntrcConfiguredAtEmitter: false, rntrcEmitterUnavailable: false });
    expect(await new CarrierSettingsService(store, { emitterRntrc: async () => true }).view(scope, ESTAB))
      .toMatchObject({ rntrcConfiguredAtEmitter: true, rntrcEmitterUnavailable: false });
    expect(await new CarrierSettingsService(store).view(scope, ESTAB)).toMatchObject({ rntrcConfiguredAtEmitter: false, rntrcEmitterUnavailable: false });
  });
});

describe('FIX-O16 (6): simulador do emissor', () => {
  type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- corpo do provedor: forma livre
  const MATRIZ = '12345678000195';
  const OUTRO_TENANT_MESMA_RAIZ = '12345678000276';
  const KEY_A = 'onb-SINTETICO-o16-sim-a-0001';
  const KEY_B = 'onb-SINTETICO-o16-sim-b-0002';
  let simulator: OpenNotasSimulator;
  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: KEY_A, cnpj: MATRIZ }, { apiKey: KEY_B, cnpj: OUTRO_TENANT_MESMA_RAIZ }], slowDelayMs: 0 });
  });
  afterAll(async () => { await simulator.close(); });
  const declared = async (apiKey: string) => {
    const body = await (await fetch(`${simulator.url}/v2/capacidades`, { headers: { 'X-API-Key': apiKey } })).json() as { transportador?: { rntrcConfigurado?: Record<string, unknown> } };
    return body.transportador?.rntrcConfigurado ?? {};
  };

  it('setRntrcConfigured casa o CNPJ completo: outro tenant com a mesma raiz não é tocado; CNPJ desconhecido é recusado', async () => {
    simulator.setRntrcConfigured(MATRIZ, true);
    expect(await declared(KEY_A)).toEqual({ [MATRIZ]: true });
    expect(await declared(KEY_B)).toEqual({});
    expect(() => simulator.setRntrcConfigured('12345678999999', true)).toThrow('OPEN_NOTAS_SIMULATOR_UNKNOWN_CNPJ');
    simulator.setRntrcConfigured(MATRIZ, false);
    expect(await declared(KEY_A)).toEqual({});
  });

  it('documento com o município do emitente fora da tabela do IBGE é recusado, a UF da chave não vira 52', async () => {
    // R27-B0: o contrato exige o nome do município, que o DZ23 tira da tabela do IBGE; 9900001 não existe.
    const document = clone(documentoV2('mdfe', { cnpj: MATRIZ })) as Json;
    delete document.documento.ide.cUF;
    document.emitente.enderEmit.cMun = '9900001';
    const ctx: ProviderContext = { tenantId: 't-o16', companyId: 'c-o16', establishmentId: 'e-o16', emitterCnpj: MATRIZ, environment: 'simulacao', credential: { apiKey: KEY_A, baseUrl: simulator.url } };
    const outcome = await new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url })
      .issue(ctx, { type: 'mdfe', reference: 'O16SEMUFSINT'.padEnd(32, 'X'), document })
      .then((result) => ({ result }), (error: unknown) => ({ error }));
    expect('error' in outcome).toBe(true);
    expect(JSON.stringify(outcome)).toMatch(/PEDIDO_INVALIDO/u);
    // Com o ide.cUF do leiaute, o mesmo documento sai autorizado com a UF informada.
    const ok = await new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url })
      .issue(ctx, { type: 'mdfe', reference: 'O16COMUFSINT'.padEnd(32, 'X'), document: clone(documentoV2('mdfe', { cnpj: MATRIZ })) });
    expect(ok.status).toBe('autorizada');
    expect(ok.accessKey?.slice(0, 2)).toBe('52');
  });
});
describe('FIX-O16 (2): replay idempotente da emissão não pergunta ao emissor', () => {
  it('a mesma chave devolve o resultado gravado com o emissor fora do ar e sem nenhuma chamada às capacidades', async () => {
    const clock = { now: () => new Date('2026-12-12T15:00:00.000Z') };
    const transport = transportBackend(transportSeed({ carrier: { [EST_A]: { rntrcConfigured: false, osRegistrationConfigured: true } } }));
    const services = new TransportServiceService({ backend: transport, clock });
    const { service } = await services.create(actor(), { ...cargaInput(), idempotencyKey: 'chave-fix-o16-replay-SINTETICO' });
    let online = true;
    const reader = vi.fn(async () => (online ? true : EMITTER_UNAVAILABLE));
    const emitter = { providerFor: async () => 'open_notas_br' as const, openNotasRntrcConfigured: reader };
    const routing = fiscalIssuanceRouting({
      origins: { prestacao_transporte: createCteOriginReader(transport.repository) },
      transport: createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter }),
      dce: { compose: async () => { throw new Error('não usado'); } },
      base: { compose: async () => { throw new Error('não usado'); } },
      mdfe: createMdfeDocumentComposer({ emitter }),
    });
    const provider = new FakeFiscalProvider();
    const issuance = new FiscalIssuanceService({
      backend: inMemoryFiscalIssuanceBackend(), origins: routing.origins, composer: routing.composer,
      calculations: calculations(), providers: fakeResolver(provider), quota: fakeQuota(), clock,
    });
    const scope = { tenantId: TENANT, companyId: COMPANY_A };
    const preview = await createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter }).compose(undefined, {
      scope, actorId: 'financeiro-1', type: 'cte', purpose: 'normal', establishmentId: EST_A, knownAt: clock.now(),
      origin: await createCteOriginReader(transport.repository).read(undefined, scope, { kind: 'prestacao_transporte', id: service.id }, { actorId: 'financeiro-1' }),
    });
    const ctx = { tenantId: TENANT, companyId: COMPANY_A, actorId: 'financeiro-1', actorKind: 'pessoa' as const, ownOnly: false, audit: async () => undefined };
    const request = {
      origin: { kind: 'prestacao_transporte' as const, id: service.id }, type: 'cte' as const, establishmentId: EST_A, previewHash: preview.previewHash,
      idempotencyKey: 'chave-fix-o16-emissao-replay-SINTETICO',
    };
    const first = await issuance.issue(ctx, request);
    expect(first.document.status).toBe('autorizada');

    online = false;
    reader.mockClear();
    const replay = await issuance.issue(ctx, request);
    expect(replay.replayed).toBe(true);
    expect(replay.document.id).toBe(first.document.id);
    expect(reader).not.toHaveBeenCalled();
    expect(provider.issued).toHaveLength(1);
  });
});
