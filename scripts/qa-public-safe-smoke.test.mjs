import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Importar o smoke não pode disparar as chamadas de rede: o corpo só roda como script (D6c).
import { readLegalVersions } from "./qa-public-safe-smoke.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const smoke = readFileSync(resolve(here, "qa-public-safe-smoke.mjs"), "utf8");
const legal = readFileSync(resolve(here, "../backend/shared/src/legal-versions.ts"), "utf8");

// Auditoria Qwen (D6b): o smoke não escreve a versão legal à mão; lê da fonte única.
test("smoke público não tem versão legal escrita à mão", () => {
  assert.doesNotMatch(smoke, /termsVersion:\s*"\d{4}-\d{2}-\d{2}"/u);
  assert.doesNotMatch(smoke, /privacyVersion:\s*"\d{4}-\d{2}-\d{2}"/u);
  assert.match(smoke, /backend\/shared\/src\/legal-versions\.ts/u);
  assert.match(smoke, /termsVersion: legalVersions\.terms, privacyVersion: legalVersions\.privacy/u);
});

// Auditoria Qwen (D6b): o teste chama a função do smoke em vez de repetir as expressões.
test("readLegalVersions devolve as versões em vigor da fonte única", () => {
  const versions = readLegalVersions();
  assert.match(versions.terms, /^\d{4}-\d{2}-\d{2}$/u);
  assert.match(versions.privacy, /^\d{4}-\d{2}-\d{2}$/u);
  assert.ok(legal.includes(`terms: '${versions.terms}'`));
  assert.ok(legal.includes(`privacy: '${versions.privacy}'`));
});

// Auditoria DeepSeek (D6c #28): aspas simples ou duplas na fonte não quebram o smoke.
test("readLegalVersions aceita aspas simples e duplas", () => {
  const dir = mkdtempSync(join(tmpdir(), "dz23-legal-"));
  try {
    const file = join(dir, "legal-versions.ts");
    writeFileSync(file, 'export const LEGAL_DOCUMENT_VERSIONS = {\n  terms: "2031-01-02",\n  privacy: \'2031-03-04\',\n} as const;\n');
    assert.deepEqual(readLegalVersions(file), { terms: "2031-01-02", privacy: "2031-03-04" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readLegalVersions falha alto quando o arquivo não traz as versões", () => {
  const dir = mkdtempSync(join(tmpdir(), "dz23-legal-"));
  try {
    const file = join(dir, "legal-versions.ts");
    writeFileSync(file, "export const LEGAL_DOCUMENT_VERSIONS = {} as const;\n");
    assert.throws(() => readLegalVersions(file), /Versões legais não encontradas/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Auditoria Qwen (D6c, J): o smoke executado como processo filho faz as chamadas de
// verdade — com a API inalcançável, falha alto (exit 1 e linhas FAIL), nunca vira no-op.
// A porta 9 (discard) em 127.0.0.1 recusa a conexão: nenhuma rede externa é usada.
import { spawnSync } from "node:child_process";
import { symlinkSync } from "node:fs";

const smokeFile = resolve(here, "qa-public-safe-smoke.mjs");
const unreachable = {
  ...process.env,
  SMOKE_API_URL: "http://127.0.0.1:9",
  SMOKE_APP_URL: "http://127.0.0.1:9",
  SMOKE_TIMEOUT_MS: "2000",
  SMOKE_RETRIES: "0",
};

function runSmoke(file) {
  return spawnSync(process.execPath, [file], { env: unreachable, encoding: "utf8", timeout: 60_000 });
}

test("smoke como processo: API inalcançável falha alto (não vira no-op)", () => {
  const result = runSmoke(smokeFile);
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stdout, /FAIL api health/u);
  assert.match(result.stderr, /QA public safe smoke failed/u);
});

test("smoke chamado por um caminho com junção/link simbólico também roda", () => {
  const dir = mkdtempSync(join(tmpdir(), "dz23-smoke-link-"));
  try {
    const link = join(dir, "scripts-link");
    symlinkSync(here, link, process.platform === "win32" ? "junction" : "dir");
    const result = runSmoke(join(link, "qa-public-safe-smoke.mjs"));
    assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
    assert.match(result.stdout, /FAIL api health/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
