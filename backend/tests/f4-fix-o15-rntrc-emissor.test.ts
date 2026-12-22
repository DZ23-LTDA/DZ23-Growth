import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { liveDceRoleCapabilities, staticDceRoleCapabilities } from '../api/src/fiscal/dce/dce-capabilities.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { fiscalIssuanceRouting } from '../api/src/fiscal/issuance/origin-routing.js';
import { createMdfeDocumentComposer, createMdfeOriginReader, previewMdfeIssue } from '../api/src/fiscal/manifest/index.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { emitterChoiceFromProfiles } from '../api/src/fiscal/providers/router.js';
import { CarrierSettingsService, inMemoryCarrierSettingsStore, liveOpenNotasRntrc } from '../api/src/fiscal/transport/carrier-settings.js';
import {
  TransportServiceService, createCteDocumentComposer, createCteOriginReader,
} from '../api/src/fiscal/transport/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { CNPJ_SINTETICO, CNPJ_SINTETICO_B } from './fixtures/open-notas/documentos-v2.js';
import { declarationInput, dceHarness } from './helpers/dce-harness.js';
import { FakeFiscalProvider, calculations, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import {
  COMPANY_A as MANIFEST_COMPANY_A, EST_A as MANIFEST_EST_A, TENANT as MANIFEST_TENANT, manifestCtx, manifestSeed, mdfeHarness, prestadorInput, seedFleet,
} from './helpers/manifest-fixtures.js';
import { COMPANY_A, EST_A, TENANT, actor, cargaInput, syntheticTransportTax, transportBackend, transportSeed } from './helpers/transport-fixtures.js';

import type { FiscalOriginSnapshot } from '../api/src/fiscal/issuance/index.js';
import type { FiscalProviderId, ProviderContext } from '../api/src/fiscal/providers/index.js';
import type { FiscalRoutingProfiles } from '../api/src/fiscal/providers/router.js';

/*
 * F4-FIX-O15 (ruling R-F4-31): o sinal "o open_notas_br tem o RNTRC do transportador no cofre dele" (ONB-073) passa a vir das
 * CAPACIDADES do emissor (`/v2/capacidades`, campo opcional `transportador.rntrcConfigurado` por CNPJ do estabelecimento —
 * pedido ONB-T29), lido na hora, como o papel credenciado da DC-e (M9). Só sim/não: o número nunca trafega. Campo ausente, erro
 * na leitura ou outro emissor = não configurado (falha fechada). A coluna `transport_carrier_settings.rntrc_configured` deixa
 * de ser lida (nunca foi gravada por ninguém). A Focus (R-F4-26) não muda. A leitura HTTP acontece FORA da transação do banco.
 * Dados SINTETICOS; simulador local, nenhuma rede real.
 */
const KEY_TRANSPORTADORA = 'onb-SINTETICO-o15-transportadora-0001';
const KEY_SEM_RNTRC = 'onb-SINTETICO-o15-sem-rntrc-0002';
const FILIAL_SEM_RNTRC = '11222333000262';
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'empresa-o15' };

