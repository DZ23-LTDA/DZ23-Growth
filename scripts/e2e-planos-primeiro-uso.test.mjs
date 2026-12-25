import assert from "node:assert/strict";
import { test } from "node:test";

import { assertDisposableDatabase } from "../e2e/stubs/first-use-plans.mjs";

/* FECHO-W7: o semeador dos planos do primeiro uso grava como migrador; só pode tocar banco descartável desta máquina. */
test("aceita o banco do job do CI e os descartáveis de e2e desta máquina", () => {
  for (const url of [
    "postgresql://dz23_migrator@localhost:5432/dz23_test",
    "postgresql://temporario@127.0.0.1:55433/dz23_f6fecho_e2e",
  ]) assert.doesNotThrow(() => assertDisposableDatabase(url));
});

test("recusa banco de verdade, outra máquina, endereço vazio ou inválido, sem repetir a senha na mensagem", () => {
  for (const url of [
    undefined, "", "nada", "https://localhost/dz23_test",
    "postgresql://dz23_migrator:naoimprima@localhost:5432/dz23",
    "postgresql://dz23_migrator:naoimprima@localhost:5432/postgres",
    "postgresql://dz23_migrator:naoimprima@banco.exemplo.test:5432/dz23_test",
    "postgresql://dz23_migrator:naoimprima@localhost:5432/dz23_test?host=banco.exemplo.test",
    "postgresql://dz23_migrator:naoimprima@localhost:5432/dz23_e2e_producao",
  ]) {
    assert.throws(() => assertDisposableDatabase(url), (error) => /descart/u.test(error.message) && !error.message.includes("naoimprima"), String(url));
  }
});
