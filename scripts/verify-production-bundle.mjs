#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { PADROES_PROIBIDOS_NO_BUNDLE } from "./lib/public-bundle-forbidden.mjs";

const distDir = join(process.cwd(), "dist");

const forbiddenPatterns = PADROES_PROIBIDOS_NO_BUNDLE;

const scanExtensions = new Set([".css", ".html", ".js", ".json", ".mjs", ".txt", ".webmanifest"]);

function extensionOf(filePath) {
  const index = filePath.lastIndexOf(".");
  return index >= 0 ? filePath.slice(index) : "";
}

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) files.push(...walk(path));
    else files.push(path);
  }
  return files;
}

if (!existsSync(distDir)) {
  console.error("Production bundle not found. Run npm run build before verification.");
  process.exit(1);
}

const hits = [];
for (const file of walk(distDir)) {
  if (!scanExtensions.has(extensionOf(file))) continue;
  const content = readFileSync(file, "utf8");
  for (const pattern of forbiddenPatterns) {
    if (content.includes(pattern)) {
      hits.push(`${relative(process.cwd(), file)} :: ${pattern}`);
    }
  }
}

if (hits.length > 0) {
  console.error("Production bundle contains forbidden development/mock artifacts:");
  for (const hit of hits) console.error(`- ${hit}`);
  process.exit(1);
}

const assetDir = join(distDir, "assets");
const assetNames = readdirSync(assetDir);
// F0-E1 (A09): cada folha de estilo declara o próprio marcador (--dz23-css-bundle em src/styles.css e
// src/marketing.css). O nome do arquivo é escolha do Rollup e mudou (ApplicationRoot-*.css virou
// skeleton-*.css), então o verificador não depende mais dele.
function cssComMarcador(valor) {
  const marcador = new RegExp(`--dz23-css-bundle:\\s*${valor}\\b`, "u");
  const achados = assetNames.filter((name) => name.endsWith(".css")
    && marcador.test(readFileSync(join(assetDir, name), "utf8")));
  return achados.length === 1 ? achados[0] : undefined;
}
const marketingCssName = cssComMarcador("marketing");
const applicationCssName = cssComMarcador("application");

// F0-D9 (auditoria Codex da E1): os dois marcadores no MESMO arquivo significam CSS fundido.
if (!marketingCssName || !applicationCssName || marketingCssName === applicationCssName) {
  console.error("Production bundle must keep marketing and application CSS in separate assets.");
  process.exit(1);
}

const marketingCssBytes = statSync(join(assetDir, marketingCssName)).size;
const applicationCssBytes = statSync(join(assetDir, applicationCssName)).size;
const maxMarketingCssBytes = 50 * 1024;

if (marketingCssBytes > maxMarketingCssBytes || marketingCssBytes >= applicationCssBytes) {
  console.error(
    `Marketing CSS budget failed (${marketingCssBytes} bytes; application ${applicationCssBytes} bytes).`,
  );
  process.exit(1);
}

const html = readFileSync(join(distDir, "index.html"), "utf8");
if (!html.includes(`/assets/${marketingCssName}`) || html.includes(applicationCssName)) {
  console.error("Initial HTML must load only the marketing CSS asset.");
  process.exit(1);
}

console.log(
  `Production bundle verification passed. Marketing CSS ${marketingCssBytes} bytes; application CSS ${applicationCssBytes} bytes.`,
);
