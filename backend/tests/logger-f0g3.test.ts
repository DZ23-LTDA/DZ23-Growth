import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import { DrizzleQueryError } from 'drizzle-orm/errors';
import pino from 'pino';
import { describe, expect, it } from 'vitest';

import { createLoggerOptions } from '../api/src/core/logger.js';

/**
 * F0-G3 item 4: a falha ao iniciar o servidor (main.ts) gravava `app.log.error(error)` com o
 * Error cru como primeiro argumento. O pino põe o erro em `err` (serializado), mas usa
 * `err.message` CRU como `msg` — fora do filtro (consulta e parâmetros com PII).
 * Dados SINTÉTICOS.
 */
const CPF = '123.456.789-09';
const EMAIL = 'fulano@example.com';
const env = { LOG_LEVEL: 'info', NODE_ENV: 'test', SERVICE_NAME: 'dz23-api-test' } as const;

function capture() {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { lines.push(String(chunk)); callback(); } });
  return { stream, entries: () => lines.join('').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>) };
}

describe('F0-G3 item 4: Error como primeiro argumento do log passa pelo filtro', () => {
  it('logger.error(erroDeBanco) sem mensagem: msg filtrada, err serializado, sem PII', () => {
    const { stream, entries } = capture();
    const logger = pino(createLoggerOptions(env), stream);
    logger.error(new DrizzleQueryError('insert into users (cpf, email) values ($1, $2)', [CPF, EMAIL], new Error('boom')));
    logger.error(new Error(`Key (email)=(${EMAIL}) already exists.`));
    const output = entries();
    expect(JSON.stringify(output)).not.toContain(CPF);
    expect(JSON.stringify(output)).not.toContain(EMAIL);
    expect(JSON.stringify(output)).not.toContain('insert into users');
    expect(output[0]).toMatchObject({ level: 50, msg: 'Failed query', err: { type: 'DrizzleQueryError', message: 'Failed query' } });
    expect(output[1]).toMatchObject({ msg: 'Key (email)=([redacted]) already exists.', err: { type: 'Error' } });
  });

  it('logger.error(erro, "mensagem explícita") mantém a mensagem e serializa o erro', () => {
    const { stream, entries } = capture();
    const logger = pino(createLoggerOptions(env), stream);
    logger.error(new DrizzleQueryError('select $1', [CPF], new Error('x')), 'falha ao consultar');
    const [entry] = entries();
    expect(JSON.stringify(entry)).not.toContain(CPF);
    expect(entry).toMatchObject({ msg: 'falha ao consultar', err: { type: 'DrizzleQueryError', message: 'Failed query' } });
  });

  it('main.ts registra a falha de início com `err` (pelo serializador), não com o Error cru', () => {
    const source = readFileSync(join(__dirname, '..', 'api', 'src', 'main.ts'), 'utf8');
    expect(source).not.toMatch(/app\.log\.error\(error\)/u);
    expect(source).toMatch(/app\.log\.error\(\{ event: 'app_start_failed', err: error \}\)/u);
  });
});
