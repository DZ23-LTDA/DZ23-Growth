import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";

const apiBaseUrl = process.env.VITE_API_URL ?? "https://api.dz23.com.br";
const email = process.env.E2E_TEST_EMAIL ?? "teste@teste.com.br";
const password = resolvePassword("E2E_TEST_PASSWORD", "E2E_TEST_PASSWORD_FILE");

test("authenticated dashboard runs without a service worker", async ({ context, page }) => {
  test.skip(!password, "Set the test-user password through the secure wrapper.");

  await page.goto("/auth/login", { waitUntil: "domcontentloaded" });
  await page.getByLabel("E-mail").fill(email);
  await page.locator("input#password").fill(password);

  const loginResponse = page.waitForResponse(
    (response) => response.url() === `${apiBaseUrl}/api/auth/login` && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: /^entrar$/i }).click();
  const loginResult = await loginResponse;
  expect(loginResult.ok(), `login must succeed, got HTTP ${loginResult.status()}`).toBe(true);
  await page.waitForURL(/\/dashboard/);
  await expect(page.getByRole("main")).toBeVisible();

  await expect.poll(() => context.serviceWorkers().length).toBe(0);
  await expect(page.evaluate(() => navigator.serviceWorker.controller)).resolves.toBeNull();
});

function resolvePassword(passwordEnvName: string, passwordFileEnvName: string): string {
  const direct = process.env[passwordEnvName];
  if (direct) return direct;
  const file = process.env[passwordFileEnvName];
  return file ? readFileSync(file, "utf8").trim() : "";
}
