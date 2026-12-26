import { describe, expect, it } from 'vitest';

import { normalizeError } from '../api/src/core/errors.js';
import { AccountFlowsUnavailableError } from '../api/src/auth/account-flows/account-flow.persistence.js';
import { PublicAuthError } from '../api/src/routes/auth/index.js';
import { authTemporarilyUnavailableError } from '../api/src/routes/auth/public-auth.errors.js';

/**
 * isFastifyError matches anything carrying a `code`, so a domain error reaches
 * that branch before the statusCode one. The tenant list rode in details and was
 * silently dropped: the API answered 409 correctly and the login screen had
 * nothing to build the company chooser from.
 */
describe('error details reaching the client', () => {
  it('keeps the details of an answered 4xx', () => {
    const tenants = [{ id: 'tenant_1', slug: 'a', name: 'A' }, { id: 'tenant_2', slug: 'b', name: 'B' }];
    const error = new PublicAuthError('LOGIN_TENANT_SELECTION_REQUIRED', 'Selecione a empresa.', 409, { tenants });

    const normalized = normalizeError(error);

    expect(normalized.statusCode).toBe(409);
    expect(normalized.code).toBe('LOGIN_TENANT_SELECTION_REQUIRED');
    expect(normalized.details).toEqual({ tenants });
  });

  it('never leaks details or a message out of a 5xx', () => {
    const error = Object.assign(new Error('connection string is postgres://user:placeholder-password@localhost'), {
      code: 'DB_DOWN',
      statusCode: 500,
      details: { host: 'internal-db', query: 'select 1' },
    });

    const normalized = normalizeError(error);

    expect(normalized.statusCode).toBe(500);
    expect(normalized.message).toBe('Internal server error.');
    expect(normalized.details).toEqual({});
  });

  it('returns an empty object when there are no details to pass on', () => {
    const error = new PublicAuthError('LOGIN_PASSWORD_INVALID', 'Invalid login credentials.');

    expect(normalizeError(error).details).toEqual({});
  });

  it('sanitizes account-flow diagnostics at the HTTP boundary', () => {
    const error = new AccountFlowsUnavailableError(
      'Account flow repository is unavailable: secret database detail (código 42501)',
    );

    expect(normalizeError(error)).toMatchObject({
      statusCode: 500,
      code: 'ACCOUNT_FLOWS_UNAVAILABLE',
      message: 'Internal server error.',
      details: {},
    });
  });

  it('keeps the client message and Retry-After of an exposed 503', () => {
    expect(normalizeError(authTemporarilyUnavailableError())).toEqual({
      statusCode: 503,
      code: 'AUTH_TEMPORARILY_UNAVAILABLE',
      message: 'Login indisponível no momento. Tente novamente em alguns minutos.',
      details: {},
      headers: { 'Retry-After': '30' },
    });
  });

  it('never echoes upstream response headers carried by a third-party error', () => {
    const error = Object.assign(new Error('upstream failed'), {
      code: 'UPSTREAM_DOWN',
      statusCode: 502,
      headers: { 'set-cookie': 'upstream=secret', 'request-id': 'req_upstream' },
    });

    const normalized = normalizeError(error);

    expect(normalized.message).toBe('Internal server error.');
    expect(normalized.headers).toBeUndefined();
  });

  it('F0-B7: responseHeaders only passes headers on the allow list (Retry-After)', () => {
    const error = new PublicAuthError('AUTH_TEMPORARILY_UNAVAILABLE', 'Indisponível.', 503, {}, {
      expose: true,
      responseHeaders: { 'Retry-After': '30', 'Set-Cookie': 'sessao=roubada', Location: 'https://evil.example' },
    });

    expect(normalizeError(error).headers).toEqual({ 'Retry-After': '30' });
  });

  it('F0-B7: an error whose responseHeaders has only headers off the list carries no headers', () => {
    const error = new PublicAuthError('AUTH_TEMPORARILY_UNAVAILABLE', 'Indisponível.', 503, {}, {
      expose: true,
      responseHeaders: { 'set-cookie': 'x=y', 'x-powered-by': 'dz23' },
    });

    expect(normalizeError(error).headers).toBeUndefined();
  });
});

describe('erro com código que não é texto', () => {
  it.each([
    ['operação abortada (código numérico)', Object.assign(new Error('This operation was aborted'), { name: 'AbortError', code: 20 }), 500, 'INTERNAL_SERVER_ERROR'],
    ['código numérico com situação', Object.assign(new Error('recusado'), { code: 7, statusCode: 429 }), 429, 'RATE_LIMIT_EXCEEDED'],
    ['objeto sem nome', { code: 'XPTO' }, 500, 'XPTO'],
  ])('%s: responde no formato padrão, sem quebrar o tratador', (_caso, error, statusCode, code) => {
    expect(normalizeError(error)).toMatchObject({ statusCode, code });
  });
});
