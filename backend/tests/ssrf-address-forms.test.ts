import { describe, expect, it } from 'vitest';

import { assertSafeIntegrationBaseUrl } from '../api/src/integration-connections/integration-base-url.security.js';
import { isPublicAddress, resolvePublicAddresses } from '../api/src/security/public-network-fetch.js';
import { isDeniedIpLiteral, isPublicIpAddress } from '../api/src/security/ip-address-policy.js';
import { URLS_INTERNAS } from './ssrf-address-forms.fixture.js';

// F0-B6 (auditoria Qwen da B5b): a mesma regra de rede vale para o texto da URL e para o IP que o
// DNS devolve. Cada forma abaixo chega a um endereço interno e precisa ser recusada.
const ENDERECOS_RESOLVIDOS_INTERNOS: Array<[string, 4 | 6]> = [
  ['100.64.1.1', 4],
  ['::ffff:10.0.0.1', 6],
  ['::ffff:a00:1', 6],
  ['::ffff:0:a00:1', 6],
  ['::a00:1', 6],
  ['64:ff9b::a00:1', 6],
  ['2002:c0a8:101::1', 6],
  ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 6],
  // Faixas de tradução recusadas por inteiro, mesmo embutindo IPv4 público (como já faziam os
  // consumidores de e-mail e Ollama).
  ['64:ff9b::808:808', 6],
  ['2002:808:808::1', 6],
  ['::808:808', 6],
];

describe('SSRF: formas alternativas de endereço interno', () => {
  it.each(URLS_INTERNAS)('a URL de integração %s é recusada', (url) => {
    expect(() => assertSafeIntegrationBaseUrl(url)).toThrowError(expect.objectContaining({ code: 'INTEGRATION_BASE_URL_UNSAFE' }));
  });

  it.each(ENDERECOS_RESOLVIDOS_INTERNOS)('o IP resolvido %s é recusado', async (address, family) => {
    expect(isPublicAddress(address, family)).toBe(false);
    expect(isPublicIpAddress(address)).toBe(false);
    await expect(resolvePublicAddresses('rebind.example', async () => [{ address, family }]))
      .rejects.toMatchObject({ code: 'PUBLIC_NETWORK_TARGET_REJECTED' });
  });

  it.each([
    ['8.8.8.8'],
    ['2606:4700:4700::1111'],
    ['::ffff:8.8.8.8'],
  ])('o endereço público %s continua aceito', (address) => {
    expect(isPublicIpAddress(address)).toBe(true);
    expect(isDeniedIpLiteral(address)).toBe(false);
  });

  it('aceita URL pública com IP literal público', () => {
    expect(assertSafeIntegrationBaseUrl('https://8.8.8.8/')).toBe('https://8.8.8.8');
    expect(assertSafeIntegrationBaseUrl('https://[2606:4700:4700::1111]/')).toBe('https://[2606:4700:4700::1111]');
  });

  it('nome de domínio não é tratado como IP', () => {
    expect(isDeniedIpLiteral('provider.example.com')).toBe(false);
  });
});
