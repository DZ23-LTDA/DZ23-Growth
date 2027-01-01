import { describe, expect, it } from 'vitest';

import { PasskeyService, resolvePasskeyConfig } from '../api/src/auth/index.js';

type Values = Record<string, string | undefined>;
const production = (values: Values = {}): Values => ({
  NODE_ENV: 'production', APP_PUBLIC_URL: 'https://www.dz23.com.br', WEBAUTHN_ORIGIN: 'https://app.dz23.com.br',
  WEBAUTHN_ADMIN_ORIGIN: 'https://adm.dz23.com.br', WEBAUTHN_RP_ID: 'dz23.com.br', ...values,
});
const resolve = (values: Values) => resolvePasskeyConfig({ get: ((key: string) => values[key]) as never });

describe('endereços em que a chave de acesso vale', () => {
  it('são exatamente o do site e o da Administração Master, sob o domínio comum', () => {
    expect(resolve(production())).toEqual({
      rpName: 'DZ23', rpId: 'dz23.com.br', origins: { site: 'https://app.dz23.com.br', admin: 'https://adm.dz23.com.br' },
    });
  });

  it('sem configuração própria, vale o endereço do site', () => {
    expect(resolve({ APP_PUBLIC_URL: 'https://app.dz23.com.br' })).toEqual({
      rpName: 'DZ23', rpId: 'app.dz23.com.br', origins: { site: 'https://app.dz23.com.br' },
    });
  });

  it('em desenvolvimento, o endereço local serve', () => {
    expect(resolve({ NODE_ENV: 'development', APP_PUBLIC_URL: 'http://localhost:5173' }).origins).toEqual({ site: 'http://localhost:5173' });
  });

  it.each<[string, Values, string]>([
    ['curinga', { WEBAUTHN_ORIGIN: 'https://*.dz23.com.br' }, 'WEBAUTHN_ORIGIN_INVALID'],
    ['mais de um endereço na mesma variável', { WEBAUTHN_ORIGIN: 'https://app.dz23.com.br,https://adm.dz23.com.br' }, 'WEBAUTHN_ORIGIN_INVALID'],
    ['caminho', { WEBAUTHN_ORIGIN: 'https://app.dz23.com.br/entrar' }, 'WEBAUTHN_ORIGIN_INVALID'],
    ['http', { WEBAUTHN_ORIGIN: 'http://app.dz23.com.br' }, 'WEBAUTHN_ORIGIN_INVALID'],
    ['localhost', { WEBAUTHN_ORIGIN: 'http://localhost:3000', WEBAUTHN_RP_ID: 'localhost' }, 'WEBAUTHN_ORIGIN_INVALID'],
    ['localhost na administração', { WEBAUTHN_ADMIN_ORIGIN: 'https://localhost' }, 'WEBAUTHN_ADMIN_ORIGIN_INVALID'],
    ['número de IP', { WEBAUTHN_ORIGIN: 'https://10.0.0.1', WEBAUTHN_RP_ID: '10.0.0.1' }, 'WEBAUTHN_ORIGIN_INVALID'],
    ['o mesmo endereço nas duas superfícies', { WEBAUTHN_ADMIN_ORIGIN: 'https://app.dz23.com.br' }, 'WEBAUTHN_ADMIN_ORIGIN_INVALID'],
    ['domínio que muitos dividem', { WEBAUTHN_RP_ID: 'com.br' }, 'WEBAUTHN_RP_ID_TOO_BROAD'],
    ['domínio de primeiro nível', { WEBAUTHN_RP_ID: 'br' }, 'WEBAUTHN_RP_ID_TOO_BROAD'],
    ['domínio que não contém o site', { WEBAUTHN_RP_ID: 'adm.dz23.com.br' }, 'WEBAUTHN_RP_ID_ORIGIN_MISMATCH'],
    ['administração fora do domínio', { WEBAUTHN_ADMIN_ORIGIN: 'https://adm.outro.com.br' }, 'WEBAUTHN_RP_ID_ORIGIN_MISMATCH'],
    ['domínio parecido, sem o ponto', { WEBAUTHN_ORIGIN: 'https://meudz23.com.br', WEBAUTHN_ADMIN_ORIGIN: undefined }, 'WEBAUTHN_RP_ID_ORIGIN_MISMATCH'],
  ])('em produção, recusa ao subir: %s', (_name, values, code) => {
    expect(() => resolve(production(values))).toThrow(code);
  });

  it('cada pedido é preso ao endereço de onde veio; outro qualquer é recusado', () => {
    const service = new PasskeyService({} as never, resolve(production()));
    expect(service.originFor('https://app.dz23.com.br', true)).toBe('https://app.dz23.com.br');
    expect(service.originFor('https://adm.dz23.com.br', true)).toBe('https://adm.dz23.com.br');
    for (const origin of ['https://www.dz23.com.br', 'https://app.dz23.com.br.exemplo.com', 'https://app.dz23.com.br:8443', 'http://app.dz23.com.br', 'null', undefined]) {
      expect(() => service.originFor(origin, true), String(origin)).toThrow(expect.objectContaining({ code: 'PASSKEY_ORIGIN_NOT_ALLOWED' }) as never);
    }
  });
});
