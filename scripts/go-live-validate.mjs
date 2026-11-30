#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { DEFAULT_MAX_RESTORE_AGE_DAYS, validateRestoreEvidence } from "./dr-evidence-policy.mjs";

const defaults = {
  apiBaseUrl: "https://api.dz23.com.br",
  publicSiteUrls: "https://app.dz23.com.br,https://www.dz23.com.br,https://dz23.com.br",
  requiredRotationScopes: "",
};

const config = {
  apiBaseUrl: stripTrailingSlash(process.env.API_BASE_URL ?? defaults.apiBaseUrl),
  publicSiteUrls: process.env.SMOKE_PUBLIC_SITE_URLS ?? defaults.publicSiteUrls,
  evidenceSinceMinutes: process.env.GO_LIVE_EVIDENCE_SINCE_MINUTES ?? "120",
  checkoutSessionId: clean(process.env.CHECKOUT_SESSION_ID),
  whatsappMessageId: clean(process.env.WHATSAPP_MESSAGE_ID),
  whatsappProvider: clean(process.env.WHATSAPP_PROVIDER),
  enterpriseCheckoutMode: clean(process.env.GO_LIVE_ENTERPRISE_CHECKOUT_MODE),
  drRestoreRehearsalAt: clean(process.env.DR_RESTORE_REHEARSAL_AT),
  drRestoreRehearsalScopes: parseScopes(process.env.DR_RESTORE_REHEARSAL_SCOPES),
  drRestoreRehearsalArtifact: clean(process.env.DR_RESTORE_REHEARSAL_ARTIFACT),
  requiredDrRestoreScopes: parseScopes(process.env.GO_LIVE_REQUIRED_DR_RESTORE_SCOPES ?? "database,minio,qdrant,ollama,coolify"),
  maxRestoreAgeDays: Number(process.env.GO_LIVE_MAX_DR_REHEARSAL_AGE_DAYS ?? DEFAULT_MAX_RESTORE_AGE_DAYS),
  drRpoMinutes: clean(process.env.DR_RPO_MINUTES),
  drRtoMinutes: clean(process.env.DR_RTO_MINUTES),
  drRestoreBuildSha: clean(process.env.DR_RESTORE_REHEARSAL_BUILD_SHA),
  drRestoreMigrationCount: clean(process.env.DR_RESTORE_REHEARSAL_MIGRATION_COUNT),
  expectedBuild: clean(process.env.API_EXPECTED_BUILD_SHA) || readGitHead(),
  expectedMigrationCount: Number(process.env.GO_LIVE_EXPECTED_MIGRATION_COUNT ?? countMigrationFiles()),
  hasAuthEmail: isSet(process.env.AUTH_EMAIL),
  hasAuthPassword: isSet(resolveAuthPassword()),
  authPasswordSource: isSet(process.env.AUTH_PASSWORD)
    ? "env"
    : isSet(process.env.AUTH_PASSWORD_FILE)
      ? "file"
      : "missing",
  requiredRotationScopes: parseScopes(process.env.GO_LIVE_REQUIRED_ROTATION_SCOPES ?? defaults.requiredRotationScopes),
  checkoutEnabled: process.env.GO_LIVE_SMOKE_CHECKOUT === "true" || process.env.SMOKE_CHECKOUT === "true",
  expectedApiBuildSet: isSet(process.env.API_EXPECTED_BUILD_SHA),
  allowNonApiRuntimeAhead: process.env.API_ALLOW_NON_API_RUNTIME_AHEAD === "true"
    || process.env.API_ALLOW_DOCS_ONLY_AHEAD === "true",
};
const runtimeRotation = readRuntimeRotationRequirements();
const effectiveRequiredRotationScopes = config.requiredRotationScopes.length > 0
  ? config.requiredRotationScopes
  : runtimeRotation?.requiredScopes ?? [];
const rotationLedgerOk = runtimeRotation?.ok === true
  && effectiveRequiredRotationScopes.every((scope) => runtimeRotation.requiredScopes.includes(scope));

printSanitizedConfig();

