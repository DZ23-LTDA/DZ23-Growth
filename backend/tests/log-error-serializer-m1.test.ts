import { Writable } from 'node:stream';

import { DrizzleQueryError } from 'drizzle-orm/errors';
import Fastify from 'fastify';
import { DatabaseError } from 'pg';
import pino from 'pino';
import { describe, expect, it } from 'vitest';

import { createLoggerOptions } from '../api/src/core/logger.js';
import { sanitizeLogErrorMessage, serializeLogError } from '../api/src/core/log-error-serializer.js';
import { logHandledRequestError, registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';

/**
 * F0-G (M1 da revisão focada): log de erro de banco sem PII. Dados SINTÉTICOS.
 * Pino real (o mesmo do Fastify) e o DrizzleQueryError real do drizzle-orm, com a causa
 * DatabaseError real do pg (detail com e-mail, where, constraint e tabela).
 */
const CPF = '123.456.789-09';
const PHONE = '+5511999999999';
const EMAIL = 'fulano@example.com';
const MESSAGE_TEXT = `Oi, meu CPF é ${CPF}`;
const env = { LOG_LEVEL: 'info', NODE_ENV: 'test', SERVICE_NAME: 'dz23-api-test' } as const;

function databaseFailure() {
  const cause = new DatabaseError('duplicate key value violates unique constraint "users_email_key"', 120, 'error');
  Object.assign(cause, {
    code: '23505', detail: `Key (email)=(${EMAIL}) already exists.`, constraint: 'users_email_key',
    table: 'users', schema: 'public', routine: '_bt_check_unique', where: `SQL statement "insert ... ${EMAIL}"`,
    internalQuery: `select '${EMAIL}'`,
  });
  return new DrizzleQueryError('insert into inbox_messages (body, phone, email) values ($1, $2, $3)', [MESSAGE_TEXT, PHONE, EMAIL], cause);
}

function capture() {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { lines.push(String(chunk)); callback(); } });
  return { stream, text: () => lines.join('') };
}

function expectNoPii(output: string) {
  for (const secret of [CPF, PHONE, EMAIL, 'insert into inbox_messages', '"params"', '"detail"', '"where"', 'internalQuery', '"query"']) {
    expect(output, `log contém ${secret}`).not.toContain(secret);
  }
}

describe('M1: serializador único de erro para log', () => {
  it('RED documentado: o pino padrão grava params e detail do erro de banco', () => {
    const { stream, text } = capture();
    const logger = pino({ level: 'info' }, stream);
    logger.error({ error: databaseFailure() }, 'falhou');
    logger.error({ err: databaseFailure() }, 'falhou');
    expect(text()).toContain(CPF);
    expect(text()).toContain(EMAIL);
  });

  it('com createLoggerOptions: `err` e `error` saem sem query, params, detail e where, mantendo code, constraint, table e routine', () => {
    const { stream, text } = capture();
    const logger = pino(createLoggerOptions(env), stream);
    logger.error({ event: 'request_failed', error: databaseFailure() }, 'falhou');
    logger.child({ requestId: 'r-1' }).error({ event: 'omnichannel_outbox_run_failed', err: databaseFailure() }, 'falhou');
    const output = text();
    expectNoPii(output);
    const [first, second] = output.trim().split('\n').map((line) => JSON.parse(line) as Record<string, Record<string, unknown>>);
    for (const entry of [first!.error, second!.err]) {
      expect(entry).toMatchObject({
        type: 'DrizzleQueryError',
        message: 'Failed query',
        cause: { type: 'DatabaseError', code: '23505', constraint: 'users_email_key', table: 'users', schema: 'public', routine: '_bt_check_unique' },
      });
      expect(entry.stack).toMatch(/^\s+at /u);
    }
  });

  it('pelo Fastify: o error-handler (5xx) e request.log não gravam PII', async () => {
    const { stream, text } = capture();
    const app = Fastify({ logger: { ...createLoggerOptions(env), stream } });
    await registerErrorHandlerPlugin(app);
    app.get('/falha', async () => { throw databaseFailure(); });
    app.get('/log', async (request) => { request.log.error({ err: databaseFailure() }, 'post-commit failed'); return { ok: true }; });
    try {
      const failed = await app.inject({ method: 'GET', url: '/falha' });
      expect(failed.statusCode).toBe(500);
      expect(failed.body).not.toContain(CPF);
      await app.inject({ method: 'GET', url: '/log' });
      logHandledRequestError(app.log, { code: 'INTERNAL', statusCode: 500, message: 'x' } as never, databaseFailure());
    } finally {
      await app.close();
    }
    const output = text();
    expect(output).toContain('23505');
    expectNoPii(output);
  });

  it('mensagem sanitizada: sem consulta, params nem valores citados pelo Postgres', () => {
    expect(sanitizeLogErrorMessage(`Failed query: select 1\nparams: ${CPF}`)).toBe('Failed query');
    expect(sanitizeLogErrorMessage(`Key (email)=(${EMAIL}) already exists.`)).toBe('Key (email)=([redacted]) already exists.');
    expect(sanitizeLogErrorMessage('invalid input syntax for type uuid: "abc-123"')).toBe('invalid input syntax for type uuid: [redacted]');
    expect(sanitizeLogErrorMessage('x'.repeat(400))).toHaveLength(301);
    expect(serializeLogError(undefined)).toBeUndefined();
    expect(serializeLogError(`Failed query: x\nparams: ${PHONE}`)).toBe('Failed query');
    expect(serializeLogError({ name: 'BillingFeatureError', message: 'nope', code: 'X', statusCode: 403, details: { email: EMAIL } }))
      .toEqual({ type: 'BillingFeatureError', message: 'nope', code: 'X', statusCode: 403 });
  });
});
