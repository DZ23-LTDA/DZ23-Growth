import { describe, expect, it } from "vitest";

import type { PriceList } from "./api";
import { changedByOthers, changedHeader, mergedItems, priceListDifferences, rebasedBody } from "./price-list-edit";

const OPENED: PriceList = { id: "l", name: "Revenda", kind: "fixa", appliesTo: "produtos", active: true, version: "v1", items: [{ itemId: "arroz", priceCents: 2500 }, { itemId: "feijao", priceCents: 900 }, { itemId: "sal", priceCents: 300 }] };
const body = (items = OPENED.items) => ({ name: OPENED.name, kind: OPENED.kind, appliesTo: OPENED.appliesTo, active: OPENED.active, items });

describe("tabela que outra pessoa mudou no meio (FIX-REV-E)", () => {
  it("a mudança de cada uma fica: o preço da primeira não é apagado pela segunda", () => {
    const current = { ...OPENED, version: "v2", items: [{ itemId: "arroz", priceCents: 2750 }, { itemId: "feijao", priceCents: 900 }, { itemId: "sal", priceCents: 300 }, { itemId: "cafe", priceCents: 1800 }] };
    const typed = [{ itemId: "arroz", priceCents: 2500 }, { itemId: "feijao", priceCents: 950 }];
    expect(mergedItems(typed, OPENED, current)).toEqual([{ itemId: "arroz", priceCents: 2750 }, { itemId: "feijao", priceCents: 950 }, { itemId: "cafe", priceCents: 1800 }]);
    expect(mergedItems(OPENED.items, OPENED, current)).toBeNull();
  });

  it("variação e item são linhas separadas", () => {
    const opened = { ...OPENED, items: [{ itemId: "cam", priceCents: 100 }, { itemId: "cam", variantId: "p", priceCents: 200 }] };
    expect(mergedItems([{ itemId: "cam", priceCents: 100 }, { itemId: "cam", variantId: "p", priceCents: 250 }], opened, opened)).toEqual([{ itemId: "cam", priceCents: 100 }, { itemId: "cam", variantId: "p", priceCents: 250 }]);
  });

  it("do cabeçalho vai só o que mudou; tipo e ajuste vão juntos", () => {
    expect(changedHeader(body(), OPENED)).toBeNull();
    expect(changedHeader({ ...body(), name: "Atacado" }, OPENED)).toEqual({ name: "Atacado" });
    expect(changedHeader({ ...body(), kind: "percentual", adjustmentBp: -500 }, OPENED)).toEqual({ kind: "percentual", adjustmentBp: -500 });
  });

  it("mostra só o que a pessoa mexeu e ficaria diferente de agora", () => {
    const current = { ...OPENED, items: [{ itemId: "arroz", priceCents: 2750 }, { itemId: "feijao", priceCents: 900 }] };
    const rows = priceListDifferences(current, OPENED, body([{ itemId: "arroz", priceCents: 2600 }, { itemId: "feijao", priceCents: 900 }]), {
      itemName: (item) => item.itemId, appliesTo: { todos: "tudo", produtos: "produtos", servicos: "serviços" }, validity: () => "sempre",
    });
    // O sal saiu para as duas: não aparece.
    expect(rows.map((row) => [row.label, row.now.replace(/\s/gu, " "), row.typed.replace(/\s/gu, " ")])).toEqual([["arroz", "R$ 27,50", "R$ 26,00"]]);
  });

  const TEXTS = { itemName: (item: { itemId: string }) => item.itemId, appliesTo: { todos: "tudo", produtos: "produtos", servicos: "serviços" }, validity: () => "sempre" };

  it("diz item por item o que a outra pessoa mudou, pôs e tirou, sem repetir o que a pessoa também mexeu", () => {
    const current: PriceList = { ...OPENED, name: "Revenda B", version: "v2", items: [{ itemId: "arroz", priceCents: 2750 }, { itemId: "feijao", priceCents: 990 }, { itemId: "cafe", priceCents: 1800 }] };
    const typed = body([{ itemId: "arroz", priceCents: 2600 }, { itemId: "feijao", priceCents: 900 }, { itemId: "sal", priceCents: 300 }]);
    expect(changedByOthers(current, OPENED, typed, TEXTS).map((row) => [row.label, row.now.replace(/\s/gu, " "), row.before.replace(/\s/gu, " ")])).toEqual([
      ["Nome", "Revenda B", "Revenda"],
      ["feijao", "R$ 9,90", "R$ 9,00"],
      ["cafe", "R$ 18,00", "fora da tabela"],
      ["sal", "fora da tabela", "R$ 3,00"],
    ]);
  });

  it("reler: o que a pessoa mexeu fica como ela digitou; o resto passa a valer o de agora", () => {
    const current: PriceList = { ...OPENED, name: "Revenda B", active: false, version: "v2", items: [{ itemId: "arroz", priceCents: 2750 }, { itemId: "feijao", priceCents: 990 }] };
    const typed = { ...body([{ itemId: "arroz", priceCents: 2600 }, { itemId: "feijao", priceCents: 900 }, { itemId: "sal", priceCents: 300 }]), active: OPENED.active };
    const next = rebasedBody(typed, OPENED, current);
    expect(next).toEqual({ name: "Revenda B", kind: "fixa", appliesTo: "produtos", active: false, items: [{ itemId: "arroz", priceCents: 2600 }, { itemId: "feijao", priceCents: 990 }] });
    // Daqui em diante a comparação é com a relida: só o arroz é mudança dela.
    expect(mergedItems(next.items, current, current)).toEqual(next.items);
    expect(priceListDifferences(current, current, next, TEXTS).map((row) => row.label)).toEqual(["arroz"]);
  });

  it("a outra pessoa trocou para percentual: os preços digitados não somem calados, a troca aparece no aviso", () => {
    const current: PriceList = { ...OPENED, kind: "percentual", adjustmentBp: -500, version: "v2", items: [] };
    const typed = body([{ itemId: "arroz", priceCents: 2600 }, { itemId: "feijao", priceCents: 900 }, { itemId: "sal", priceCents: 300 }]);
    const next = rebasedBody(typed, OPENED, current);
    expect(next).toMatchObject({ kind: "fixa", items: typed.items });
    expect(next).not.toHaveProperty("adjustmentBp");
    expect(priceListDifferences(current, current, next, TEXTS)[0]).toMatchObject({ label: "Tipo", typed: "preço fixo por item" });
  });
});
