import { describe, expect, it } from 'vitest';

import { redactSimulatorHeaders, simulatorSecretFingerprint } from '../scripts/simuladores/redigir-cabecalhos.js';

// F4 FIX-O2 (CI 48550236913, CodeQL js/insufficient-password-hash): a credencial dos simuladores fiscais vira um
// rótulo estável dentro do processo, sem hash do segredo e sem pedaço do segredo no texto guardado.
describe('redação de credenciais dos simuladores fiscais', () => {
  it('a mesma credencial dá sempre o mesmo rótulo e credenciais diferentes dão rótulos diferentes', () => {
    const a = simulatorSecretFingerprint('Basic segredo-sintetico-a');
    const b = simulatorSecretFingerprint('Basic segredo-sintetico-b');
    expect(simulatorSecretFingerprint('Basic segredo-sintetico-a')).toBe(a);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^\[redigido:credencial-\d+\]$/u);
  });

  it('o rótulo não contém nenhum pedaço da credencial nem um resumo dela em hexadecimal', () => {
    const secret = 'chave-sintetica-0123456789abcdef';
    const label = simulatorSecretFingerprint(secret);
    expect(label).not.toContain(secret.slice(0, 6));
    expect(label).not.toMatch(/[0-9a-f]{8,}/u);
  });

  it('só os cabeçalhos de credencial são redigidos', () => {
    const out = redactSimulatorHeaders({ authorization: 'Basic x', 'x-api-key': 'k', cookie: 'c', 'content-type': 'application/json' });
    expect(out['content-type']).toBe('application/json');
    for (const name of ['authorization', 'x-api-key', 'cookie']) expect(out[name]).toMatch(/^\[redigido:credencial-\d+\]$/u);
  });

  it('o módulo não usa hash nem HMAC do segredo', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('../scripts/simuladores/redigir-cabecalhos.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/createHash|createHmac|node:crypto/u);
  });
});