describe('FIX-O15: o simulador declara o RNTRC no cofre por CNPJ e o adaptador v2 lê (sim/não)', () => {
  let simulator: OpenNotasSimulator;
  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({
      tenants: [{ apiKey: KEY_TRANSPORTADORA, cnpj: CNPJ_SINTETICO, rntrcConfigurado: [CNPJ_SINTETICO] }, { apiKey: KEY_SEM_RNTRC, cnpj: CNPJ_SINTETICO_B }],
      slowDelayMs: 0,
    });
  });
  afterAll(async () => { await simulator.close(); });

  const adapter = () => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
  const ctx = (apiKey: string, cnpj: string): ProviderContext => ({
    tenantId: SCOPE.tenantId, companyId: SCOPE.companyId, establishmentId: 'estab-o15', emitterCnpj: cnpj, environment: 'simulacao', credential: { apiKey },
  });

  it('só o CNPJ declarado do tenant transportador sai "configurado"; filial não declarada e outro tenant = não', async () => {
    expect((await adapter().loadCapabilities(ctx(KEY_TRANSPORTADORA, CNPJ_SINTETICO))).carrierRntrcConfigured).toBe(true);
    expect((await adapter().loadCapabilities(ctx(KEY_TRANSPORTADORA, FILIAL_SEM_RNTRC))).carrierRntrcConfigured).toBe(false);
    expect((await adapter().loadCapabilities(ctx(KEY_SEM_RNTRC, CNPJ_SINTETICO_B))).carrierRntrcConfigured).toBe(false);
  });

  it('o corpo de /v2/capacidades só traz sim/não por CNPJ (nenhum número de RNTRC) e o simulador muda na hora (pilha do e2e)', async () => {
    const response = await fetch(`${simulator.url}/v2/capacidades`, { headers: { 'X-API-Key': KEY_TRANSPORTADORA } });
    const body = await response.json() as { transportador?: { rntrcConfigurado?: Record<string, unknown> } };
    expect(body.transportador).toEqual({ rntrcConfigurado: { [CNPJ_SINTETICO]: true } });
    simulator.setRntrcConfigured(CNPJ_SINTETICO, false);
    expect((await adapter().loadCapabilities(ctx(KEY_TRANSPORTADORA, CNPJ_SINTETICO))).carrierRntrcConfigured).toBe(false);
    simulator.setRntrcConfigured(CNPJ_SINTETICO, true);
    expect((await adapter().loadCapabilities(ctx(KEY_TRANSPORTADORA, CNPJ_SINTETICO))).carrierRntrcConfigured).toBe(true);
  });

  it('o leitor do portão pergunta ao emissor do modelo pelo roteador; falha fechada com aviso no log (só o código do erro)', async () => {
    const router = (apiKey: string, cnpj: string, providerId: FiscalProviderId = 'open_notas_br') => ({
      forIssue: vi.fn(async () => ({ providerId, client: adapter(), context: ctx(apiKey, cnpj) })),
    });
    const declared = router(KEY_TRANSPORTADORA, CNPJ_SINTETICO);
    expect(await liveOpenNotasRntrc(declared)(SCOPE, 'estab-o15', 'cte')).toBe(true);
    expect(declared.forIssue).toHaveBeenCalledWith(SCOPE, { type: 'cte', establishmentId: 'estab-o15', cityIbge: null });
    expect(await liveOpenNotasRntrc(router(KEY_SEM_RNTRC, CNPJ_SINTETICO_B))(SCOPE, 'estab-o15', 'mdfe')).toBe(false);
    expect(await liveOpenNotasRntrc(router(KEY_TRANSPORTADORA, CNPJ_SINTETICO, 'focus_nfe'))(SCOPE, 'estab-o15', 'cte')).toBe(false);

    const warnings: Array<{ code: string }> = [];
    const warn = (payload: { code: string }) => { warnings.push(payload); };
    const refused = { forIssue: async () => { throw Object.assign(new Error('desligado'), { code: 'FISCAL_PROVIDER_NOT_CONNECTED' }); } };
    // FIX-O16: falha de leitura = indisponível (≠ não declarado); o portão continua bloqueando, com mensagem própria.
    expect(await liveOpenNotasRntrc(refused, { warn })(SCOPE, 'estab-o15', 'cte')).toBe('unavailable');
    const offline = { forIssue: async () => ({ providerId: 'open_notas_br' as const, client: new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:9' }), context: ctx(KEY_TRANSPORTADORA, CNPJ_SINTETICO) }) };
    expect(await liveOpenNotasRntrc(offline, { warn })(SCOPE, 'estab-o15', 'cte')).toBe('unavailable');
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toEqual({ code: 'FISCAL_PROVIDER_NOT_CONNECTED', type: 'cte' });
    expect(JSON.stringify(warnings)).not.toContain(KEY_TRANSPORTADORA);
  });

  it('DC-e (item 6 da auditoria): o mesmo aviso no log quando a leitura dos papéis falha; FIX-O16: o resultado é "indisponível"', async () => {
    const warnings: unknown[] = [];
    const refused = { forIssue: async () => { throw Object.assign(new Error('x'), { code: 'FISCAL_PROVIDER_NOT_CONNECTED' }); } };
    expect(await liveDceRoleCapabilities(refused, { warn: (payload) => { warnings.push(payload); } }).rolesFor(SCOPE, 'estab-o15')).toBe('unavailable');
    expect(warnings).toEqual([{ code: 'FISCAL_PROVIDER_NOT_CONNECTED', type: 'dce' }]);
  });
});

describe('FIX-O15: o portão do CT-e e do MDF-e usa o que o emissor declarou, nunca a origem lida do banco', () => {
  const scope = { tenantId: TENANT, companyId: COMPANY_A };
  const knownAt = new Date('2026-12-12T15:00:00.000Z');
  let seq = 0;
  async function originWith(carrier: { rntrcConfigured: boolean; rntrcRegistered?: boolean }): Promise<FiscalOriginSnapshot> {
    const backend = transportBackend(transportSeed({ carrier: { [EST_A]: { ...carrier, osRegistrationConfigured: true } } }));
    const svc = new TransportServiceService({ backend, clock: { now: () => knownAt } });
    const { service } = await svc.create(actor(), { ...cargaInput(), idempotencyKey: `chave-fix-o15-rntrc-${++seq}-SINTETICO` });
    return createCteOriginReader(backend.repository).read(undefined, scope, { kind: 'prestacao_transporte', id: service.id }, { actorId: 'financeiro-1' });
  }
  const input = (origin: FiscalOriginSnapshot, preflight?: { openNotasRntrcConfigured?: boolean }) => ({
    scope, actorId: 'financeiro-1', origin, type: 'cte' as const, purpose: 'normal' as const, establishmentId: EST_A, knownAt, ...(preflight ? { preflight } : {}),
  });
  const codeOf = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string }) => error.code);
  const open = (declared: boolean) => ({ providerFor: vi.fn(async () => 'open_notas_br' as const), openNotasRntrcConfigured: vi.fn(async () => declared) });

  it('origem com "cofre" marcado mas o emissor NÃO declara → recusa; origem sem e o emissor declara → passa', async () => {
    const taxes = syntheticTransportTax();
    const refusing = open(false);
    expect(await codeOf(createCteDocumentComposer({ taxes, emitter: refusing }).compose(undefined, input(await originWith({ rntrcConfigured: true })))))
      .toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
    expect(refusing.openNotasRntrcConfigured).toHaveBeenCalledWith(scope, EST_A, 'cte');
    expect(await codeOf(createCteDocumentComposer({ taxes, emitter: open(true) }).compose(undefined, input(await originWith({ rntrcConfigured: false })))))
      .toBe('ok');
  });

  it('a resposta lida ANTES da transação (preflight) vale e o emissor não é perguntado de novo dentro dela', async () => {
    const taxes = syntheticTransportTax();
    const emitter = open(false);
    const composer = createCteDocumentComposer({ taxes, emitter });
    expect(await composer.preflight?.(scope, { type: 'cte', establishmentId: EST_A })).toEqual({ openNotasRntrcConfigured: false });
    emitter.openNotasRntrcConfigured.mockClear();
    expect(await codeOf(composer.compose(undefined, input(await originWith({ rntrcConfigured: false }), { openNotasRntrcConfigured: true })))).toBe('ok');
    expect(await codeOf(composer.compose(undefined, input(await originWith({ rntrcConfigured: true }), { openNotasRntrcConfigured: false }))))
      .toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
    expect(emitter.openNotasRntrcConfigured).not.toHaveBeenCalled();
  });

  it('JUNCAO-R27-W1: o emissor de verdade nunca declara cofre; com o RNTRC no cadastro o CT-e sai, mesmo com o emissor sem responder à pergunta', async () => {
    const taxes = syntheticTransportTax();
    const registered = input(await originWith({ rntrcConfigured: false, rntrcRegistered: true }), { openNotasRntrcConfigured: false });
    expect(await codeOf(createCteDocumentComposer({ taxes, emitter: open(false) }).compose(undefined, registered))).toBe('ok');
  });

  it('pela Focus (R-F4-26) nada muda: o cofre do open_notas_br não é perguntado nem conta', async () => {
    const focus = { providerFor: vi.fn(async () => 'focus_nfe' as const), openNotasRntrcConfigured: vi.fn(async () => true) };
    const taxes = syntheticTransportTax();
    expect(await codeOf(createCteDocumentComposer({ taxes, emitter: focus }).compose(undefined, input(await originWith({ rntrcConfigured: false })))))
      .toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
    expect(await codeOf(createCteDocumentComposer({ taxes, emitter: focus }).compose(undefined, input(await originWith({ rntrcConfigured: false, rntrcRegistered: true })))))
      .toBe('ok');
    expect(focus.openNotasRntrcConfigured).not.toHaveBeenCalled();
  });

  it('a mensagem diz ao usuário o que fazer (JUNCAO-R27-W1: cadastrar o RNTRC, que vai no pedido; antes mandava pedir ao suporte do emissor)', async () => {
    const error = await createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter: open(false) }).compose(undefined, input(await originWith({ rntrcConfigured: false })))
      .then(() => null, (failure: { message: string; statusCode?: number }) => failure);
    expect(error?.statusCode).toBe(409);
    expect(error?.message).toMatch(/^O RNTRC do transportador ainda não foi cadastrado para este estabelecimento\./u);
    expect(error?.message).toContain('Configurações fiscais > Transportador (RNTRC)');
    expect(error?.message).toContain('vai no pedido ao emissor');
    expect(error?.message).toContain('Nada foi enviado');
  });

  it('a escolha do emissor montada na subida expõe o leitor do cofre (sim/não) quando recebe o roteador', async () => {
    const profiles: FiscalRoutingProfiles = { current: async () => null };
    const reader = vi.fn(async () => true);
    const choice = emitterChoiceFromProfiles(profiles, undefined, reader);
    expect(await choice.openNotasRntrcConfigured?.(scope, EST_A, 'mdfe')).toBe(true);
    expect(reader).toHaveBeenCalledWith(scope, EST_A, 'mdfe');
    expect(emitterChoiceFromProfiles(profiles).openNotasRntrcConfigured).toBeUndefined();
  });

  it('o banco não é mais fonte: os leitores Postgres não selecionam a coluna rntrc_configured', () => {
    const source = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
    const transport = source('../api/src/fiscal/transport/transport-service.repository.ts');
    const carrier = source('../api/src/fiscal/transport/carrier-settings.ts');
    expect(transport).not.toMatch(/SELECT[\s\S]{0,200}c\.rntrc_configured/u);
    expect(carrier).not.toMatch(/SELECT[^`]*rntrc_configured/u);
    expect(carrier).not.toMatch(/RETURNING[^`]*rntrc_configured/u);
  });
});

