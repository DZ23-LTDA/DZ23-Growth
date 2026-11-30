#!/usr/bin/env node

import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

const MODES = Object.freeze({
  load: { durationSeconds: 30, concurrency: 5, requestsPerSecond: 5, maxDurationSeconds: 300, maxConcurrency: 25, maxRequestsPerSecond: 100 },
  stress: { durationSeconds: 60, concurrency: 15, requestsPerSecond: 50, maxDurationSeconds: 600, maxConcurrency: 50, maxRequestsPerSecond: 500 },
  soak: { durationSeconds: 900, concurrency: 5, requestsPerSecond: 2, maxDurationSeconds: 14_400, maxConcurrency: 20, maxRequestsPerSecond: 50 },
});

const FORBIDDEN_HOSTS = new Set([
  'dz23.com.br',
  'www.dz23.com.br',
  'app.dz23.com.br',
  'api.dz23.com.br',
]);

// F0-D9 (A25): o IP do servidor antigo saiu do código. Os endereços de produção vêm de
// DZ23_PRODUCTION_IPS (lista separada por vírgula) e, na checagem por DNS, também do que os
// próprios hosts de produção resolvem: um alias de QA que aponte para o mesmo IP é recusado.
export function productionAddresses(env = process.env) {
  return new Set((env.DZ23_PRODUCTION_IPS ?? '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean));
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function parseArgs(argv, env = process.env) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) throw new Error(`Unknown positional argument: ${item}`);
    const [key, inline] = item.slice(2).split('=', 2);
    const value = inline ?? argv[index + 1];
    if (inline === undefined) index += 1;
    if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
    values.set(key, value);
  }

  const mode = values.get('mode') ?? 'load';
  const policy = MODES[mode];
  if (!policy) throw new Error(`Invalid mode: ${mode}. Expected load, stress or soak.`);

  const target = new URL(values.get('target') ?? 'http://127.0.0.1:3333');
  validateTarget(target, env);

  const durationSeconds = boundedInteger(values.get('duration'), policy.durationSeconds, 1, policy.maxDurationSeconds, 'duration');
  const concurrency = boundedInteger(values.get('concurrency'), policy.concurrency, 1, policy.maxConcurrency, 'concurrency');
  const timeoutMs = boundedInteger(values.get('timeout-ms'), 5_000, 100, 30_000, 'timeout-ms');
  const requestsPerSecond = boundedInteger(values.get('rps'), policy.requestsPerSecond, 1, policy.maxRequestsPerSecond, 'rps');
  const paths = (values.get('paths') ?? '/api/health').split(',').map((path) => path.trim()).filter(Boolean);
  if (paths.length === 0 || paths.length > 20) throw new Error('paths must contain between 1 and 20 entries.');
  for (const path of paths) {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error(`Unsafe path: ${path}`);
  }

  return { mode, target, durationSeconds, concurrency, requestsPerSecond, timeoutMs, paths };
}

