import { describe, expect, it } from 'vitest';

import { ProviderHealthRegistry, inMemoryProviderHealthStore } from '../api/src/integrations/health/registry.js';
import {
  FISCAL_ISSUER_HEALTH_ID,
  FOCUS_RESERVE_HEALTH_ID,
  createFiscalIssuerHealthEntry,
  createFocusReserveHealthEntry,
} from '../api/src/fiscal/providers/fiscal-health.js';
import { createFiscalProviderRegistry } from '../api/src/fiscal/providers/registry.js';
import { assembleFiscalProviderRuntime } from '../api/src/fiscal/providers/runtime.js';

import type { ProviderHealthEnv } from '../api/src/integrations/health/registry.js';
import type {
  FiscalProviderClientV2,
  FiscalProviderId,
  ProviderContext,
  ProviderHealth,
} from '../api/src/fiscal/providers/index.js';
import type { FiscalProviderRegistry } from '../api/src/fiscal/providers/registry.js';
import type { FiscalRoutingProfile } from '../api/src/fiscal/providers/router.js';

/*
 * F4-D5 (padrão F3-F1, adendo DEC-69): cartões "Emissor fiscal (open_notas_br)" e "Focus NFe (reserva)". Estado
 * honesto, ambiente e validade do certificado A1 (D6). A verificação é só o `healthCheck`: nunca emite nem consulta nota.
 */
const SCOPE = { tenantId: '00000000-0000-4000-8000-0000000000a1', companyId: '00000000-0000-4000-8000-0000000000c1' };
const MATRIZ = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-10T15:00:00.000Z');
const DAY = 86_400_000;
const ENV = { APP_PUBLIC_URL: 'http://127.0.0.1:5173' } as ProviderHealthEnv;

type Spy = FiscalProviderClientV2 & { calls: { issue: number; consult: number; health: number; contexts: ProviderContext[] } };

function spyClient(id: FiscalProviderId, health: Partial<ProviderHealth> = {}): Spy {
  const calls = { issue: 0, consult: 0, health: 0, contexts: [] as ProviderContext[] };
  const never = () => { throw new Error('o cartão de saúde não pode chamar isto'); };
  return {
    id, calls,
    capabilities: () => ({ documentTypes: ['nfe'], cancel: true, correctionLetter: false, voidNumbers: false, manifest: false, receivedDistribution: false, contingency: 'nenhuma', webhook: true, byModel: {} }),
    issue: async () => { calls.issue += 1; return never(); },
    consult: async () => { calls.consult += 1; return never(); },
    cancel: never, correctionLetter: never, voidNumbers: never, downloadXml: never, downloadPdf: never, listReceived: never, manifest: never, verifyWebhook: never,
    async healthCheck(ctx: ProviderContext): Promise<ProviderHealth> {
      calls.health += 1;
      calls.contexts.push(ctx);
      return { status: 'ok', checkedAt: NOW.toISOString(), latencyMs: 12, message: `${id} respondendo (SINTETICO).`, ...health };
    },
  } as unknown as Spy;
}

function runtimeWith(options: {
  modes?: Partial<Record<FiscalProviderId, 'real' | 'simulador' | 'desligado'>>;
  connected?: FiscalProviderId[];
  profile?: FiscalRoutingProfile | null;
  certificateNotAfter?: string | null;
  clients?: Partial<Record<FiscalProviderId, Spy>>;
}) {
  const clients: Record<FiscalProviderId, Spy> = { open_notas_br: spyClient('open_notas_br'), focus_nfe: spyClient('focus_nfe'), ...options.clients };
  const modes = { open_notas_br: 'simulador', focus_nfe: 'real', ...options.modes } as Record<FiscalProviderId, 'real' | 'simulador' | 'desligado'>;
  const connected = new Set(options.connected ?? ['open_notas_br']);
  const registry: FiscalProviderRegistry = {
    get: (id) => (modes[id] === 'desligado' ? null : clients[id]),
    isSimulator: (id) => modes[id] === 'simulador',
    mode: (id) => modes[id],
  };
  const profile = options.profile === undefined ? { fiscalProviderOverride: null, emissionEnvironment: 'homologacao' as const } : options.profile;
  const runtime = assembleFiscalProviderRuntime({
    registry,
    connections: { credential: async (_scope, id) => (connected.has(id) ? { apiKey: `chave-SINTETICA-${id}` } : null) },
    webhookConnections: { findConnection: async () => null },
    establishments: {
      find: async () => ({ id: MATRIZ, cnpj: '11222333000181', active: true, timeZone: 'America/Sao_Paulo', isHeadOffice: true }),
      list: async () => [{ id: MATRIZ, cnpj: '11222333000181', active: true, timeZone: 'America/Sao_Paulo', isHeadOffice: true }],
      headOfficeCnpj: async () => '11222333000181',
    },
    profiles: { current: async () => profile },
    certificates: { soonest: async () => (options.certificateNotAfter ? { establishmentId: MATRIZ, notAfter: options.certificateNotAfter } : null) },
    clock: { now: () => NOW },
  });
  return { runtime, clients };
}

