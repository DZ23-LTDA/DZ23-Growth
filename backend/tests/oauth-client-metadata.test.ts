import { createServer, type RequestListener, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { connect, type AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CLIENT_METADATA_MAX_BYTES, ClientMetadataResolver, isClientMetadataUrl, parseClientMetadata } from '../api/src/oauth-server/client-metadata.js';
import { URLS_INTERNAS } from './ssrf-address-forms.fixture.js';

/*
 * F7-A5 (REQ-F7-031): documento do aplicativo (CIMD).
 *
 * A segunda parte usa o caminho REAL (`fetchPinnedPublicUrl` + undici): o DNS é trocado por um roteiro e o `tls.connect` é
 * espionado. A espiã pergunta o endereço pelo `lookup` que a conexão usaria, guarda o IP e liga o soquete num servidor local.
 * Assim o teste vê o IP de destino de verdade, sem rede de fora.
 */
const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup: dns.lookup }));

const ISSUER = 'https://api.sintetico.exemplo';
const CLIENT = 'https://app.sintetico.exemplo/oauth/cliente.json';
const documentOf = (clientId = CLIENT, extra: Record<string, unknown> = {}) => ({
  client_id: clientId, client_name: 'Assistente SINTETICO', redirect_uris: ['https://app.sintetico.exemplo/retorno'], token_endpoint_auth_method: 'none', ...extra,
});
const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
const refusal = { error: 'invalid_client', code: 'OAUTH_INVALID_CLIENT', statusCode: 401 };