const missing = [];
if (!config.hasAuthEmail) missing.push("AUTH_EMAIL");
if (!config.hasAuthPassword) missing.push("AUTH_PASSWORD or AUTH_PASSWORD_FILE");
if (!rotationLedgerOk) missing.push("provider-verified secret rotation ledger");
if (!config.checkoutSessionId) missing.push("CHECKOUT_SESSION_ID");
if (!config.whatsappMessageId) missing.push("WHATSAPP_MESSAGE_ID");
if (!config.whatsappProvider) missing.push("WHATSAPP_PROVIDER");
if (!config.enterpriseCheckoutMode) missing.push("GO_LIVE_ENTERPRISE_CHECKOUT_MODE");
if (!config.drRestoreRehearsalAt) missing.push("DR_RESTORE_REHEARSAL_AT");
if (config.drRestoreRehearsalScopes.length === 0) missing.push("DR_RESTORE_REHEARSAL_SCOPES");
if (!config.drRestoreRehearsalArtifact) missing.push("DR_RESTORE_REHEARSAL_ARTIFACT");
if (!config.drRpoMinutes) missing.push("DR_RPO_MINUTES");
if (!config.drRtoMinutes) missing.push("DR_RTO_MINUTES");
if (!config.drRestoreBuildSha) missing.push("DR_RESTORE_REHEARSAL_BUILD_SHA");
if (!config.drRestoreMigrationCount) missing.push("DR_RESTORE_REHEARSAL_MIGRATION_COUNT");

if (missing.length > 0) {
  console.error(`Missing required go-live envs: ${missing.join(", ")}`);
  printRotationGuidance();
  console.error("Set them only in Coolify/runtime or a secure operator shell. Do not paste secret values in chat or commit them.");
  process.exit(1);
}

const localGateFailure = await runLocalEvidenceGates();
if (localGateFailure) {
  console.error(localGateFailure);
  process.exit(1);
}

const childEnv = {
  ...process.env,
  API_BASE_URL: config.apiBaseUrl,
  AUTH_PASSWORD: resolveAuthPassword(),
  SMOKE_PUBLIC_SITE_URLS: config.publicSiteUrls,
  SMOKE_PUBLIC_SITE_BUNDLE_SCAN: process.env.SMOKE_PUBLIC_SITE_BUNDLE_SCAN ?? "true",
  REQUIRE_ENTERPRISE_CHECKOUT: config.enterpriseCheckoutMode === "self_service" ? "true" : (process.env.REQUIRE_ENTERPRISE_CHECKOUT ?? "false"),
  SMOKE_CHECKOUT: config.checkoutEnabled ? "true" : (process.env.SMOKE_CHECKOUT ?? "false"),
};

const steps = [
  {
    label: "local release validation",
    command: "npm",
    args: ["run", "release:validate"],
  },
  {
    label: "public production build matches expected commit",
    command: "npm",
    args: ["run", "smoke:version"],
  },
  {
    label: "production readiness with required rotation attestation",
    command: "npm",
    args: ["--prefix", "backend", "run", "production:check"],
  },
  {
    label: "database migration status",
    command: "npm",
    args: ["--prefix", "backend", "run", "db:migration:status"],
  },
  {
    label: "provider-origin go-live evidence",
    command: "npm",
    args: [
      "--prefix",
      "backend",
      "run",
      "go-live:evidence",
      "--",
      "--since-minutes",
      config.evidenceSinceMinutes,
      "--checkout-session-id",
      config.checkoutSessionId,
      "--message-id",
      config.whatsappMessageId,
      "--provider",
      config.whatsappProvider,
    ],
  },
  {
    label: "public and authenticated production smoke",
    command: "npm",
    args: ["--prefix", "backend", "run", "production:smoke"],
  },
];

for (const step of steps) {
  await runStep(step);
}

console.log("Go-live validation gate passed.");

function runStep(step) {
  console.log(`\n==> ${step.label}`);

  return new Promise((resolve, reject) => {
    const invocation = childProcessInvocation(step);
    const child = spawn(invocation.command, invocation.args, {
      env: childEnv,
      stdio: "inherit",
    });

    child.once("exit", (code, signal) => {
      if (signal) {
        reject(new Error(`${step.label} interrupted by ${signal}`));
        return;
      }

      if (code !== 0) {
        reject(new Error(`${step.label} failed with exit code ${code ?? "unknown"}`));
        return;
      }

      resolve();
    });

    child.once("error", (error) => {
      reject(new Error(`${step.label} could not start: ${error.message}`));
    });
  }).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

function childProcessInvocation(step) {
  if (process.platform === "win32" && step.command === "npm") {
    return {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", ["npm.cmd", ...step.args].join(" ")],
    };
  }

  return {
    command: step.command,
    args: [...step.args],
  };
}

function childProcessEnv(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([key, value]) => key.length > 0 && !key.startsWith("=") && value !== undefined),
  );
}

