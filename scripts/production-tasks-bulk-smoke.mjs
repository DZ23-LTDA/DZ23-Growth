#!/usr/bin/env node
import { chromium } from "playwright";

const appBaseUrl = stripTrailingSlash(process.env.E2E_BASE_URL ?? "https://app.dz23.com.br");
const apiBaseUrl = stripTrailingSlash(process.env.VITE_API_URL ?? "https://api.dz23.com.br");
const email = process.env.E2E_AUTH_EMAIL?.trim() ?? "";
const password = process.env.E2E_AUTH_PASSWORD ?? "";
const taskCount = positiveInteger(process.env.TASKS_BULK_SMOKE_COUNT ?? "23");

if (!email || !password) {
  console.error("Missing E2E_AUTH_EMAIL and E2E_AUTH_PASSWORD.");
  process.exit(2);
}
if (taskCount < 2 || taskCount > 100) {
  console.error("TASKS_BULK_SMOKE_COUNT must be between 2 and 100.");
  process.exit(2);
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ baseURL: appBaseUrl });
const page = await context.newPage();
let accessToken = "";
const createdIds = [];

try {
  await page.goto("/auth/login", { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.getByLabel("E-mail").fill(email);
  await page.locator("input#password").fill(password);

  const loginResponsePromise = page.waitForResponse((response) =>
    response.url().includes("/api/auth/login") && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: /^entrar$/i }).click();
  const loginResponse = await loginResponsePromise;
  const loginBody = await loginResponse.json();
  accessToken = loginBody?.data?.accessToken ?? "";
  if (loginResponse.status() !== 200 || !accessToken) {
    throw new Error(`TASKS_BULK_LOGIN_FAILED_HTTP_${loginResponse.status()}`);
  }

  const headers = { authorization: `Bearer ${accessToken}` };
  for (let index = 1; index <= taskCount; index += 1) {
    const response = await context.request.post(`${apiBaseUrl}/api/tasks`, {
      headers,
      data: {
        title: `E2E tarefa em massa ${index}`,
        owner: "DZ23 E2E",
        priority: "Média",
        status: "Pendente",
        source: "manual",
      },
    });
    const body = await response.json();
    if (!response.ok() || typeof body?.data?.id !== "string") {
      throw new Error(`TASKS_BULK_CREATE_FAILED_HTTP_${response.status()}`);
    }
    createdIds.push(body.data.id);
  }

  const completed = await mutateBulk("complete", createdIds, headers);
  const deleted = await mutateBulk("delete", createdIds, headers);
  createdIds.length = 0;
  if (completed.affected !== taskCount || deleted.affected !== taskCount) {
    throw new Error("TASKS_BULK_AFFECTED_COUNT_MISMATCH");
  }

  console.log(JSON.stringify({
    ok: true,
    checkedAt: new Date().toISOString(),
    created: taskCount,
    complete: completed,
    delete: deleted,
    requests: { complete: 1, delete: 1 },
    privacy: { emailExposed: false, passwordExposed: false, accessTokenExposed: false },
  }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "TASKS_BULK_SMOKE_FAILED");
  process.exitCode = 1;
} finally {
  if (accessToken && createdIds.length > 0) {
    await mutateBulk("delete", createdIds, { authorization: `Bearer ${accessToken}` }).catch(() => undefined);
  }
  accessToken = "";
  await context.close();
  await browser.close();
}

async function mutateBulk(operation, ids, headers) {
  const startedAt = performance.now();
  const response = await context.request.post(`${apiBaseUrl}/api/tasks/bulk`, {
    headers: { ...headers, "idempotency-key": crypto.randomUUID() },
    data: { operation, ids },
  });
  const body = await response.json();
  if (!response.ok()) throw new Error(`TASKS_BULK_${operation.toUpperCase()}_FAILED_HTTP_${response.status()}`);
  return {
    httpStatus: response.status(),
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    operation: body?.data?.operation,
    requested: body?.data?.requested,
    affected: body?.data?.affected,
  };
}

function positiveInteger(value) {
  return /^\d+$/u.test(value) ? Number(value) : Number.NaN;
}

function stripTrailingSlash(value) {
  return value.replace(/\/$/u, "");
}
