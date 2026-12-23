import { describe, expect, it } from 'vitest';

import { requestMarketplaceJson, backoffDecision, classifyHttpFailure, classifyTransportFailure, DEFAULT_BACKOFF_POLICY, parseRetryAfter } from '../api/src/marketplaces/backoff.js';
import { MarketplaceError } from '../api/src/marketplaces/marketplace.port.js';

/*
 * F7-A6 (REQ-F7-046): espera e nova tentativa. O tempo pedido pela loja nunca é encurtado; escrita incerta nunca se repete
 * sozinha.
 */
const NOW = new Date('2026-12-22T12:00:00.000Z');
const limited = (retryAfterMs: number | null) => new MarketplaceError('rate_limited', 'MARKETPLACE_RATE_LIMITED', { retryAfterMs });

describe('F7-A6: Retry-After', () => {
  it.each<[string | null, number | null]>([
    ['30', 30_000], ['0', 0], [' 5 ', 5_000],
    ['Tue, 22 Dec 2026 12:00:45 GMT', 45_000], ['Tue, 22 Dec 2026 11:00:00 GMT', 0],
    [null, null], ['', null], ['-1', null], ['1.5', null], ['logo', null], ['1e3', null], ['99999999999999999999', null],
  ])('%s → %s ms', (value, expected) => {
    expect(parseRetryAfter(value, NOW)).toBe(expected);
  });
});

describe('F7-A6: decisão de espera', () => {
  const ceiling = DEFAULT_BACKOFF_POLICY.ceilingMs;

  it('Retry-After de 30 s: espera pelo menos 30 s, mesmo na 1ª tentativa', () => {
    for (const random of [0, 0.5, 0.999]) {
      const decision = backoffDecision({ error: limited(30_000), attempt: 1, operation: 'leitura', random: () => random });
      expect(decision.action).toBe('repetir');
      expect(decision.delayMs).toBeGreaterThanOrEqual(30_000);
      expect(decision.delayMs).toBeLessThanOrEqual(ceiling);
    }
  });

  it('sem Retry-After cresce por tentativa e nunca passa do teto', () => {
    const policy = { ...DEFAULT_BACKOFF_POLICY, maxAttempts: 1_000 };
    const at = (attempt: number, random: number) => backoffDecision({ error: limited(null), attempt, operation: 'leitura', policy, random: () => random }).delayMs!;
    expect(at(1, 1)).toBe(policy.baseMs);
    expect(at(2, 1)).toBe(policy.baseMs * 2);
    expect(at(4, 1)).toBe(policy.baseMs * 8);
    for (const attempt of [1, 5, 20, 60, 999]) {
      for (const random of [0, 1]) {
        expect(at(attempt, random)).toBeGreaterThan(0);
        expect(at(attempt, random)).toBeLessThanOrEqual(ceiling);
      }
    }
  });

  it('pedido de espera maior que o teto: adia o trabalho pelo tempo pedido, sem encurtar', () => {
    expect(backoffDecision({ error: limited(ceiling + 60_000), attempt: 1, operation: 'leitura', random: () => 0 })).toEqual({ action: 'adiar', delayMs: ceiling + 60_000 });
  });

  it('limite atingido vale para escrita: a loja recusou, nada foi gravado', () => {
    expect(backoffDecision({ error: limited(1_000), attempt: 1, operation: 'escrita' }).action).toBe('repetir');
  });

  it('resultado incerto: leitura repete; escrita confere antes', () => {
    const uncertain = new MarketplaceError('uncertain', 'MARKETPLACE_TIMEOUT');
    expect(backoffDecision({ error: uncertain, attempt: 1, operation: 'leitura' }).action).toBe('repetir');
    expect(backoffDecision({ error: uncertain, attempt: 1, operation: 'escrita' })).toEqual({ action: 'conferir', delayMs: null });
  });

  it('recusa definitiva, configuração e fim das tentativas param', () => {
    const stop = { action: 'parar', delayMs: null };
    expect(backoffDecision({ error: new MarketplaceError('rejected', 'MARKETPLACE_REJECTED'), attempt: 1, operation: 'leitura' })).toEqual(stop);
    expect(backoffDecision({ error: new MarketplaceError('not_attempted', 'MARKETPLACE_CONNECTION_REQUIRED'), attempt: 1, operation: 'leitura' })).toEqual(stop);
    expect(backoffDecision({ error: new MarketplaceError('not_attempted', 'MARKETPLACE_UNREACHABLE', { retryable: true }), attempt: 1, operation: 'escrita' }).action).toBe('repetir');
    expect(backoffDecision({ error: limited(1_000), attempt: DEFAULT_BACKOFF_POLICY.maxAttempts, operation: 'leitura' })).toEqual(stop);
    expect(backoffDecision({ error: new Error('defeito nosso'), attempt: 1, operation: 'leitura' })).toEqual(stop);
  });
});

