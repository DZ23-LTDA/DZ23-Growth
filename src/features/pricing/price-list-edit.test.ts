import { describe, expect, it } from "vitest";

import type { PriceList } from "./api";
import { changedHeader, mergedItems, priceListDifferences } from "./price-list-edit";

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
});
