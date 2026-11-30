import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateArtifact, parseGateArgs, validateArtifact } from './slo-gate.mjs';

function artifact(overrides = {}) {
  return {
    schemaVersion: 1,
    startedAt: '2026-09-04T20:00:00.000Z',
    mode: 'load',
    target: 'http://127.0.0.1:3333',
    paths: ['/api/health', '/api/ready'],
    configuredDurationSeconds: 10,
    configuredRequestsPerSecond: 10,
    requests: 100,
    failures: 0,
    errorRate: 0,
    latencyMs: { min: 10, p50: 20, p95: 40, p99: 60, max: 80 },
    clientSaturation: { peakActive: 2, eventLoopDelayP99Ms: 5, eventLoopDelayMaxMs: 8 },
    statuses: { 200: 100 },
    ...overrides,
  };
}

test('returns a deterministic PASS with individual checks', () => {
  const first = evaluateArtifact(artifact(), 'health');
  const second = evaluateArtifact(artifact(), 'health');
  assert.deepEqual(first, second);
  assert.equal(first.decision, 'PASS');
  assert.equal(first.checks.length, 6);
  assert.ok(first.checks.every((check) => check.pass));
});

test('fails latency, error, delivery, event-loop and network objectives independently', () => {
  const result = evaluateArtifact(artifact({
    requests: 50,
    failures: 5,
    errorRate: 0.1,
    latencyMs: { min: 10, p50: 100, p95: 900, p99: 1_000, max: 1_100 },
    clientSaturation: { peakActive: 5, eventLoopDelayP99Ms: 150, eventLoopDelayMaxMs: 180 },
    statuses: { 200: 45, network_error: 5 },
  }), 'health');
  assert.equal(result.decision, 'FAIL');
  for (const id of ['error_rate', 'latency_p95_ms', 'request_delivery_ratio', 'event_loop_delay_p99_ms', 'network_errors']) {
    assert.equal(result.checks.find((check) => check.id === id)?.pass, false);
  }
});

test('rejects malformed or internally contradictory evidence fail-closed', () => {
  assert.throws(() => validateArtifact(artifact({ errorRate: 0.1 })), /inconsistent/);
  assert.throws(() => validateArtifact(artifact({ statuses: { 200: 99 } })), /equal requests/);
  assert.throws(() => validateArtifact(artifact({ latencyMs: { min: 10, p50: 50, p95: 40, p99: 60, max: 80 } })), /not monotonic/);
  assert.throws(() => validateArtifact(artifact({ requests: Number.NaN })), /integer/);
});

test('refuses production evidence even though evaluation is offline', () => {
  // F0-D9: IP de produção por DZ23_PRODUCTION_IPS (endereço de documentação aqui).
  for (const target of ['https://api.dz23.com.br', 'https://www.dz23.com.br', 'http://203.0.113.23']) {
    assert.throws(() => validateArtifact(artifact({ target }), { DZ23_PRODUCTION_IPS: '203.0.113.23' }), /Production artifacts/);
  }
});

// F0-D9b (auditoria DeepSeek): sem DZ23_PRODUCTION_IPS o gate não sabe quais IPs são produção.
// Um alvo que é IP literal não local é recusado (falha fechado); loopback e nome de host seguem.
test('fails closed on a non-local literal IP target when DZ23_PRODUCTION_IPS is empty', () => {
  for (const env of [{}, { DZ23_PRODUCTION_IPS: '' }, { DZ23_PRODUCTION_IPS: ' , ' }]) {
    for (const target of ['http://203.0.113.23', 'https://198.51.100.7:8443', 'http://[2001:db8::1]']) {
      assert.throws(() => validateArtifact(artifact({ target }), env), /literal IP target requires DZ23_PRODUCTION_IPS/);
    }
    for (const target of ['http://127.0.0.1:3333', 'http://127.0.0.2:3333', 'http://localhost:3333', 'http://[::1]:3333', 'https://qa.example.internal']) {
      assert.doesNotThrow(() => validateArtifact(artifact({ target }), env), `recusou ${target}`);
    }
  }
  // Com a lista explícita, IP literal fora dela é aceito e o da lista continua recusado.
  assert.doesNotThrow(() => validateArtifact(artifact({ target: 'http://198.51.100.7' }), { DZ23_PRODUCTION_IPS: '203.0.113.23' }));
  assert.throws(() => validateArtifact(artifact({ target: 'http://203.0.113.23' }), { DZ23_PRODUCTION_IPS: '203.0.113.23' }), /Production artifacts/);
});

test('supports only explicit inputs and known profiles', () => {
  assert.deepEqual(parseGateArgs(['--input', 'result.json']), { input: 'result.json', profile: 'health' });
  assert.deepEqual(parseGateArgs(['--input=result.json', '--profile=auth']), { input: 'result.json', profile: 'auth' });
  assert.throws(() => parseGateArgs([]), /--input is required/);
  assert.throws(() => parseGateArgs(['--input', 'result.json', '--profile', 'unknown']), /Invalid profile/);
  assert.throws(() => parseGateArgs(['--input', 'a.json', '--input', 'b.json']), /Duplicate option/);
});

// F0-D9b (auditoria Qwen): hostname com ponto final ("app.dz23.com.br.") é o mesmo host de produção.
test('refuses production host written with a trailing dot', () => {
  for (const target of ['http://app.dz23.com.br.', 'https://dz23.com.br.']) {
    assert.throws(() => validateArtifact(artifact({ target }), {}), /Production artifacts/);
  }
});
