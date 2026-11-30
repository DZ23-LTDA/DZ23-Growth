#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { isNonApiRuntimePath } from "./lib/public-version-policy.mjs";

const apiBaseUrl = stripTrailingSlash(process.env.API_BASE_URL ?? "https://api.dz23.com.br");
const expectedBuild = normalizeSha(
  process.env.API_EXPECTED_BUILD_SHA
    ?? process.env.EXPECTED_BUILD_SHA
    ?? process.env.GO_LIVE_EXPECTED_BUILD_SHA
    ?? process.env.BUILD_SHA
    ?? readLocalGitHead(),
);
const timeoutMs = Number(process.env.SMOKE_TIMEOUT_MS ?? 20_000);
const retries = Number(process.env.SMOKE_RETRIES ?? 2);
const allowNonApiRuntimeAhead = process.env.API_STRICT_BUILD_MATCH === "true"
  ? false
  : process.env.API_ALLOW_NON_API_RUNTIME_AHEAD !== "false"
    && process.env.API_ALLOW_DOCS_ONLY_AHEAD !== "false";

if (!expectedBuild) {
  console.error("Unable to determine expected API build SHA. Set API_EXPECTED_BUILD_SHA or run from a Git checkout.");
  process.exit(1);
}

try {
  const response = await fetchVersionWithRetry();

  if (response.status !== 200) {
    fail(`Expected /api/version HTTP 200, got ${response.status}.`);
  }

  const payload = await response.json();
  const remoteBuild = normalizeSha(payload?.data?.build);
  const remoteVersion = String(payload?.data?.version ?? "");
  const environment = String(payload?.data?.environment ?? "");

  if (!remoteBuild) {
    fail("Public /api/version response did not include data.build.");
  }

  const nonApiRuntimeAhead = remoteBuild !== expectedBuild && allowNonApiRuntimeAhead
    ? localHeadOnlyChangedNonApiRuntimeFiles(remoteBuild, expectedBuild)
    : { ok: false, changedFiles: [] };

  if (remoteBuild !== expectedBuild && !nonApiRuntimeAhead.ok) {
    fail(`Public API build mismatch: expected ${shortSha(expectedBuild)}, got ${shortSha(remoteBuild)}.`);
  }

  if (environment !== "production") {
    fail(`Expected production environment, got "${environment || "missing"}".`);
  }

  console.log(JSON.stringify({
    ok: true,
    apiBaseUrl,
    version: remoteVersion,
    build: shortSha(remoteBuild),
    expectedBuild: shortSha(expectedBuild),
    nonApiRuntimeAheadAccepted: nonApiRuntimeAhead.ok,
    ...(nonApiRuntimeAhead.ok ? { nonApiRuntimeFilesAhead: nonApiRuntimeAhead.changedFiles.length } : {}),
    environment,
  }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Public version smoke failed.");
  process.exitCode = 1;
}

function stripTrailingSlash(value) {
  return value.replace(/\/$/u, "");
}

function normalizeSha(value) {
  if (typeof value !== "string") return "";
  const normalized = value.trim().toLowerCase();
  return /^[a-f0-9]{40}$/u.test(normalized) ? normalized : "";
}

function shortSha(value) {
  return value.slice(0, 12);
}

function readLocalGitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

function localHeadOnlyChangedNonApiRuntimeFiles(remoteBuild, expectedBuild) {
  if (!gitMergeBaseIsAncestor(remoteBuild, expectedBuild)) {
    return { ok: false, changedFiles: [] };
  }

  const changedFiles = gitChangedFiles(remoteBuild, expectedBuild);
  if (changedFiles.length === 0) {
    return { ok: false, changedFiles };
  }

  return {
    ok: changedFiles.every(isNonApiRuntimePath),
    changedFiles,
  };
}

async function fetchVersionWithRetry() {
  let lastError;
  let lastResponse;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchVersionAttempt();
      lastResponse = response;
      if (!isTransientStatus(response.status) || attempt === retries) return response;
    } catch (error) {
      lastError = error;
      if (attempt === retries) break;
    }

    await delay(250 * (attempt + 1));
  }

  if (lastResponse) return lastResponse;
  throw lastError instanceof Error ? lastError : new Error("Public version smoke request failed.");
}

async function fetchVersionAttempt() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(`${apiBaseUrl}/api/version`, {
      method: "GET",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": "dz23-public-version-smoke/1.0",
      },
    });
  } finally {
    clearTimeout(timeout);
  }
}

function isTransientStatus(status) {
  return [502, 503, 504].includes(status);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function gitMergeBaseIsAncestor(ancestor, descendant) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function gitChangedFiles(fromSha, toSha) {
  try {
    return execFileSync("git", ["diff", "--name-only", `${fromSha}..${toSha}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/u)
      .map((file) => file.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function fail(message) {
  throw new Error(message);
}
