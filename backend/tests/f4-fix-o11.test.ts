import { describe, expect, it, vi } from 'vitest';

import { createMdfeDocumentComposer, createMdfeOriginReader, previewMdfeIssue } from '../api/src/fiscal/manifest/index.js';
import { emitterChoiceFromProfiles } from '../api/src/fiscal/providers/router.js';
import { assembleFiscalProviderRuntime } from '../api/src/fiscal/providers/runtime.js';
import { rntrcSatisfied } from '../api/src/fiscal/transport/carrier-settings.js';
import { TransportServiceService, createCteDocumentComposer, createCteOriginReader } from '../api/src/fiscal/transport/index.js';
import {
  COMPANY_A as MANIFEST_COMPANY_A, EST_A as MANIFEST_EST_A, TENANT as MANIFEST_TENANT, manifestCtx, manifestSeed, mdfeHarness, prestadorInput, seedFleet,
} from './helpers/manifest-fixtures.js';
import { COMPANY_A, EST_A, TENANT, actor, cargaInput, syntheticTransportTax, transportBackend, transportSeed } from './helpers/transport-fixtures.js';

import type { FiscalOriginSnapshot } from '../api/src/fiscal/issuance/index.js';
import type { FiscalProviderId, ProviderCredential } from '../api/src/fiscal/providers/fiscal-provider.port.js';
import type { FiscalProviderConnections, FiscalRoutingProfiles } from '../api/src/fiscal/providers/router.js';
import type { FiscalProviderRuntime } from '../api/src/fiscal/providers/runtime.js';

/*
 * F4-FIX-O11: o portão do RNTRC (CT-e e MDF-e de prestador) mede o que o emissor ESCOLHIDO vai de fato usar (dados SINTETICOS).
 *   - open_notas_br (ou emissor desconhecido): o cadastro do DZ23, que vai no pedido (JUNCAO-R27-W1), ou o cofre que ele declarar (ONB-073);
 *   - Focus: o cadastro do DZ23 por estabelecimento OU o RNTRC guardado na conexão da Focus (a mesma ordem do roteador ao
 *     montar o corpo); o cofre do open_notas_br NÃO conta (a Focus não o lê).
 *   (a) Focus + cofre vazio + cadastro vazio + RNTRC só na conexão da Focus → passa (antes recusava);
 *   (b) Focus + número só no cofre do open_notas_br → recusa (antes liberava e a Focus rejeitava depois).
 * O portão recebe só um sim/não da conexão: o número nunca sai do roteador.
 */

type Choice = { providerFor: ReturnType<typeof vi.fn>; focusConnectionHasRntrc?: ReturnType<typeof vi.fn> };
const choice = (providerId: FiscalProviderId, connectionRntrc?: boolean): Choice => ({
  providerFor: vi.fn(async () => providerId),
  ...(connectionRntrc === undefined ? {} : { focusConnectionHasRntrc: vi.fn(async () => connectionRntrc) }),
});
const codeOf = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string }) => error.code);

describe('FIX-O11: rntrcSatisfied mede a fonte do emissor escolhido', () => {
  it.each([
    // [emissor, cofre do open_notas_br, cadastro do DZ23, conexão da Focus, passa?]
    ['open_notas_br', true, false, false, true],
    ['open_notas_br', false, true, false, true],
    ['open_notas_br', false, false, true, false],
    ['focus_nfe', true, false, false, false],
    ['focus_nfe', false, true, false, true],
    ['focus_nfe', false, false, true, true],
    ['focus_nfe', false, false, false, false],
  ] as const)('%s, cofre=%s, cadastro=%s, conexão=%s → %s', (emitter, rntrcConfigured, rntrcRegistered, focusConnectionRntrc, expected) => {
    expect(rntrcSatisfied({ rntrcConfigured, rntrcRegistered, focusConnectionRntrc }, emitter)).toBe(expected);
  });
});

