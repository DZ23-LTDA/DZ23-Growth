import { describe, expect, it } from 'vitest';

import {
  DOCUMENT_KINDS,
  ProviderError,
  type DocumentKind,
  type FiscalProviderClientV2,
  type FiscalProviderId,
  type ProviderCapabilities,
  type ProviderCredential,
} from '../api/src/fiscal/providers/index.js';
import type { FiscalProviderResolver } from '../api/src/fiscal/issuance/index.js';
import {
  createFiscalProviderRouter,
  type FiscalRoutingProfile,
} from '../api/src/fiscal/providers/router.js';

/*
 * F4-D5 (adendo DEC-69, REQ-F4-100/004/031/033): roteador de provedores por documento (modelo + estabelecimento +
 * perfil). open_notas_br é o padrão de TODOS os modelos; a Focus só com a reserva ligada no perfil, só nos modelos que
 * ela emite e com conexão validada; nunca troca sozinha (sem failover). Consulta e eventos vão SEMPRE ao provedor e ao
 * ambiente que emitiram. Dados SINTÉTICOS; nenhuma rede.
 */
const SCOPE = { tenantId: '00000000-0000-4000-8000-0000000000a1', companyId: '00000000-0000-4000-8000-0000000000c1' };
const MATRIZ = '11111111-1111-4111-8111-111111111111';
const FILIAL = '22222222-2222-4222-8222-222222222222';
const CNPJ_MATRIZ = '11222333000181';

type Calls = { issue: number; consult: number; health: number };

function fakeClient(id: FiscalProviderId, documentTypes: DocumentKind[]): FiscalProviderClientV2 & { calls: Calls } {
  const calls: Calls = { issue: 0, consult: 0, health: 0 };
  const capabilities: ProviderCapabilities = {
    documentTypes, cancel: true, correctionLetter: false, voidNumbers: false, manifest: false, receivedDistribution: false,
    contingency: 'nenhuma', webhook: true, byModel: {},
  };
  const never = () => { throw new Error('não deveria ser chamado pelo roteador'); };
  return {
    id, calls,
    capabilities: () => capabilities,
    issue: async () => { calls.issue += 1; return never(); },
    consult: async () => { calls.consult += 1; return never(); },
    cancel: never, correctionLetter: never, voidNumbers: never, downloadXml: never, downloadPdf: never, listReceived: never, manifest: never,
    verifyWebhook: never,
    healthCheck: async () => { calls.health += 1; return never(); },
  } as unknown as FiscalProviderClientV2 & { calls: Calls };
}

const OPEN = (): FiscalProviderClientV2 & { calls: Calls } => fakeClient('open_notas_br', [...DOCUMENT_KINDS]);
const FOCUS = (): FiscalProviderClientV2 & { calls: Calls } => fakeClient('focus_nfe', ['nfe', 'nfce', 'nfse']);

function setup(options: {
  profile?: FiscalRoutingProfile | null;
  connected?: FiscalProviderId[];
  simulator?: FiscalProviderId[];
  open?: FiscalProviderClientV2 | null;
  focus?: FiscalProviderClientV2 | null;
} = {}) {
  const open = options.open === undefined ? OPEN() : options.open;
  const focus = options.focus === undefined ? FOCUS() : options.focus;
  const connected = new Set(options.connected ?? ['open_notas_br', 'focus_nfe']);
  const simulator = new Set(options.simulator ?? []);
  const credentialCalls: FiscalProviderId[] = [];
  let profile: FiscalRoutingProfile | null = options.profile === undefined ? { fiscalProviderOverride: null, emissionEnvironment: 'homologacao' } : options.profile;
  const router = createFiscalProviderRouter({
    providers: {
      get: (id) => (id === 'open_notas_br' ? open : focus),
      isSimulator: (id) => simulator.has(id),
    },
    connections: {
      async credential(scope, providerId): Promise<ProviderCredential | null> {
        expect(scope).toEqual(SCOPE);
        credentialCalls.push(providerId);
        return connected.has(providerId) ? { apiKey: `chave-SINTETICA-${providerId}-0001` } : null;
      },
    },
    establishments: {
      async find(scope, id) {
        if (scope.companyId !== SCOPE.companyId) return null;
        if (id === MATRIZ) return { id, cnpj: CNPJ_MATRIZ, active: true };
        if (id === FILIAL) return { id, cnpj: '11222333000262', active: false };
        return null;
      },
    },
    profiles: { current: async () => profile },
  });
  return { router, open, focus, credentialCalls, setProfile: (next: FiscalRoutingProfile | null) => { profile = next; } };
}

async function errorOf(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    return error as ProviderError;
  }
  throw new Error('esperava ProviderError');
}

const issue = (type: DocumentKind, establishmentId = MATRIZ) => ({ type, establishmentId, cityIbge: '3550308' });

