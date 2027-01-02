import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FiscalCertificateService, inMemoryCertificateStore } from '../api/src/fiscal/certificates/index.js';
import { ProviderError, type FiscalProviderClientV2, type FiscalProviderId, type ProviderContext } from '../api/src/fiscal/providers/index.js';
import { OpenNotasAdapter, OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import {
  certificateProvidersFrom,
  connectionsFromIntegrationService,
  establishmentsFromBackend,
  focusReserveEnabled,
  profilesFromService,
  webhookConnectionsFromIntegrationService,
} from '../api/src/fiscal/providers/routing-sources.js';
import {
  InMemoryIntegrationConnectionRepository,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
} from '../api/src/integration-connections/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { SENHA_A1_SINTETICO, gerarA1Sintetico } from './fixtures/certificados/a1-autoassinado-SINTETICO.js';

import type { FiscalProviderRegistry } from '../api/src/fiscal/providers/registry.js';
import type { RoutingEstablishmentRow } from '../api/src/fiscal/providers/routing-sources.js';

/*
 * F4-D5: fontes do roteador (conexões cifradas, estabelecimentos, perfil na data do estabelecimento), a entrada
 * `open_notas_br` em integration_connections (chave conferida contra o CNPJ da matriz) e o envio do A1 ao emissor pela
 * porta v2 (junção da D6: `uploadCertificate`, `POST /v1/me/certificados` multipart). Dados SINTÉTICOS; rede só para o
 * simulador local 4680.
 */
const SCOPE = { tenantId: '00000000-0000-4000-8000-0000000000a1', companyId: '00000000-0000-4000-8000-0000000000c1' };
const NOW = new Date('2026-12-10T15:00:00.000Z');
const DAY = 86_400_000;
const CNPJ = '12345678000195';
const PASSWORD_MARK = SENHA_A1_SINTETICO;

type Captured = { url: string; method: string; headers: Record<string, string>; form: FormData | null };

function fakeFetch(status: number, body: unknown, captured: Captured[] = []): typeof fetch {
  return (async (input: URL | string | Request, init?: RequestInit) => {
    captured.push({
      url: String(input), method: String(init?.method), headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      form: init?.body instanceof FormData ? init.body : null,
    });
    return new Response(body === null ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const ctx = (overrides: Partial<ProviderContext> = {}): ProviderContext => ({
  tenantId: SCOPE.tenantId, companyId: SCOPE.companyId, establishmentId: 'estab-1', emitterCnpj: CNPJ, environment: 'simulacao',
  credential: { apiKey: 'onb-SINTETICO-chave-0001' }, ...overrides,
});

const upload = () => ({ alias: 'DZ23 12345678000195', pfx: new Uint8Array([1, 2, 3, 4, 5]), password: PASSWORD_MARK, sha256Fingerprint: 'ab'.repeat(32) });

async function providerError(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ProviderError);
  return error as ProviderError;
}

describe('F4-D5: envio do A1 ao open_notas_br (porta v2, junção da D6)', () => {
  it('v2: POST /v1/me/certificados multipart (arquivo, senha, apelido) e devolve só metadados normalizados', async () => {
    const captured: Captured[] = [];
    const fingerprint = 'AB:'.repeat(31) + 'AB';
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:4680', fetch: fakeFetch(201, { id: 'b5f1c3d2-0000-4000-8000-000000000001', apelido: 'DZ23', cnpj: CNPJ, fingerprint_sha256: fingerprint, ativo: true, created_at: NOW.toISOString() }, captured) });
    const receipt = await adapter.uploadCertificate(ctx(), upload());
    expect(receipt).toEqual({ providerCertificateRef: 'b5f1c3d2-0000-4000-8000-000000000001', sha256Fingerprint: 'ab'.repeat(32), cnpj: CNPJ });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe('http://127.0.0.1:4680/v1/me/certificados');
    expect(captured[0]!.method).toBe('POST');
    expect(captured[0]!.headers['x-api-key']).toBe('onb-SINTETICO-chave-0001');
    const form = captured[0]!.form!;
    expect(form.get('senha')).toBe(PASSWORD_MARK);
    expect(form.get('apelido')).toBe('DZ23 12345678000195');
    expect((form.get('arquivo') as Blob).size).toBe(5);
    expect(JSON.stringify(receipt)).not.toContain(PASSWORD_MARK);
  });

  it('v1 (contrato 1) usa a mesma rota', async () => {
    const captured: Captured[] = [];
    const adapter = new OpenNotasAdapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:4680', fetch: fakeFetch(201, { id: 'c1', cnpj: CNPJ, fingerprint_sha256: 'cd'.repeat(32), apelido: 'x', ativo: true, created_at: NOW.toISOString() }, captured) });
    expect((await adapter.uploadCertificate(ctx(), upload())).sha256Fingerprint).toBe('cd'.repeat(32));
    expect(captured[0]!.url).toBe('http://127.0.0.1:4680/v1/me/certificados');
  });

  it('recusa, credencial e queda viram erro da porta sem a senha nem o arquivo', async () => {
    const make = (fetchImpl: typeof fetch) => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:4680', fetch: fetchImpl });
    const rejected = await providerError(make(fakeFetch(422, { detail: [{ msg: 'senha inválida' }] })).uploadCertificate(ctx(), upload()));
    expect(rejected.code).toBe('FISCAL_PROVIDER_REJECTED');
    expect((await providerError(make(fakeFetch(401, null)).uploadCertificate(ctx(), upload()))).code).toBe('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    const lost = await providerError(make((async () => { throw Object.assign(new Error(`socket ${PASSWORD_MARK}`), { code: 'ECONNRESET' }); }) as typeof fetch).uploadCertificate(ctx(), upload()));
    expect(lost.code).toBe('FISCAL_PROVIDER_CONNECTION_LOST');
    expect(lost.cause).toBeUndefined();
    for (const error of [rejected, lost]) {
      expect(`${error.message} ${JSON.stringify(error)}`).not.toContain(PASSWORD_MARK);
    }
    // Sem chave da empresa: nada sai.
    const captured: Captured[] = [];
    expect((await providerError(make(fakeFetch(201, {}, captured)).uploadCertificate(ctx({ credential: { apiKey: '' } }), upload()))).code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    expect(captured).toHaveLength(0);
  });

  it('A-08: o PFX e a senha só saem por https ou para o serviço na própria máquina; http para IP privado é recusado antes do envio', async () => {
    for (const make of [
      (fetchImpl: typeof fetch) => new OpenNotasV2Adapter({ mode: 'real', baseUrl: 'http://10.0.0.5:8080', fetch: fetchImpl }),
      (fetchImpl: typeof fetch) => new OpenNotasAdapter({ mode: 'real', baseUrl: 'http://192.168.1.20', fetch: fetchImpl }),
    ]) {
      const captured: Captured[] = [];
      const refused = await providerError(make(fakeFetch(201, {}, captured)).uploadCertificate(ctx({ environment: 'homologacao' }), upload()));
      expect(refused.code).toBe('FISCAL_PROVIDER_REJECTED');
      expect(refused.message).toContain('https');
      expect(`${refused.message} ${JSON.stringify(refused)}`).not.toContain(PASSWORD_MARK);
      expect(captured).toHaveLength(0);
    }
    // https (rede privada ou não) e loopback continuam enviando.
    const captured: Captured[] = [];
    const tls = new OpenNotasV2Adapter({ mode: 'real', baseUrl: 'https://10.0.0.5:8443', fetch: fakeFetch(201, { id: 'c2', cnpj: CNPJ }, captured) });
    expect((await tls.uploadCertificate(ctx({ environment: 'homologacao' }), upload())).providerCertificateRef).toBe('c2');
    expect(captured[0]!.url).toBe('https://10.0.0.5:8443/v1/me/certificados');
  });

  it('a porta da D6 sai do roteador: o arquivo vai ao open_notas_br da empresa; sem conexão ou sem o método → null', async () => {
    const calls: Array<{ ctx: ProviderContext }> = [];
    const client = {
      id: 'open_notas_br',
      async uploadCertificate(context: ProviderContext, req: { sha256Fingerprint: string }) {
        calls.push({ ctx: context });
        return { providerCertificateRef: 'onb-1', sha256Fingerprint: req.sha256Fingerprint, cnpj: context.emitterCnpj === 'outra' ? '99999999000191' : CNPJ };
      },
    } as unknown as FiscalProviderClientV2;
    const registry = (c: FiscalProviderClientV2 | null): FiscalProviderRegistry => ({ get: (id: FiscalProviderId) => (id === 'open_notas_br' ? c : null), isSimulator: () => true, mode: () => 'simulador' });
    const connected = { credential: async () => ({ apiKey: 'onb-SINTETICO-chave-0001' }) };
    const resolver = certificateProvidersFrom({ providers: registry(client), connections: connected });
    const gateway = (await resolver(SCOPE))!;
    expect(gateway.providerId).toBe('open_notas_br');
    expect(gateway.setNfceCsc).toBeUndefined();
    const sent = await gateway.uploadCertificate({ establishmentId: 'estab-1', cnpj: CNPJ, alias: 'DZ23', pfx: new Uint8Array([1]), password: PASSWORD_MARK, sha256Fingerprint: 'ef'.repeat(32) });
    expect(sent).toEqual({ providerCertificateRef: 'onb-1', sha256Fingerprint: 'ef'.repeat(32) });
    expect(calls[0]!.ctx).toMatchObject({ ...SCOPE, establishmentId: 'estab-1', emitterCnpj: CNPJ, environment: 'simulacao', credential: { apiKey: 'onb-SINTETICO-chave-0001' } });
    // O emissor registrou com outra raiz de CNPJ: nada é gravado no DZ23.
    expect((await providerError(gateway.uploadCertificate({ establishmentId: 'estab-1', cnpj: 'outra', alias: 'DZ23', pfx: new Uint8Array([1]), password: 'x', sha256Fingerprint: 'ef'.repeat(32) }))).code).toBe('FISCAL_PROVIDER_REJECTED');
    expect(await certificateProvidersFrom({ providers: registry(client), connections: { credential: async () => null } })(SCOPE)).toBeNull();
    expect(await certificateProvidersFrom({ providers: registry(null), connections: connected })(SCOPE)).toBeNull();
    expect(await certificateProvidersFrom({ providers: registry({ id: 'open_notas_br' } as unknown as FiscalProviderClientV2), connections: connected })(SCOPE)).toBeNull();
  });

  it('ponta a ponta com o serviço da D6: o A1 SINTÉTICO chega ao open_notas_br e só os metadados ficam', async () => {
    const a1 = gerarA1Sintetico({ cnpj: CNPJ, notBefore: new Date(NOW.getTime() - DAY), notAfter: new Date(NOW.getTime() + 200 * DAY) });
    const captured: Captured[] = [];
    const adapter = new OpenNotasV2Adapter({
      mode: 'simulador', baseUrl: 'http://127.0.0.1:4680',
      fetch: fakeFetch(201, { id: 'onb-cert-1', cnpj: CNPJ, fingerprint_sha256: a1.sha256Fingerprint, apelido: 'DZ23', ativo: true, created_at: NOW.toISOString() }, captured),
    });
    const store = inMemoryCertificateStore();
    const matriz = store.seedEstablishment(SCOPE, { cnpj: CNPJ, uf: 'SP', name: 'Matriz SINTETICO' });
    const service = new FiscalCertificateService({
      store,
      providers: certificateProvidersFrom({
        providers: { get: () => adapter, isSimulator: () => true, mode: () => 'simulador' } as FiscalProviderRegistry,
        connections: { credential: async () => ({ apiKey: 'onb-SINTETICO-chave-0001' }) },
      }),
      crypto: new IntegrationCredentialCrypto({ secret: 'k'.repeat(48), keyId: 'integration-v1' }),
      now: () => NOW,
      allowSelfSigned: true,
    });
    const result = await service.upload({ scope: SCOPE, actorId: 'contador-SINTETICO', audit: async () => undefined }, {
      establishmentId: matriz.id, pfx: a1.pfx, password: SENHA_A1_SINTETICO, idempotencyKey: 'envio-SINTETICO-0000000001',
    });
    expect(result.certificate).toMatchObject({ providerId: 'open_notas_br', sha256Fingerprint: a1.sha256Fingerprint, cnpj: CNPJ });
    expect(captured).toHaveLength(1);
    expect((captured[0]!.form!.get('arquivo') as Blob).size).toBe(a1.pfx.byteLength);
  });
});

describe('F4-D5: fontes do roteador', () => {
  it('conexões: só conexão validada, decifrada só para a chamada; URL do open_notas_br nunca vem da empresa', async () => {
    const calls: string[] = [];
    const service = {
      async resolveRuntimeCredential(_scope: unknown, providerId: string) {
        calls.push(providerId);
        if (providerId === 'open_notas_br') return { apiKey: 'onb-SINTETICO', baseUrl: 'https://outro.exemplo' };
        if (providerId === 'focus_nfe') return { apiKey: 'focus-SINTETICO', baseUrl: 'https://homologacao.focusnfe.com.br' };
        return undefined;
      },
    };
    const connections = connectionsFromIntegrationService(service);
    expect(await connections.credential(SCOPE, 'open_notas_br')).toEqual({ apiKey: 'onb-SINTETICO' });
    expect(await connections.credential(SCOPE, 'focus_nfe')).toEqual({ apiKey: 'focus-SINTETICO', baseUrl: 'https://homologacao.focusnfe.com.br' });
    const lookup = webhookConnectionsFromIntegrationService({ resolveRuntimeConnectionById: async (id: string) => (id === 'x' ? { ...SCOPE } : undefined) });
    expect(await lookup.findConnection('x', 'open_notas_br')).toEqual(SCOPE);
    expect(await lookup.findConnection('y', 'open_notas_br')).toBeNull();
  });

  it('F4-FIX-DS-D (item 7): a identidade da conexão acompanha a credencial dos dois emissores', async () => {
    const ref = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1:0123456789abcdef0123456789abcdef';
    const connections = connectionsFromIntegrationService({
      async resolveRuntimeCredential(_scope: unknown, providerId: string) {
        return providerId === 'focus_nfe' ? { apiKey: 'focus-SINTETICO', connectionRef: ref } : { apiKey: 'onb-SINTETICO', connectionRef: ref };
      },
    });
    expect(await connections.credential(SCOPE, 'open_notas_br')).toEqual({ apiKey: 'onb-SINTETICO', connectionRef: ref });
    expect(await connections.credential(SCOPE, 'focus_nfe')).toEqual({ apiKey: 'focus-SINTETICO', connectionRef: ref });
  });

  it('perfil: lido na data de HOJE no fuso do estabelecimento, conhecido agora', async () => {
    const rows: RoutingEstablishmentRow[] = [
      { id: '11111111-1111-4111-8111-111111111111', cnpj: CNPJ, active: true, isHeadOffice: true, timeZone: 'America/Manaus' },
      { id: '22222222-2222-4222-8222-222222222222', cnpj: '12345678000276', active: false, isHeadOffice: false, timeZone: 'America/Sao_Paulo' },
    ];
    const establishments = establishmentsFromBackend({
      transaction: async (_scope, work) => work(null),
      repository: { find: async (_tx, _scope, id) => rows.find((row) => row.id === id) ?? null, list: async () => rows },
    });
    expect(await establishments.headOfficeCnpj(SCOPE)).toBe(CNPJ);
    expect(await establishments.find(SCOPE, 'nao-e-uuid')).toBeNull();
    const asked: Array<{ factDate: string; knownAt: unknown }> = [];
    const late = new Date('2026-12-11T03:30:00.000Z'); // 23h30 do dia 10 em Manaus (UTC−4); já dia 11 em UTC.
    const profiles = profilesFromService({
      async findAt(_scope, _id, factDate, knownAt) {
        asked.push({ factDate, knownAt });
        return { fiscalProviderOverride: 'focus_nfe', emissionEnvironment: 'producao' };
      },
    }, establishments, { now: () => late });
    // F4-FOCUS-PONTE: sem lista de modelos no perfil = a Focus para todos (null).
    expect(await profiles.current(SCOPE, rows[0]!.id)).toEqual({ fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: null, emissionEnvironment: 'producao' });
    expect(asked[0]).toEqual({ factDate: '2026-12-10', knownAt: late });
  });

  it('reserva ligada: os perfis dos estabelecimentos ativos saem de uma leitura só, cada um no dia do seu fuso', async () => {
    const late = new Date('2026-12-11T03:30:00.000Z');
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`, cnpj: CNPJ, active: i !== 7, isHeadOffice: i === 0, timeZone: i % 2 ? 'America/Manaus' : 'America/Sao_Paulo' }));
    const readings: Array<ReadonlyArray<{ establishmentId: string; factDate: string }>> = [];
    let chosen = rows[7]!.id;
    const establishments = { find: async () => null, list: async () => rows };
    const profiles = profilesFromService({
      findAt: async () => { throw new Error('leitura de um em um'); },
      async findManyAt(_scope, wanted) {
        readings.push(wanted);
        return new Map(wanted.filter((item) => item.establishmentId === chosen).map((item) => [item.establishmentId, { fiscalProviderOverride: 'focus_nfe' as const, emissionEnvironment: 'producao' as const }]));
      },
    }, establishments, { now: () => late });
    expect(await focusReserveEnabled(SCOPE, establishments, profiles)).toBe(false); // o inativo não conta
    chosen = rows[29]!.id;
    expect(await focusReserveEnabled(SCOPE, establishments, profiles)).toBe(true);
    expect(readings.map((reading) => reading.length)).toEqual([29, 29]);
    expect(readings[0]!.find((item) => item.establishmentId === rows[1]!.id)?.factDate).toBe('2026-12-10');
    expect(readings[0]!.find((item) => item.establishmentId === rows[2]!.id)?.factDate).toBe('2026-12-11');
  });
});

describe('F4-D5: open_notas_br em integration_connections (chave conferida contra o CNPJ da matriz)', () => {
  const API_KEY = 'onb-SINTETICO-chave-d5-registro-0001';
  let simulator: OpenNotasSimulator;
  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: API_KEY, cnpj: CNPJ }] });
  });
  afterAll(async () => {
    await simulator.close();
  });

  function connections(options: { companyCnpj?: string | null; mode?: 'none' | 'simulador' } = {}) {
    const audits: string[] = [];
    const service = new IntegrationConnectionService({
      repository: new InMemoryIntegrationConnectionRepository(),
      crypto: new IntegrationCredentialCrypto({ secret: 'k'.repeat(48), keyId: 'integration-v1' }),
      providers: new IntegrationProviderRegistry({
        openNotas: {
          NODE_ENV: 'test', OPEN_NOTAS_BR_MODE: options.mode ?? 'simulador', OPEN_NOTAS_BR_BASE_URL: simulator.url,
          companyCnpj: async (scope) => (scope.companyId === SCOPE.companyId ? (options.companyCnpj === undefined ? CNPJ : options.companyCnpj) : null),
        },
      }),
      audit: { record: async (event) => { audits.push(`${event.operation}:${event.outcome}:${event.errorCode ?? ''}`); } },
      now: () => NOW,
    });
    return { service, audits };
  }

  it('conecta a chave da própria empresa e a guarda cifrada (o roteador recebe a chave só na chamada)', async () => {
    const { service } = connections();
    const saved = await service.save({ ...SCOPE, actorId: 'dona-SINTETICA' }, 'open_notas_br', { apiKey: API_KEY });
    expect(saved).toMatchObject({ providerId: 'open_notas_br', status: 'connected' });
    expect(JSON.stringify(saved)).not.toContain(API_KEY);
    // F4-FIX-DS-D (item 7): com a identidade da conexão (id + hash do envelope cifrado; nunca a chave).
    const credential = await connectionsFromIntegrationService(service).credential(SCOPE, 'open_notas_br');
    expect(credential).toEqual({ apiKey: API_KEY, connectionRef: expect.stringMatching(/^[0-9a-f-]{36}:[0-9a-f]{32}$/u) });
    expect(credential!.connectionRef).not.toContain(API_KEY);
  });

  it('chave recusada pelo serviço, empresa sem matriz, URL informada pela empresa ou emissor desligado → recusa, nada guardado', async () => {
    const wrongKey = connections();
    await expect(wrongKey.service.save({ ...SCOPE, actorId: 'dona' }, 'open_notas_br', { apiKey: 'onb-SINTETICO-chave-errada-0001' })).rejects.toMatchObject({ code: 'INTEGRATION_CREDENTIAL_REJECTED' });
    expect(await connectionsFromIntegrationService(wrongKey.service).credential(SCOPE, 'open_notas_br')).toBeNull();
    await expect(connections({ companyCnpj: null }).service.save({ ...SCOPE, actorId: 'dona' }, 'open_notas_br', { apiKey: API_KEY }))
      .rejects.toMatchObject({ code: 'INTEGRATION_COMPANY_DOCUMENT_REQUIRED', statusCode: 409 });
    await expect(connections().service.save({ ...SCOPE, actorId: 'dona' }, 'open_notas_br', { apiKey: API_KEY, baseUrl: 'https://open-notas.exemplo.com.br' }))
      .rejects.toMatchObject({ code: 'INTEGRATION_BASE_URL_NOT_ALLOWED' });
    await expect(connections({ mode: 'none' }).service.save({ ...SCOPE, actorId: 'dona' }, 'open_notas_br', { apiKey: API_KEY }))
      .rejects.toMatchObject({ code: 'INTEGRATION_PROVIDER_NOT_CONFIGURED', statusCode: 409 });
    // Registro sem a opção (jobs antigos): conectar o emissor responde 409, nunca valida às cegas.
    await expect(new IntegrationProviderRegistry().get('open_notas_br').validate({ providerId: 'open_notas_br', apiKey: API_KEY, signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: 'INTEGRATION_PROVIDER_NOT_CONFIGURED' });
  });

  it('chave de OUTRA empresa (certificado A1 de outra raiz de CNPJ) é recusada ao conectar', async () => {
    const otherKey = 'onb-SINTETICO-chave-d5-outra-0002';
    const other = await startOpenNotasSimulator({ tenants: [{ apiKey: otherKey, cnpj: '98765432000198' }] });
    try {
      const service = new IntegrationConnectionService({
        repository: new InMemoryIntegrationConnectionRepository(),
        crypto: new IntegrationCredentialCrypto({ secret: 'k'.repeat(48), keyId: 'integration-v1' }),
        providers: new IntegrationProviderRegistry({ openNotas: { NODE_ENV: 'test', OPEN_NOTAS_BR_MODE: 'simulador', OPEN_NOTAS_BR_BASE_URL: other.url, companyCnpj: async () => CNPJ } }),
        audit: { record: async () => undefined },
        now: () => NOW,
      });
      // O simulador devolve o A1 ativo do tenant (CNPJ 98765432…): outra raiz que a da matriz (12345678…).
      await expect(service.save({ ...SCOPE, actorId: 'dona' }, 'open_notas_br', { apiKey: otherKey }))
        .rejects.toMatchObject({ code: 'INTEGRATION_CREDENTIAL_REJECTED', message: expect.stringContaining('outra empresa') });
      expect(await connectionsFromIntegrationService(service).credential(SCOPE, 'open_notas_br')).toBeNull();
    } finally {
      await other.close();
    }
  });
});
