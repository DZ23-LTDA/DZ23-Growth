#!/usr/bin/env node
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const allowedProjects = new Set([
  "chromium",
  "mobile-chromium",
  "tablet-chromium",
  "firefox",
  "webkit",
]);

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");

const config = {
  baseUrl: stripTrailingSlash(process.env.E2E_BASE_URL ?? "https://app.dz23.com.br"),
  apiUrl: stripTrailingSlash(process.env.VITE_API_URL ?? "https://api.dz23.com.br"),
  adminEmail: process.env.E2E_ADMIN_EMAIL ?? "adm@dz23.com.br",
  testEmail: process.env.E2E_TEST_EMAIL ?? "teste@teste.com.br",
  hasAdminPassword: Boolean(resolvePassword("E2E_ADMIN_PASSWORD", "E2E_ADMIN_PASSWORD_FILE")),
  hasTestPassword: Boolean(resolvePassword("E2E_TEST_PASSWORD", "E2E_TEST_PASSWORD_FILE")),
  adminPasswordSource: passwordSource("E2E_ADMIN_PASSWORD", "E2E_ADMIN_PASSWORD_FILE"),
  testPasswordSource: passwordSource("E2E_TEST_PASSWORD", "E2E_TEST_PASSWORD_FILE"),
  projects: resolveProjects(process.env.E2E_PROJECTS),
};

printSanitizedConfig();

if (dryRun) {
  console.log("Dry run only. No browser test was executed.");
  process.exit(0);
}

const missing = [];
if (!config.adminEmail) missing.push("E2E_ADMIN_EMAIL");
if (!config.testEmail) missing.push("E2E_TEST_EMAIL");
if (!config.hasAdminPassword) missing.push("E2E_ADMIN_PASSWORD or E2E_ADMIN_PASSWORD_FILE");
if (!config.hasTestPassword) missing.push("E2E_TEST_PASSWORD or E2E_TEST_PASSWORD_FILE");

if (missing.length > 0) {
  console.error(`Missing required authenticated users E2E envs: ${missing.join(", ")}.`);
  console.error("Set them only in a secure local/runtime environment. Do not paste values in chat or commit them.");
  process.exit(1);
}

const env = {
  ...process.env,
  E2E_BASE_URL: config.baseUrl,
  VITE_API_URL: config.apiUrl,
  E2E_ADMIN_EMAIL: config.adminEmail,
  E2E_TEST_EMAIL: config.testEmail,
};

const artifactRoot = mkdtempSync(join(tmpdir(), "dz23-authenticated-e2e-"));
env.PLAYWRIGHT_HTML_OUTPUT_DIR = join(artifactRoot, "report");

const child = spawn(
  process.execPath,
  [
    require.resolve("@playwright/test/cli"),
    "test",
    "e2e/authenticated-users.spec.ts",
    "e2e/cross-tenant-production.spec.ts",
    "e2e/pwa-production.spec.ts",
    `--output=${join(artifactRoot, "results")}`,
    ...config.projects.map((project) => `--project=${project}`),
  ],
  {
    env,
    stdio: "inherit",
  },
);

child.on("error", (error) => {
  rmSync(artifactRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  console.error(`Authenticated users E2E could not start: ${error.message}`);
  process.exit(1);
});

child.on("close", (code, signal) => {
  rmSync(artifactRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  if (signal) {
    console.error(`Authenticated users E2E interrupted by ${signal}.`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});

function stripTrailingSlash(value) {
  return value.replace(/\/$/u, "");
}

function printSanitizedConfig() {
  console.log("Authenticated users E2E configuration:");
  console.log(`- E2E_BASE_URL: ${config.baseUrl}`);
  console.log(`- VITE_API_URL: ${config.apiUrl}`);
  console.log(`- E2E_ADMIN_EMAIL: ${config.adminEmail ? "set" : "missing"}`);
  console.log(`- E2E_ADMIN_PASSWORD: ${config.hasAdminPassword ? `set via ${config.adminPasswordSource}` : "missing"}`);
  console.log(`- E2E_TEST_EMAIL: ${config.testEmail ? "set" : "missing"}`);
  console.log(`- E2E_TEST_PASSWORD: ${config.hasTestPassword ? `set via ${config.testPasswordSource}` : "missing"}`);
  console.log(`- E2E_PROJECTS: ${config.projects.join(",")}`);
}

function passwordSource(passwordEnvName, passwordFileEnvName) {
  if (process.env[passwordEnvName]) return "env";
  if (process.env[passwordFileEnvName]) return "file";
  return "missing";
}

function resolvePassword(passwordEnvName, passwordFileEnvName) {
  if (process.env[passwordEnvName]) return process.env[passwordEnvName];
  const file = process.env[passwordFileEnvName];
  if (!file) return "";
  return readFileSync(file, "utf8").trim();
}

function resolveProjects(value) {
  const projects = value?.split(",").map((project) => project.trim()).filter(Boolean) ?? ["chromium"];
  if (projects.length === 0 || projects.some((project) => !allowedProjects.has(project))) {
    console.error(`E2E_PROJECTS accepts only: ${[...allowedProjects].join(", ")}.`);
    process.exit(1);
  }
  return [...new Set(projects)];
}
