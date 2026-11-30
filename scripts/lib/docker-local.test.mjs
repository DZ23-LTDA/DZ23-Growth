// F0-E1 (A10): os verificadores locais (roteamento, navegador, responsividade) chamavam
// `sudo docker` fixo e gravavam em /tmp. No Windows (PC da dona) não existe sudo e o /tmp do curl
// não é o do Node: o nginx de teste nunca subia ("o nginx não respondeu na porta de teste").
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { comandoDocker } from "./docker-local.mjs";

test("Windows chama docker direto (sem sudo)", () => {
  assert.deepEqual(comandoDocker({ plataforma: "win32", env: {} }), ["docker"]);
});

test("Linux mantém sudo docker por padrão e aceita desligar com DZ23_DOCKER_SUDO=0", () => {
  assert.deepEqual(comandoDocker({ plataforma: "linux", env: {} }), ["sudo", "docker"]);
  assert.deepEqual(comandoDocker({ plataforma: "linux", env: { DZ23_DOCKER_SUDO: "0" } }), ["docker"]);
});

test("os três verificadores usam o ajudante e não gravam em /tmp fixo", () => {
  for (const arquivo of ["verificar-roteamento-publico.mjs", "verificar-navegador.mjs", "verificar-responsividade.mjs"]) {
    const fonte = readFileSync(new URL(`../${arquivo}`, import.meta.url), "utf8");
    assert.match(fonte, /from '\.\/lib\/docker-local\.mjs'|from "\.\/lib\/docker-local\.mjs"/u, arquivo);
    assert.doesNotMatch(fonte, /spawnSync\(['"]sudo['"]/u, arquivo);
    assert.doesNotMatch(fonte, /['"]\/tmp\//u, arquivo);
  }
});
