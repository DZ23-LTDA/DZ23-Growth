// F0-E1 (A09, D9 passo 1): o verificador acha o CSS do site e o da aplicação pelo MARCADOR que cada
// folha de estilo declara (--dz23-css-bundle), não pelo nome do arquivo que o Rollup escolhe (o CSS
// da aplicação deixou de se chamar ApplicationRoot-*.css e virou skeleton-*.css, e o gate quebrou).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const verificador = new URL("./verify-production-bundle.mjs", import.meta.url);

function montarDist({ appMarker = true, marketingMarker = true, appCssNoHtml = false } = {}) {
  const raiz = mkdtempSync(join(tmpdir(), "dz23-bundle-"));
  mkdirSync(join(raiz, "dist", "assets"), { recursive: true });
  const site = `:root{--dz23-css-bundle:${marketingMarker ? "marketing" : "outro"}}body{margin:0}`;
  const app = `:root{--dz23-css-bundle:${appMarker ? "application" : "outro"}}${".a{color:red}".repeat(200)}`;
  writeFileSync(join(raiz, "dist", "assets", "index-AbC123.css"), site);
  writeFileSync(join(raiz, "dist", "assets", "skeleton-XyZ789.css"), app);
  const links = `<link rel="stylesheet" href="/assets/index-AbC123.css">${appCssNoHtml ? '<link rel="stylesheet" href="/assets/skeleton-XyZ789.css">' : ""}`;
  writeFileSync(join(raiz, "dist", "index.html"), `<!doctype html><html><head>${links}</head><body><div id="root"></div></body></html>`);
  return raiz;
}

function rodar(raiz) {
  return spawnSync(process.execPath, [verificador.pathname.replace(/^\/([A-Za-z]:)/u, "$1")], { cwd: raiz, encoding: "utf8" });
}

test("acha o CSS da aplicação pelo marcador mesmo com nome de chunk qualquer", () => {
  const raiz = montarDist();
  try {
    const resultado = rodar(raiz);
    assert.equal(resultado.status, 0, resultado.stderr);
    assert.match(resultado.stdout, /Production bundle verification passed/u);
  } finally {
    rmSync(raiz, { recursive: true, force: true });
  }
});

test("falha quando nenhum CSS declara o marcador da aplicação", () => {
  const raiz = montarDist({ appMarker: false });
  try {
    const resultado = rodar(raiz);
    assert.equal(resultado.status, 1);
    assert.match(resultado.stderr, /separate assets/u);
  } finally {
    rmSync(raiz, { recursive: true, force: true });
  }
});

test("falha quando o HTML inicial carrega o CSS da aplicação", () => {
  const raiz = montarDist({ appCssNoHtml: true });
  try {
    const resultado = rodar(raiz);
    assert.equal(resultado.status, 1);
    assert.match(resultado.stderr, /only the marketing CSS/u);
  } finally {
    rmSync(raiz, { recursive: true, force: true });
  }
});

test("as folhas de estilo de origem declaram os marcadores", () => {
  assert.match(readFileSync(new URL("../src/styles.css", import.meta.url), "utf8"), /--dz23-css-bundle:\s*application;/u);
  assert.match(readFileSync(new URL("../src/marketing.css", import.meta.url), "utf8"), /--dz23-css-bundle:\s*marketing;/u);
});

// F0-D9 (auditoria Codex da E1): um único arquivo com os dois marcadores (CSS do site e da
// aplicação fundidos) não pode passar como "dois assets separados".
test("falha quando o mesmo arquivo declara os dois marcadores", () => {
  const raiz = mkdtempSync(join(tmpdir(), "dz23-bundle-"));
  try {
    mkdirSync(join(raiz, "dist", "assets"), { recursive: true });
    const fundido = `:root{--dz23-css-bundle:marketing}.x{--dz23-css-bundle:application}${".a{color:red}".repeat(200)}`;
    writeFileSync(join(raiz, "dist", "assets", "index-Fundido1.css"), fundido);
    writeFileSync(join(raiz, "dist", "index.html"), '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-Fundido1.css"></head><body></body></html>');
    const resultado = rodar(raiz);
    assert.equal(resultado.status, 1);
    assert.match(resultado.stderr, /separate assets/u);
  } finally {
    rmSync(raiz, { recursive: true, force: true });
  }
});
