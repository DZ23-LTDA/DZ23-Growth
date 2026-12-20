// JUNCAO-O11 (TRIAGEM-J2BE T5): o traço do Playwright é conferido contra os segredos da empresa. Segredo curto demais "casa" com
// tudo e não dá para conferir: antes ele era pulado calado (falso negativo); agora a conta devolve quais são, para falhar alto.
import assert from "node:assert/strict";
import test from "node:test";

import { segredosCurtos, segredosVazados } from "./f5-segredos-no-traco.mjs";

test("segredo com menos de 6 caracteres (ou vazio) aparece na lista dos curtos, pelo nome, nunca pelo valor", () => {
  assert.deepEqual(segredosCurtos({ "senha:dona": "abc", "senha:caixa": "senha-longa-SINTETICA", csc: "" }), ["senha:dona", "csc"]);
  assert.deepEqual(segredosCurtos({ chave: "123456" }), []);
});

test("segredosVazados acha o segredo de 6+ caracteres dentro de um conteúdo e não acha o ausente", () => {
  const conteudos = [Buffer.from("trace ... token=segredo-SINTETICO-001 ...", "utf8"), Buffer.from("outra coisa", "utf8")];
  assert.deepEqual(segredosVazados({ achado: "segredo-SINTETICO-001", ausente: "nao-esta-no-traco" }, conteudos), ["achado"]);
});

test("segredosVazados ignora o curto (é a lista dos curtos que acusa) e não devolve o valor", () => {
  const vazados = segredosVazados({ curto: "ab", longo: "valor-SINTETICO-xyz" }, [Buffer.from("ab valor-SINTETICO-xyz", "utf8")]);
  assert.deepEqual(vazados, ["longo"]);
});