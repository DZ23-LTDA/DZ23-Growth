import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { logHandledRequestError, registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';

import type { FastifyInstance } from 'fastify';

describe('error handler logging', () => {
  it('records controlled client rejections once without serializing the original error', () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const original = new Error('sensitive request detail');

    logHandledRequestError(logger, {
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      message: 'Request validation failed.',
      details: {},
    }, original);

    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith({
      event: 'request_failed',
      code: 'VALIDATION_ERROR',
      statusCode: 400,
    });
    expect(logger.error).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(original.message);
  });

  it('keeps server failures at error level with diagnostic context', () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const original = new Error('database unavailable');

    logHandledRequestError(logger, {
      code: 'INTERNAL_SERVER_ERROR',
      statusCode: 500,
      message: 'Internal server error.',
      details: {},
    }, original);

    expect(logger.error).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith({
      event: 'request_failed',
      code: 'INTERNAL_SERVER_ERROR',
      statusCode: 500,
      error: original,
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('código do erro na resposta', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => { await app?.close(); app = undefined; });

  async function answer(environment: string, error: Record<string, unknown>) {
    const lines: string[] = [];
    app = Fastify({ logger: { level: 'error', stream: { write: (line: string) => { lines.push(line); } } } });
    app.decorate('config', { get: () => environment } as never);
    await registerErrorHandlerPlugin(app);
    app.get('/', async () => { throw Object.assign(new Error('detalhe interno'), error); });
    const response = await app.inject('/');
    return { status: response.statusCode, body: response.body, code: response.json().error.code as string, log: lines.join('') };
  }

  const INTERNAL = ['40P01', '57014', '23505', 'XX000', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED'];

  it.each(INTERNAL)('%s em produção: a resposta traz o código geral e o log guarda o original', async (code) => {
    const { status, code: shown, body, log } = await answer('production', { code });
    expect([status, shown]).toEqual([500, 'INTERNAL_SERVER_ERROR']);
    expect(body).not.toContain(code);
    expect(log).toContain(code);
  });

  it.each(INTERNAL)('%s fora de produção continua na resposta', async (code) => {
    expect((await answer('test', { code })).code).toBe(code);
  });

  it.each([
    ['CREDENTIALS_UNAVAILABLE', 503], ['EVOLUTION_UNAVAILABLE', 502], ['EXPORT_FAILED', 500], ['ERP_OFFLINE', 503], ['STORE', 500],
    // Resposta ao próprio pedido (4xx) não muda.
    ['FST_ERR_CTP_BODY_TOO_LARGE', 413], ['23505', 409],
  ])('%s (%i) é do produto e continua em produção', async (code, statusCode) => {
    expect(await answer('production', { code, statusCode })).toMatchObject({ status: statusCode, code });
  });
});
