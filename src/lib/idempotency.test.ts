import { describe, expect, it } from "vitest";
import { createIdempotencyKeeper, makeIdempotencyKey } from "./idempotency";

/** F2-FIX5 itens 2 e 3: uma chave por operação, reusada nas novas tentativas até dar certo. */
describe("chave de idempotência estável por operação", () => {
  it("gera chaves diferentes e com tamanho aceito pelo servidor (8 a 200)", () => {
    const a = makeIdempotencyKey("pos");
    const b = makeIdempotencyKey("pos");
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(8);
    expect(a.length).toBeLessThanOrEqual(200);
  });

  it("reusa a mesma chave enquanto a operação não muda", () => {
    const keeper = createIdempotencyKeeper("sale");
    const first = keeper.keyFor("carrinho-A");
    expect(keeper.keyFor("carrinho-A")).toBe(first);
    expect(keeper.keyFor("carrinho-A")).toBe(first);
  });

  it("troca a chave quando a operação muda e depois do sucesso (reset)", () => {
    const keeper = createIdempotencyKeeper("sale");
    const first = keeper.keyFor("carrinho-A");
    const second = keeper.keyFor("carrinho-B");
    expect(second).not.toBe(first);
    keeper.reset();
    expect(keeper.keyFor("carrinho-B")).not.toBe(second);
  });
});
