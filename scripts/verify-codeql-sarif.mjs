#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const sarifPaths = process.argv.slice(2);
if (!sarifPaths.length) fail("Pass at least one CodeQL SARIF path.");

const baselinePath = resolve(".github/codeql/accepted-findings.json");
const baseline = JSON.parse(await readFile(baselinePath, "utf8"));
if (baseline.schemaVersion !== 1 || !Array.isArray(baseline.entries)) fail("CodeQL baseline schema is invalid.");

const accepted = new Map();
for (const entry of baseline.entries) {
  if (!entry?.ruleId || !entry?.uri || !entry?.primaryLocationLineHash || !Number.isSafeInteger(entry.maxOccurrences) || entry.maxOccurrences < 1 || !entry.messageIncludes || !entry.rationale) {
    fail("CodeQL baseline contains an invalid entry.");
  }
  const key = `${entry.ruleId}|${normalizeUri(entry.uri)}|${entry.primaryLocationLineHash}`;
  if (accepted.has(key)) fail(`Duplicate CodeQL baseline entry: ${key}`);
  accepted.set(key, { ...entry, observed: 0 });
}

const unaccepted = [];
for (const path of sarifPaths) {
  const sarif = JSON.parse(await readFile(resolve(path), "utf8"));
  for (const run of sarif.runs ?? []) {
    for (const result of run.results ?? []) {
      const uri = normalizeUri(result.locations?.[0]?.physicalLocation?.artifactLocation?.uri ?? "");
      const lineHash = String(result.partialFingerprints?.primaryLocationLineHash ?? "");
      const key = `${result.ruleId ?? "unknown"}|${uri}|${lineHash}`;
      const entry = accepted.get(key);
      const message = String(result.message?.text ?? "");
      if (!entry || !message.includes(entry.messageIncludes) || entry.observed >= entry.maxOccurrences) {
        unaccepted.push({ ruleId: result.ruleId ?? "unknown", uri, message });
        continue;
      }
      entry.observed += 1;
    }
  }
}

const stale = [...accepted.entries()].filter(([, entry]) => entry.observed === 0);
if (unaccepted.length) {
  for (const result of unaccepted) process.stderr.write(`${result.ruleId} ${result.uri}: ${result.message}\n`);
  fail(`CodeQL reported ${unaccepted.length} unaccepted finding(s).`);
}
/*
 * Em `pull_request`, o CodeQL roda em modo "diff-informed": ele NAO reporta achados em
 * arquivos que o PR nao tocou. Nessa modalidade, "entrada do baseline nao reportada" NAO
 * significa "achado resolvido" -- significa "fora do escopo do diff".
 *
 * Antes desta correcao, os dois casos eram indistinguiveis e o gate reprovava QUALQUER PR
 * que nao tocasse todos os arquivos do baseline. O CI do Core ficou vermelho em 25 runs
 * consecutivos por isso.
 *
 * A variavel CODEQL_DIFF_INFORMED e definida pelo workflow quando o evento e pull_request.
 * Em push (analise completa), o comportamento antigo e preservado: entrada stale continua
 * sendo falha, porque ali ela de fato significa "o achado sumiu".
 */
const diffInformed = process.env.CODEQL_DIFF_INFORMED === "true";

if (stale.length && !diffInformed) {
  for (const [key] of stale) process.stderr.write(`Remove stale CodeQL baseline entry: ${key}\n`);
  fail(`CodeQL baseline contains ${stale.length} stale entry or entries.`);
}

if (stale.length && diffInformed) {
  process.stdout.write(
    `CodeQL diff-informed: ${stale.length} baseline entr${stale.length === 1 ? "y" : "ies"} ` +
      `fora do escopo do diff (nao contam como stale).\n`,
  );
}

const count = [...accepted.values()].reduce((sum, entry) => sum + entry.observed, 0);
process.stdout.write(`CodeQL gate passed with ${count} narrowly reviewed false-positive occurrence(s) and no unaccepted findings.\n`);

function normalizeUri(value) {
  return String(value).replaceAll("\\", "/").replace(/^file:\/\//u, "").replace(/^\.\//u, "");
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}
