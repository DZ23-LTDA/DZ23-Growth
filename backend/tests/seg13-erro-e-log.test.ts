import { Writable } from 'node:stream';

import Fastify from 'fastify';
import pino from 'pino';
import { describe, expect, it } from 'vitest';

import { createLoggerOptions } from '../api/src/core/logger.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerLoggerPlugin } from '../api/src/plugins/logger.js';

/*
 * SEG-13: token, chave Pix, conta, cartão, CPF, SQL e stack não saem na resposta nem no log,
 * inclusive quando vêm dentro da mensagem do provedor. Dados inventados.
 */
const env = { LOG_LEVEL: 'info', NODE_ENV: 'production', SERVICE_NAME: 'dz23-api-test' } as const;
const secrets = {
  bearer: 'Bearer abcDEF1234567890abcDEF', jwt: `eyJhbGciOi${'.'}eyJzdWIiOiIx${'.'}c2lnbmF0dXJh`, key: ['sk', 'live', 'aB3dE5fG7hJ9kL2mN4pQ6rS8'].join('_'),
  dsn: 'segredoDoBanco', clientSecret: 'cs-9f8e7d6c5b4a', cpf: '529.982.247-25', cpfRaw: '52998224725', cnpj: '11.222.333/0001-81',
  card: '4111 1111 1111 1111', cardRaw: '5555555555554444', email: 'cliente@banco.com.br', phone: '+5511987654321', pix: '123e4567-e89b-42d3-a456-426614174000', account: '98765-4',
};
const providerText = [
  `Provedor recusou: Authorization: ${secrets.bearer}; jwt ${secrets.jwt}; chave ${secrets.key}`,
  `postgresql://app:${secrets.dsn}@db:5432/x {"client_secret":"${secrets.clientSecret}"}`,
  `CPF ${secrets.cpf} ${secrets.cpfRaw} CNPJ ${secrets.cnpj} cartão ${secrets.card} ${secrets.cardRaw}`,
  `chave pix ${secrets.pix} de ${secrets.email} ${secrets.phone} agência 1234 conta ${secrets.account}`,
];

function capture() {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { lines.push(String(chunk)); callback(); } });
  return { stream, text: () => lines.join('') };
}

function expectClean(output: string) {
  for (const [name, value] of Object.entries(secrets)) expect(output, `vazou ${name}`).not.toContain(value.replace(/^Bearer /u, ''));
}

describe('SEG-13: log', () => {
  it('mensagem de erro do provedor (err, error, causa, texto solto) sai sem segredo nem dado pessoal', () => {
    for (const text of providerText) {
      const { stream, text: output } = capture();
      const logger = pino(createLoggerOptions(env), stream);
      logger.error({ event: 'x', err: Object.assign(new Error(text), { code: 'PROVIDER_REJECTED' }) }, 'falhou');
      logger.error({ error: new Error('fora', { cause: new Error(text) }) });
      logger.error(new Error(text));
      logger.warn({ motivo: text, resposta: { corpo: [{ texto: text }] } }, text);
      logger.info(text);
      expectClean(output());
      expect(output()).toContain('PROVIDER_REJECTED');
    }
  });

  it('telefone sem pontuação, do WhatsApp ou depois do nome do campo, não fica no log; número que não é telefone fica', () => {
    const phones = [
      'contactWaId 5511987654321', 'telefone 11987654321', 'Telefone: 1133334444', 'phone=5521987654321', '"customerPhone":"21987654321"', 'WhatsApp do cliente: 011987654321',
      'waId=5511987654321', 'celular (11987654321)', 'mensagem para 5511987654321 recusada', 'fone 2133334444',
      'tel 11987654321', 'Tel.: 1133334444', 'para 551133334444 recusada', '551187654321@s.whatsapp.net',
    ];
    const { stream, text } = capture();
    const logger = pino(createLoggerOptions(env), stream);
    for (const line of phones) logger.warn({ erro: new Error(line), motivo: line, contactWaId: '5511987654321' }, line);
    expect(text()).not.toMatch(/987654321|87654321|33334444/u);

    const kept = ['pedido 11987654321', 'hotel 11987654321', 'pedido 1133334444', 'durou 1790000000000 ms', 'phone_number_id 109876543210987', 'nota 35261211222333000181550010000000011000000015', 'lote 5511987654321987'];
    const second = capture();
    for (const line of kept) pino(createLoggerOptions(env), second.stream).warn(line);
    for (const line of kept) expect(second.text()).toContain(line);
  });

  it('campo sensível em qualquer profundidade é trocado; o que serve ao diagnóstico fica', () => {
    const { stream, text } = capture();
    const logger = pino(createLoggerOptions(env), stream);
    const secret = 'valor-que-nao-pode-sair';
    logger.info({
      requestId: 'req-1', tenantId: '11111111-1111-4111-8111-111111111111', durationMs: 1234567890123, statusCode: 502,
      provider: { authorization: secret, accessToken: secret, refresh_token: secret, apiKey: secret, pixKey: secret, chavePix: secret, cpf: secret, cardNumber: secret, cvv: secret, nested: [{ client_secret: secret, senha: secret }] },
    }, 'chamada');
    expect(text()).not.toContain(secret);
    const entry = JSON.parse(text()) as Record<string, unknown>;
    expect(entry).toMatchObject({ requestId: 'req-1', tenantId: '11111111-1111-4111-8111-111111111111', durationMs: 1234567890123, statusCode: 502, msg: 'chamada' });
  });
});

