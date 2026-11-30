#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

const PROFILES = Object.freeze({
  health: { maxErrorRate: 0.001, maxP95Ms: 500, minDeliveryRatio: 0.90, maxEventLoopP99Ms: 100 },
  auth: { maxErrorRate: 0.005, maxP95Ms: 750, minDeliveryRatio: 0.90, maxEventLoopP99Ms: 100 },
  'core-read': { maxErrorRate: 0.005, maxP95Ms: 1_500, minDeliveryRatio: 0.90, maxEventLoopP99Ms: 100 },
});

// F0-D9 (A25): o IP do servidor antigo saiu do código; IPs de produção vêm de DZ23_PRODUCTION_IPS.
const PRODUCTION_HOSTS = new Set(['dz23.com.br', 'www.dz23.com.br', 'app.dz23.com.br', 'api.dz23.com.br']);
const productionAddresses = (env) => new Set((env.DZ23_PRODUCTION_IPS ?? '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean));

export function parseGateArgs(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('--')) throw new Error(`Unknown positional argument: ${argument}`);
    const [key, inlineValue] = argument.slice(2).split('=', 2);
    const value = inlineValue ?? argv[index + 1];
    if (inlineValue === undefined) index += 1;
    if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
    if (!['input', 'profile'].includes(key)) throw new Error(`Unknown option: --${key}`);
    if (values.has(key)) throw new Error(`Duplicate option: --${key}`);
    values.set(key, value);
  }
  const input = values.get('input');
  if (!input) throw new Error('--input is required.');
  const profile = values.get('profile') ?? 'health';
  if (!PROFILES[profile]) throw new Error(`Invalid profile: ${profile}. Expected health, auth or core-read.`);
  return { input, profile };
}

export function evaluateArtifact(value, profileName = 'health') {
  const profile = PROFILES[profileName];
  if (!profile) throw new Error(`Unknown SLO profile: ${profileName}`);
  const artifact = validateArtifact(value);
  const expectedRequests = artifact.configuredRequestsPerSecond * artifact.configuredDurationSeconds;
  const deliveryRatio = expectedRequests === 0 ? 0 : artifact.requests / expectedRequests;
  const checks = [
    check('requests_present', artifact.requests > 0, artifact.requests, '> 0'),
    check('error_rate', artifact.errorRate <= profile.maxErrorRate, artifact.errorRate, `<= ${profile.maxErrorRate}`),
    check('latency_p95_ms', artifact.latencyMs.p95 <= profile.maxP95Ms, artifact.latencyMs.p95, `<= ${profile.maxP95Ms}`),
    check('request_delivery_ratio', deliveryRatio >= profile.minDeliveryRatio, round(deliveryRatio), `>= ${profile.minDeliveryRatio}`),
    check('event_loop_delay_p99_ms', artifact.clientSaturation.eventLoopDelayP99Ms <= profile.maxEventLoopP99Ms, artifact.clientSaturation.eventLoopDelayP99Ms, `<= ${profile.maxEventLoopP99Ms}`),
    check('network_errors', (artifact.statuses.network_error ?? 0) === 0, artifact.statuses.network_error ?? 0, '= 0'),
  ];
  return {
    schemaVersion: 1,
    decision: checks.every((item) => item.pass) ? 'PASS' : 'FAIL',
    profile: profileName,
    source: {
      harnessSchemaVersion: artifact.schemaVersion,
      startedAt: artifact.startedAt,
      mode: artifact.mode,
      target: artifact.target,
      paths: artifact.paths,
    },
    checks,
  };
}

