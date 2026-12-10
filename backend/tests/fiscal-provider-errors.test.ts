import { describe, expect, it } from 'vitest';

import {
  FISCAL_PROVIDER_ERROR_CODES,
  ProviderError,
  isProviderError,
  mayHaveReachedProvider,
  type FiscalProviderErrorCode,
} from '../api/src/fiscal/providers/index.js';

/*
 * F4-D1: erros da porta de provedor fiscal. `mayHaveReachedProvider` segue a regra de NOT_ISSUED_CODES
 * de fiscal-focus.service.ts: só é "não chegou" quando o provedor respondeu recusando ou o pedido nem saiu.
 * Timeout, conexão perdida depois de conectar e resposta grande demais (o provedor recebeu e respondeu)
 * podem ter emitido: quem chama reconsulta antes de qualquer reenvio (situacao_incerta).
 */
describe('F4-D1 ProviderError', () => {
  it('timeout e conexão perdida dizem mayHaveReachedProvider = true', () => {
    expect(new ProviderError('FISCAL_PROVIDER_TIMEOUT').mayHaveReachedProvider).toBe(true);
    expect(new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST').mayHaveReachedProvider).toBe(true);
    expect(mayHaveReachedProvider('FISCAL_PROVIDER_TIMEOUT')).toBe(true);
    expect(mayHaveReachedProvider('FISCAL_PROVIDER_CONNECTION_LOST')).toBe(true);
  });

  it.each<[FiscalProviderErrorCode, boolean]>([
    ['FISCAL_PROVIDER_NOT_CONNECTED', false],
    ['FISCAL_PROVIDER_CREDENTIAL_REJECTED', false],
    ['FISCAL_PROVIDER_UNREACHABLE', false],
    ['FISCAL_PROVIDER_CONNECTION_LOST', true],
    ['FISCAL_PROVIDER_TIMEOUT', true],
    ['FISCAL_PROVIDER_REJECTED', false],
    ['FISCAL_PROVIDER_RESPONSE_TOO_LARGE', true],
    ['FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', false],
  ])('%s → mayHaveReachedProvider = %s', (code, expected) => {
    expect(new ProviderError(code).mayHaveReachedProvider).toBe(expected);
    expect(mayHaveReachedProvider(code)).toBe(expected);
  });

  it('a lista de códigos é exatamente a do plano', () => {
    expect([...FISCAL_PROVIDER_ERROR_CODES].sort()).toEqual([
      'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE',
      'FISCAL_PROVIDER_CONNECTION_LOST',
      'FISCAL_PROVIDER_CREDENTIAL_REJECTED',
      'FISCAL_PROVIDER_NOT_CONNECTED',
      'FISCAL_PROVIDER_REJECTED',
      'FISCAL_PROVIDER_RESPONSE_TOO_LARGE',
      'FISCAL_PROVIDER_TIMEOUT',
      'FISCAL_PROVIDER_UNREACHABLE',
    ]);
  });

  it('não deixa quem cria o erro "desligar" a incerteza de um timeout', () => {
    const error = new ProviderError('FISCAL_PROVIDER_TIMEOUT', { message: 'qualquer' });
    expect(error.mayHaveReachedProvider).toBe(true);
  });

  it('sem credencial responde 409 FISCAL_PROVIDER_NOT_CONNECTED com a próxima ação', () => {
    const error = new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
    expect(error.statusCode).toBe(409);
    expect(error.code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    expect(error.message).toMatch(/aguardando credencial/i);
    expect(error.message).toMatch(/Configura/);
  });

  it('cada código tem status HTTP de erro e mensagem em pt-BR com próxima ação', () => {
    for (const code of FISCAL_PROVIDER_ERROR_CODES) {
      const error = new ProviderError(code);
      expect(error.statusCode).toBeGreaterThanOrEqual(400);
      expect(error.statusCode).toBeLessThan(600);
      expect(error.message.length).toBeGreaterThan(20);
      expect(error.toJSON()).toEqual({ code, message: error.message, mayHaveReachedProvider: error.mayHaveReachedProvider });
    }
    expect(new ProviderError('FISCAL_PROVIDER_TIMEOUT').statusCode).toBe(504);
    expect(new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE').statusCode).toBe(409);
  });

  it('o erro de timeout pede reconsulta, nunca reenvio', () => {
    expect(new ProviderError('FISCAL_PROVIDER_TIMEOUT').message).toMatch(/consult/i);
    expect(new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST').message).toMatch(/consult/i);
  });

  it('guarda a causa sem expor no JSON e é reconhecido por isProviderError', () => {
    const cause = new Error('token=segredo-SINTETICO');
    const error = new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { cause });
    expect(error.cause).toBe(cause);
    expect(JSON.stringify(error.toJSON())).not.toContain('segredo');
    expect(isProviderError(error)).toBe(true);
    expect(isProviderError(new Error('x'))).toBe(false);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('ProviderError');
  });
});