function stripTrailingSlash(value) {
  return value.replace(/\/$/u, "");
}

function isSet(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function clean(value) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : "";
}

function resolveAuthPassword() {
  if (isSet(process.env.AUTH_PASSWORD)) return process.env.AUTH_PASSWORD;
  const file = process.env.AUTH_PASSWORD_FILE;
  if (!isSet(file)) return "";
  return readFileSync(file, "utf8").trim();
}

function parseScopes(value) {
  if (!isSet(value)) {
    return [];
  }

  return value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
    .sort();
}

async function runLocalEvidenceGates() {
  const drFailure = validateDrRestoreAttestation();
  if (drFailure) return drFailure;

  const enterpriseFailure = await validateEnterpriseCheckoutMode();
  if (enterpriseFailure) return enterpriseFailure;

  return "";
}

function validateDrRestoreAttestation() {
  const result = validateRestoreEvidence({
    rehearsalAt: config.drRestoreRehearsalAt, scopes: config.drRestoreRehearsalScopes,
    requiredScopes: config.requiredDrRestoreScopes, artifact: config.drRestoreRehearsalArtifact,
    maxAgeDays: config.maxRestoreAgeDays, rpoMinutes: config.drRpoMinutes, rtoMinutes: config.drRtoMinutes,
    buildSha: config.drRestoreBuildSha, expectedBuildSha: config.expectedBuild,
    migrationCount: config.drRestoreMigrationCount, expectedMigrationCount: config.expectedMigrationCount,
  });
  return result.ok ? "" : result.error;
}

async function validateEnterpriseCheckoutMode() {
  if (!["manual", "self_service"].includes(config.enterpriseCheckoutMode)) {
    return "GO_LIVE_ENTERPRISE_CHECKOUT_MODE must be manual or self_service.";
  }

  if (config.enterpriseCheckoutMode === "manual") {
    return "";
  }

  const response = await fetch(`${config.apiBaseUrl}/api/billing/plans`, {
    headers: {
      accept: "application/json",
      "user-agent": "dz23-go-live-validate/1.0",
    },
  });
  if (!response.ok) {
    return `Enterprise checkout validation failed with HTTP ${response.status}.`;
  }
  const payload = await response.json();
  const plans = payload?.data?.plans;
  const enterprise = Array.isArray(plans) ? plans.find((plan) => plan?.code === "enterprise") : undefined;
  const checkout = enterprise?.checkout;
  if (checkout?.provider !== "stripe" || (checkout.monthly !== true && checkout.yearly !== true)) {
    return "Enterprise self-service checkout requires a Stripe Enterprise monthly or yearly price exposed by /api/billing/plans.";
  }

  return "";
}

function readRuntimeRotationRequirements() {
  const invocation = childProcessInvocation({
    command: "npm",
    args: ["--prefix", "backend", "run", "security:rotation", "--silent"],
  });
  const result = spawnSync(
    invocation.command,
    invocation.args,
    {
      encoding: "utf8",
      env: childProcessEnv(process.env),
    },
  );
  const combinedOutput = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  const parsed = parseJsonObjectFromOutput(combinedOutput);
  if (!parsed || !Array.isArray(parsed.requiredScopes)) {
    return null;
  }

  return {
    ok: parsed.ok === true,
    requiredScopes: parsed.requiredScopes
      .map((scope) => String(scope).trim().toLowerCase())
      .filter(Boolean)
      .sort(),
    issues: Array.isArray(parsed.issues) ? parsed.issues.map((issue) => ({ code: String(issue?.code ?? "unknown"), scope: issue?.scope ? String(issue.scope) : undefined })) : [],
  };
}

function parseJsonObjectFromOutput(output) {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return null;
  }

  try {
    return JSON.parse(output.slice(start, end + 1));
  } catch {
    return null;
  }
}