export function validateArtifact(value, env = process.env) {
  if (!isRecord(value)) throw new Error('Artifact must be a JSON object.');
  integer(value.schemaVersion, 'schemaVersion', 1, 1);
  if (typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt))) throw new Error('startedAt must be an ISO timestamp.');
  if (!['load', 'stress', 'soak'].includes(value.mode)) throw new Error('mode must be load, stress or soak.');
  const target = new URL(requiredString(value.target, 'target'));
  // F0-D9b: o ponto final ("app.dz23.com.br.") é o mesmo host; tira antes de comparar.
  const hostname = target.hostname.toLowerCase().replace(/\.$/u, '');
  const producao = productionAddresses(env);
  if (PRODUCTION_HOSTS.has(hostname) || hostname.endsWith('.dz23.com.br') || producao.has(hostname) || producao.has(hostname.replace(/^\[|\]$/gu, ''))) {
    throw new Error('Production artifacts cannot be certified by this local/QA gate.');
  }
  // F0-D9b: sem a lista de IPs de produção, um IP literal não local pode ser produção: recusa.
  const literal = hostname.replace(/^\[|\]$/gu, '');
  const loopback = literal === '::1' || (isIP(literal) === 4 && literal.startsWith('127.'));
  if (producao.size === 0 && isIP(literal) !== 0 && !loopback) {
    throw new Error('Refusing artifact: a non-local literal IP target requires DZ23_PRODUCTION_IPS to rule out production.');
  }
  if (!Array.isArray(value.paths) || value.paths.length === 0 || value.paths.some((path) => typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//'))) {
    throw new Error('paths must be a non-empty array of safe relative paths.');
  }
  finite(value.configuredDurationSeconds, 'configuredDurationSeconds', 1);
  finite(value.configuredRequestsPerSecond, 'configuredRequestsPerSecond', 1);
  integer(value.requests, 'requests', 0);
  integer(value.failures, 'failures', 0);
  finite(value.errorRate, 'errorRate', 0, 1);
  if (value.failures > value.requests) throw new Error('failures cannot exceed requests.');
  const computedErrorRate = value.requests === 0 ? 1 : round(value.failures / value.requests);
  if (Math.abs(value.errorRate - computedErrorRate) > 0.0005) throw new Error('errorRate is inconsistent with requests and failures.');
  if (!isRecord(value.latencyMs)) throw new Error('latencyMs must be an object.');
  for (const key of ['min', 'p50', 'p95', 'p99', 'max']) finite(value.latencyMs[key], `latencyMs.${key}`, 0);
  if (!(value.latencyMs.min <= value.latencyMs.p50 && value.latencyMs.p50 <= value.latencyMs.p95 && value.latencyMs.p95 <= value.latencyMs.p99 && value.latencyMs.p99 <= value.latencyMs.max)) {
    throw new Error('Latency percentiles are not monotonic.');
  }
  if (!isRecord(value.clientSaturation)) throw new Error('clientSaturation must be an object.');
  finite(value.clientSaturation.eventLoopDelayP99Ms, 'clientSaturation.eventLoopDelayP99Ms', 0);
  if (!isRecord(value.statuses)) throw new Error('statuses must be an object.');
  for (const [status, count] of Object.entries(value.statuses)) integer(count, `statuses.${status}`, 0);
  const statusTotal = Object.values(value.statuses).reduce((sum, count) => sum + count, 0);
  if (statusTotal !== value.requests) throw new Error('Status counts must equal requests.');
  return value;
}

function check(id, pass, observed, objective) {
  return { id, pass, observed, objective };
}

function requiredString(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${name} must be a non-empty string.`);
  return value;
}

function finite(value, name, minimum, maximum = Number.POSITIVE_INFINITY) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum) throw new Error(`${name} must be between ${minimum} and ${maximum}.`);
}

function integer(value, name, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function round(value) {
  return Math.round(value * 1_000) / 1_000;
}

async function main() {
  const options = parseGateArgs(process.argv.slice(2));
  const artifact = JSON.parse(await readFile(options.input, 'utf8'));
  const result = evaluateArtifact(artifact, options.profile);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.decision !== 'PASS') process.exitCode = 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    process.stderr.write(`SLO gate refused invalid evidence: ${error.message}\n`);
    process.exitCode = 1;
  });
}
