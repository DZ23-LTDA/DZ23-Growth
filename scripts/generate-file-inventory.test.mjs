import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildFileInventory, missingInventoryPaths } from "./generate-file-inventory.mjs";

// F0-B7 (auditoria Codex da C2): os inventários de arquivos citavam testes apagados. Todo caminho
// listado precisa existir; para atualizar, rode `node scripts/generate-file-inventory.mjs`.
for (const file of ["docs/audit/core-inventory.json"]) {
  test(`${file} não cita arquivo que não existe mais`, () => {
    assert.deepEqual(missingInventoryPaths(file), []);
  });
}

// F0-B8: o inventário lista só arquivos versionados (índice do git), nunca os não versionados do disco.
test("o inventário não inclui arquivo não versionado do disco", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const relative = `scripts/.f0-b8-nao-versionado-${process.pid}.txt`;
  const absolute = join(root, relative);
  writeFileSync(absolute, "arquivo temporário do teste F0-B8\n", "utf8");
  try {
    const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "--", relative], { cwd: root, encoding: "utf8" });
    assert.equal(untracked.trim(), relative, "pré-condição: o arquivo temporário aparece como não versionado");
    const inventory = buildFileInventory();
    const paths = inventory.files.map((entry) => entry.path);
    assert.equal(paths.includes(relative), false);
    const tracked = new Set(execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean));
    assert.deepEqual(paths.filter((path) => !tracked.has(path)), []);
    assert.equal(inventory.mode, "tracked");
  } finally {
    rmSync(absolute, { force: true });
  }
});

// F0-D9b: um só inventário (docs/audit/core-inventory.json, o que o ECOSYSTEM_AUDIT.md cita). O
// inventory.json da raiz era cópia idêntica sem consumidor em código, CI ou na plataforma.
test("existe um só inventário: docs/audit/core-inventory.json", async () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { INVENTORY_FILE } = await import("./generate-file-inventory.mjs");
  assert.equal(INVENTORY_FILE, "docs/audit/core-inventory.json");
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(join(root, "inventory.json")), false, "inventory.json da raiz voltou: o inventário é só docs/audit/core-inventory.json");
});

// F0-D9b: o estado da árvore só conta arquivo VERSIONADO alterado e não conta o próprio
// inventário (regenerar duas vezes não pode virar "sujo" por causa da primeira escrita).
test("estado da árvore: limpo com árvore limpa, só o inventário alterado ou só arquivo novo; sujo com versionado alterado", async () => {
  const { treeStateFromPorcelain } = await import("./generate-file-inventory.mjs");
  assert.equal(treeStateFromPorcelain(""), "CLEAN");
  assert.equal(treeStateFromPorcelain("\n"), "CLEAN");
  assert.equal(treeStateFromPorcelain(" M docs/audit/core-inventory.json\n"), "CLEAN");
  assert.equal(treeStateFromPorcelain("?? scripts/novo.mjs\n"), "CLEAN");
  assert.equal(treeStateFromPorcelain(" M src/main.tsx\n"), "DIRTY_WORKING_TREE");
  assert.equal(treeStateFromPorcelain("M  package.json\n M docs/audit/core-inventory.json\n"), "DIRTY_WORKING_TREE");
  assert.equal(treeStateFromPorcelain(" D inventory.json\n"), "DIRTY_WORKING_TREE");
  assert.equal(treeStateFromPorcelain("R  a.ts -> b.ts\n"), "DIRTY_WORKING_TREE");
});

test("o inventário gerado registra o estado real da árvore versionada", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const sujos = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: root, encoding: "utf8" })
    .split("\n").filter(Boolean).filter((linha) => !linha.endsWith("docs/audit/core-inventory.json"));
  assert.equal(buildFileInventory().dirty_state, sujos.length === 0 ? "CLEAN" : "DIRTY_WORKING_TREE");
});
