import assert from 'node:assert/strict';
import test from 'node:test';

import { parseArgs, runHarness, validateResolvedTarget, validateTarget } from './load-harness.mjs';

test('defaults to a bounded loopback-only load run', () => {
  const config = parseArgs([], {});
  assert.equal(config.target.href, 'http://127.0.0.1:3333/');
  assert.equal(config.mode, 'load');
  assert.equal(config.concurrency, 5);
  assert.equal(config.requestsPerSecond, 5);
  assert.equal(config.durationSeconds, 30);
});

// F0-D9: o IP de produção vem de DZ23_PRODUCTION_IPS (endereço de documentação 203.0.113.0/24 aqui).
const PRODUCTION_IP = '203.0.113.23';

test('always refuses every DZ23 production hostname and every IP listed in DZ23_PRODUCTION_IPS', () => {
  for (const target of ['https://dz23.com.br', 'https://www.dz23.com.br', 'https://app.dz23.com.br', 'https://api.dz23.com.br', `http://${PRODUCTION_IP}`]) {
    assert.throws(() => validateTarget(new URL(target), { DZ23_PERF_ALLOW_QA: 'true', DZ23_PERF_QA_HOSTS: new URL(target).hostname, DZ23_PRODUCTION_IPS: PRODUCTION_IP }), /always forbidden/);
  }
});

test('requires both an explicit QA switch and exact hostname allowlist', () => {
  const target = new URL('https://qa.example.internal');
  assert.throws(() => validateTarget(target, {}), /require DZ23_PERF_ALLOW_QA/);
  assert.throws(() => validateTarget(target, { DZ23_PERF_ALLOW_QA: 'true', DZ23_PERF_QA_HOSTS: 'other.example.internal' }), /not present/);
  assert.doesNotThrow(() => validateTarget(target, { DZ23_PERF_ALLOW_QA: 'true', DZ23_PERF_QA_HOSTS: 'qa.example.internal' }));
});

test('refuses a QA alias that resolves to an IP listed in DZ23_PRODUCTION_IPS', async () => {
  const resolver = async (hostname) => (hostname === 'qa.example.internal' ? [{ address: PRODUCTION_IP, family: 4 }] : []);
  await assert.rejects(() => validateResolvedTarget(new URL('https://qa.example.internal'), resolver, { DZ23_PRODUCTION_IPS: PRODUCTION_IP }), /resolves to a production address/);
});

// F0-D9b: sem DZ23_PRODUCTION_IPS, a única fonte dos IPs de produção é o DNS dos hosts de
// produção. Se ele falhar (erro ou resposta vazia), o harness não sabe o que é produção: recusa.
test('fails closed when DZ23_PRODUCTION_IPS is empty and production DNS fails', async () => {
  const qa = new URL('https://qa.example.internal');
  const prodDnsThrows = async (hostname) => {
    if (hostname === 'qa.example.internal') return [{ address: '192.0.2.99', family: 4 }];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
  };
  const prodDnsEmpty = async (hostname) => (hostname === 'qa.example.internal' ? [{ address: '192.0.2.99', family: 4 }] : []);
  for (const env of [{}, { DZ23_PRODUCTION_IPS: '' }, { DZ23_PRODUCTION_IPS: ' , ' }]) {
    await assert.rejects(() => validateResolvedTarget(qa, prodDnsThrows, env), /production DNS lookup failed and DZ23_PRODUCTION_IPS is empty/);
    await assert.rejects(() => validateResolvedTarget(qa, prodDnsEmpty, env), /production DNS lookup failed and DZ23_PRODUCTION_IPS is empty/);
  }
  // Com a lista explícita, a falha de DNS de produção não impede: a lista é a fonte.
  await assert.doesNotReject(() => validateResolvedTarget(qa, prodDnsThrows, { DZ23_PRODUCTION_IPS: PRODUCTION_IP }));
});

test('refuses when the DNS resolver throws for every hostname (target included)', async () => {
  const alwaysThrows = async (hostname) => { throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${hostname}`), { code: 'EAI_AGAIN' }); };
  await assert.rejects(() => validateResolvedTarget(new URL('https://qa.example.internal'), alwaysThrows, {}), /production DNS lookup failed/);
  await assert.rejects(() => validateResolvedTarget(new URL('https://qa.example.internal'), alwaysThrows, { DZ23_PRODUCTION_IPS: PRODUCTION_IP }), /Target hostname did not resolve/);
});

test('refuses a QA alias that resolves to the same address as a production hostname', async () => {
  const sameAsApi = async (hostname) => (hostname === 'api.dz23.com.br' || hostname === 'qa.example.internal'
    ? [{ address: '198.51.100.7', family: 4 }]
    : [{ address: '192.0.2.50', family: 4 }]);
  await assert.rejects(() => validateResolvedTarget(new URL('https://qa.example.internal'), sameAsApi, {}), /resolves to a production address/);
  const separate = async (hostname) => (hostname === 'qa.example.internal' ? [{ address: '192.0.2.99', family: 4 }] : [{ address: '198.51.100.7', family: 4 }]);
  await assert.doesNotReject(() => validateResolvedTarget(new URL('https://qa.example.internal'), separate, {}));
});

test('refuses embedded credentials, unsafe paths and excessive controls', () => {
  assert.throws(() => parseArgs(['--target', 'http://user:pass@localhost']), /Credentials/);
  assert.throws(() => parseArgs(['--paths', '//external.example']), /Unsafe path/);
  assert.throws(() => parseArgs(['--mode', 'stress', '--concurrency', '51']), /between 1 and 50/);
  assert.throws(() => parseArgs(['--mode', 'load', '--rps', '101']), /between 1 and 100/);
  assert.throws(() => parseArgs(['--mode', 'soak', '--duration', '14401']), /between 1 and 14400/);
});

test('collects latency, status, throughput and client saturation without leaking response bodies', async () => {
  const config = parseArgs(['--duration', '1', '--concurrency', '2', '--paths', '/api/health,/api/ready'], {});
  let clock = 0;
  const result = await runHarness(config, {
    now: () => (clock += 100),
    sleep: async () => {},
    fetchImpl: async () => new Response('{"secret":"must-not-appear"}', { status: 200 }),
  });
  assert.ok(result.requests > 0);
  assert.equal(result.failures, 0);
  assert.equal(result.statuses['200'], result.requests);
  assert.ok(result.latencyMs.p95 > 0);
  assert.ok(result.clientSaturation.peakActive >= 1);
  assert.ok(result.clientSaturation.peakActive <= config.concurrency);
  assert.equal(result.configuredRequestsPerSecond, 5);
  assert.doesNotMatch(JSON.stringify(result), /must-not-appear|secret/);
});
