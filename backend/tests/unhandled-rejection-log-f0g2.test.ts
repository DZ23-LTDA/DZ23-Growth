import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import { DrizzleQueryError } from 'drizzle-orm/errors';
import pino from 'pino';
import { describe, expect, it } from 'vitest';

import { createLoggerOptions, logUnhandledRejection } from '../api/src/core/logger.js';

/**
 * F0-G2 item 3: o `unhandledRejection` do main.ts gravava o motivo em `reason`, fora do
 * serializador de erro (que só cobre `err` e `error`). Um erro de banco rejeitado sem dono
 * levava consulta e parâmetros (PII) para o log. Dados SINTÉTICOS.
 */
const CPF = '123.456.789-09';
const EMAIL = 'fulano@example.com';
const env = { LOG_LEVEL: 'info', NODE_ENV: 'test', SERVICE_NAME: 'dz23-api-test' } as const;

function capture() {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { lines.push(String(chunk)); callback(); } });
  return { stream, entries: () => lines.join('').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>) };
}

describe('item 3: unhandledRejection passa pelo serializador de erro', () => {
  it('erro de banco: sem consulta nem parâmetros, com tipo e stack', () => {
    const { stream, entries } = capture();
    const logger = pino(createLoggerOptions(env), stream);
    logUnhandledRejection(logger, new DrizzleQueryError('insert into users (cpf, email) values ($1, $2)', [CPF, EMAIL], new Error('boom')));
    const [entry] = entries();
    expect(JSON.stringify(entry)).not.toContain(CPF);
    expect(JSON.stringify(entry)).not.toContain(EMAIL);
    expect(JSON.stringify(entry)).not.toContain('insert into users');
    expect(entry).toMatchObject({ level: 50, event: 'unhandled_rejection', err: { type: 'DrizzleQueryError', message: 'Failed query' } });
    expect(entry).not.toHaveProperty('reason');
  });

  it('motivo que não é Error (texto, objeto, null) também sai seguro', () => {
    const { stream, entries } = capture();
    const logger = pino(createLoggerOptions(env), stream);
    logUnhandledRejection(logger, `Failed query: select 1\nparams: ${CPF}`);
    logUnhandledRejection(logger, { name: 'Weird', message: 'x', detail: `Key (email)=(${EMAIL})`, params: [CPF] });
    logUnhandledRejection(logger, null);
    logUnhandledRejection(logger, 42);
    const output = entries();
    expect(JSON.stringify(output)).not.toContain(CPF);
    expect(JSON.stringify(output)).not.toContain(EMAIL);
    expect(output[0]).toMatchObject({ err: 'Failed query' });
    expect(output[1]).toMatchObject({ err: { type: 'Weird', message: 'x' } });
    expect(output[2]).toMatchObject({ event: 'unhandled_rejection' });
    expect(output[3]).toMatchObject({ err: 42 });
  });

  it('qualquer log com `err` e sem mensagem não usa a mensagem crua do erro como msg (uncaughtException)', () => {
    const { stream, entries } = capture();
    const logger = pino(createLoggerOptions(env), stream);
    logger.fatal({ event: 'uncaught_exception', err: new DrizzleQueryError('select $1', [CPF], new Error('x')) });
    logger.error({ error: new Error(`Key (email)=(${EMAIL}) already exists.`) });
    const output = entries();
    expect(JSON.stringify(output)).not.toContain(CPF);
    expect(JSON.stringify(output)).not.toContain(EMAIL);
    expect(output[0]).toMatchObject({ msg: 'Failed query' });
    expect(output[1]).toMatchObject({ msg: 'Key (email)=([redacted]) already exists.' });
  });

  it('main.ts usa logUnhandledRejection (não grava `reason` cru)', () => {
    const source = readFileSync(join(__dirname, '..', 'api', 'src', 'main.ts'), 'utf8');
    expect(source).toMatch(/process\.on\('unhandledRejection', \(reason\) => \{\s*logUnhandledRejection\(app\.log, reason\);/u);
    expect(source).not.toMatch(/event: 'unhandled_rejection', reason/u);
  });
});
