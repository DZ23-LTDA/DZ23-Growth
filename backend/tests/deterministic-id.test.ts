import { hkdfSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { DeterministicIdError, deterministicUuid } from '../shared/src/deterministic-id.js';

/*
 * F3-A2: id idempotente único para o código novo da F3. HKDF-SHA256 (material = partes unidas por
 * \u0000, salt vazio, info), 16 bytes, versão 8 e variante RFC 9562.
 */

const UUID_V8 = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

describe('deterministicUuid', () => {
  it('estável: mesma entrada → mesmo id, no formato versão 8', () => {
    const first = deterministicUuid('dz23:f3:ledger-entry:v1', ['tenant-a', 'company-a', 'settlement-1']);
    expect(first).toMatch(UUID_V8);
    expect(deterministicUuid('dz23:f3:ledger-entry:v1', ['tenant-a', 'company-a', 'settlement-1'])).toBe(first);
  });

  it('muda com info, com qualquer parte e com a ordem', () => {
    const base = deterministicUuid('dz23:f3:a:v1', ['x', 'y']);
    expect(deterministicUuid('dz23:f3:b:v1', ['x', 'y'])).not.toBe(base);
    expect(deterministicUuid('dz23:f3:a:v1', ['x', 'z'])).not.toBe(base);
    expect(deterministicUuid('dz23:f3:a:v1', ['y', 'x'])).not.toBe(base);
  });

  it('confere com a derivação de referência (HKDF-SHA256, salt vazio)', () => {
    const hex = Buffer.from(hkdfSync('sha256', 'a\u0000b', '', 'dz23:teste:v1', 16)).toString('hex');
    const id = deterministicUuid('dz23:teste:v1', ['a', 'b']);
    const compact = id.replace(/-/gu, '');
    // Só os bits de versão (nibble 12) e de variante (2 bits altos do nibble 16) mudam.
    expect(compact.slice(0, 12)).toBe(hex.slice(0, 12));
    expect(compact[12]).toBe('8');
    expect(compact.slice(13, 16)).toBe(hex.slice(13, 16));
    expect(Number.parseInt(compact[16]!, 16) & 0x3).toBe(Number.parseInt(hex[16]!, 16) & 0x3);
    expect(compact.slice(17)).toBe(hex.slice(17));
  });

  it('valor fixo (regressão: trocar a derivação muda todos os ids gravados)', () => {
    // Calculado à parte em Python (hmac/hashlib, RFC 5869 com salt = 32 bytes zero), ver evidência F03/A2.
    expect(deterministicUuid('dz23:teste:v1', ['a', 'b'])).toBe('31147424-1477-844b-8aaa-ee7542e9837e');
  });

  it('recusa info vazia, nenhuma parte, parte não-texto e parte com \\u0000 (colisão de junção)', () => {
    expect(() => deterministicUuid('', ['a'])).toThrow(DeterministicIdError);
    expect(() => deterministicUuid('dz23:x:v1', [])).toThrow(DeterministicIdError);
    expect(() => deterministicUuid('dz23:x:v1', [1 as unknown as string])).toThrow(DeterministicIdError);
    expect(() => deterministicUuid('dz23:x:v1', ['a\u0000b'])).toThrow(DeterministicIdError);
  });
});
