import { describe, expect, it } from "vitest";

import { gapMessageText } from "./issue-labels";

/*
 * FIX-O15 (2b): a lacuna que o servidor monta ("Item <uuid>: informe o CST e a cClassTrib…") nunca mostra o id interno do
 * item: a tela troca pelo nome do item (quando a operação o conhece) ou por "Item da nota", como a FIX-O13 fez no detalhe.
 */
const ID = "09949d3a-1b2c-4d3e-8f40-5a6b7c8d9e0f";
const MESSAGE = `Item ${ID}: informe o CST e a cClassTrib do IBS/CBS (tabela oficial) no cadastro do produto ou na regra de operação.`;

describe("gapMessageText (FIX-O15 2b)", () => {
  it("troca o id do item pelo nome do item quando a tela o conhece", () => {
    const text = gapMessageText({ itemId: ID, message: MESSAGE }, { [ID]: "Internet 300 Mega" });
    expect(text).toBe("Internet 300 Mega: informe o CST e a cClassTrib do IBS/CBS (tabela oficial) no cadastro do produto ou na regra de operação.");
    expect(text).not.toContain(ID);
  });

  it("sem o nome do item, diz 'Item da nota' (nunca o id)", () => {
    const text = gapMessageText({ itemId: ID, message: MESSAGE }, {});
    expect(text).toBe("Item da nota: informe o CST e a cClassTrib do IBS/CBS (tabela oficial) no cadastro do produto ou na regra de operação.");
  });

  it("acha o id também quando a lacuna não traz o itemId, e no meio do texto", () => {
    expect(gapMessageText({ itemId: null, message: `${MESSAGE} Veja também o Item ${ID}.` }, { [ID]: "Plano 100" }))
      .toBe("Plano 100: informe o CST e a cClassTrib do IBS/CBS (tabela oficial) no cadastro do produto ou na regra de operação. Veja também o Plano 100.");
  });

  it("deixa como está a mensagem que não cita o item", () => {
    const message = "FUST e FUNTTEL aguardando ato oficial: a Lei 9.998/2000 ainda não foi carregada.";
    expect(gapMessageText({ itemId: ID, message }, { [ID]: "Internet" })).toBe(message);
    expect(gapMessageText({ itemId: null, message }, {})).toBe(message);
  });
});
