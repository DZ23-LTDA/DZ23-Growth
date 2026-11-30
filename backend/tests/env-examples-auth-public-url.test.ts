import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

// F0-B7 (pendência da D7): o login roda no próprio app (não há host auth.*). Nos exemplos de
// produção e homologação, AUTH_PUBLIC_URL é a origem do app, igual a APP_PUBLIC_URL.
function envValue(file: string, key: string): string | undefined {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  return text.match(new RegExp(`^${key}=(.*)$`, 'mu'))?.[1]?.trim();
}

describe('AUTH_PUBLIC_URL nos exemplos de ambiente (F0-B7)', () => {
  it.each(['.env.production.example', '.env.staging.example'])('%s usa a origem do app', (file) => {
    expect(envValue(file, 'AUTH_PUBLIC_URL')).toBe(envValue(file, 'APP_PUBLIC_URL'));
  });

  it('produção aponta para https://app.dz23.com.br', () => {
    expect(envValue('.env.production.example', 'AUTH_PUBLIC_URL')).toBe('https://app.dz23.com.br');
  });
});
