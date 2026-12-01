// F1-I4 (A08): orçamento de bundle no build. O script lê `dist/.vite/manifest.json`, mede cada
// arquivo com gzip nível 9 e sai com código 1 citando o arquivo que passou do limite.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("./bundle-budget.mjs", import.meta.url));

/** Limites pequenos para o teste não precisar escrever megabytes. */
const ORCAMENTO = { initialJsGzipKb: 10, routeChunkGzipKb: 6, appCssGzipKb: 4 };

/** Conteúdo que o gzip não consegue encolher: o tamanho gzip fica perto do tamanho bruto. */
function incompressivel(kb) {
  return randomBytes(kb * 1024).toString("base64").slice(0, kb * 1024);
}

/**
 * Monta um `dist` de mentira. Cada arquivo é `{ kb, ... }`; o manifesto segue o formato do Vite:
 * a entrada `index.html` importa estaticamente `vendor`, e as rotas são `dynamicImports`.
 */
function montarDist({ entradaKb = 2, vendorKb = 2, rotaKb = 2, cssKb = 1, semManifesto = false } = {}) {
  const raiz = mkdtempSync(join(tmpdir(), "dz23-orcamento-"));
  const dist = join(raiz, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  mkdirSync(join(dist, ".vite"), { recursive: true });
  writeFileSync(join(dist, "assets", "index-Ent123.js"), incompressivel(entradaKb));
  writeFileSync(join(dist, "assets", "vendor-Ven456.js"), incompressivel(vendorKb));
  writeFileSync(join(dist, "assets", "DashboardPage-Rot789.js"), incompressivel(rotaKb));
  writeFileSync(join(dist, "assets", "skeleton-Css000.css"), incompressivel(cssKb));
  const manifesto = {
    "index.html": {
      file: "assets/index-Ent123.js",
      src: "index.html",
      isEntry: true,
      imports: ["_vendor-Ven456.js"],
      dynamicImports: ["src/pages/DashboardPage.tsx"],
    },
    "_vendor-Ven456.js": { file: "assets/vendor-Ven456.js", name: "vendor" },
    "src/pages/DashboardPage.tsx": {
      file: "assets/DashboardPage-Rot789.js",
      src: "src/pages/DashboardPage.tsx",
      isDynamicEntry: true,
      imports: ["_vendor-Ven456.js"],
      css: ["assets/skeleton-Css000.css"],
    },
  };
  if (!semManifesto) writeFileSync(join(dist, ".vite", "manifest.json"), JSON.stringify(manifesto));
  writeFileSync(join(raiz, "bundle-budget.json"), JSON.stringify(ORCAMENTO));
  return raiz;
}

function rodar(raiz) {
  return spawnSync(process.execPath, [script], { cwd: raiz, encoding: "utf8" });
}

function comDist(opcoes, verificar) {
  const raiz = montarDist(opcoes);
  try {
    verificar(rodar(raiz));
  } finally {
    rmSync(raiz, { recursive: true, force: true });
  }
}

test("abaixo do limite: código 0 e a tabela lista inicial, rotas e CSS", () => {
  comDist({}, (resultado) => {
    assert.equal(resultado.status, 0, resultado.stderr);
    assert.match(resultado.stdout, /inicial/iu);
    assert.match(resultado.stdout, /DashboardPage-Rot789\.js/u);
    assert.match(resultado.stdout, /skeleton-Css000\.css/u);
    assert.match(resultado.stdout, /dentro do orçamento/iu);
  });
});

test("JS inicial acima do limite: código 1 citando os arquivos da carga inicial", () => {
  // Entrada pequena, mas o vendor que ela importa estaticamente estoura a soma.
  comDist({ entradaKb: 2, vendorKb: 12 }, (resultado) => {
    assert.equal(resultado.status, 1);
    assert.match(resultado.stderr, /JS inicial/iu);
    assert.match(resultado.stderr, /vendor-Ven456\.js/u);
  });
});

test("chunk de rota acima do limite: código 1 com o nome do arquivo", () => {
  comDist({ rotaKb: 9 }, (resultado) => {
    assert.equal(resultado.status, 1);
    assert.match(resultado.stderr, /DashboardPage-Rot789\.js/u);
  });
});

test("CSS acima do limite: código 1 com o nome do arquivo", () => {
  comDist({ cssKb: 7 }, (resultado) => {
    assert.equal(resultado.status, 1);
    assert.match(resultado.stderr, /skeleton-Css000\.css/u);
  });
});

test("sem manifesto do Vite: código 1 com a próxima ação", () => {
  comDist({ semManifesto: true }, (resultado) => {
    assert.equal(resultado.status, 1);
    assert.match(resultado.stderr, /manifest\.json/u);
    assert.match(resultado.stderr, /vite build/u);
  });
});