describe('FIX-O15: MDF-e de prestador — prévia e emissão leem o cofre do emissor fora da transação', () => {
  const scope = { tenantId: MANIFEST_TENANT, companyId: MANIFEST_COMPANY_A };

  async function prestador() {
    const harness = mdfeHarness({ seed: manifestSeed({ carrier: { [MANIFEST_EST_A]: { rntrcConfigured: false } } }) });
    const fleet = await seedFleet(harness.manifests);
    const { manifest } = await harness.service.create(manifestCtx(), {
      ...prestadorInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id, trailer: fleet.trailer.id }), idempotencyKey: `manifesto-fix-o15-${Math.random()}-SINTETICO`,
    });
    let inTransaction = false;
    const transaction = harness.manifests.transaction.bind(harness.manifests);
    harness.manifests.transaction = (async (s: unknown, work: (tx: unknown) => Promise<unknown>) => {
      inTransaction = true;
      try { return await transaction(s as never, work as never); } finally { inTransaction = false; }
    }) as typeof harness.manifests.transaction;
    return { harness, manifest, inTransaction: () => inTransaction };
  }

  it('prévia: declarado → passa; não declarado → MDFE_RNTRC_NOT_CONFIGURED; a pergunta ao emissor nunca acontece dentro da transação', async () => {
    const { harness, manifest, inTransaction } = await prestador();
    const seen: boolean[] = [];
    const emitter = (declared: boolean) => ({
      providerFor: async () => 'open_notas_br' as const,
      openNotasRntrcConfigured: async () => { seen.push(inTransaction()); return declared; },
    });
    await expect(previewMdfeIssue(harness.manifests, manifestCtx(), manifest.id, { emitter: emitter(true) })).resolves.toMatchObject({ type: 'mdfe' });
    await expect(previewMdfeIssue(harness.manifests, manifestCtx(), manifest.id, { emitter: emitter(false) })).rejects.toMatchObject({ code: 'MDFE_RNTRC_NOT_CONFIGURED' });
    expect(seen).toEqual([false, false]);
  });

  it('compositor: o preflight do MDF-e lê o cofre e a composição usa a resposta', async () => {
    const { harness, manifest } = await prestador();
    const composer = createMdfeDocumentComposer({ emitter: { providerFor: async () => 'open_notas_br', openNotasRntrcConfigured: async () => true } });
    const preflight = await composer.preflight?.(scope, { type: 'mdfe', establishmentId: MANIFEST_EST_A });
    expect(preflight).toEqual({ openNotasRntrcConfigured: true });
    const origin = await createMdfeOriginReader(harness.manifests).read(undefined, scope, { kind: 'manifesto', id: manifest.id }, { actorId: 'x' });
    const compose = (value: boolean) => composer.compose(undefined, {
      scope, actorId: 'x', origin, type: 'mdfe', purpose: 'normal', establishmentId: MANIFEST_EST_A, knownAt: new Date('2026-12-12T15:00:00.000Z'), preflight: { openNotasRntrcConfigured: value },
    } as Parameters<typeof composer.compose>[1]);
    await expect(compose(true)).resolves.toMatchObject({ cityIbge: expect.any(String) });
    await expect(compose(false)).rejects.toMatchObject({ code: 'MDFE_RNTRC_NOT_CONFIGURED' });
  });
});

