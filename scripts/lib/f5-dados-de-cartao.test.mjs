// F5-J2 (passo 6): nenhum dado de cartão (número, CVV, trilha) passa pelo DZ23 — o detector usado nos logs da pilha e no traço.
import assert from "node:assert/strict";
import test from "node:test";

import { cardDataFindings } from "./f5-dados-de-cartao.mjs";

test("acha número de cartão que passa no Luhn, com ou sem separadores", () => {
  assert.deepEqual(cardDataFindings('{"pan":"4111111111111111"}').map((item) => item.kind), ["numero_de_cartao", "campo_de_cartao"]);
  assert.equal(cardDataFindings("cartao 4111 1111 1111 1111 aprovado").length, 1);
  assert.equal(cardDataFindings("5555-5555-5555-4444").length, 1);
});

test("acha campo de CVV ou trilha, mesmo sem valor válido", () => {
  assert.equal(cardDataFindings('{"cvv":"123"}')[0]?.kind, "campo_de_cartao");
  assert.equal(cardDataFindings('{"track2":"x"}')[0]?.kind, "campo_de_cartao");
  assert.equal(cardDataFindings('{"cardNumber":"x"}')[0]?.kind, "campo_de_cartao");
});

test("não confunde NSU, autorização, chave de nota (44 dígitos), CNPJ nem últimos 4 dígitos mascarados", () => {
  const text = JSON.stringify({ nsu: "000100001", authorizationCode: "A1B2C3", brand: "visa", lastDigits: "**** 1111",
    accessKey: "35261212345678000195550010000012351000012356", cnpj: "12345678000195", cnpjQueComecaPor5: "53004100000118", amountCents: 1003, phone: "5511987654321" });
  assert.deepEqual(cardDataFindings(text), []);
});

test("não acusa número de 13 a 19 dígitos que não passa no Luhn (id, carimbo de tempo)", () => {
  assert.deepEqual(cardDataFindings("4766112233445 4111111111111112"), []);
});

test("não acusa carimbo de tempo em milissegundos dos logs (começa por 1, nenhuma bandeira usa)", () => {
  assert.deepEqual(cardDataFindings('{"level":30,"time":1766112233445,"msg":"ok"}'), []);
});

test("não confunde id de pedido (UUID com trechos só de dígitos) nem identificador hexadecimal", () => {
  assert.deepEqual(cardDataFindings('{"requestId":"123e4eb5-6789-4123-8456-78901234567a"}'), []);
  assert.deepEqual(cardDataFindings('{"requestId":"abcdef12-4567-4123-8456-789012345678"}'), []);
  assert.deepEqual(cardDataFindings("trace a4111111111111111b"), []);
});

test("não devolve o dado achado: só o tipo e a posição", () => {
  const [finding] = cardDataFindings("x 4111111111111111");
  assert.deepEqual(Object.keys(finding).sort(), ["index", "kind"]);
});

// F5-J2D (triagem T9 d): nomes de campo que faltavam (track, track_1, security_code, pin) e o campo sem aspas (log em texto,
// "cvv=123" ou "card_number: ...").
test("acha campos de trilha, código de segurança e PIN, com e sem aspas", () => {
  for (const field of ["track", "track_1", "track_2", "security_code", "pin", "PIN"]) {
    assert.equal(cardDataFindings(`{"${field}":"x"}`)[0]?.kind, "campo_de_cartao", field);
  }
  for (const text of ["cvv=123", "card_number: 1234", "security_code=999", "track_2=;123=456?", "cardNumber = x"]) {
    assert.equal(cardDataFindings(text)[0]?.kind, "campo_de_cartao", text);
  }
});

test("não confunde palavra comum que contém o nome do campo (spin, pinned, tracking, pending)", () => {
  assert.deepEqual(cardDataFindings('{"spin":1,"pinned":true,"tracking":"x","pending":2,"trackId":"a"} spin: 1 tracking=2 pinned: 3'), []);
});

// JUNCAO-O11 (TRIAGEM-J2BE T4): pan, pin e track SEM aspas (log em texto) também são campo de cartão; o lookbehind e o `[:=]`
// obrigatório continuam deixando de fora panel, company, pending, tracking, pinned e trackId.
test("acha pin, pan e track sem aspas", () => {
  for (const text of ["pin=1234", "PIN: 9", "pan=4111", "track = x"]) {
    assert.equal(cardDataFindings(text)[0]?.kind, "campo_de_cartao", text);
  }
});

test("não confunde panel, company, pending, tracking, pinned nem trackId sem aspas", () => {
  assert.deepEqual(cardDataFindings("panel: 1 company=1 pending=2 tracking=2 pinned: 3 trackId: a spin: 1 span=2 backtrack: x"), []);
});
