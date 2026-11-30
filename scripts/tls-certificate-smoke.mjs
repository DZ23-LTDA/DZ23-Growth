#!/usr/bin/env node
import tls from "node:tls";
import { performance } from "node:perf_hooks";

const defaultHosts = ["www.dz23.com.br", "dz23.com.br", "api.dz23.com.br"];

const config = {
  hosts: parseHosts(process.env.TLS_SMOKE_HOSTS),
  minValidDays: Number(process.env.TLS_SMOKE_MIN_VALID_DAYS ?? 30),
  timeoutMs: Number(process.env.TLS_SMOKE_TIMEOUT_MS ?? 10_000),
};

const startedAt = performance.now();
const results = await Promise.all(config.hosts.map((host) => checkHost(host)));

for (const result of results) {
  const mark = result.ok ? "OK" : "FAIL";
  const detail = result.ok
    ? `expires ${result.expiresAt} (${result.daysRemaining} days), issuer ${result.issuer}`
    : result.detail;
  console.log(`${mark} ${result.host} - ${detail}`);
}

const failed = results.filter((result) => !result.ok);
const durationMs = Math.round(performance.now() - startedAt);

if (failed.length > 0) {
  console.error(`TLS certificate smoke failed (${failed.length}/${results.length}) in ${durationMs}ms.`);
  process.exit(1);
}

console.log(`TLS certificate smoke passed (${results.length}/${results.length}) in ${durationMs}ms.`);

function parseHosts(value) {
  const hosts = (value ?? defaultHosts.join(","))
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  return [...new Set(hosts)];
}

function checkHost(host) {
  return new Promise((resolve) => {
    const socket = tls.connect({
      host,
      port: 443,
      servername: host,
      rejectUnauthorized: true,
      timeout: config.timeoutMs,
    });

    const finish = (result) => {
      socket.removeAllListeners();
      socket.end();
      socket.destroy();
      resolve(result);
    };

    socket.once("secureConnect", () => {
      const certificate = socket.getPeerCertificate();
      const expiresAt = new Date(certificate.valid_to);
      const daysRemaining = Math.floor((expiresAt.getTime() - Date.now()) / 86_400_000);
      const issuer = readableIssuer(certificate.issuer);

      if (!socket.authorized) {
        finish(fail(host, "certificate is not authorized"));
        return;
      }

      if (!Number.isFinite(expiresAt.getTime())) {
        finish(fail(host, "certificate expiry could not be parsed"));
        return;
      }

      if (daysRemaining < config.minValidDays) {
        finish(fail(host, `certificate expires in ${daysRemaining} days; minimum is ${config.minValidDays}`));
        return;
      }

      if (!certificateMatchesHost(certificate, host)) {
        finish(fail(host, "certificate subject alternative names do not include host"));
        return;
      }

      finish({
        host,
        ok: true,
        expiresAt: expiresAt.toISOString(),
        daysRemaining,
        issuer,
      });
    });

    socket.once("timeout", () => {
      finish(fail(host, "connection timeout"));
    });

    socket.once("error", () => {
      finish(fail(host, "TLS connection failed"));
    });
  });
}

function certificateMatchesHost(certificate, host) {
  const subjectAltName = typeof certificate.subjectaltname === "string" ? certificate.subjectaltname : "";
  const sans = subjectAltName
    .split(",")
    .map((item) => item.trim().replace(/^DNS:/iu, "").toLowerCase())
    .filter(Boolean);

  if (sans.includes(host)) {
    return true;
  }

  const commonName = typeof certificate.subject?.CN === "string" ? certificate.subject.CN.toLowerCase() : "";
  return commonName === host;
}

function readableIssuer(issuer) {
  if (!issuer || typeof issuer !== "object") {
    return "unknown";
  }

  return String(issuer.O ?? issuer.CN ?? "unknown").replace(/\s+/gu, " ").trim();
}

function fail(host, detail) {
  return {
    host,
    ok: false,
    detail,
  };
}