describe('FIX-O11: CT-e — portão pelo emissor escolhido', () => {
  const scope = { tenantId: TENANT, companyId: COMPANY_A };
  const knownAt = new Date('2026-12-12T15:00:00.000Z');
  let seq = 0;
  async function originWith(carrier: { rntrcConfigured: boolean; rntrcRegistered?: boolean }): Promise<FiscalOriginSnapshot> {
    const backend = transportBackend(transportSeed({ carrier: { [EST_A]: { ...carrier, osRegistrationConfigured: true } } }));
    const svc = new TransportServiceService({ backend, clock: { now: () => knownAt } });
    const { service } = await svc.create(actor(), { ...cargaInput(), idempotencyKey: `chave-fix-o11-rntrc-${++seq}-SINTETICO` });
    return createCteOriginReader(backend.repository).read(undefined, scope, { kind: 'prestacao_transporte', id: service.id }, { actorId: 'financeiro-1' });
  }
  const input = (origin: FiscalOriginSnapshot) => ({ scope, actorId: 'financeiro-1', origin, type: 'cte' as const, purpose: 'normal' as const, establishmentId: EST_A, knownAt });
  const compose = (origin: FiscalOriginSnapshot, emitter?: Choice) =>
    codeOf(createCteDocumentComposer({ taxes: syntheticTransportTax(), ...(emitter ? { emitter } : {}) }).compose(undefined, input(origin)));

  it('(a) Focus, cofre e cadastro vazios, RNTRC só na conexão da Focus → passa; a conexão é perguntada pelo escopo da empresa', async () => {
    const origin = await originWith({ rntrcConfigured: false, rntrcRegistered: false });
    const focus = choice('focus_nfe', true);
    expect(await compose(origin, focus)).toBe('ok');
    expect(focus.focusConnectionHasRntrc).toHaveBeenCalledWith(scope);
  });

  it('(a) Focus sem RNTRC na conexão (ou sem como saber) e sem cadastro → recusa', async () => {
    const origin = await originWith({ rntrcConfigured: false });
    expect(await compose(origin, choice('focus_nfe', false))).toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
    expect(await compose(origin, choice('focus_nfe'))).toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
  });

  it('(b) Focus com o número só no cofre do open_notas_br → recusa (o cofre do open_notas_br não conta para a Focus)', async () => {
    const origin = await originWith({ rntrcConfigured: true, rntrcRegistered: false });
    expect(await compose(origin, choice('focus_nfe', false))).toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
  });

  it('Focus com o cadastro do DZ23 → passa sem perguntar a conexão (o cadastro vence, como no roteador)', async () => {
    const focus = choice('focus_nfe', false);
    expect(await compose(await originWith({ rntrcConfigured: false, rntrcRegistered: true }), focus)).toBe('ok');
    expect(focus.focusConnectionHasRntrc).not.toHaveBeenCalled();
  });

  it('open_notas_br: vale o cadastro ou o cofre (JUNCAO-R27-W1); a conexão da Focus nunca é perguntada nem conta', async () => {
    const open = choice('open_notas_br', true);
    expect(await compose(await originWith({ rntrcConfigured: true }), open)).toBe('ok');
    expect(await compose(await originWith({ rntrcConfigured: false, rntrcRegistered: true }), open)).toBe('ok');
    expect(await compose(await originWith({ rntrcConfigured: false }), open)).toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
    expect(open.focusConnectionHasRntrc).not.toHaveBeenCalled();
    // Sem saber o emissor: vale o padrão (open_notas_br).
    expect(await compose(await originWith({ rntrcConfigured: true }))).toBe('ok');
    expect(await compose(await originWith({ rntrcConfigured: false, rntrcRegistered: true }))).toBe('ok');
    expect(await compose(await originWith({ rntrcConfigured: false }))).toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
  });
});