function printRotationGuidance() {
  if (effectiveRequiredRotationScopes.length === 0) {
    console.error("- Runtime rotation scopes: unavailable locally. Run security:rotation in the target runtime to confirm required scopes.");
    return;
  }

  console.error(`- Runtime rotation scopes required: ${effectiveRequiredRotationScopes.join(", ")}`);
  if (runtimeRotation?.issues?.length) {
    console.error(`- Persistent ledger issues: ${runtimeRotation.issues.map((issue) => `${issue.scope ?? "runtime"}:${issue.code}`).join(", ")}`);
  }
}

function printSanitizedConfig() {
  console.log("DZ23 go-live validation configuration:");
  console.log(`- API_BASE_URL: ${config.apiBaseUrl}`);
  console.log(`- SMOKE_PUBLIC_SITE_URLS: ${config.publicSiteUrls}`);
  console.log(`- AUTH_EMAIL: ${config.hasAuthEmail ? "set" : "missing"}`);
  console.log(`- AUTH_PASSWORD: ${config.hasAuthPassword ? `set via ${config.authPasswordSource}` : "missing"}`);
  console.log(`- Persistent secret rotation ledger: ${rotationLedgerOk ? "provider verified" : "missing or invalid"}`);
  console.log(`- CHECKOUT_SESSION_ID: ${config.checkoutSessionId ? "set" : "missing"}`);
  console.log(`- WHATSAPP_MESSAGE_ID: ${config.whatsappMessageId ? "set" : "missing"}`);
  console.log(`- WHATSAPP_PROVIDER: ${config.whatsappProvider || "missing"}`);
  console.log(`- GO_LIVE_ENTERPRISE_CHECKOUT_MODE: ${config.enterpriseCheckoutMode || "missing"}`);
  console.log(`- DR_RESTORE_REHEARSAL_AT: ${config.drRestoreRehearsalAt ? "set" : "missing"}`);
  console.log(`- DR_RESTORE_REHEARSAL_SCOPES: ${config.drRestoreRehearsalScopes.length > 0 ? config.drRestoreRehearsalScopes.join(", ") : "missing"}`);
  console.log(`- DR_RESTORE_REHEARSAL_ARTIFACT: ${config.drRestoreRehearsalArtifact ? "set" : "missing"}`);
  console.log(`- GO_LIVE_MAX_DR_REHEARSAL_AGE_DAYS: ${config.maxRestoreAgeDays}`);
  console.log(`- DR_RPO_MINUTES: ${config.drRpoMinutes ? "set" : "missing"}`);
  console.log(`- DR_RTO_MINUTES: ${config.drRtoMinutes ? "set" : "missing"}`);
  console.log(`- DR_RESTORE_REHEARSAL_BUILD_SHA: ${config.drRestoreBuildSha ? "set" : "missing"}`);
  console.log(`- DR_RESTORE_REHEARSAL_MIGRATION_COUNT: ${config.drRestoreMigrationCount || "missing"}`);
  console.log(`- GO_LIVE_EXPECTED_MIGRATION_COUNT: ${config.expectedMigrationCount}`);
  console.log(`- GO_LIVE_REQUIRED_ROTATION_SCOPES: ${config.requiredRotationScopes.length > 0 ? `${config.requiredRotationScopes.length} required by operator override` : "runtime-derived via security:rotation"}`);
  console.log(`- Runtime required rotation scopes: ${effectiveRequiredRotationScopes.length > 0 ? effectiveRequiredRotationScopes.join(", ") : "unavailable in this shell"}`);
  console.log(`- API_EXPECTED_BUILD_SHA: ${config.expectedApiBuildSet ? "set" : "local git HEAD"}`);
  console.log(`- API_ALLOW_NON_API_RUNTIME_AHEAD: ${config.allowNonApiRuntimeAhead ? "enabled" : "disabled"}`);
  console.log(`- SMOKE_CHECKOUT: ${config.checkoutEnabled ? "enabled" : "disabled"}`);
}

function readGitHead() {
  return spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout?.trim() ?? "";
}

function countMigrationFiles() {
  try {
    return readdirSync(new URL("../backend/api/src/database/migration/scripts/", import.meta.url))
      .filter((name) => name.endsWith(".sql")).length;
  } catch {
    return 0;
  }
}
