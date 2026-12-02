import { describe, expect, it, vi } from "vitest";

import { SALES_FORM_PATH, openSalesForm, salesFormHref, salesFormKindFromSearch } from "./openSalesForm";

describe("openSalesForm (F2-G3)", () => {
  it("lê ?novo=orcamento|venda|contrato e o formato antigo ?novo=1&tipo=", () => {
    expect(salesFormKindFromSearch("?novo=orcamento")).toBe("orcamento");
    expect(salesFormKindFromSearch("?novo=venda")).toBe("venda");
    expect(salesFormKindFromSearch("?novo=contrato")).toBe("recorrente");
    expect(salesFormKindFromSearch("?novo=recorrente")).toBe("recorrente");
    expect(salesFormKindFromSearch(new URLSearchParams("novo=1&tipo=orcamento"))).toBe("orcamento");
    expect(salesFormKindFromSearch("?novo=1")).toBe("venda");
    expect(salesFormKindFromSearch("?novo=qualquer")).toBeNull();
    expect(salesFormKindFromSearch("")).toBeNull();
  });

  it("monta o endereço e navega para ele (atalhos N O, N V e N K)", () => {
    expect(salesFormHref("orcamento")).toBe(`${SALES_FORM_PATH}?novo=orcamento`);
    expect(salesFormHref("recorrente")).toBe(`${SALES_FORM_PATH}?novo=contrato`);
    expect(salesFormHref("venda", "/dashboard/vendas")).toBe("/dashboard/vendas?novo=venda");
    const navigate = vi.fn();
    openSalesForm("venda", navigate);
    expect(navigate).toHaveBeenCalledWith(`${SALES_FORM_PATH}?novo=venda`);
  });
});
