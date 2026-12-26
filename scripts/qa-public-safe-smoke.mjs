#!/usr/bin/env node

import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Versões legais em vigor lidas da fonte única (backend/shared/src/legal-versions.ts),
 * não escritas à mão aqui: se o texto legal mudar, o smoke acompanha (auditoria Qwen, D6b).
 */
export function readLegalVersions(file = resolve(dirname(fileURLToPath(import.meta.url)), "../backend/shared/src/legal-versions.ts")) {
  const text = readFileSync(file, "utf8");
  // Aspas simples ou duplas (auditoria DeepSeek, D6c).
  const terms = /terms:\s*(['"])([^'"]+)\1/u.exec(text)?.[2];
  const privacy = /privacy:\s*(['"])([^'"]+)\1/u.exec(text)?.[2];
  if (!terms || !privacy) throw new Error(`Versões legais não encontradas em ${file}`);
  return { terms, privacy };
}

const config = {
  apiUrl: stripTrailingSlash(process.env.SMOKE_API_URL ?? process.env.API_BASE_URL ?? "https://api.dz23.com.br"),
  appUrl: stripTrailingSlash(process.env.SMOKE_APP_URL ?? "https://app.dz23.com.br"),
  timeoutMs: Number(process.env.SMOKE_TIMEOUT_MS ?? 20_000),
  retries: Number(process.env.SMOKE_RETRIES ?? 1),
  requireEnterpriseCheckout: process.env.SMOKE_REQUIRE_ENTERPRISE_CHECKOUT === "true"
    || process.env.REQUIRE_ENTERPRISE_CHECKOUT === "true",
};

/**
 * O smoke só roda quando o arquivo é executado como script: importar (o teste
 * usa readLegalVersions) não dispara nenhuma chamada de rede (D6c).
 */
async function main() {
  // Lida aqui, não no import: o script só depende do fonte TS do backend quando roda.
  const legalVersions = readLegalVersions();
  const checks = [
    jsonOk("api health", "GET", "/api/health"),
    jsonOk("api live", "GET", "/api/live"),
    jsonOk("api ready", "GET", "/api/ready"),
    jsonOk("api version", "GET", "/api/version", validateVersion),
    jsonOk("billing plans", "GET", "/api/billing/plans", validateBillingPlans),
    controlledReject("account signup safe validation", "POST", "/api/auth/register", {
      email: "not-an-email",
      password: "short",
      name: "Q",
    }),
    controlledReject("public checkout return-url sanitization", "POST", "/api/billing/checkout/public-session", {
      ownerEmail: `checkout-safe-${Date.now()}@example.invalid`,
      ownerName: "DZ23 QA Safe Smoke",
      companyName: "DZ23 QA Safe Smoke",
      planCode: "professional",
      interval: "monthly",
      // Aceite explícito (A03): sem ele o servidor responde 400 CONSENT_REQUIRED
      // antes de checar a URL de retorno, e o teste deixaria de provar o bloqueio.
      consents: { termsVersion: legalVersions.terms, privacyVersion: legalVersions.privacy, acceptedAt: new Date().toISOString() },
      trial: false,
      successUrl: "https://attacker.example/checkout/success",
      cancelUrl: `${config.appUrl}/checkout/cancel?smoke=safe`,
    }, validateBlockedReturnUrl),
  ];

  const results = [];
  for (const check of checks) {
    results.push(await runWithRetry(check));
  }

  for (const result of results) {
    const status = result.status ? ` HTTP ${result.status}` : "";
    const detail = result.detail ? ` - ${result.detail}` : "";
    console.log(`${result.ok ? "OK" : "FAIL"} ${result.name}${status}${detail}`);
  }

  const failed = results.filter((result) => !result.ok);
  if (failed.length > 0) {
    console.error(`QA public safe smoke failed (${failed.length}/${results.length}).`);
    process.exitCode = 1;
    return;
  }

  console.log(`QA public safe smoke passed (${results.length}/${results.length}).`);
}

// Qwen (D6c, J): compara os caminhos reais. Chamado por junção ou link simbólico, o
// argv[1] traz o caminho do link e o import.meta.url o real; sem realpath o script
// virava no-op calado (exit 0 sem nenhuma chamada).
const isDirectExecution = process.argv[1] ? sameFile(process.argv[1], fileURLToPath(import.meta.url)) : false;
if (isDirectExecution) {
  await main();
}

function sameFile(left, right) {
  try {
    return realpathSync(resolve(left)) === realpathSync(resolve(right));
  } catch {
    return resolve(left) === resolve(right);
  }
}

function stripTrailingSlash(value) {
  return value.replace(/\/$/u, "");
}

function jsonOk(name, method, path, validateBody = () => ok()) {
  return { name, method, path, expect: "ok", validateBody };
}

function controlledReject(name, method, path, body, validateBody = () => ok()) {
  return { name, method, path, body, expect: "reject", validateBody };
}

async function runWithRetry(check) {
  let lastResult;

  for (let attempt = 0; attempt <= config.retries; attempt += 1) {
    lastResult = await runCheck(check);
    if (lastResult.ok || !isRetryable(lastResult)) return lastResult;
    await delay(300 * (attempt + 1));
  }

  return lastResult;
}

async function runCheck(check) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const response = await fetch(`${config.apiUrl}${check.path}`, {
      method: check.method,
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "dz23-qa-public-safe-smoke/1.0",
      },
      ...(check.body ? { body: JSON.stringify(check.body) } : {}),
    });
    const body = await readJson(response);
    const expectedStatus = check.expect === "ok"
      ? response.status === 200
      : [400, 401, 403, 409, 422].includes(response.status);

    if (!expectedStatus) {
      return fail(check.name, response.status, check.expect === "ok"
        ? "expected HTTP 200"
        : "expected controlled rejection before side effect");
    }

    const bodyResult = check.validateBody(body, response);
    if (!bodyResult.ok) return fail(check.name, response.status, bodyResult.detail);

    return {
      name: check.name,
      ok: true,
      status: response.status,
      ...(bodyResult.detail ? { detail: bodyResult.detail } : {}),
    };
  } catch (error) {
    return fail(check.name, undefined, requestFailureDetail(error));
  } finally {
    clearTimeout(timeout);
  }
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function validateVersion(body) {
  const build = body?.data?.build;
  if (typeof build !== "string" || !/^[a-f0-9]{7,40}$/iu.test(build)) {
    return failBody("missing or invalid data.build");
  }
  return ok(`build=${build.slice(0, 12)}`);
}

function validateBillingPlans(body) {
  const plans = body?.data?.plans;
  if (!Array.isArray(plans)) return failBody("missing data.plans");

  const requiredCodes = ["starter", "professional", "business", "enterprise"];
  const missingCodes = requiredCodes.filter((code) => !plans.some((plan) => plan?.code === code));
  if (missingCodes.length > 0) return failBody(`missing plans: ${missingCodes.join(",")}`);

  for (const code of ["professional", "business"]) {
    const plan = plans.find((candidate) => candidate?.code === code);
    if (plan?.checkout?.provider !== "stripe") {
      return failBody(`${code} checkout provider is not stripe`);
    }
  }

  const enterprise = plans.find((plan) => plan?.code === "enterprise");
  const enterpriseCheckoutReady = enterprise?.checkout?.provider === "stripe"
    && (enterprise.checkout.monthly === true || enterprise.checkout.yearly === true);
  if (config.requireEnterpriseCheckout && !enterpriseCheckoutReady) {
    return failBody("Enterprise self-service checkout requires a Stripe Enterprise monthly or yearly price");
  }

  return ok(`paid provider=stripe; enterprise=${enterpriseCheckoutReady ? "self-service" : "manual-or-unconfigured"}`);
}

function validateBlockedReturnUrl(body) {
  const serialized = JSON.stringify(body ?? {});
  if (!serialized.includes("BILLING_RETURN_URL_NOT_ALLOWED")) {
    return failBody("expected BILLING_RETURN_URL_NOT_ALLOWED");
  }
  return ok("blocked external return URL");
}

function ok(detail) {
  return { ok: true, ...(detail ? { detail } : {}) };
}

function fail(name, status, detail) {
  return { name, ok: false, ...(status ? { status } : {}), detail };
}

function failBody(detail) {
  return { ok: false, detail };
}

function isRetryable(result) {
  return !result.status || [502, 503, 504].includes(result.status);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestFailureDetail(error) {
  if (error instanceof Error && error.name === "AbortError") return "request timeout";
  return "request failed";
}