describe('F7-A6: classificação da falha', () => {
  const http = (status: number, headers: Record<string, string> = {}) => classifyHttpFailure({ status, headers: new Headers(headers) }, { in: 'nenhum' }, NOW);
  const own = { in: 'cabecalho', name: 'x-rate-limit-reset', unit: 'ms' } as const;
  const wait = (headers: Record<string, string>) => classifyHttpFailure({ status: 429, headers: new Headers(headers) }, own, NOW).retryAfterMs;

  it.each<[number, string, string]>([
    [400, 'rejected', 'MARKETPLACE_REJECTED'], [401, 'rejected', 'MARKETPLACE_TOKEN_REJECTED'], [403, 'rejected', 'MARKETPLACE_PERMISSION_DENIED'],
    [404, 'rejected', 'MARKETPLACE_NOT_FOUND'], [422, 'rejected', 'MARKETPLACE_REJECTED'], [302, 'rejected', 'MARKETPLACE_REJECTED'],
    [408, 'uncertain', 'MARKETPLACE_UNAVAILABLE'], [500, 'uncertain', 'MARKETPLACE_UNAVAILABLE'], [502, 'uncertain', 'MARKETPLACE_UNAVAILABLE'],
    [504, 'uncertain', 'MARKETPLACE_UNAVAILABLE'], [429, 'rate_limited', 'MARKETPLACE_RATE_LIMITED'],
  ])('HTTP %i → %s', (status, kind, code) => {
    expect(http(status)).toMatchObject({ kind, code });
  });

  it('lê o tempo no cabeçalho que a loja declara e, sem ele, no Retry-After padrão', () => {
    expect(wait({ 'x-rate-limit-reset': '1500' })).toBe(1_500);
    expect(wait({ 'retry-after': '30' })).toBe(30_000);
    expect(wait({ 'x-rate-limit-reset': '-5' })).toBeNull();
    expect(http(429).retryAfterMs).toBeNull();
  });

  it('com os dois cabeçalhos vale a espera maior', () => {
    expect(wait({ 'x-rate-limit-reset': '1500', 'retry-after': '30' })).toBe(30_000);
  });

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])('%s: nada chegou à loja', (code) => {
    const error = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code }) });
    expect(classifyTransportFailure(error)).toMatchObject({ kind: 'not_attempted', retryable: true, code: 'MARKETPLACE_UNREACHABLE' });
  });

  it.each(['ECONNRESET', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'QUALQUER'])('%s: pode ter chegado', (code) => {
    expect(classifyTransportFailure(Object.assign(new Error('x'), { code })).kind).toBe('uncertain');
  });

  it('destino recusado pela trava de rede interna: nada chegou e não adianta repetir', () => {
    expect(classifyTransportFailure(Object.assign(new Error('x'), { code: 'PUBLIC_NETWORK_TARGET_REJECTED' }))).toMatchObject({ kind: 'not_attempted', retryable: false });
  });

  it('a falha do transporte não leva a mensagem original (pode ter endereço com token)', () => {
    const failure = classifyTransportFailure(new Error('https://loja.test/auth?refresh_token=SINTETICO-abc'));
    expect(`${failure.message} ${failure.stack} ${JSON.stringify(failure)} ${String(failure.cause)}`).not.toContain('SINTETICO-abc');
  });
});

describe('FIX-F7-W1: quem chama também pode cancelar', () => {
  it('o sinal de quem chama derruba a chamada antes do prazo, com resultado incerto', async () => {
    const outside = new AbortController();
    const call = requestMarketplaceJson(new URL('https://loja.exemplo/pedidos'), { method: 'GET', signal: outside.signal }, {
      timeoutMs: 2_000, waitHint: { in: 'nenhum' }, now: () => new Date(),
      fetch: (_url, init) => new Promise((_resolve, reject) => { init.signal!.addEventListener('abort', () => reject(init.signal!.reason as Error)); }),
    });
    const started = Date.now();
    outside.abort();
    await expect(call).rejects.toMatchObject({ kind: 'uncertain', code: 'MARKETPLACE_TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
