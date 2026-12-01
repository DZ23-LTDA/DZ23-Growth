#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
// Só confere o site publicado quando alguém pede explicitamente: o smoke roda
// localmente e não pode tocar a rede de produção por padrão.
const productionUrl = process.env.PWA_PRODUCTION_URL ? cleanUrl(process.env.PWA_PRODUCTION_URL) : null;
const timeoutMs = Number(process.env.PWA_TIMEOUT_MS ?? 20_000);

const checks = [];

checks.push(validateManifestFile(join(root, "public", "manifest.webmanifest")));
checks.push(validateIndexFile(join(root, "index.html")));
checks.push(validateVitePwaConfig(join(root, "vite.config.ts"), join(root, "src", "pwa", "sw-cache-policy.ts")));
checks.push(validateOfflinePage(join(root, "public", "offline.html")));
checks.push(validatePushWorker(join(root, "public", "push-sw.js")));
checks.push(validateDistWorker(join(root, "dist", "sw.js"), join(root, "dist", "offline.html")));
if (productionUrl) {
  checks.push(await validatePublicAsset(`${productionUrl}/manifest.webmanifest`, "public manifest"));
  checks.push(await validatePublicAsset(`${productionUrl}/sw.js`, "public app service worker", { expectedNoCache: true }));
  checks.push(await validatePublicAsset(`${productionUrl}/push-sw.js`, "public push service worker"));
} else {
  checks.push(ok("public site", "skipped: set PWA_PRODUCTION_URL to check a published site"));
}

let failed = 0;
for (const check of checks) {
  const mark = check.ok ? "OK" : "FAIL";
  const detail = check.detail ? ` - ${check.detail}` : "";
  console.log(`${mark} ${check.name}${detail}`);
  if (!check.ok) failed += 1;
}

if (failed > 0) {
  console.error(`PWA readiness failed (${failed}/${checks.length}).`);
  process.exit(1);
}

console.log(`PWA readiness passed (${checks.length}/${checks.length}).`);

