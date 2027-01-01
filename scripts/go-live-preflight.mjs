#!/usr/bin/env node
import { spawnSync } from "node:child_process";

const steps = [
  {
    label: "public API build/version",
    command: "npm",
    args: ["run", "smoke:version"],
  },
  {
    label: "public safe API smoke",
    command: "npm",
    args: ["run", "smoke:public:safe"],
  },
  {
    label: "TLS certificates",
    command: "npm",
    args: ["run", "smoke:tls"],
  },
  {
    label: "public HTTP/CORS smoke",
    command: "npm",
    args: ["run", "smoke:public"],
  },
  {
    label: "versioned secret scan",
    command: "npm",
    args: ["run", "security:secrets"],
  },
  {
    label: "example env contract",
    command: "npm",
    args: ["run", "env:validate:examples"],
  },
  {
    label: "migration files validation",
    command: "npm",
    args: ["run", "db:migration:validate"],
  },
  {
    label: "operator rotation plan",
    command: "npm",
    args: ["run", "security:rotation-plan"],
  },
];

const automatedGates = [
  "Public API build metadata: GET /api/version must expose the expected production build.",
  "Public safe API smoke: health/live/ready/version, billing plans and controlled rejection checks.",
  "Enterprise checkout public policy: Professional/Business must use Stripe; Enterprise self-service requires SMOKE_REQUIRE_ENTERPRISE_CHECKOUT=true plus approved public cycle config.",
  "TLS certificates for public DZ23 domains.",
  "Public HTTP/CORS smoke for frontend domains, API headers, license auth rejection and allowed/rejected origins.",
  "Versioned secret scan with no secret values printed.",
  "Example env contract validation.",
  "Migration file validation without applying migrations.",
  "Operator rotation plan with names/scopes only.",
];

const externalGates = [
  "Coolify deployment confirmation for API and frontend containers/images.",
  "Runtime migration order for 3980fa8+: deploy the target API image, then run db:migration:status, db:migration:run and db:migration:status inside the deployed API container before any traffic or smoke depends on pos_sale_integration_outbox.effect_key.",
  "Runtime production:check inside the deployed API container (refuses a restored database that was not released).",
  "Runtime db:migration:status inside the deployed API container.",
  "Authenticated smoke with secure AUTH_EMAIL and AUTH_PASSWORD or AUTH_PASSWORD_FILE.",
  "Real provider-side secret rotation and SECRET_ROTATION_ATTESTED_* only after rotation.",
  "Provider-origin Stripe paid webhook evidence for the exact CHECKOUT_SESSION_ID.",
  "Provider-origin WhatsApp inbound plus Sofia outbound evidence for the exact WHATSAPP_MESSAGE_ID and WHATSAPP_PROVIDER.",
  "DR restore rehearsal attestation for database, MinIO, Qdrant, Ollama and Coolify scopes.",
];

const failures = [];

console.log("DZ23 go-live preflight");
console.log("Scope: public/static checks only. This does not replace authenticated smoke or real secret rotation attestation.\n");
console.log("Automated gates in this preflight:");
for (const gate of automatedGates) {
  console.log(`- ${gate}`);
}
console.log("");

for (const step of steps) {
  console.log(`==> ${step.label}`);
  const result = spawnSync(resolveCommand(step.command), resolveArgs(step.command, step.args), {
    stdio: "inherit",
    env: sanitizedEnv(process.env),
    shell: false,
  });

  if (result.error) {
    failures.push(`${step.label}: ${result.error.message}`);
    continue;
  }

  if (result.status !== 0) {
    failures.push(`${step.label}: exit ${result.status ?? "unknown"}`);
  }
}

console.log("\nGo-live preflight private gates still required:");
for (const gate of externalGates) {
  console.log(`- ${gate}`);
}

if (failures.length > 0) {
  console.error("\nGo-live preflight failed:");
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exit(1);
}

console.log("\nGo-live preflight passed.");

function resolveCommand(command) {
  if (process.platform === "win32" && command === "npm") {
    return "cmd.exe";
  }

  return command;
}

function resolveArgs(command, args) {
  if (process.platform === "win32" && command === "npm") {
    return ["/d", "/s", "/c", ["npm.cmd", ...args].join(" ")];
  }

  return [...args];
}

function sanitizedEnv(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([key, value]) => key.length > 0 && !key.startsWith("=") && value !== undefined),
  );
}
