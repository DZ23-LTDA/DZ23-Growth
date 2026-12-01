// F1-J2 — carregado no processo do backend local (`node --import`) só durante o teste de primeiro uso.
//
// 1. Nada sai da máquina: toda conexão de rede para host que não seja loopback é recusada antes de
//    abrir o socket (e o nome nem é resolvido). Cada recusa aparece no log como E2E_NETWORK_BLOCKED.
// 2. Os dois provedores do cadastro com endereço fixo no código (api.stripe.com no SDK do Stripe e
//    api.resend.com no envio do e-mail de primeiro acesso) são redirecionados para o stub https local
//    (provider-stubs.mjs). O código do produto não muda; a confiança no certificado de teste vem de
//    NODE_EXTRA_CA_CERTS.
import dns from 'node:dns';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

const stubPort = Number(process.env.E2E_PROVIDER_STUB_HTTPS_PORT);
if (!Number.isInteger(stubPort) || stubPort <= 0) throw new Error('E2E_PROVIDER_STUB_HTTPS_PORT ausente');

const REDIRECTED_HOSTS = new Set(['api.stripe.com', 'api.resend.com']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost']);
const blocked = new Set();

function isLoopback(host) {
  return LOOPBACK_HOSTS.has(String(host).replace(/^\[|\]$/gu, '').toLowerCase());
}

function reportBlocked(host) {
  if (blocked.has(host)) return;
  blocked.add(host);
  process.stderr.write(`${JSON.stringify({ level: 40, msg: 'E2E_NETWORK_BLOCKED', host })}\n`);
}

// --- https.request: o SDK do Stripe usa `https.default.request({ host, port, path, ... })`.
const originalHttpsRequest = https.request;
https.request = function guardedHttpsRequest(...args) {
  const [first] = args;
  if (first && typeof first === 'object' && !(first instanceof URL)) {
    const host = first.hostname ?? first.host;
    if (host && REDIRECTED_HOSTS.has(String(host).toLowerCase())) {
      const { hostname: _hostname, ...rest } = first;
      args[0] = { ...rest, host: '127.0.0.1', port: stubPort, servername: undefined };
    }
  }
  return originalHttpsRequest.apply(this, args);
};

// --- fetch global: o e-mail de primeiro acesso usa fetch('https://api.resend.com/emails').
const originalFetch = globalThis.fetch;
globalThis.fetch = function guardedFetch(input, init) {
  const raw = typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
  if (raw) {
    const url = new URL(raw);
    if (REDIRECTED_HOSTS.has(url.hostname.toLowerCase())) {
      url.protocol = 'https:';
      url.hostname = '127.0.0.1';
      url.port = String(stubPort);
      return originalFetch(url, init);
    }
  }
  return originalFetch(input, init);
};

// --- toda conexão TCP (pg, undici, http, tls) passa por net.Socket#connect.
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const [first, second] = args;
  let host;
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    if (first.path) return originalConnect.apply(this, args);
    host = first.host ?? 'localhost';
  } else if (typeof first === 'string' && Number.isNaN(Number(first))) {
    return originalConnect.apply(this, args); // pipe / socket unix
  } else {
    host = typeof second === 'string' ? second : 'localhost';
  }
  if (!isLoopback(host)) {
    reportBlocked(host);
    process.nextTick(() => this.destroy(Object.assign(new Error(`E2E_NETWORK_BLOCKED: ${host}`), { code: 'E2E_NETWORK_BLOCKED' })));
    return this;
  }
  return originalConnect.apply(this, args);
};

// --- resolução de nomes: nenhum nome de fora é consultado.
const originalLookup = dns.lookup;
dns.lookup = function guardedLookup(hostname, ...rest) {
  if (!isLoopback(hostname)) {
    reportBlocked(hostname);
    const callback = rest.find((value) => typeof value === 'function');
    const error = Object.assign(new Error(`E2E_NETWORK_BLOCKED: ${hostname}`), { code: 'ENOTFOUND' });
    if (callback) process.nextTick(() => callback(error));
    return {};
  }
  return originalLookup.call(this, hostname, ...rest);
};
const originalPromisesLookup = dns.promises.lookup;
dns.promises.lookup = async function guardedPromisesLookup(hostname, ...rest) {
  if (!isLoopback(hostname)) {
    reportBlocked(hostname);
    throw Object.assign(new Error(`E2E_NETWORK_BLOCKED: ${hostname}`), { code: 'ENOTFOUND' });
  }
  return originalPromisesLookup.call(this, hostname, ...rest);
};

syncBuiltinESMExports();
