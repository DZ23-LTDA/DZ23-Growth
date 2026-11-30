#!/usr/bin/env node
// F0-B7: regenera o inventário de arquivos versionados (F0-D9b: só docs/audit/core-inventory.json;
// o inventory.json da raiz era cópia idêntica sem consumidor e saiu). Os antigos vinham de uma ferramenta externa de auditoria e
// citavam testes já apagados. Este gerador lista os arquivos do índice do git (versionados) que
// existem no disco, com o tamanho de cada um (F0-B8: sem os não versionados).
// Não lê conteúdo de arquivo. Uso: node scripts/generate-file-inventory.mjs [--check]
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const INVENTORY_FILE = "docs/audit/core-inventory.json";
const targets = [INVENTORY_FILE];

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

/**
 * F0-D9b: estado da árvore a partir de `git status --porcelain --untracked-files=no`. Só arquivo
 * versionado alterado deixa sujo (o inventário é só de versionados); o próprio inventário não
 * conta, senão regenerar duas vezes seguidas marcaria "sujo" por causa da primeira escrita.
 */
export function treeStateFromPorcelain(porcelain, ignored = targets) {
  const changed = String(porcelain)
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0 && !line.startsWith("??") && !line.startsWith("!!"))
    .flatMap((line) => line.slice(3).split(" -> "))
    .map((path) => path.replace(/^"|"$/gu, ""))
    .filter((path) => !ignored.includes(path));
  return changed.length > 0 ? "DIRTY_WORKING_TREE" : "CLEAN";
}

export function buildFileInventory() {
  // F0-B8: só o índice do git (arquivos versionados); nada de --others. Arquivo novo entra no
  // inventário depois do `git add`.
  const listed = new Set(git(["ls-files", "-z"]).split("\0").filter(Boolean));
  const files = [...listed]
    .filter((path) => existsSync(join(root, path)) && statSync(join(root, path)).isFile())
    .sort()
    .map((path) => ({ path, size: statSync(join(root, path)).size }));
  return {
    repo: "dz23-ia",
    commit: git(["rev-parse", "HEAD"]).trim(),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
    mode: "tracked",
    file_count: files.length,
    excluded_count: 0,
    files,
    atomic_snapshot: false,
    dirty_state: treeStateFromPorcelain(git(["status", "--porcelain", "--untracked-files=no"])),
    content_read: false,
    partial: false,
    limits: { max_entries: 50000 },
  };
}

/** Caminhos citados no inventário que não existem mais no disco. */
export function missingInventoryPaths(file) {
  const inventory = JSON.parse(readFileSync(join(root, file), "utf8"));
  return inventory.files.map((entry) => entry.path).filter((path) => !existsSync(join(root, path)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const problems = targets.flatMap((file) => missingInventoryPaths(file).map((path) => `${file}: ${path}`));
    if (problems.length > 0) {
      console.error(JSON.stringify({ ok: false, code: "FILE_INVENTORY_STALE", missing: problems.slice(0, 50), total: problems.length }, null, 2));
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true }));
  } else {
    const inventory = buildFileInventory();
    for (const file of targets) writeFileSync(join(root, file), `${JSON.stringify(inventory, null, 2)}\n`, "utf8");
    console.log(JSON.stringify({ ok: true, files: inventory.file_count, targets }));
  }
}
