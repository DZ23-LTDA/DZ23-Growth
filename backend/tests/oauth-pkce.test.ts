import { describe, expect, it } from 'vitest';

import { constantTimeEqual, isCodeVerifier, isS256Challenge, s256Challenge, sha256Hex, verifyS256 } from '../api/src/oauth-server/pkce.js';
import { appendRedirectParams, canonicalResource, isAcceptableIssuer, isAcceptableRedirectUri, matchesRegisteredRedirectUri } from '../api/src/oauth-server/redirect-uri.js';

/*
 * F7-A5 (REQ-F7-031): PKCE, endereço de retorno, emissor e recurso. O verificador e o desafio são o exemplo público do
 * RFC 7636, apêndice B; os endereços são SINTETICO (usuário e senha de mentira, para provar que são recusados).
 */
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

describe('PKCE S256', () => {
  it('o exemplo do RFC 7636 confere', () => {
    expect(s256Challenge(VERIFIER)).toBe(CHALLENGE);
    expect(verifyS256(VERIFIER, CHALLENGE)).toBe(true);
  });

  it('verificador errado, curto, longo ou com caractere proibido não confere', () => {
    expect(verifyS256(`${VERIFIER.slice(0, -1)}l`, CHALLENGE)).toBe(false);
    // `plain`: o próprio desafio como verificador.
    expect(verifyS256(CHALLENGE, CHALLENGE)).toBe(false);
    expect(isCodeVerifier('a'.repeat(42))).toBe(false);
    expect(isCodeVerifier('a'.repeat(43))).toBe(true);
    expect(isCodeVerifier('a'.repeat(128))).toBe(true);
    expect(isCodeVerifier('a'.repeat(129))).toBe(false);
    expect(isCodeVerifier(`${'a'.repeat(43)}=`)).toBe(false);
    expect(isCodeVerifier(`${'a'.repeat(43)}\n`)).toBe(false);
  });

  it('desafio que não é um SHA-256 em base64url é recusado', () => {
    expect(isS256Challenge(CHALLENGE)).toBe(true);
    for (const value of ['', CHALLENGE.slice(1), `${CHALLENGE}=`, `${CHALLENGE}\n`, CHALLENGE.replace('-', '+')]) expect(isS256Challenge(value), value).toBe(false);
  });

  it('comparação por timingSafeEqual aceita tamanhos diferentes sem lançar', () => {
    expect(constantTimeEqual(sha256Hex('a'), sha256Hex('a'))).toBe(true);
    expect(constantTimeEqual(sha256Hex('a'), sha256Hex('b'))).toBe(false);
    expect(constantTimeEqual('curto', sha256Hex('a'))).toBe(false);
  });
});

describe('endereço de retorno', () => {
  const registered = ['https://app.exemplo.com/oauth/retorno'];

  it('idêntico passa; um caractere, barra final, porta, maiúscula, consulta ou esquema diferente é recusado', () => {
    expect(matchesRegisteredRedirectUri(registered[0]!, registered)).toBe(true);
    for (const uri of [
      'https://app.exemplo.com/oauth/retornO', 'https://app.exemplo.com/oauth/retorn', 'https://app.exemplo.com/oauth/retorno/', 'https://app.exemplo.com:443/oauth/retorno',
      'https://app.exemplo.com:8443/oauth/retorno', 'https://App.exemplo.com/oauth/retorno', 'HTTPS://app.exemplo.com/oauth/retorno', 'https://app.exemplo.com/oauth/retorno?x=1',
      'https://app.exemplo.com/oauth/%72etorno', 'https://app.exemplo.com/oauth/x/../retorno', 'http://app.exemplo.com/oauth/retorno', 'https://app.exemplo.com/oauth/retorno#a',
      'https://app.exemplo.com@evil.exemplo/oauth/retorno', 'https://app.exemplo.com.evil.exemplo/oauth/retorno', ' https://app.exemplo.com/oauth/retorno',
    ]) expect(matchesRegisteredRedirectUri(uri, registered), uri).toBe(false);
  });

  it('a porta só varia no próprio computador (OAuth 2.1 §8.4.2 e R-F7-23); o caminho continua exato', () => {
    const local = ['http://127.0.0.1/retorno', 'http://[::1]:3000/retorno', 'http://localhost:3000/retorno'];
    for (const uri of ['http://127.0.0.1/retorno', 'http://127.0.0.1:51004/retorno', 'http://[::1]:9/retorno', 'http://localhost:3000/retorno', 'http://localhost:3001/retorno', 'http://localhost/retorno']) {
      expect(matchesRegisteredRedirectUri(uri, local), uri).toBe(true);
    }
    for (const uri of [
      'http://localhost:3001/retorno/', 'https://localhost:3001/retorno', 'http://localhost.exemplo:3000/retorno', 'http://127.0.0.1:51004/retorno/', 'http://127.0.0.1:51004/', 'http://127.0.0.2:51004/retorno', 'https://127.0.0.1:51004/retorno',
      'http://127.0.0.1:51004' + '@evil.exemplo/retorno', 'http://127.0.0.1:99999/retorno', 'http://127.0.0.1.evil.exemplo/retorno', 'http://127.1:3000/retorno',
    ]) expect(matchesRegisteredRedirectUri(uri, local), uri).toBe(false);
    // Cadastro em https nunca ganha a exceção.
    expect(matchesRegisteredRedirectUri('http://127.0.0.1:3000/oauth/retorno', registered)).toBe(false);
  });

  it('só https ou o próprio computador; sem fragmento, usuário, esquema próprio nem parâmetro da resposta', () => {
    for (const uri of ['https://a.exemplo/', 'http://localhost/x', 'http://127.0.0.1:1/x', 'https://a.exemplo/x?tenant=1']) expect(isAcceptableRedirectUri(uri), uri).toBe(true);
    for (const uri of [
      'http://a.exemplo/x', 'com.exemplo.app:/x', 'javascript:alert(1)', 'data:text/html,x', 'https://a.exemplo/x#y', 'https://usuario:placeholder@a.exemplo/x', 'https://a.exemplo/x?code=1', 'https://a.exemplo/x?st%61te=1',
      'https://a.exemplo\\@evil.exemplo/x', 'https://a.exemplo/ x', 'https://a.exemplo/\nx', 'https://exémplo.com/x', '//a.exemplo/x', '', 'https:a.exemplo/x', 'https:/a.exemplo/x', 'https:///a.exemplo/x', 'HTTPS://a.exemplo/x', `https://a.exemplo/${'x'.repeat(2048)}`,
    ]) expect(isAcceptableRedirectUri(uri), uri).toBe(false);
  });

  it('acrescenta os parâmetros sem reescrever o endereço', () => {
    expect(appendRedirectParams('https://a.exemplo/x', { code: 'a b', state: undefined, iss: 'https://i.exemplo' })).toBe('https://a.exemplo/x?code=a+b&iss=https%3A%2F%2Fi.exemplo');
    expect(appendRedirectParams('https://a.exemplo/x?t=%2f', { state: '&iss=falso' })).toBe('https://a.exemplo/x?t=%2f&state=%26iss%3Dfalso');
  });
});

