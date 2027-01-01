import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { loadEnv, normalizeBuildMetadataSource } from '../api/src/config/env.js';
import { validEnv } from './helpers/env.js';

describe('environment build metadata normalization', () => {
  const sourceCommit = 'abcdef1234567890abcdef1234567890abcdef12';

  it('defaults to rejecting forwarded client IP headers until an explicit proxy allowlist is configured', () => {
    expect(loadEnv(validEnv()).TRUST_PROXY_HOPS).toBe(0);
    expect(loadEnv(validEnv()).TRUST_PROXY_ADDRESSES).toEqual([]);
  });

  it('parses the exact proxy allowlist and rejects enabling proxy trust without it', () => {
    expect(loadEnv(validEnv({ TRUST_PROXY_HOPS: '1', TRUST_PROXY_ADDRESSES: '192.0.2.19,2001:db8::13' })).TRUST_PROXY_ADDRESSES)
      .toEqual(['192.0.2.19', '2001:db8::13']);
    expect(() => loadEnv(validEnv({ TRUST_PROXY_HOPS: '1' }))).toThrow('TRUST_PROXY_ADDRESS_ALLOWLIST_REQUIRED');
    expect(() => loadEnv(validEnv({ TRUST_PROXY_ADDRESSES: 'not-an-ip' }))).toThrow('TRUST_PROXY_ADDRESS_INVALID');
  });

  it('lê as faixas da camada de proteção e recusa faixa inválida ou larga demais', () => {
    expect(loadEnv(validEnv())).toMatchObject({ TRUST_CDN_RANGES: [], TRUST_CDN_CLIENT_HEADER: 'cf-connecting-ip' });
    expect(loadEnv(validEnv({ TRUST_CDN_RANGES: '203.0.113.0/24, 2001:db8::/32', TRUST_CDN_CLIENT_HEADER: 'True-Client-IP' })))
      .toMatchObject({ TRUST_CDN_RANGES: ['203.0.113.0/24', '2001:db8::/32'], TRUST_CDN_CLIENT_HEADER: 'true-client-ip' });
    for (const faixa of ['203.0.113.0', '203.0.113.0/33', '0.0.0.0/0', '::/0', 'x/24', '203.0.113.0/', '203.0.113.0/24/1']) {
      expect(() => loadEnv(validEnv({ TRUST_CDN_RANGES: faixa })), faixa).toThrow('TRUST_CDN_RANGE_INVALID');
    }
    expect(() => loadEnv(validEnv({ TRUST_CDN_CLIENT_HEADER: 'x: y' }))).toThrow('TRUST_CDN_CLIENT_HEADER_INVALID');
  });

  it('cabeçalho da camada de proteção definido e vazio vale o padrão, e o servidor sabe avisar', () => {
    for (const vazio of ['', '   ']) {
      const config = ConfigService.fromEnv(validEnv({ TRUST_CDN_CLIENT_HEADER: vazio }));
      expect([config.get('TRUST_CDN_CLIENT_HEADER'), config.emptySettings]).toEqual(['cf-connecting-ip', ['TRUST_CDN_CLIENT_HEADER']]);
    }
    expect(ConfigService.fromEnv(validEnv()).emptySettings).toEqual([]);
  });

  it('faixa da camada de proteção: só endereço público e do tamanho das que os provedores publicam; a mensagem diz qual e por quê', () => {
    const recusa = (faixa: string) => {
      try { loadEnv(validEnv({ TRUST_CDN_RANGES: `203.0.113.0/24,${faixa}` })); } catch (error) { return String(error); }
      return '';
    };
    const internas = [
      '10.0.0.0/11', '10.1.2.3/32', '172.16.0.0/12', '172.31.0.0/16', '192.168.1.0/24', '127.0.0.1/32', '169.254.0.0/16', '100.64.0.0/12', '0.0.0.0/11',
      '224.0.0.0/11', '240.0.0.0/11', '192.160.0.0/11', '::1/128', '::/128', 'fc00::/20', 'fd12:3456:789a::/48', 'fe80::/64', 'ff02::/32', '::ffff:10.0.0.0/104', '::ffff:104.16.0.0/109',
    ];
    for (const faixa of internas) {
      expect(recusa(faixa), faixa).toContain('TRUST_CDN_RANGE_INVALID');
      expect(recusa(faixa), faixa).toContain(`${faixa} inclui endereço interno ou reservado`);
    }
    for (const faixa of ['104.0.0.0/8', '104.0.0.0/10', '2606::/16', '2400::/19']) expect(recusa(faixa), faixa).toContain(`${faixa} é larga demais`);
    expect(recusa('x/24')).toContain('x/24 não é uma faixa válida');
    expect(recusa('10.1.2.3/32')).not.toContain('203.0.113.0');

    // As faixas do documento de implantação passam inteiras.
    const documento = /^ *TRUST_CDN_RANGES=(\S+)$/mu.exec(readFileSync(path.resolve(__dirname, '../../docs/security/waf.md'), 'utf8'))![1]!;
    expect(loadEnv(validEnv({ TRUST_CDN_RANGES: documento })).TRUST_CDN_RANGES).toHaveLength(22);
  });

  it('uses SOURCE_COMMIT when BUILD_SHA is a stale deployment label', () => {
    const env = loadEnv(validEnv({
      BUILD_SHA: 'coolify-staging-dry-run',
      SOURCE_COMMIT: sourceCommit,
    }));

    expect(env.BUILD_SHA).toBe(sourceCommit);
  });

  it('uses the authoritative SOURCE_COMMIT when BUILD_SHA contains a valid but stale commit', () => {
    const buildSha = '1111111222222223333333344444444555555555';
    const env = loadEnv(validEnv({
      BUILD_SHA: buildSha,
      SOURCE_COMMIT: sourceCommit,
    }));

    expect(env.BUILD_SHA).toBe(sourceCommit);
  });

  it('preserves BUILD_SHA when SOURCE_COMMIT is not a valid Git commit', () => {
    const buildSha = '1111111222222223333333344444444555555555';
    const env = loadEnv(validEnv({
      BUILD_SHA: buildSha,
      SOURCE_COMMIT: 'unknown',
    }));

    expect(env.BUILD_SHA).toBe(buildSha);
  });

  it('normalizes process env shape before production checks parse it', () => {
    expect(normalizeBuildMetadataSource({
      BUILD_SHA: 'unknown',
      SOURCE_COMMIT: sourceCommit,
    }).BUILD_SHA).toBe(sourceCommit);
  });

  it('replaces legacy service version labels with the current release version', () => {
    const env = loadEnv(validEnv({
      SERVICE_VERSION: '0.1.0',
    }));

    expect(env.SERVICE_VERSION).toBe('1.0.0');
  });

  it('preserves an explicit current service version', () => {
    const env = loadEnv(validEnv({
      SERVICE_VERSION: '1.2.3',
    }));

    expect(env.SERVICE_VERSION).toBe('1.2.3');
  });
});

describe('internal service token safety', () => {
  it('rejects a placeholder token when internal routes are enabled', () => {
    expect(() => loadEnv(validEnv({
      INTERNAL_ROUTES_ENABLED: 'true',
      INTERNAL_SERVICE_TOKEN: 'placeholder-internal-service-token-at-least-32-chars',
    }))).toThrow(/INTERNAL_SERVICE_TOKEN precisa ser um segredo forte/u);
  });

  it('accepts a strong token when internal routes are enabled', () => {
    expect(loadEnv(validEnv({
      INTERNAL_ROUTES_ENABLED: 'true',
      INTERNAL_SERVICE_TOKEN: 'dz23-production-like-token-8d4ca9f7215b630e',
    })).INTERNAL_ROUTES_ENABLED).toBe(true);
  });
});