describe('SEG-13: resposta ao cliente', () => {
  it('5xx e 4xx, com código do provedor ou não: sem stack, SQL, segredo nem dado pessoal; log da rota também limpo', async () => {
    const { stream, text } = capture();
    const app = Fastify({ logger: { ...createLoggerOptions(env), stream } });
    await registerErrorHandlerPlugin(app);
    await registerLoggerPlugin(app);
    const full = providerText.join(' | ');
    const fail = (extra: object) => async () => { throw Object.assign(new Error(full), extra); };
    app.get('/500', fail({}));
    app.get('/502', fail({ statusCode: 502, code: 'PROVIDER_DOWN', details: { raw: full } }));
    app.get('/503', fail({ statusCode: 503, code: 'X', expose: true }));
    app.get('/422', fail({ statusCode: 422, code: 'PROVIDER_REJECTED', providerCode: 'E1', details: [{ campo: 'x', mensagem: full, token: secrets.clientSecret }] }));
    app.get('/400', fail({ statusCode: 400, code: 'Y', details: { mensagem: full } }));
    app.get('/sql', async () => { throw Object.assign(new Error('Failed query: select segredo from parties where cpf = $1\nparams: 1'), { statusCode: 409, code: '23505' }); });
    try {
      for (const url of ['/500', '/502', '/503', '/422', '/400', '/sql', `/nao-existe/${secrets.cpf}/${secrets.email}`, `/nao-existe/${encodeURIComponent(secrets.email)}?token=${secrets.clientSecret}`]) {
        const response = await app.inject({ method: 'GET', url });
        expect(response.statusCode, url).toBeGreaterThanOrEqual(400);
        expectClean(response.body);
        expect(response.body, url).not.toMatch(/\bat .+:\d+:\d+|select segredo|params:|"stack"/u);
      }
      expect((await app.inject({ method: 'GET', url: '/422' })).json().error.details.providerCode).toBe('E1');
    } finally { await app.close(); }
    expectClean(text());
    expect(text()).not.toMatch(/%40/u);
  });

  it('código de biblioteca, da rede ou do certificado fica no log; o do produto chega à tela', async () => {
    const { stream, text } = capture();
    const app = Fastify({ logger: { ...createLoggerOptions(env), stream } });
    app.decorate('config', { get: () => 'production' } as never);
    await registerErrorHandlerPlugin(app);
    let code: unknown;
    app.get('/', async () => { throw Object.assign(new Error('x'), { statusCode: 502, code }); });
    const answer = async (value: unknown) => { code = value; return (await app.inject({ method: 'GET', url: '/' })).json().error.code; };
    try {
      for (const internal of ['ABORT_ERR', 'FST_ERR_REP_ALREADY_SENT', 'HPE_INVALID_CONSTANT', 'NR_CLOSED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
        'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED', 'INVALID_CA', 'HOSTNAME_MISMATCH', 'ECONNREFUSED', '57P01', 'UND_ERR_SOCKET']) {
        expect(await answer(internal), internal).toBe('INTERNAL_SERVER_ERROR');
        expect(text(), internal).toContain(internal);
      }
      for (const product of ['PROVIDER_DOWN', 'EMAIL_PROVIDER_UNAVAILABLE', 'CERTIFICATE_INVALID', 'CERTIFICATE_REMOVAL_UNAVAILABLE', 'DEPLOYMENT_PLAN_STALE', 'DEPENDENCY_MISSING', 'AUTH_TEMPORARILY_UNAVAILABLE']) {
        expect(await answer(product), product).toBe(product);
      }
      for (const odd of [20, true, { a: 1 }, null]) expect(await answer(odd), String(odd)).toBe('HTTP_ERROR');
    } finally { await app.close(); }
  });

  it('mensagem de negócio comum chega inteira à tela', async () => {
    const app = Fastify();
    await registerErrorHandlerPlugin(app);
    app.get('/', async () => { throw Object.assign(new Error('Pedido 1234 já foi faturado em 10/12/2026. Total R$ 1.234,56.'), { statusCode: 409, code: 'SALE_ALREADY_INVOICED', details: { orderId: '11111111-1111-4111-8111-111111111111', number: 12345678901 } }); });
    try {
      const { error } = (await app.inject({ method: 'GET', url: '/' })).json();
      expect(error.message).toBe('Pedido 1234 já foi faturado em 10/12/2026. Total R$ 1.234,56.');
      expect(error.details).toEqual({ orderId: '11111111-1111-4111-8111-111111111111', number: 12345678901 });
    } finally { await app.close(); }
  });
});