// Endereços SINTETICO; "placeholder" é a senha de mentira que o vigia de segredos do projeto (check-secrets.ts) aceita.
describe('endereço do documento: recusado sem nenhuma chamada', () => {
  it.each([
    'http://app.sintetico.exemplo/cliente.json', 'https://10.0.0.5/', 'https://10.0.0.5/cliente.json', 'https://8.8.8.8/cliente.json', 'https://[::1]/cliente.json', 'https://169.254.169.254/latest/meta-data',
    'https://app.sintetico.exemplo', 'https://app.sintetico.exemplo/', 'https://app.sintetico.exemplo/a/../cliente.json', 'https://app.sintetico.exemplo/%2e%2e/cliente.json', 'https://app.sintetico.exemplo/cliente.json#a',
    'https://usuario:placeholder@app.sintetico.exemplo/cliente.json', 'https://app.sintetico.exemplo:443/cliente.json', 'https://APP.sintetico.exemplo/cliente.json', 'https://interno/cliente.json', 'file:///etc/passwd',
    `https://app.sintetico.exemplo/${'a'.repeat(2048)}`, ...URLS_INTERNAS.map((url) => `${url}/cliente.json`),
  ])('%s', async (clientId) => {
    const fetchImpl = vi.fn();
    await expect(new ClientMetadataResolver({ issuer: ISSUER, fetchImpl }).resolve(clientId)).rejects.toMatchObject(refusal);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(isClientMetadataUrl(clientId)).toBe(false);
  });

  it('o próprio emissor não é um aplicativo', async () => {
    const fetchImpl = vi.fn();
    await expect(new ClientMetadataResolver({ issuer: CLIENT, fetchImpl }).resolve(CLIENT)).rejects.toMatchObject(refusal);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('conteúdo do documento', () => {
  const parse = (extra: Record<string, unknown>, clientId = CLIENT) => parseClientMetadata(CLIENT, JSON.stringify(documentOf(clientId, extra)));

  it('aceita o mínimo e o método none em qualquer das duas formas', () => {
    expect(parse({})).toEqual({ clientId: CLIENT, name: 'Assistente SINTETICO', redirectUris: ['https://app.sintetico.exemplo/retorno'], refreshAllowed: true });
    expect(parse({ token_endpoint_auth_method: undefined })).toBeTruthy();
    expect(parse({ token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'] })).toBeTruthy();
    expect(parse({ grant_types: ['authorization_code', 'refresh_token'] }).refreshAllowed).toBe(true);
    expect(parse({ grant_types: ['authorization_code'] }).refreshAllowed).toBe(false);
  });

  it('client_id diferente do endereço, mesmo por um caractere, é recusado', () => {
    for (const clientId of [`${CLIENT}/`, CLIENT.replace('app', 'App'), 'https://outro.exemplo/oauth/cliente.json', '']) expect(() => parse({}, clientId), clientId).toThrow(expect.objectContaining(refusal));
  });

  it.each([
    ['sem nome', { client_name: undefined }], ['nome vazio', { client_name: '  ' }], ['nome que inverte a leitura', { client_name: 'Banco\u202Eexe' }], ['nome com quebra', { client_name: 'DZ23\nOficial' }],
    ['nome enorme', { client_name: 'a'.repeat(121) }], ['sem retorno', { redirect_uris: [] }], ['retorno em http', { redirect_uris: ['http://app.sintetico.exemplo/x'] }],
    ['um retorno ruim entre bons', { redirect_uris: ['https://app.sintetico.exemplo/x', 'javascript:alert(1)'] }], ['retorno que não é texto', { redirect_uris: [1] }],
    ['com segredo', { client_secret: 'SINTETICO' }], ['com validade de segredo', { client_secret_expires_at: 0 }], ['método com segredo', { token_endpoint_auth_method: 'client_secret_basic' }],
    ['só private_key_jwt', { token_endpoint_auth_method: 'private_key_jwt' }], ['métodos sem none', { token_endpoint_auth_method: undefined, token_endpoint_auth_methods_supported: ['private_key_jwt'] }],
    ['método fora da lista', { token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none'] }], ['jwks e jwks_uri', { jwks: {}, jwks_uri: 'https://x.exemplo' }],
    ['sem o fluxo de código', { grant_types: ['client_credentials'] }], ['resposta implícita', { response_types: ['token'] }],
  ])('recusa: %s', (_name, extra) => {
    expect(() => parse(extra)).toThrow(expect.objectContaining(refusal));
  });

  it('JSON que não é objeto é recusado', () => {
    for (const body of ['', '[]', 'null', '"x"', '{']) expect(() => parseClientMetadata(CLIENT, body), body).toThrow(expect.objectContaining(refusal));
  });
});

describe('cache', () => {
  it('respeita max-age entre 1 minuto e 1 hora e nunca guarda erro', async () => {
    let now = Date.parse('2027-01-04T12:00:00Z');
    let response = () => json(documentOf(), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=600' } });
    const fetchImpl = vi.fn(async () => response());
    const resolver = new ClientMetadataResolver({ issuer: ISSUER, fetchImpl, now: () => new Date(now) });
    await resolver.resolve(CLIENT);
    now += 599_000;
    await resolver.resolve(CLIENT);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 1_000;
    response = () => json({ erro: true });
    await expect(resolver.resolve(CLIENT)).rejects.toMatchObject(refusal);
    await expect(resolver.resolve(CLIENT)).rejects.toMatchObject(refusal);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    response = () => json(documentOf(), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=999999' } });
    await resolver.resolve(CLIENT);
    now += 60 * 60_000;
    await resolver.resolve(CLIENT);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });
});

describe('busca pelo caminho real (DNS conferido, IP fixado, redirecionamento, tamanho e tempo)', () => {
  // O módulo que o undici usa por dentro (o mesmo objeto do `require`).
  const tls = createRequire(import.meta.url)('node:tls') as { connect: unknown };
  const PUBLIC_IP = '93.184.216.34';
  let server: Server | undefined;
  let serial = 0;
  const connectedTo: string[] = [];
  const requests: string[] = [];

  /** Host novo a cada teste: o `fetchPinnedPublicUrl` guarda o IP conferido por origem. */
  const newClient = () => `https://cliente-${(serial += 1)}.sintetico.exemplo/oauth/cliente.json`;

  const serve = async (listener: RequestListener) => {
    server = createServer((request, response) => {
      requests.push(`${request.headers.host}${request.url}`);
      listener(request, response);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    vi.spyOn(tls as { connect: () => unknown }, 'connect').mockImplementation(((options: { host?: string; lookup: (host: string, options: object, callback: (error: unknown, address: unknown) => void) => void }) => {
      options.lookup(options.host ?? '', { all: true }, (_error, address) => connectedTo.push((address as Array<{ address: string }>)[0]!.address));
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => socket.emit('secureConnect'));
      return socket;
    }) as never);
  };

  afterEach(async () => {
    vi.restoreAllMocks();
    dns.lookup.mockReset();
    connectedTo.length = 0;
    requests.length = 0;
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  const resolve = (clientId: string, timeoutMs?: number) => new ClientMetadataResolver({ issuer: ISSUER, ...(timeoutMs ? { timeoutMs } : {}) }).resolve(clientId);
  const asJson = (response: Parameters<RequestListener>[1], body: string | Buffer, headers: Record<string, string> = {}) => {
    response.writeHead(200, { 'content-type': 'application/json', ...headers });
    response.end(body);
  };

  it('nome público: conecta no IP conferido e lê o documento', async () => {
    const clientId = newClient();
    dns.lookup.mockResolvedValue([{ address: PUBLIC_IP, family: 4 }]);
    await serve((_request, response) => asJson(response, JSON.stringify(documentOf(clientId))));
    await expect(resolve(clientId)).resolves.toMatchObject({ clientId, name: 'Assistente SINTETICO' });
    expect(connectedTo).toEqual([PUBLIC_IP]);
  });

  it.each([
    ['loopback', [{ address: '127.0.0.1', family: 4 }]], ['rede interna', [{ address: '10.0.0.5', family: 4 }]], ['metadados da nuvem', [{ address: '169.254.169.254', family: 4 }]],
    ['IPv6 interno', [{ address: 'fd00::1', family: 6 }]], ['IPv4 mapeado', [{ address: '::ffff:192.168.0.1', family: 6 }]],
    ['um público e um interno', [{ address: PUBLIC_IP, family: 4 }, { address: '10.0.0.5', family: 4 }]], ['nome sem endereço', []],
  ])('nome que resolve para %s: nenhuma conexão', async (_name, addresses) => {
    dns.lookup.mockResolvedValue(addresses);
    await serve((_request, response) => asJson(response, '{}'));
    await expect(resolve(newClient())).rejects.toMatchObject(refusal);
    expect(tls.connect).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it('DNS que muda entre a checagem e a conexão: a conexão continua no IP público conferido', async () => {
    const clientId = newClient();
    dns.lookup.mockResolvedValueOnce([{ address: PUBLIC_IP, family: 4 }]).mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    await serve((_request, response) => asJson(response, JSON.stringify(documentOf(clientId))));
    await resolve(clientId);
    // De novo, com o DNS já apontando para dentro (outro resolvedor: sem o cache do documento).
    await resolve(clientId);
    expect(new Set(connectedTo)).toEqual(new Set([PUBLIC_IP]));
  });

  it.each([301, 302, 303, 307, 308])('redirecionamento %i para a rede interna não é seguido', async (status) => {
    dns.lookup.mockResolvedValue([{ address: PUBLIC_IP, family: 4 }]);
    await serve((_request, response) => {
      response.writeHead(status, { location: 'https://10.0.0.5/segredo.json', 'content-type': 'application/json' });
      response.end('{}');
    });
    await expect(resolve(newClient())).rejects.toMatchObject(refusal);
    expect(requests).toHaveLength(1);
    expect(connectedTo).toEqual([PUBLIC_IP]);
    expect(dns.lookup).toHaveBeenCalledTimes(1);
  });

  it('5 kB exatos passam; 1 byte a mais não, com ou sem content-length, nem escondido em gzip', async () => {
    dns.lookup.mockResolvedValue([{ address: PUBLIC_IP, family: 4 }]);
    const padded = (clientId: string, bytes: number) => {
      const base = JSON.stringify(documentOf(clientId, { x: '' }));
      return JSON.stringify(documentOf(clientId, { x: 'a'.repeat(bytes - base.length) }));
    };
    const ok = newClient();
    let send: (response: Parameters<RequestListener>[1]) => void = (response) => asJson(response, padded(ok, CLIENT_METADATA_MAX_BYTES));
    await serve((_request, response) => send(response));
    await expect(resolve(ok)).resolves.toBeTruthy();

    const big = newClient();
    const tooBig = padded(big, CLIENT_METADATA_MAX_BYTES + 1);
    expect(Buffer.byteLength(tooBig)).toBe(CLIENT_METADATA_MAX_BYTES + 1);
    send = (response) => asJson(response, tooBig, { 'content-length': String(tooBig.length) });
    await expect(resolve(big)).rejects.toMatchObject(refusal);
    send = (response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.write(tooBig.slice(0, 3000)); response.end(tooBig.slice(3000)); };
    await expect(resolve(big)).rejects.toMatchObject(refusal);
    send = (response) => asJson(response, gzipSync(padded(big, 5_000_000)), { 'content-encoding': 'gzip' });
    await expect(resolve(big)).rejects.toMatchObject(refusal);
  });

  it('corpo sem fim é cortado no limite e a conexão fecha', async () => {
    dns.lookup.mockResolvedValue([{ address: PUBLIC_IP, family: 4 }]);
    let closed = false;
    await serve((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      const timer = setInterval(() => response.write('a'.repeat(1000)), 1);
      response.on('close', () => { closed = true; clearInterval(timer); });
    });
    await expect(resolve(newClient())).rejects.toMatchObject(refusal);
    await vi.waitFor(() => expect(closed).toBe(true));
  });

  it.each([
    ['servidor que não responde', () => undefined],
    ['corpo que pinga devagar', (response: Parameters<RequestListener>[1]) => { response.writeHead(200, { 'content-type': 'application/json' }); response.write('{'); }],
  ])('tempo limite: %s', async (_name, listener) => {
    dns.lookup.mockResolvedValue([{ address: PUBLIC_IP, family: 4 }]);
    await serve((_request, response) => { listener(response); });
    const started = Date.now();
    await expect(resolve(newClient(), 150)).rejects.toMatchObject(refusal);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('tempo limite cobre também o DNS parado', async () => {
    dns.lookup.mockReturnValue(new Promise(() => undefined));
    const started = Date.now();
    await expect(resolve(newClient(), 100)).rejects.toMatchObject(refusal);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('status diferente de 200 e tipo que não é JSON são recusados; a recusa não conta o motivo', async () => {
    dns.lookup.mockResolvedValue([{ address: PUBLIC_IP, family: 4 }]);
    const clientId = newClient();
    let status = 404;
    let type = 'application/json';
    await serve((_request, response) => { response.writeHead(status, { 'content-type': type }); response.end(JSON.stringify(documentOf(clientId))); });
    const messages = new Set<string>();
    const refused = async () => {
      const error = await resolve(clientId).then(() => undefined, (reason: Error) => reason);
      expect(error).toMatchObject(refusal);
      messages.add(error!.message);
      expect(error!.cause).toBeUndefined();
    };
    await refused();
    status = 201;
    await refused();
    status = 200;
    type = 'text/html';
    await refused();
    dns.lookup.mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);
    const inside = await resolve(newClient()).then(() => undefined, (reason: Error) => reason);
    messages.add(inside!.message);
    expect(messages.size).toBe(1);
    type = 'application/oauth-client+json; charset=utf-8';
    await expect(resolve(clientId)).resolves.toBeTruthy();
  });
});