describe('FIX-O11: MDF-e de prestador — prévia e compositor pelo emissor escolhido', () => {
  const scope = { tenantId: MANIFEST_TENANT, companyId: MANIFEST_COMPANY_A };
  async function manifestWith(carrier: { rntrcConfigured: boolean; rntrcRegistered?: boolean }) {
    const harness = mdfeHarness({ seed: manifestSeed({ carrier: { [MANIFEST_EST_A]: carrier } }) });
    const fleet = await seedFleet(harness.manifests);
    const { manifest } = await harness.service.create(manifestCtx(), {
      ...prestadorInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id, trailer: fleet.trailer.id }), idempotencyKey: `manifesto-fix-o11-${Math.random()}-SINTETICO`,
    });
    const preview = (emitter: Choice) => codeOf(previewMdfeIssue(harness.manifests, manifestCtx(), manifest.id, { emitter }));
    const compose = async (emitter: Choice) => {
      const origin = await createMdfeOriginReader(harness.manifests).read(undefined, scope, { kind: 'manifesto', id: manifest.id }, { actorId: 'x' });
      return codeOf(createMdfeDocumentComposer({ emitter }).compose(undefined, {
        scope, actorId: 'x', origin, type: 'mdfe', purpose: 'normal', establishmentId: MANIFEST_EST_A, knownAt: new Date('2026-12-12T15:00:00.000Z'),
      } as Parameters<ReturnType<typeof createMdfeDocumentComposer>['compose']>[1]));
    };
    return { preview, compose };
  }

  it('(a) Focus com RNTRC só na conexão → prévia e compositor passam', async () => {
    const mdfe = await manifestWith({ rntrcConfigured: false, rntrcRegistered: false });
    expect(await mdfe.preview(choice('focus_nfe', true))).toBe('ok');
    expect(await mdfe.compose(choice('focus_nfe', true))).toBe('ok');
    expect(await mdfe.preview(choice('focus_nfe', false))).toBe('MDFE_RNTRC_NOT_CONFIGURED');
  });

  it('(b) Focus com o número só no cofre do open_notas_br → recusa; pelo open_notas_br passa', async () => {
    const mdfe = await manifestWith({ rntrcConfigured: true });
    expect(await mdfe.preview(choice('focus_nfe', false))).toBe('MDFE_RNTRC_NOT_CONFIGURED');
    expect(await mdfe.compose(choice('focus_nfe', false))).toBe('MDFE_RNTRC_NOT_CONFIGURED');
    expect(await mdfe.preview(choice('open_notas_br', false))).toBe('ok');
  });
});

describe('FIX-O11: o sim/não da conexão da Focus vem da MESMA conexão que o roteador usa (sem o número)', () => {
  const scope = { tenantId: TENANT, companyId: COMPANY_A };
  const profiles: FiscalRoutingProfiles = { current: async () => ({ fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: null, emissionEnvironment: 'homologacao' }) };
  const connectionsWith = (credential: ProviderCredential | null) => {
    const calls: FiscalProviderId[] = [];
    const connections: FiscalProviderConnections = { credential: async (_scope, providerId) => { calls.push(providerId); return credential; } };
    return { connections, calls };
  };

  it('com as conexões: true só quando a credencial da Focus traz o RNTRC; sem conexão validada → false', async () => {
    const withRntrc = connectionsWith({ apiKey: 'k-SINTETICA', registrations: { rntrc: '11112222' } });
    const answer = await emitterChoiceFromProfiles(profiles, withRntrc.connections).focusConnectionHasRntrc?.(scope);
    expect(answer).toBe(true);
    expect(withRntrc.calls).toEqual(['focus_nfe']);
    expect(await emitterChoiceFromProfiles(profiles, connectionsWith({ apiKey: 'k-SINTETICA' }).connections).focusConnectionHasRntrc?.(scope)).toBe(false);
    expect(await emitterChoiceFromProfiles(profiles, connectionsWith(null).connections).focusConnectionHasRntrc?.(scope)).toBe(false);
  });

  it('só com o perfil (sem conexões): não sabe → o portão da Focus fica só com o cadastro (falha fechada)', () => {
    expect(emitterChoiceFromProfiles(profiles).focusConnectionHasRntrc).toBeUndefined();
  });

  it('com o perfil e as conexões do conjunto montado na subida, a escolha responde pela mesma conexão do roteador', async () => {
    const { connections } = connectionsWith({ apiKey: 'k-SINTETICA', registrations: { rntrc: '11112222' } });
    const runtime: FiscalProviderRuntime = assembleFiscalProviderRuntime({
      registry: { get: () => null, isSimulator: () => false } as unknown as Parameters<typeof assembleFiscalProviderRuntime>[0]['registry'],
      connections,
      webhookConnections: { findConnection: async () => null },
      establishments: { find: async () => null, list: async () => [], headOfficeCnpj: async () => null },
      profiles,
    });
    expect(await emitterChoiceFromProfiles(runtime.profiles, runtime.connections).focusConnectionHasRntrc?.(scope)).toBe(true);
    expect(await emitterChoiceFromProfiles(runtime.profiles, runtime.connections).providerFor(scope, EST_A, 'cte')).toBe('focus_nfe');
  });
});
