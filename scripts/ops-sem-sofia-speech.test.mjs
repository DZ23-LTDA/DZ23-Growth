import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

// F0-B7 (pendência da C4b e item 22 da revisão da Parte C): a Sofia da v1 não tem serviço de voz
// (a API não usa nenhum serviço de fala; áudio recebido vira "stt-unavailable"). Os scripts de
// operação e o runbook não podem exigir o contêiner sofia-speech — o coletor falharia fechado por
// um serviço que não existe no produto.
const files = [
  "scripts/ops-evidence-preflight.mjs",
  "scripts/dr-readiness-smoke.mjs",
  "docs/infra-backup-observability-runbook.md",
];

for (const file of files) {
  test(`${file} não depende de sofia-speech`, () => {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /sofia-speech|SOFIA_SPEECH|OPS_SPEECH_CONTAINER/u);
  });
}

test("o coletor continua conferindo os demais serviços (Ollama, Evolution, Uptime Kuma)", () => {
  const source = readFileSync(new URL("../scripts/ops-evidence-preflight.mjs", import.meta.url), "utf8");
  for (const name of ["ollamaContainer", "evolutionContainer", "uptimeKumaContainer"]) assert.match(source, new RegExp(name, "u"));
});

// F0-B8: o serviço de fala saiu do repositório (Sofia sem voz na v1). Nenhum compose, script ou CI o
// usava; o código antigo fica no histórico do git.
test("o serviço backend/services/sofia-speech não existe mais no repositório", () => {
  assert.equal(existsSync(new URL("../backend/services/sofia-speech", import.meta.url)), false);
});

// F0-E1 (auditoria Codex/Qwen da B8): o verificador multimodal local chamava a voz removida.
test("o verificador backend/scripts/sofia-local-multimodal-verify.py não existe mais", () => {
  assert.equal(existsSync(new URL("../backend/scripts/sofia-local-multimodal-verify.py", import.meta.url)), false);
});

// F0-E1: o inventário da auditoria de finalização não cita mais Dockerfile de fala como atual.
test("docs/auditoria-finalizacao-dz23.md não lista Dockerfile de fala no inventário atual", () => {
  const doc = readFileSync(new URL("../docs/auditoria-finalizacao-dz23.md", import.meta.url), "utf8");
  assert.doesNotMatch(doc, /Dockerfiles separados para frontend, backend e fala/u);
});
