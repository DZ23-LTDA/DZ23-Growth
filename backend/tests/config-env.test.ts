import { describe, expect, it } from 'vitest';

import { loadEnv, normalizeBuildMetadataSource } from '../api/src/config/env.js';
import { validEnv } from './helpers/env.js';

describe('environment build metadata normalization', () => {
  const sourceCommit = 'abcdef1234567890abcdef1234567890abcdef12';

  it('defaults to rejecting forwarded client IP headers until an explicit proxy allowlist is configured', () => {
    expect(loadEnv(validEnv()).TRUST_PROXY_HOPS).toBe(0);
    expect(loadEnv(validEnv()).TRUST_PROXY_ADDRESSES).toEqual([]);
  });

  it('parses the exact proxy allowlist and rejects enabling proxy trust without it', () => {
    expect(loadEnv(validEnv({ TRUST_PROXY_HOPS: '1', TRUST_PROXY_ADDRESSES: '10.0.2.19,fd87:e96:4930::13' })).TRUST_PROXY_ADDRESSES)
      .toEqual(['10.0.2.19', 'fd87:e96:4930::13']);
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
