#!/usr/bin/env node
/**
 * Smoke do artefato estático do Core. O teste precisa executar o JavaScript:
 * conferir apenas o HTML pré-renderizado não detecta um bundle errado ou uma
 * rota que cai na landing page.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../dist");
const port = 4181;
const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function fileFor(pathname) {
  const decoded = decodeURIComponent(pathname.split("?")[0]);
  const candidate = normalize(join(root, decoded));
  if (!candidate.startsWith(root)) return null;
  if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  const index = join(candidate, "index.html");
  if (existsSync(index)) return index;
  return join(root, "index.html");
}

const server = createServer((request, response) => {
  const file = fileFor(request.url ?? "/");
  if (!file || !existsSync(file)) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": contentTypes[extname(file)] ?? "application/octet-stream" });
  response.end(readFileSync(file));
});

const { chromium } = await import("playwright");
const chromiumArgs = [
  "--disable-gpu",
  "--disable-gpu-compositing",
  "--disable-software-rasterizer",
  "--disable-dev-shm-usage",
];
const browser = await chromium.launch(
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args: chromiumArgs }
    : { args: chromiumArgs },
);

await new Promise((resolveServer) => server.listen(port, "127.0.0.1", resolveServer));
try {
  const page = await browser.newPage({ locale: "pt-BR" });
  const cases = [
    { path: "/auth/login", title: "Entrar — DZ23", text: "Acesse sua conta", inputs: 3 },
    { path: "/auth/register", title: "Criar workspace — DZ23", text: "Criar workspace DZ23" },
  ];

  for (const testCase of cases) {
    const pageErrors = [];
    page.removeAllListeners("pageerror");
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    await page.goto(`http://127.0.0.1:${port}${testCase.path}`, { waitUntil: "networkidle" });
    assert.equal(await page.title(), testCase.title, `${testCase.path}: title inesperado`);
    assert.equal(await page.getByText(testCase.text, { exact: false }).count(), 1, `${testCase.path}: conteúdo ausente`);
    if (testCase.inputs !== undefined) {
      assert.equal(await page.locator("input").count(), testCase.inputs, `${testCase.path}: quantidade de inputs inesperada`);
    }
    assert.equal(pageErrors.length, 0, `${testCase.path}: ${pageErrors.join(" | ")}`);
  }

  await page.goto(`http://127.0.0.1:${port}/dashboard`, { waitUntil: "networkidle" });
  assert.match(page.url(), /\/auth\/login\?redirect=%2Fdashboard$/u, "dashboard sem sessão não redirecionou para login");
  assert.equal(await page.locator("input").count(), 3, "dashboard não mostrou o formulário de login");
  console.log("core-auth-artifact-smoke: PASS (login, register, protected dashboard)");
} finally {
  await browser.close();
  await new Promise((resolveServer) => server.close(resolveServer));
}
