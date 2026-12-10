import { describe, expect, it } from 'vitest';

import {
  CONNECT_STATE_TTL_MS,
  ConnectStateError,
  connectStateKey,
  openFinanceWebhookPathToken,
  signConnectState,
  verifyConnectState,
  webhookPathTokenMatches,
} from '../api/src/banking/connections/connect-state.js';

/*
 * F3-D3: o `state` da conexão de Open Finance amarra empresa, usuário, um nonce de uso único e o prazo
 * (10 min). Assinado com HMAC-SHA256 (chave derivada por HKDF de um segredo do servidor); qualquer
 * byte trocado, prazo vencido ou formato estranho → CONNECT_STATE_INVALID (403), sem dizer qual.
 */
const secret = 'segredo-de-teste-com-mais-de-32-caracteres-0123456789';
const key = connectStateKey(secret);
const now = Date.UTC(2026, 11, 3, 12, 0, 0);
const base = { tenantId: 'tenant-a', companyId: 'company-a', userId: 'user-a', nonce: 'nonce-0123456789abcdef', expiresAt: now + CONNECT_STATE_TTL_MS };

function invalid(run: () => unknown): ConnectStateError {
  try {
    run();
  } catch (error) {
    return error as ConnectStateError;
  }
  throw new Error('não lançou');
}

describe('F3-D3: state da conexão de Open Finance', () => {
  it('assina e confere: devolve empresa, usuário e nonce; texto curto e só com caracteres de URL', () => {
    const state = signConnectState(base, key);
    expect(state).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/u);
    expect(state.length).toBeLessThan(400);
    expect(verifyConnectState(state, key, now)).toEqual({ tenantId: 'tenant-a', companyId: 'company-a', userId: 'user-a', nonce: base.nonce, expiresAt: base.expiresAt });
  });

  it('prazo de 10 minutos: vencido (ou um segundo depois) → CONNECT_STATE_INVALID 403', () => {
    expect(CONNECT_STATE_TTL_MS).toBe(10 * 60 * 1000);
    const state = signConnectState(base, key);
    expect(verifyConnectState(state, key, base.expiresAt - 1).companyId).toBe('company-a');
    const error = invalid(() => verifyConnectState(state, key, base.expiresAt + 1000));
    expect(error).toBeInstanceOf(ConnectStateError);
    expect(error.code).toBe('CONNECT_STATE_INVALID');
    expect(error.statusCode).toBe(403);
  });

  it('adulterado: trocar a empresa no corpo, um byte da assinatura, ou assinar com outra chave → recusado', () => {
    const state = signConnectState(base, key);
    const [body, signature] = state.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString('utf8')), c: 'company-b' })).toString('base64url');
    expect(invalid(() => verifyConnectState(`${forged}.${signature}`, key, now)).code).toBe('CONNECT_STATE_INVALID');
    const flipped = `${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`;
    expect(invalid(() => verifyConnectState(`${body}.${flipped}`, key, now)).code).toBe('CONNECT_STATE_INVALID');
    const otherKey = connectStateKey(`${secret}-outro`);
    expect(invalid(() => verifyConnectState(signConnectState(base, otherKey), key, now)).code).toBe('CONNECT_STATE_INVALID');
  });

  it('formato estranho (vazio, sem ponto, grande demais, JSON inválido, versão errada) → recusado sem lançar outro erro', () => {
    for (const value of ['', 'abc', '.', 'a.b.c', 'x'.repeat(2000), `${Buffer.from('{').toString('base64url')}.${'A'.repeat(43)}`]) {
      expect(invalid(() => verifyConnectState(value, key, now)).code, value.slice(0, 20)).toBe('CONNECT_STATE_INVALID');
    }
    const v2 = Buffer.from(JSON.stringify({ v: 2, t: 'a', c: 'b', u: 'c', n: 'nonce-0123456789abcdef', e: now + 1000 })).toString('base64url');
    expect(invalid(() => verifyConnectState(`${v2}.${'A'.repeat(43)}`, key, now)).code).toBe('CONNECT_STATE_INVALID');
  });

  it('não assina dados ruins: ids vazios, nonce curto ou prazo além de 10 minutos', () => {
    expect(() => signConnectState({ ...base, companyId: '' }, key)).toThrow();
    expect(() => signConnectState({ ...base, nonce: 'curto' }, key)).toThrow();
    expect(() => signConnectState({ ...base, expiresAt: Number.NaN }, key)).toThrow();
    expect(() => connectStateKey('curto')).toThrow();
  });

  it('token do caminho do aviso: derivado do segredo (não é o segredo), 43 caracteres, comparação em tempo constante', () => {
    const token = openFinanceWebhookPathToken('segredo-de-aviso-do-simulador-open-finance');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(token).not.toContain('segredo');
    expect(openFinanceWebhookPathToken('segredo-de-aviso-do-simulador-open-finance')).toBe(token);
    expect(openFinanceWebhookPathToken('outro-segredo-de-aviso-0123456789')).not.toBe(token);
    expect(webhookPathTokenMatches(token, token)).toBe(true);
    expect(webhookPathTokenMatches(`${token.slice(0, -1)}x`, token)).toBe(false);
    expect(webhookPathTokenMatches('', token)).toBe(false);
    expect(webhookPathTokenMatches(`${token}a`, token)).toBe(false);
  });
});