export function validateTarget(target, env = process.env) {
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Target protocol must be HTTP or HTTPS.');
  const hostname = target.hostname.toLowerCase();
  if (FORBIDDEN_HOSTS.has(hostname) || hostname.endsWith('.dz23.com.br') || productionAddresses(env).has(hostname)) {
    throw new Error('Production targets are always forbidden by this harness.');
  }
  if (target.username || target.password) throw new Error('Credentials are forbidden in the target URL.');
  if (LOOPBACK_HOSTS.has(hostname)) return;

  if (env.DZ23_PERF_ALLOW_QA !== 'true') {
    throw new Error('Non-loopback targets require DZ23_PERF_ALLOW_QA=true and an explicit allowlist.');
  }
  const allowed = new Set((env.DZ23_PERF_QA_HOSTS ?? '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean));
  if (!allowed.has(hostname)) throw new Error('Target hostname is not present in DZ23_PERF_QA_HOSTS.');
}

// Endereços de um host, ou null quando o DNS falha (erro ou resposta vazia/inválida).
async function resolveAddresses(hostname, resolver) {
  try {
    const records = await resolver(hostname, { all: true, verbatim: true });
    if (!Array.isArray(records) || records.length === 0) return null;
    return records.map((record) => (typeof record === 'string' ? record : record?.address));
  } catch {
    return null;
  }
}

export async function validateResolvedTarget(target, resolver = lookup, env = process.env) {
  if (LOOPBACK_HOSTS.has(target.hostname.toLowerCase())) return;
  const forbidden = productionAddresses(env);
  const explicitList = forbidden.size > 0;
  const failedHosts = [];
  for (const host of FORBIDDEN_HOSTS) {
    const addresses = await resolveAddresses(host, resolver);
    if (addresses === null) {
      failedHosts.push(host);
      continue;
    }
    for (const address of addresses) forbidden.add(String(address).toLowerCase());
  }
  // F0-D9b: sem DZ23_PRODUCTION_IPS a única fonte dos IPs de produção é o DNS dos hosts de
  // produção. Se algum deles não resolveu, o conjunto proibido está incompleto: falha fechado.
  if (!explicitList && failedHosts.length > 0) {
    throw new Error(`Refusing target: production DNS lookup failed and DZ23_PRODUCTION_IPS is empty (${failedHosts.join(', ')}).`);
  }
  const records = await resolveAddresses(target.hostname, resolver);
  if (records === null) throw new Error('Target hostname did not resolve.');
  for (const address of records) {
    if (!isIP(String(address))) throw new Error('Target hostname resolved to an invalid address.');
    if (forbidden.has(String(address).toLowerCase())) throw new Error('QA hostname resolves to a production address.');
  }
}

export async function runHarness(config, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const deadline = now() + config.durationSeconds * 1_000;
  const requestIntervalMs = 1_000 / config.requestsPerSecond;
  let nextRequestAt = now();
  const latency = [];
  const statuses = new Map();
  let requests = 0;
  let failures = 0;
  let active = 0;
  let peakActive = 0;
  const eventLoop = monitorEventLoopDelay({ resolution: 20 });
  eventLoop.enable();

  async function worker(workerIndex) {
    let sequence = workerIndex;
    while (now() < deadline) {
      const scheduledAt = nextRequestAt;
      nextRequestAt += requestIntervalMs;
      const waitMs = scheduledAt - now();
      if (waitMs > 0) await sleep(waitMs);
      if (now() >= deadline) break;
      const path = config.paths[sequence % config.paths.length];
      sequence += config.concurrency;
      const url = new URL(path, config.target);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutMs);
      const started = now();
      active += 1;
      peakActive = Math.max(peakActive, active);
      try {
        const response = await fetchImpl(url, {
          method: 'GET',
          redirect: 'error',
          signal: controller.signal,
          headers: { accept: 'application/json,text/plain;q=0.9,*/*;q=0.1', 'user-agent': 'dz23-controlled-performance-harness/1' },
        });
        statuses.set(response.status, (statuses.get(response.status) ?? 0) + 1);
        if (!response.ok) failures += 1;
        await response.arrayBuffer();
      } catch {
        failures += 1;
        statuses.set('network_error', (statuses.get('network_error') ?? 0) + 1);
      } finally {
        clearTimeout(timer);
        latency.push(now() - started);
        requests += 1;
        active -= 1;
      }
    }
  }

  const startedAt = new Date().toISOString();
  const wallStarted = now();
  await Promise.all(Array.from({ length: config.concurrency }, (_, index) => worker(index)));
  const elapsedSeconds = Math.max((now() - wallStarted) / 1_000, 0.001);
  eventLoop.disable();
  latency.sort((left, right) => left - right);

  return {
    schemaVersion: 1,
    startedAt,
    mode: config.mode,
    target: `${config.target.protocol}//${config.target.host}`,
    paths: config.paths,
    configuredDurationSeconds: config.durationSeconds,
    elapsedSeconds: round(elapsedSeconds),
    concurrency: config.concurrency,
    configuredRequestsPerSecond: config.requestsPerSecond,
    requests,
    failures,
    errorRate: requests === 0 ? 1 : round(failures / requests),
    requestsPerSecond: round(requests / elapsedSeconds),
    latencyMs: {
      min: round(latency[0] ?? 0),
      p50: round(percentile(latency, 0.50)),
      p95: round(percentile(latency, 0.95)),
      p99: round(percentile(latency, 0.99)),
      max: round(latency.at(-1) ?? 0),
    },
    clientSaturation: {
      peakActive,
      eventLoopDelayP99Ms: round(eventLoop.percentile(99) / 1_000_000),
      eventLoopDelayMaxMs: round(eventLoop.max / 1_000_000),
    },
    statuses: Object.fromEntries([...statuses.entries()].map(([key, value]) => [String(key), value])),
  };
}

function boundedInteger(raw, fallback, minimum, maximum, name) {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function percentile(sorted, ratio) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function round(value) {
  return Math.round(value * 1_000) / 1_000;
}

async function main() {
  const config = parseArgs(process.argv.slice(2));
  await validateResolvedTarget(config.target);
  const result = await runHarness(config);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.requests === 0 || result.failures > 0) process.exitCode = 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    process.stderr.write(`Performance harness refused or failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