describe('emissor e recurso', () => {
  it('emissor sem consulta nem fragmento; http só local', () => {
    expect(isAcceptableIssuer('https://api.exemplo.com')).toBe(true);
    expect(isAcceptableIssuer('http://localhost:3333')).toBe(true);
    for (const value of ['http://api.exemplo.com', 'https://api.exemplo.com?x', 'https://api.exemplo.com#x', 'api.exemplo.com']) expect(isAcceptableIssuer(value), value).toBe(false);
  });

  it('recurso: esquema e host em maiúsculas são aceitos; o resto é exato', () => {
    expect(canonicalResource('HTTPS://API.Exemplo.com/mcp')).toBe('https://api.exemplo.com/mcp');
    expect(canonicalResource('https://api.exemplo.com/MCP')).toBe('https://api.exemplo.com/MCP');
    expect(canonicalResource('https://api.exemplo.com/mcp/')).toBe('https://api.exemplo.com/mcp/');
    for (const value of ['api.exemplo.com', 'https://api.exemplo.com/mcp#x', 'http://api.exemplo.com/mcp', 'urn:dz23:mcp']) expect(canonicalResource(value), value).toBeNull();
  });

  it('FIX-F7-W2D: o host acaba na primeira barra ou interrogação, mesmo sem caminho', () => {
    for (const [value, expected] of [
      ['HTTPS://API.Exemplo.com', 'https://api.exemplo.com'], ['https://API.Exemplo.com?Q=/A', 'https://api.exemplo.com?Q=/A'], ['https://API.Exemplo.com//X://Y', 'https://api.exemplo.com//X://Y'],
      ['HTTP://LOCALHOST:80/Mcp', 'http://localhost:80/Mcp'], ['http://[::1]:9/A', 'http://[::1]:9/A'],
    ] as const) expect(canonicalResource(value), value).toBe(expected);
    for (const value of ['https:api.exemplo.com/mcp', 'https:/api.exemplo.com/mcp', 'https:///api.exemplo.com/mcp', 'https://', 'https://usuario@a.exemplo/']) expect(canonicalResource(value), value).toBeNull();
  });

  it('FIX-F7-W2D: endereço hostil não gasta tempo, dentro ou fora do limite de tamanho', () => {
    const dots = '..'.repeat(500_000);
    const hostile = [`A://.${dots}`, `A://.${dots}?\n`, `https://a${dots}/\n`, `https://a.exemplo/${'://.'.repeat(500)}`, `https://${'a.'.repeat(1_000)}`];
    const start = performance.now();
    for (let turn = 0; turn < 20; turn += 1) for (const value of hostile) {
      canonicalResource(value); isAcceptableRedirectUri(value); isAcceptableIssuer(value); matchesRegisteredRedirectUri(value, ['http://localhost/retorno']);
    }
    // Leva poucos milissegundos; a folga é para máquina ocupada. Com volta atrás, um só destes endereços levaria minutos.
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(canonicalResource(hostile[0]!)).toBeNull();
  });
});