const issuer = (runtime: ReturnType<typeof runtimeWith>['runtime'] | null) => createFiscalIssuerHealthEntry(() => runtime)({ env: ENV });
const focus = (runtime: ReturnType<typeof runtimeWith>['runtime'] | null) => createFocusReserveHealthEntry(() => runtime)({ env: ENV });

describe('F4-D5: cartão de saúde fiscal', () => {
  it('saúde não emite nem consulta nota', async () => {
    const { runtime, clients } = runtimeWith({ connected: ['open_notas_br', 'focus_nfe'], profile: { fiscalProviderOverride: 'focus_nfe', emissionEnvironment: 'homologacao' }, certificateNotAfter: '2027-06-01T00:00:00.000Z' });
    await issuer(runtime).check(SCOPE);
    await focus(runtime).check(SCOPE);
    for (const client of Object.values(clients)) {
      expect(client.calls.issue).toBe(0);
      expect(client.calls.consult).toBe(0);
      expect(client.calls.health).toBe(1);
    }
  });

  it('emissor no simulador: ok, com ambiente de simulação e a validade do certificado', async () => {
    const { runtime, clients } = runtimeWith({ certificateNotAfter: new Date(NOW.getTime() + 95 * DAY).toISOString() });
    const entry = issuer(runtime);
    expect(entry.id).toBe(FISCAL_ISSUER_HEALTH_ID);
    expect(entry.name).toBe('Emissor fiscal (open_notas_br)');
    expect(await entry.mode(SCOPE)).toBe('simulador');
    const health = await entry.check(SCOPE);
    expect(health.status).toBe('ok');
    expect(health.message).toContain('Ambiente: simulação (sem valor fiscal).');
    expect(health.message).toContain('Certificado A1 vence em 15/03/2027 (95 dias).');
    expect(clients.open_notas_br.calls.contexts[0]).toMatchObject({ environment: 'simulacao', emitterCnpj: '11222333000181', establishmentId: MATRIZ });
  });

  it('emissor real em produção com certificado vencendo em 10 dias: degradado, com a próxima ação', async () => {
    const { runtime, clients } = runtimeWith({ modes: { open_notas_br: 'real' }, profile: { fiscalProviderOverride: null, emissionEnvironment: 'producao' }, certificateNotAfter: new Date(NOW.getTime() + 10.5 * DAY).toISOString() });
    const entry = issuer(runtime);
    expect(await entry.mode(SCOPE)).toBe('real');
    const health = await entry.check(SCOPE);
    expect(health.status).toBe('degradado');
    expect(health.message).toContain('Ambiente: produção.');
    expect(health.message).toContain('(10 dias)');
    expect(entry.nextAction!('real', health)).toBe('Envie o certificado A1 válido em Configurações fiscais.');
    expect(clients.open_notas_br.calls.contexts[0]!.environment).toBe('producao');
  });

  it('emissor real sem certificado ou com certificado vencido: degradado (não esconde)', async () => {
    const none = await issuer(runtimeWith({ modes: { open_notas_br: 'real' } }).runtime).check(SCOPE);
    expect(none.status).toBe('degradado');
    expect(none.message).toContain('Nenhum certificado A1 enviado.');
    const expired = await issuer(runtimeWith({ modes: { open_notas_br: 'real' }, certificateNotAfter: '2026-11-30T23:59:59.000Z' }).runtime).check(SCOPE);
    expect(expired.status).toBe('degradado');
    expect(expired.message).toContain('Certificado A1 vencido em 30/11/2026.');
  });

  it('falha do provedor aparece como falha', async () => {
    const { runtime } = runtimeWith({ clients: { open_notas_br: spyClient('open_notas_br', { status: 'falha', message: 'O serviço open_notas_br não respondeu.' }) }, certificateNotAfter: '2027-06-01T00:00:00.000Z' });
    expect((await issuer(runtime).check(SCOPE)).status).toBe('falha');
  });

  it('sem conexão: sem_credencial e nao_configurado, sem tocar no provedor', async () => {
    const { runtime, clients } = runtimeWith({ connected: [] });
    const entry = issuer(runtime);
    expect(await entry.mode(SCOPE)).toBe('sem_credencial');
    const health = await entry.check(SCOPE);
    expect(health.status).toBe('nao_configurado');
    expect(health.message).toContain('aguardando a credencial');
    expect(clients.open_notas_br.calls.health).toBe(0);
    expect(entry.nextAction!('sem_credencial', health)).toContain('Configurações fiscais');
  });

  it('emissor desligado no servidor ou conjunto não ligado: desligado e nao_configurado', async () => {
    const off = issuer(runtimeWith({ modes: { open_notas_br: 'desligado' } }).runtime);
    expect(await off.mode(SCOPE)).toBe('desligado');
    expect((await off.check(SCOPE)).status).toBe('nao_configurado');
    const unbound = issuer(null);
    expect(await unbound.mode(SCOPE)).toBe('desligado');
    expect((await unbound.check(SCOPE)).status).toBe('nao_configurado');
  });

  it('Focus (reserva): desligado por padrão, sem chamar a Focus; ligado só com a reserva no perfil', async () => {
    const off = runtimeWith({ connected: ['open_notas_br', 'focus_nfe'] });
    const card = focus(off.runtime);
    expect(card.id).toBe(FOCUS_RESERVE_HEALTH_ID);
    expect(card.name).toBe('Focus NFe (ponte)');
    expect(await card.mode(SCOPE)).toBe('desligado');
    const health = await card.check(SCOPE);
    expect(health.status).toBe('nao_configurado');
    expect(health.message).toContain('Ponte desligada');
    expect(health.message).toContain('pode servir de ponte para os modelos que ela emite');
    expect(off.clients.focus_nfe.calls.health).toBe(0);
    expect(card.nextAction!('desligado', health)).toContain('o dono pode ligar a Focus NFe como ponte, por estabelecimento e por modelo');

    const on = runtimeWith({ connected: ['open_notas_br', 'focus_nfe'], profile: { fiscalProviderOverride: 'focus_nfe', emissionEnvironment: 'homologacao' }, certificateNotAfter: '2027-06-01T00:00:00.000Z' });
    expect(await focus(on.runtime).mode(SCOPE)).toBe('real');
    expect((await focus(on.runtime).check(SCOPE)).status).toBe('ok');
    expect(on.clients.focus_nfe.calls.contexts[0]!.environment).toBe('homologacao');
  });

  it('entra no registro da F3: ids aceitos pela rota, listar não chama provedor nenhum', async () => {
    const { runtime, clients } = runtimeWith({ certificateNotAfter: '2027-06-01T00:00:00.000Z' });
    const registry = new ProviderHealthRegistry({ entries: [issuer(runtime), focus(runtime)], store: inMemoryProviderHealthStore(), now: () => NOW });
    const cards = await registry.list(SCOPE);
    expect(cards.map((card) => [card.id, card.mode])).toEqual([[FISCAL_ISSUER_HEALTH_ID, 'simulador'], [FOCUS_RESERVE_HEALTH_ID, 'desligado']]);
    expect(clients.open_notas_br.calls.health).toBe(0);
    for (const id of [FISCAL_ISSUER_HEALTH_ID, FOCUS_RESERVE_HEALTH_ID]) expect(id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    const checked = await registry.check(SCOPE, FISCAL_ISSUER_HEALTH_ID, { actorId: 'pessoa-SINTETICA' });
    expect(checked.health?.status).toBe('ok');
    expect(clients.open_notas_br.calls).toMatchObject({ issue: 0, consult: 0, health: 1 });
  });
});

describe('F4-FIX-O3: leitura do banco que falha nunca derruba o cartão nem a rota', () => {
  /** O banco da empresa fora do ar (como no app de teste sem Postgres): toda leitura do conjunto recusa. */
  function offlineRuntime(modes: Partial<Record<FiscalProviderId, 'real' | 'simulador' | 'desligado'>> = {}) {
    const refused = async (): Promise<never> => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }); };
    const { runtime, clients } = runtimeWith({ modes: { open_notas_br: 'simulador', focus_nfe: 'real', ...modes }, connected: ['open_notas_br', 'focus_nfe'] });
    return {
      clients,
      runtime: {
        ...runtime,
        connections: { credential: refused },
        establishments: { ...runtime.establishments, list: refused, find: refused },
        profiles: { current: refused },
        certificates: { soonest: refused },
      },
    };
  }

  it('modo: emissor sem confirmar a conexão fica sem_credencial; reserva fica desligada (padrão), sem lançar', async () => {
    const { runtime, clients } = offlineRuntime();
    await expect(issuer(runtime).mode(SCOPE)).resolves.toBe('sem_credencial');
    await expect(focus(runtime).mode(SCOPE)).resolves.toBe('desligado');
    expect(clients.open_notas_br.calls.health + clients.focus_nfe.calls.health).toBe(0);
  });

  it('verificar: vira degradado com texto honesto e genérico, sem chamar o provedor nem vazar o erro', async () => {
    const { runtime, clients } = offlineRuntime({ open_notas_br: 'real' });
    for (const entry of [issuer(runtime), focus(runtime)]) {
      const health = await entry.check(SCOPE);
      expect(health.status).toBe('degradado');
      expect(health.message).toContain('Não foi possível ler a configuração fiscal');
      expect(health.message).not.toMatch(/ECONNREFUSED|127\.0\.0\.1/u);
      expect(entry.nextAction!('real', health)).toContain('Verifique de novo');
    }
    expect(clients.open_notas_br.calls.health + clients.focus_nfe.calls.health).toBe(0);
  });

  it('registro da F3: listar responde com os dois cartões mesmo com o banco fora', async () => {
    const { runtime } = offlineRuntime();
    const registry = new ProviderHealthRegistry({ entries: [issuer(runtime), focus(runtime)], store: inMemoryProviderHealthStore(), now: () => NOW });
    const cards = await registry.list(SCOPE);
    expect(cards.map((card) => [card.id, card.mode])).toEqual([[FISCAL_ISSUER_HEALTH_ID, 'sem_credencial'], [FOCUS_RESERVE_HEALTH_ID, 'desligado']]);
  });

  it('usa as conexões do registro da F3 quando vierem e a falha delas também não derruba', async () => {
    const { runtime } = runtimeWith({});
    const broken = createFiscalIssuerHealthEntry(() => runtime)({ env: ENV, connections: { find: async () => { throw new Error('ECONNREFUSED'); } } });
    await expect(broken.mode(SCOPE)).resolves.toBe('sem_credencial');
  });
});