describe('FIX-O15 (item 5 da auditoria): a emissão lê as capacidades do emissor ANTES de abrir a transação', () => {
  it('CT-e: o serviço da D4 chama o preflight do compositor fora da transação e a composição usa a resposta', async () => {
    const clock = { now: () => new Date('2026-12-12T15:00:00.000Z') };
    const transport = transportBackend(transportSeed({ carrier: { [EST_A]: { rntrcConfigured: false, osRegistrationConfigured: true } } }));
    const services = new TransportServiceService({ backend: transport, clock });
    const { service } = await services.create(actor(), { ...cargaInput(), idempotencyKey: 'chave-fix-o15-emissao-SINTETICO' });
    const backend = inMemoryFiscalIssuanceBackend();
    let inTransaction = false;
    const transaction = backend.transaction.bind(backend);
    backend.transaction = (async (s: unknown, work: (tx: unknown) => Promise<unknown>) => {
      inTransaction = true;
      try { return await transaction(s as never, work as never); } finally { inTransaction = false; }
    }) as typeof backend.transaction;
    const seen: boolean[] = [];
    const emitter = { providerFor: async () => 'open_notas_br' as const, openNotasRntrcConfigured: async () => { seen.push(inTransaction); return true; } };
    const routing = fiscalIssuanceRouting({
      origins: { prestacao_transporte: createCteOriginReader(transport.repository) },
      transport: createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter }),
      dce: { compose: async () => { throw new Error('não usado'); } },
      base: { compose: async () => { throw new Error('não usado'); } },
      mdfe: createMdfeDocumentComposer({ emitter }),
    });
    const provider = new FakeFiscalProvider();
    const issuance = new FiscalIssuanceService({
      backend, origins: routing.origins, composer: routing.composer,
      calculations: calculations(), providers: fakeResolver(provider), quota: fakeQuota(), clock,
    });
    const preview = await createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter })
      .compose(undefined, {
        scope: { tenantId: TENANT, companyId: COMPANY_A }, actorId: 'financeiro-1', type: 'cte', purpose: 'normal', establishmentId: EST_A, knownAt: clock.now(),
        origin: await createCteOriginReader(transport.repository).read(undefined, { tenantId: TENANT, companyId: COMPANY_A }, { kind: 'prestacao_transporte', id: service.id }, { actorId: 'financeiro-1' }),
      });
    seen.length = 0;
    const { document } = await issuance.issue({ tenantId: TENANT, companyId: COMPANY_A, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined }, {
      origin: { kind: 'prestacao_transporte', id: service.id }, type: 'cte', establishmentId: EST_A, previewHash: preview.previewHash, idempotencyKey: 'chave-fix-o15-emissao-1-SINTETICO',
    });
    expect(document.status).toBe('autorizada');
    expect(seen).toEqual([false]);
    expect(provider.issued).toHaveLength(1);
  });

  it('DC-e: a prévia lê os papéis do emissor fora da transação (mesmo resultado)', async () => {
    let inTransaction = false;
    const seen: boolean[] = [];
    const capabilities = { rolesFor: async () => { seen.push(inTransaction); return staticDceRoleCapabilities(['marketplace']).rolesFor(SCOPE, 'x'); } };
    const { backend, service, actor: dceActor } = dceHarness({ capabilities });
    const created = await service.create(dceActor(), declarationInput());
    const transaction = backend.transaction.bind(backend);
    backend.transaction = (async (s: unknown, work: (tx: unknown) => Promise<unknown>) => {
      inTransaction = true;
      try { return await transaction(s as never, work as never); } finally { inTransaction = false; }
    }) as typeof backend.transaction;
    seen.length = 0;
    const preview = await service.preview(dceActor(), created.id);
    expect(preview).toMatchObject({ declarationId: created.id });
    expect(seen).toEqual([false]);
  });

  it('DC-e: o preflight do compositor lê os papéis e a composição usa a resposta', async () => {
    const roles = vi.fn(async () => ['proprio' as const]);
    const routing = fiscalIssuanceRouting({
      origins: {},
      transport: createCteDocumentComposer({ taxes: syntheticTransportTax() }),
      dce: (await import('../api/src/fiscal/dce/dce-composer.js')).createDceFiscalDocumentComposer({
        capabilities: { rolesFor: roles }, environment: { environmentFor: async () => 'simulacao' },
      }),
      base: { compose: async () => { throw new Error('não usado'); } },
      mdfe: createMdfeDocumentComposer(),
    });
    expect(await routing.composer.preflight?.(SCOPE, { type: 'dce', establishmentId: 'estab-o15' })).toEqual({ dceRoles: ['proprio'] });
    expect(await routing.composer.preflight?.(SCOPE, { type: 'nfe', establishmentId: 'estab-o15' })).toEqual({});
    expect(roles).toHaveBeenCalledTimes(1);
  });
});

describe('FIX-O15: a tela do transportador mostra o que o emissor declara agora (não a coluna)', () => {
  const scope = { tenantId: 't', companyId: 'c' };
  const ESTAB = '0a000000-0000-4000-8000-0000000015a1';

  it('rntrcConfiguredAtEmitter vem do leitor do emissor; sem leitor, "não"', async () => {
    const store = inMemoryCarrierSettingsStore();
    store.seedEstablishment(scope, ESTAB);
    const reader = vi.fn(async () => true);
    expect(await new CarrierSettingsService(store, { emitterRntrc: reader }).view(scope, ESTAB)).toMatchObject({ rntrcConfiguredAtEmitter: true });
    expect(reader).toHaveBeenCalledWith(scope, ESTAB);
    expect(await new CarrierSettingsService(store).view(scope, ESTAB)).toMatchObject({ rntrcConfiguredAtEmitter: false });
    const saved = await new CarrierSettingsService(store, { emitterRntrc: async () => true })
      .setRntrc({ scope, actorId: 'dona', audit: async () => undefined }, ESTAB, '12345678');
    expect(saved.settings).toMatchObject({ rntrc: '12345678', rntrcConfiguredAtEmitter: true });
  });
});
