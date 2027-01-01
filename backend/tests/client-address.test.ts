import { afterEach, describe, expect, it, vi } from 'vitest';

import { warnMissingTrustProxy } from '../api/src/core/logger.js';
import { cdnClientAddress } from '../api/src/security/client-address.js';
import { buildTestApp } from './helpers/app.js';

/* De quem é o pedido: o endereço que o cabeçalho da camada de proteção informa só vale quando o pedido veio mesmo dela. */
const FAIXAS = { TRUST_CDN_RANGES: ['203.0.113.0/24', '2001:db8:cd::/48'], TRUST_CDN_CLIENT_HEADER: 'cf-connecting-ip' };

describe('endereço do cliente atrás da camada de proteção', () => {
  const ler = (ip: string, valor?: string | string[]) => cdnClientAddress(FAIXAS)!(ip, valor === undefined ? {} : { 'cf-connecting-ip': valor });

  it('vindo das faixas dela, vale o cabeçalho; de fora, não', () => {
    expect(ler('203.0.113.7', '177.10.10.7')).toBe('177.10.10.7');
    expect(ler('::ffff:203.0.113.7', '2804:14c:1:2::9')).toBe('2804:14c:1:2::9');
    expect(ler('2001:db8:cd::1', '177.10.10.7')).toBe('177.10.10.7');
    for (const ip of ['198.51.100.9', '192.0.2.19', '2001:db8:ce::1', '127.0.0.1', '']) expect(ler(ip, '177.10.10.7'), ip).toBeUndefined();
  });

  it('cabeçalho ausente, repetido ou que não é um endereço só: fica o endereço de quem conectou', () => {
    for (const valor of [undefined, '', 'x', '177.10.10.7, 177.10.10.8', ['177.10.10.7', '177.10.10.8'], '177.10.10.7:80', '177.10.10.0/24', 'fe80::1%eth0']) {
      expect(ler('203.0.113.7', valor), String(valor)).toBeUndefined();
    }
  });

  it('sem faixas configuradas não há o que ler', () => {
    expect(cdnClientAddress({ ...FAIXAS, TRUST_CDN_RANGES: [] })).toBeUndefined();
  });
});

describe('limite de uso e entrada usam o mesmo endereço', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
  afterEach(async () => { await context?.close(); context = undefined; });
  const entrar = async (remoteAddress: string, headers: Record<string, string>) => (await context!.app.inject({
    method: 'POST', url: '/api/auth/login', remoteAddress, headers, payload: { email: 'ninguem@example.invalid', password: 'senha-de-teste' },
  })).statusCode;
  const abrir = async () => {
    context = await buildTestApp({ RATE_LIMIT_MAX: '1', TRUST_PROXY_HOPS: '1', TRUST_PROXY_ADDRESSES: '192.0.2.19', TRUST_CDN_RANGES: '203.0.113.0/24' });
  };

  it('dois clientes pela mesma borda não dividem o limite; o mesmo cliente por outra borda, sim', async () => {
    await abrir();
    const via = (borda: string, cliente: string) => entrar('192.0.2.19', { 'x-forwarded-for': borda, 'cf-connecting-ip': cliente });
    expect(await via('203.0.113.7', '177.10.10.7')).toBe(401);
    expect(await via('203.0.113.7', '177.10.10.8')).toBe(401);
    expect(await via('203.0.113.99', '177.10.10.7')).toBe(429);
  });

  it('quem não vem do proxy configurado, ou vem dele sem passar pela proteção, não escolhe o próprio endereço', async () => {
    await abrir();
    // Direto na porta da API, dizendo ser a borda.
    expect(await entrar('198.51.100.9', { 'x-forwarded-for': '203.0.113.7', 'cf-connecting-ip': '177.10.10.1' })).toBe(401);
    expect(await entrar('198.51.100.9', { 'x-forwarded-for': '203.0.113.7', 'cf-connecting-ip': '177.10.10.2' })).toBe(429);
    // Pelo proxy, mas sem a proteção na frente.
    expect(await entrar('192.0.2.19', { 'x-forwarded-for': '198.51.100.10', 'cf-connecting-ip': '177.10.10.3' })).toBe(401);
    expect(await entrar('192.0.2.19', { 'x-forwarded-for': '198.51.100.10', 'cf-connecting-ip': '177.10.10.4' })).toBe(429);
  });
});

describe('aviso ao subir', () => {
  it('em produção sem o proxy configurado avisa uma vez, sem travar; configurado ou fora de produção, não', () => {
    const avisos = (env: Parameters<typeof warnMissingTrustProxy>[1]) => {
      const warn = vi.fn();
      warnMissingTrustProxy({ warn } as never, env);
      return warn.mock.calls;
    };
    const falta = avisos({ NODE_ENV: 'production', TRUST_PROXY_HOPS: 0, TRUST_PROXY_ADDRESSES: [] });
    expect(falta).toHaveLength(1);
    expect(falta[0]).toMatchObject([{ event: 'trust_proxy_missing' }, expect.stringContaining('TRUST_PROXY_HOPS')]);
    expect(avisos({ NODE_ENV: 'production', TRUST_PROXY_HOPS: 0, TRUST_PROXY_ADDRESSES: ['192.0.2.19'] })).toHaveLength(1);
    expect(avisos({ NODE_ENV: 'production', TRUST_PROXY_HOPS: 1, TRUST_PROXY_ADDRESSES: ['192.0.2.19'] })).toEqual([]);
    expect(avisos({ NODE_ENV: 'development', TRUST_PROXY_HOPS: 0, TRUST_PROXY_ADDRESSES: [] })).toEqual([]);
  });
});