describe('F4-D5: registro de provedores (registry.ts)', () => {
  it('teste/desenvolvimento: open_notas_br no simulador por padrão; Focus real (reserva, só com credencial)', () => {
    const registry = createFiscalProviderRegistry({ NODE_ENV: 'test' });
    expect(registry.mode('open_notas_br')).toBe('simulador');
    expect(registry.get('open_notas_br')?.id).toBe('open_notas_br');
    expect(registry.mode('focus_nfe')).toBe('real');
    expect(registry.isSimulator('focus_nfe')).toBe(false);
    expect(createFiscalProviderRegistry({ NODE_ENV: 'test', FISCAL_SIMULATOR: 'on' }).mode('focus_nfe')).toBe('simulador');
  });

  it('open_notas_br desligado com OPEN_NOTAS_BR_MODE=none; produção recusa os simuladores na subida', () => {
    const none = createFiscalProviderRegistry({ NODE_ENV: 'test', OPEN_NOTAS_BR_MODE: 'none' });
    expect(none.get('open_notas_br')).toBeNull();
    expect(none.mode('open_notas_br')).toBe('desligado');
    expect(none.isSimulator('open_notas_br')).toBe(false);
    expect(() => createFiscalProviderRegistry({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'simulador' })).toThrow('OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
    expect(() => createFiscalProviderRegistry({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'none', FISCAL_SIMULATOR: 'on' })).toThrow('FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
    // Produção sem URL do serviço: emissor desligado (nunca simulador por padrão).
    expect(createFiscalProviderRegistry({ NODE_ENV: 'production' }).mode('open_notas_br')).toBe('desligado');
  });

  it('segredos do aviso: atual + anterior (rotação) chegam ao adaptador v2', () => {
    const registry = createFiscalProviderRegistry({ NODE_ENV: 'test', OPEN_NOTAS_BR_WEBHOOK_SECRET: 'a'.repeat(40), OPEN_NOTAS_BR_WEBHOOK_SECRET_PREVIOUS: 'b'.repeat(40) });
    expect(registry.get('open_notas_br')!.capabilities().webhook).toBe(true);
    expect(createFiscalProviderRegistry({ NODE_ENV: 'test' }).get('open_notas_br')!.capabilities().webhook).toBe(false);
  });
});