function validateManifestFile(path) {
  if (!existsSync(path)) return fail("manifest file", "public/manifest.webmanifest is missing");

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fail("manifest file", "manifest is not valid JSON");
  }

  const required = {
    name: "string",
    short_name: "string",
    start_url: "string",
    scope: "string",
    display: "string",
    theme_color: "string",
    background_color: "string",
    lang: "string",
  };

  for (const [field, type] of Object.entries(required)) {
    if (typeof manifest[field] !== type || manifest[field].length === 0) {
      return fail("manifest file", `missing or invalid ${field}`);
    }
  }

  if (manifest.name !== "DZ23 — gestão da sua empresa") return fail("manifest file", "name must be the ERP name");
  if (manifest.short_name !== "DZ23") return fail("manifest file", "short_name must be DZ23");
  if (typeof manifest.description !== "string" || !/gest[ãa]o/iu.test(manifest.description)) {
    return fail("manifest file", "description must describe the management (ERP) product");
  }
  if (/growth command center/iu.test(JSON.stringify(manifest))) {
    return fail("manifest file", "old Growth Command Center branding is still present");
  }
  if (manifest.id !== "/") return fail("manifest file", "id must be /");
  if (manifest.start_url !== "/dashboard?origem=pwa") {
    return fail("manifest file", "start_url must be /dashboard?origem=pwa");
  }
  if (manifest.scope !== "/") return fail("manifest file", "scope must stay at /");
  if ("orientation" in manifest) return fail("manifest file", "orientation must not be locked (tablet in landscape)");
  if (manifest.display !== "standalone") return fail("manifest file", "display must be standalone");
  if (manifest.lang !== "pt-BR") return fail("manifest file", "lang must be pt-BR");
  if (!Array.isArray(manifest.icons) || manifest.icons.length === 0) {
    return fail("manifest file", "icons are required");
  }

  const iconChecks = [];
  for (const icon of manifest.icons) {
    if (!icon.src || !icon.sizes || !icon.type) return fail("manifest file", "each icon needs src, sizes and type");
    if (!icon.src.startsWith("/")) return fail("manifest file", `icon ${icon.src} must use an absolute app path`);
    if (icon.type !== "image/png") return fail("manifest file", `icon ${icon.src} must be image/png`);
    const [width, height] = icon.sizes.split("x").map((value) => Number(value));
    if (!Number.isFinite(width) || width <= 0 || width !== height) {
      return fail("manifest file", `icon ${icon.src} must declare square numeric sizes`);
    }

    const iconPath = join(root, "public", icon.src.replace(/^\//u, ""));
    if (!existsSync(iconPath)) return fail("manifest file", `icon file missing: ${icon.src}`);
    const dimensions = readPngDimensions(iconPath);
    if (!dimensions) return fail("manifest file", `icon is not a readable PNG: ${icon.src}`);
    if (dimensions.width !== width || dimensions.height !== height) {
      return fail(
        "manifest file",
        `icon ${icon.src} declares ${icon.sizes} but is ${dimensions.width}x${dimensions.height}`,
      );
    }
    iconChecks.push({ width, purpose: icon.purpose ?? "any" });
  }

  const purposes = iconChecks.map((icon) => icon.purpose.trim().split(/\s+/u).join(" "));
  if (purposes.some((purpose) => purpose.includes("maskable") && purpose !== "maskable")) {
    return fail("manifest file", "maskable icon must be separate from the any icon");
  }
  const hasIcon = (width, purpose) => iconChecks.some((icon, index) => icon.width === width && purposes[index] === purpose);
  if (!hasIcon(192, "any")) return fail("manifest file", "needs a 192px icon with purpose any");
  if (!hasIcon(512, "any")) return fail("manifest file", "needs a 512px icon with purpose any");
  if (!hasIcon(512, "maskable")) return fail("manifest file", "needs a separate 512px maskable icon");

  const expectedShortcuts = [
    ["Nova venda no caixa", "/dashboard/caixa"],
    ["Contas a receber", "/dashboard/financeiro"],
    ["Atendimento", "/dashboard/mensagens"],
  ];
  if (!Array.isArray(manifest.shortcuts)) return fail("manifest file", "shortcuts are required");
  for (const [name, url] of expectedShortcuts) {
    const shortcut = manifest.shortcuts.find((item) => item?.name === name);
    if (!shortcut) return fail("manifest file", `missing shortcut ${name}`);
    if (shortcut.url !== url) return fail("manifest file", `shortcut ${name} must open ${url}`);
  }

  return ok("manifest file");
}

function validateIndexFile(path) {
  if (!existsSync(path)) return fail("index html", "index.html is missing");
  const html = readFileSync(path, "utf8");
  const requiredSnippets = [
    '<html lang="pt-BR"',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0"',
    '<link rel="manifest" href="/manifest.webmanifest"',
    '<link rel="apple-touch-icon"',
    '<meta name="theme-color"',
    '<meta name="apple-mobile-web-app-capable" content="yes"',
    '<meta name="mobile-web-app-capable" content="yes"',
  ];

  for (const snippet of requiredSnippets) {
    if (!html.includes(snippet)) return fail("index html", `missing ${snippet}`);
  }

  return ok("index html");
}

function validateVitePwaConfig(path, policyPath) {
  if (!existsSync(path)) return fail("vite pwa config", "vite.config.ts is missing");
  if (!existsSync(policyPath)) return fail("vite pwa config", "src/pwa/sw-cache-policy.ts is missing");
  const config = readFileSync(path, "utf8");
  const policy = readFileSync(policyPath, "utf8");
  const requiredSnippets = [
    'filename: "sw.js"',
    "manifest: false",
    "navigateFallback: null",
    "cleanupOutdatedCaches: true",
    "runtimeCaching: SW_RUNTIME_CACHING",
  ];

  for (const snippet of requiredSnippets) {
    if (!config.includes(snippet)) return fail("vite pwa config", `missing ${snippet}`);
  }

  for (const snippet of ["CacheFirst", "dz23-static", "NetworkOnly", "precacheFallback", "/offline.html"]) {
    if (!policy.includes(snippet)) return fail("vite pwa config", `cache policy missing ${snippet}`);
  }

  if (/urlPattern:[\s\S]*\/api\//u.test(config)) {
    return fail("vite pwa config", "runtime caching must not target /api");
  }
  if (/StaleWhileRevalidate|NetworkFirst/u.test(`${config}\n${policy}`)) {
    return fail("vite pwa config", "the service worker must not keep network responses (only static shell)");
  }

  return ok("vite pwa config");
}

function validatePushWorker(path) {
  if (!existsSync(path)) return fail("push service worker", "public/push-sw.js is missing");
  const worker = readFileSync(path, "utf8");
  if (!worker.includes('self.addEventListener("push"')) {
    return fail("push service worker", "push handler is missing");
  }
  if (!worker.includes('self.addEventListener("notificationclick"')) {
    return fail("push service worker", "notificationclick handler is missing");
  }
  if (/addEventListener\(["']fetch["']/u.test(worker)) {
    return fail("push service worker", "push worker must not intercept fetch/cache app data");
  }
  return ok("push service worker");
}

function validateOfflinePage(path) {
  if (!existsSync(path)) return fail("offline page", "public/offline.html is missing");
  const html = readFileSync(path, "utf8");
  for (const snippet of ['<html lang="pt-BR"', "Você está sem internet", "Tentar de novo"]) {
    if (!html.includes(snippet)) return fail("offline page", `missing ${snippet}`);
  }
  if (/<(?:script|link|img)\b[^>]*\b(?:src|href)=["'](?:https?:)?\/\//iu.test(html)) {
    return fail("offline page", "offline page must not load anything from the network");
  }
  return ok("offline page");
}

function validateDistWorker(path, offlinePath) {
  if (!existsSync(path)) return ok("dist app service worker", "not built in this workspace yet");
  const worker = readFileSync(path, "utf8");
  if (!existsSync(offlinePath)) return fail("dist app service worker", "dist/offline.html is missing");
  if (!worker.includes('"offline.html"') && !worker.includes('"/offline.html"')) {
    return fail("dist app service worker", "offline.html must be precached for app navigations");
  }
  if (worker.includes("/api/") || worker.includes("/auth/")) {
    return fail("dist app service worker", "generated service worker must not precache API/Auth routes");
  }
  if (!worker.includes("dz23-static")) {
    return fail("dist app service worker", "generated service worker should include the static cache name");
  }
  return ok("dist app service worker");
}

async function validatePublicAsset(url, name, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "dz23-pwa-readiness/1.0" },
    });

    if (response.status !== 200) return fail(name, `expected HTTP 200, got ${response.status}`);
    if (options.expectedNoCache) {
      const cacheControl = response.headers.get("cache-control")?.toLowerCase() ?? "";
      if (!cacheControl.includes("no-cache")) return fail(name, "expected Cache-Control no-cache");
    }
    return ok(name);
  } catch {
    return fail(name, "request failed");
  } finally {
    clearTimeout(timeout);
  }
}

function readPngDimensions(path) {
  const buffer = readFileSync(path);
  if (
    buffer.length < 24
    || buffer[0] !== 0x89
    || buffer[1] !== 0x50
    || buffer[2] !== 0x4e
    || buffer[3] !== 0x47
  ) {
    return null;
  }

  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function ok(name, detail) {
  return { name, ok: true, detail };
}

function fail(name, detail) {
  return { name, ok: false, detail };
}

function cleanUrl(value) {
  return value.replace(/\/$/u, "");
}