describe('F4-D5 roteador de provedores (DEC-69)', () => {
  it.each([...DOCUMENT_KINDS])('padrão: %s vai para o open_notas_br', async (type) => {
    const { router, open, credentialCalls } = setup();
    const resolved = await router.forIssue(SCOPE, issue(type));
    expect(resolved.providerId).toBe('open_notas_br');
    expect(resolved.client).toBe(open);
    expect(credentialCalls).toEqual(['open_notas_br']);
    expect(resolved.context).toMatchObject({
      tenantId: SCOPE.tenantId, companyId: SCOPE.companyId, establishmentId: MATRIZ, emitterCnpj: CNPJ_MATRIZ,
      environment: 'homologacao', credential: { apiKey: 'chave-SINTETICA-open_notas_br-0001' },
    });
  });

  it('padrão: nfe, nfce, nfse, nfse_nacional, cte, cteos, cte_simplificado, mdfe, dce, nfcom e nfgas vão para o open_notas_br', async () => {
    const { router } = setup();
    const chosen = await Promise.all(DOCUMENT_KINDS.map(async (type) => (await router.forIssue(SCOPE, issue(type))).providerId));
    expect(DOCUMENT_KINDS).toHaveLength(11);
    expect(new Set(chosen)).toEqual(new Set(['open_notas_br']));
  });

  it('Focus só com a reserva ligada, só nos modelos dela e com conexão validada', async () => {
    const on = setup({ profile: { fiscalProviderOverride: 'focus_nfe', emissionEnvironment: 'homologacao' } });
    for (const type of ['nfe', 'nfce', 'nfse'] as const) {
      const resolved = await on.router.forIssue(SCOPE, issue(type));
      expect(resolved.providerId).toBe('focus_nfe');
      expect(resolved.client).toBe(on.focus);
      expect(resolved.context.credential.apiKey).toBe('chave-SINTETICA-focus_nfe-0001');
    }
    // Reserva ligada mas a Focus sem conexão validada: recusa — nunca volta calada para o open_notas_br.
    const notConnected = setup({ profile: { fiscalProviderOverride: 'focus_nfe', emissionEnvironment: 'homologacao' }, connected: ['open_notas_br'] });
    const error = await errorOf(notConnected.router.forIssue(SCOPE, issue('nfe')));
    expect(error.code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    expect(error.statusCode).toBe(409);
    expect(error.message).toContain('Focus NFe');
    expect(notConnected.credentialCalls).toEqual(['focus_nfe']);
  });

  it.each(['cte', 'cteos', 'cte_simplificado', 'mdfe', 'nfse_nacional', 'dce', 'nfcom', 'nfgas'] as const)('reserva ligada não leva %s para a Focus (409 com o que falta)', async (type) => {
    const { router, credentialCalls } = setup({ profile: { fiscalProviderOverride: 'focus_nfe', emissionEnvironment: 'homologacao' } });
    const error = await errorOf(router.forIssue(SCOPE, issue(type)));
    expect(error.code).toBe('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE');
    expect(error.statusCode).toBe(409);
    expect(error.message).toContain(type);
    expect(error.message).toContain('Focus NFe (ponte)');
    expect(error.message).toContain('só sai pelo emissor fiscal (open_notas_br)');
    expect(credentialCalls).toEqual([]);
  });

  it('reserva ligada não leva CT-e para a Focus', async () => {
    const { router } = setup({ profile: { fiscalProviderOverride: 'focus_nfe', emissionEnvironment: 'homologacao' } });
    expect((await errorOf(router.forIssue(SCOPE, issue('cte')))).code).toBe('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE');
  });

  it('falha do open_notas_br não manda para a Focus', async () => {
    // Sem conexão do open_notas_br e com a Focus conectada: recusa clara, nada vai para a Focus.
    const { router, focus, credentialCalls } = setup({ connected: ['focus_nfe'] });
    const error = await errorOf(router.forIssue(SCOPE, issue('nfe')));
    expect(error.code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    expect(error.message).toContain('Conecte o emissor em Configurações fiscais');
    expect(error.mayHaveReachedProvider).toBe(false);
    expect(credentialCalls).toEqual(['open_notas_br']);
    expect((focus as FiscalProviderClientV2 & { calls: Calls }).calls).toEqual({ issue: 0, consult: 0, health: 0 });
    // Emissor desligado no servidor (OPEN_NOTAS_BR_MODE=none): também recusa, sem tentar a Focus.
    const off = setup({ open: null });
    expect((await errorOf(off.router.forIssue(SCOPE, issue('nfe')))).code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    expect(off.credentialCalls).toEqual([]);
  });

  it('o roteador só escolhe: nunca emite, consulta nem verifica saúde', async () => {
    const { router, open, focus } = setup();
    await router.forIssue(SCOPE, issue('nfe'));
    await router.forDocument(SCOPE, { providerId: 'focus_nfe', environment: 'homologacao', establishmentId: MATRIZ, type: 'nfe' });
    expect((open as FiscalProviderClientV2 & { calls: Calls }).calls).toEqual({ issue: 0, consult: 0, health: 0 });
    expect((focus as FiscalProviderClientV2 & { calls: Calls }).calls).toEqual({ issue: 0, consult: 0, health: 0 });
  });

  it('consulta e cancelamento vão ao provedor que emitiu mesmo depois de mudar a reserva', async () => {
    const { router, focus, open, setProfile } = setup({ profile: { fiscalProviderOverride: 'focus_nfe', emissionEnvironment: 'producao' } });
    const issued = await router.forIssue(SCOPE, issue('nfe'));
    expect(issued.providerId).toBe('focus_nfe');
    expect(issued.environment).toBe('producao');
    // A dona desliga a reserva e volta a homologação: a nota emitida na Focus em produção continua lá.
    setProfile({ fiscalProviderOverride: null, emissionEnvironment: 'homologacao' });
    const again = await router.forDocument(SCOPE, { providerId: 'focus_nfe', environment: 'producao', establishmentId: MATRIZ, type: 'nfe' });
    expect(again.client).toBe(focus);
    expect(again.providerId).toBe('focus_nfe');
    expect(again.environment).toBe('producao');
    expect(again.context.environment).toBe('producao');
    // E a nota do open_notas_br continua no open_notas_br mesmo com a reserva ligada.
    setProfile({ fiscalProviderOverride: 'focus_nfe', emissionEnvironment: 'homologacao' });
    const openDoc = await router.forDocument(SCOPE, { providerId: 'open_notas_br', environment: 'homologacao', establishmentId: MATRIZ, type: 'cte' });
    expect(openDoc.client).toBe(open);
  });

  it('consulta sem a conexão de quem emitiu → 409 NOT_CONNECTED (não pergunta a outro provedor)', async () => {
    const { router, credentialCalls } = setup({ connected: ['open_notas_br'] });
    const error = await errorOf(router.forDocument(SCOPE, { providerId: 'focus_nfe', environment: 'homologacao', establishmentId: MATRIZ, type: 'nfe' }));
    expect(error.code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    expect(credentialCalls).toEqual(['focus_nfe']);
  });

  it('ambiente: simulador → simulacao; real → o do perfil; sem perfil → homologacao (produção nunca por padrão)', async () => {
    expect((await setup({ simulator: ['open_notas_br'], profile: { fiscalProviderOverride: null, emissionEnvironment: 'producao' } }).router.forIssue(SCOPE, issue('nfe'))).environment).toBe('simulacao');
    expect((await setup({ profile: { fiscalProviderOverride: null, emissionEnvironment: 'producao' } }).router.forIssue(SCOPE, issue('nfe'))).environment).toBe('producao');
    const none = await setup({ profile: null }).router.forIssue(SCOPE, issue('nfe'));
    expect(none.environment).toBe('homologacao');
    expect(none.providerId).toBe('open_notas_br');
  });

  it('nota de simulação não é consultada no serviço real, nem nota real no simulador', async () => {
    const real = setup();
    expect((await errorOf(real.router.forDocument(SCOPE, { providerId: 'open_notas_br', environment: 'simulacao', establishmentId: MATRIZ, type: 'nfe' }))).code)
      .toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    const sim = setup({ simulator: ['open_notas_br'] });
    expect((await errorOf(sim.router.forDocument(SCOPE, { providerId: 'open_notas_br', environment: 'producao', establishmentId: MATRIZ, type: 'nfe' }))).code)
      .toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    const ok = await sim.router.forDocument(SCOPE, { providerId: 'open_notas_br', environment: 'simulacao', establishmentId: MATRIZ, type: 'nfe' });
    expect(ok.context.environment).toBe('simulacao');
  });

  it('estabelecimento de outra empresa, desconhecido ou desativado: recusa antes de escolher, nada sai', async () => {
    const { router, credentialCalls } = setup();
    const other = await errorOf(router.forIssue({ ...SCOPE, companyId: '00000000-0000-4000-8000-0000000000c2' }, issue('nfe')));
    expect(other.code).toBe('FISCAL_PROVIDER_REJECTED');
    expect(other.mayHaveReachedProvider).toBe(false);
    expect((await errorOf(router.forIssue(SCOPE, issue('nfe', FILIAL)))).code).toBe('FISCAL_PROVIDER_REJECTED');
    expect(credentialCalls).toEqual([]);
  });

  it('é a porta FiscalProviderResolver da D4 (junção por injeção, sem adaptador)', async () => {
    const { router, open } = setup();
    // Atribuição tipada: se a interface da D4 mudar, o typecheck dos testes acusa aqui.
    const resolver: FiscalProviderResolver = router;
    const resolved = await resolver.forIssue(SCOPE, { type: 'nfse_nacional', establishmentId: MATRIZ, cityIbge: null });
    expect(resolved.client).toBe(open);
  });

  it('modelo fora da porta (sem motor) → CAPABILITY_UNAVAILABLE', async () => {
    const { router } = setup();
    expect((await errorOf(router.forIssue(SCOPE, issue('nf3e' as DocumentKind)))).code).toBe('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE');
  });
});
