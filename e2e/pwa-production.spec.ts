import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";

const apiBaseUrl = process.env.VITE_API_URL ?? "https://api.dz23.com.br";
const email = process.env.E2E_TEST_EMAIL ?? "teste@teste.com.br";
const password = resolvePassword("E2E_TEST_PASSWORD", "E2E_TEST_PASSWORD_FILE");

test.use({ serviceWorkers: "allow", trace: "off" });

test("PWA caches static assets, fails private API offline and unregisters on logout", async ({ browserName, context, page }) => {
  test.skip(browserName !== "chromium", "Playwright service-worker inspection is Chromium-only.");
  test.skip(!password, "Set the test-user password through the secure wrapper.");

  await page.goto("/auth/login", { waitUntil: "domcontentloaded" });
  await page.getByLabel("E-mail").fill(email);
  await page.locator("input#password").fill(password);
  const loginResponse = page.waitForResponse(
    (response) => response.url() === `${apiBaseUrl}/api/auth/login` && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: /^entrar$/i }).click();
  expect((await loginResponse).status()).toBe(200);
  await page.waitForURL(/\/dashboard/);

  await expect.poll(() => context.serviceWorkers().length, { timeout: 20_000 }).toBeGreaterThan(0);
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    await registration.update();
  });

  const cacheAudit = await page.evaluate(async () => {
    const cacheNames = await caches.keys();
    const urls = [];
    for (const cacheName of cacheNames) {
      const cache = await caches.open(cacheName);
      urls.push(...(await cache.keys()).map((request) => request.url));
    }
    return {
      cacheNames,
      urls,
      unsafe: urls.filter((url) => /\/(?:api|auth)(?:\/|$)/u.test(new URL(url).pathname)),
      staticAsset: urls.find((url) => /\/assets\/.*\.(?:js|css|woff2|png|svg|webp)$/u.test(new URL(url).pathname)) ?? null,
    };
  });
  expect(cacheAudit.cacheNames.length).toBeGreaterThan(0);
  expect(cacheAudit.unsafe).toEqual([]);
  expect(cacheAudit.staticAsset).not.toBeNull();

  await context.setOffline(true);
  const offlineResult = await page.evaluate(async ({ staticAsset, apiUrl }) => {
    const staticAvailable = await fetch(staticAsset!).then((response) => response.ok).catch(() => false);
    const privateApiAvailable = await fetch(`${apiUrl}/api/auth/me`, { credentials: "include" })
      .then(() => true)
      .catch(() => false);
    return { staticAvailable, privateApiAvailable };
  }, { staticAsset: cacheAudit.staticAsset, apiUrl: apiBaseUrl });
  expect(offlineResult).toEqual({ staticAvailable: true, privateApiAvailable: false });
  await context.setOffline(false);

  const trigger = page.getByTestId("user-menu-trigger");
  await expect(trigger).toBeVisible();
  await trigger.click();
  await page.getByTestId("logout").click();
  await expect(page).toHaveURL(/\/auth\/login/);
  await expect.poll(async () => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
  await expect(page.evaluate(() => {
    const persisted = JSON.parse(localStorage.getItem("dz23.auth") ?? "{}") as {
      state?: { accessToken?: string; refreshToken?: string };
    };
    return Boolean(persisted.state?.accessToken || persisted.state?.refreshToken);
  })).resolves.toBe(false);
});

function resolvePassword(passwordEnvName: string, passwordFileEnvName: string): string {
  const direct = process.env[passwordEnvName];
  if (direct) return direct;
  const file = process.env[passwordFileEnvName];
  return file ? readFileSync(file, "utf8").trim() : "";
}
