import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { exigeAlvoExplicito, urlDaApiDoE2E } from "./helpers/alvo-explicito";

// F1-FIX10: fala com a API de produção; sem alvo explícito o e2e local pula este arquivo.
exigeAlvoExplicito();

const apiBaseUrl = urlDaApiDoE2E();
const email = process.env.E2E_TEST_EMAIL ?? "teste@teste.com.br";
const password = resolvePassword("E2E_TEST_PASSWORD", "E2E_TEST_PASSWORD_FILE");

test.use({ serviceWorkers: "allow", trace: "off" });

// Roda contra o build local servido por `vite preview` (E2E_BASE_URL). No
// servidor de desenvolvimento não existe /sw.js, então o teste é pulado.
test("PWA instalada mostra a tela offline numa rota do app sem internet", async ({ browserName, context, page, request }) => {
  test.skip(browserName !== "chromium", "Playwright service-worker inspection is Chromium-only.");
  const worker = await request.get("/sw.js");
  test.skip(
    !worker.ok() || !(worker.headers()["content-type"] ?? "").includes("javascript"),
    "Sem /sw.js: rode contra o build (vite preview) com E2E_BASE_URL.",
  );

  await page.goto("/", { waitUntil: "load" });
  const manifestHref = await page.locator('link[rel="manifest"]').getAttribute("href");
  expect(manifestHref).toBe("/manifest.webmanifest");
  const manifest = await (await request.get(manifestHref!)).json() as { name: string; start_url: string };
  expect(manifest.name).toBe("DZ23 — gestão da sua empresa");
  expect(manifest.start_url).toBe("/dashboard?origem=pwa");

  // A página registra o service worker 5 s depois do load.
  const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
  expect(new URL(scope).pathname).toBe("/");
  // Ao assumir o controle, registerSW recarrega a página uma vez; espera a
  // página nova, já controlada pelo service worker.
  await expect.poll(
    () => page.evaluate(() => navigator.serviceWorker.controller !== null).catch(() => false),
    { timeout: 20_000 },
  ).toBe(true);
  await page.waitForLoadState("load");

  const cachedUrls = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const cacheName of await caches.keys()) {
      const cache = await caches.open(cacheName);
      urls.push(...(await cache.keys()).map((entry) => entry.url));
    }
    return urls;
  });
  expect(cachedUrls.some((url) => new URL(url).pathname === "/offline.html")).toBe(true);
  expect(cachedUrls.filter((url) => /\/(?:api|auth|dashboard)(?:\/|$)/u.test(new URL(url).pathname))).toEqual([]);

  await context.setOffline(true);
  try {
    await page.goto("/dashboard/caixa", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Você está sem internet" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Tentar de novo" })).toBeVisible();
  } finally {
    await context.setOffline(false);
  }

  const afterOffline = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const cacheName of await caches.keys()) {
      const cache = await caches.open(cacheName);
      urls.push(...(await cache.keys()).map((entry) => new URL(entry.url).pathname));
    }
    return urls.filter((path) => /^\/(?:api|auth|dashboard)(?:\/|$)/u.test(path));
  });
  expect(afterOffline).toEqual([]);
});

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
