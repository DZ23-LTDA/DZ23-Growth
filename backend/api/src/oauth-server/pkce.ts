/**
 * F7-A5: PKCE (RFC 7636) e comparações em tempo constante. Só `S256`: o OAuth 2.1 (rascunho 16 em diante) tirou o `plain`.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

/** RFC 7636 §4.1: 43 a 128 caracteres não reservados. */
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/u;
/** O desafio S256 é sempre um SHA-256 em base64url sem preenchimento: 43 caracteres. */
const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/u;

export function isCodeVerifier(value: string): boolean {
  return VERIFIER.test(value);
}

export function isS256Challenge(value: string): boolean {
  return S256_CHALLENGE.test(value);
}

export function s256Challenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function verifyS256(verifier: string, challenge: string): boolean {
  return isCodeVerifier(verifier) && constantTimeEqual(s256Challenge(verifier), challenge);
}

/** Resumo guardado no banco no lugar de código, token e segredo (todos com 256 bits aleatórios). */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Os valores comparados aqui têm tamanho fixo e público; só o conteúdo não pode vazar pelo tempo. */
export function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
