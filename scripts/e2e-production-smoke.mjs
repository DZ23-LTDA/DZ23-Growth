#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const allowedProjects = new Set(["chromium", "mobile-chromium", "tablet-chromium"]);

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");

const defaults = {
  baseUrl: "https://app.dz23.com.br",
  apiUrl: "https://api.dz23.com.br",
};

const config = {
  baseUrl: stripTrailingSlash(process.env.E2E_BASE_URL ?? defaults.baseUrl),
  apiUrl: stripTrailingSlash(process.env.VITE_API_URL ?? defaults.apiUrl),
  hasEmail: Boolean(process.env.E2E_AUTH_EMAIL),
  hasPassword: Boolean(resolvePassword()),
  passwordSource: process.env.E2E_AUTH_PASSWORD
    ? "env"
    : process.env.E2E_AUTH_PASSWORD_FILE
      ? "file"
      : "missing",
  projects: resolveProjects(process.env.E2E_PROJECTS),
};

printSanitizedConfig();

if (dryRun) {
  console.log("Dry run only. No browser test was executed.");
  process.exit(0);
}

const missing = [];
if (!config.hasEmail) missing.push("E2E_AUTH_EMAIL");
if (!config.hasPassword) missing.push("E2E_AUTH_PASSWORD or E2E_AUTH_PASSWORD_FILE");

if (missing.length > 0) {
  console.error(`Missing required E2E envs: ${missing.join(", ")}`);
  console.error("Set them only in a secure local/runtime environment. Do not paste values in chat or commit them.");
  process.exit(1);
}

const env = {
  ...process.env,
  E2E_BASE_URL: config.baseUrl,
  VITE_API_URL: config.apiUrl,
};

const child = spawn(
  process.execPath,
  [
    require.resolve("@playwright/test/cli"),
    "test",
    "e2e/smoke.spec.ts",
    ...config.projects.map((project) => `--project=${project}`),
  ],
  {
    env,
    stdio: "inherit",
  },
);

child.on("exit", (code, signal) => {
  if (signal) {
    console.error(`Production E2E smoke interrupted by ${signal}.`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});

function stripTrailingSlash(value) {
  return value.replace(/\/$/u, "");
}

function printSanitizedConfig() {
  console.log("Production E2E smoke configuration:");
  console.log(`- E2E_BASE_URL: ${config.baseUrl}`);
  console.log(`- VITE_API_URL: ${config.apiUrl}`);
  console.log(`- E2E_AUTH_EMAIL: ${config.hasEmail ? "set" : "missing"}`);
  console.log(`- E2E_AUTH_PASSWORD: ${config.hasPassword ? `set via ${config.passwordSource}` : "missing"}`);
  console.log(`- E2E_PROJECTS: ${config.projects.join(",")}`);
}

function resolvePassword() {
  if (process.env.E2E_AUTH_PASSWORD) return process.env.E2E_AUTH_PASSWORD;
  const file = process.env.E2E_AUTH_PASSWORD_FILE;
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
