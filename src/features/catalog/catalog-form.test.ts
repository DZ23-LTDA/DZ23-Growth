import { describe, expect, it } from "vitest";

import {
  buildVariantGrid,
  emptyCatalogForm,
  formFromItem,
  formWarnings,
  issuesToFieldErrors,
  kitTotalCents,
  moneyInputToCents,
  catalogDifferences,
  changedCatalogPatch,
  normalizeQuantity,
  splitAttributeValues,
  toCatalogPayload,
  validateCatalogForm,
} from "./catalog-form";
import type { CatalogItem } from "./api";

const ITEM: CatalogItem = {
  id: "11111111-1111-4111-8111-111111111111",
  type: "produto",
  format: "com_variacao",
  name: "Camiseta",
  sku: "CAM",
  unit: "UN",
  salePriceCents: 4990,
  fiscal: { ncm: "61091000", origin: 0 },
  variants: [{ id: "v1", attributes: { Tamanho: "P" }, sku: "CAM-P", active: true, salePriceCents: 5290 }],
  kit: null,
  active: true,
  ownerId: "u1",
  isDemo: false,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  version: "v1",
};

describe("edição sem passar por cima do que mudou (FIX-REV-E)", () => {
  const simple: CatalogItem = { ...ITEM, format: "simples", variants: [], costPriceCents: 2000, description: "Malha" };

  it("mudou só a descrição: preço, custo e o resto não vão", () => {
    const opened = formFromItem(simple);
    expect(changedCatalogPatch({ ...opened, description: "Malha fina" }, opened)).toEqual({ description: "Malha fina" });
  });

  it("nada mudou: vai só o nome, igual; campo apagado vai vazio; lote e validade vão juntos", () => {
    const opened = formFromItem(simple);
    expect(changedCatalogPatch(opened, opened)).toEqual({ name: "Camiseta" });
    expect(changedCatalogPatch({ ...opened, description: " " }, opened)).toEqual({ description: "" });
    expect(changedCatalogPatch({ ...opened, tracksLots: true }, opened)).toEqual({ tracksLots: true, tracksExpiry: false });
  });

  it("mudar o preço de uma variação leva a grade inteira e não apaga o custo gravado das variações", () => {
    const opened = formFromItem({ ...ITEM, variants: [{ ...ITEM.variants[0]!, costPriceCents: 2100 }] });
    const patch = changedCatalogPatch({ ...opened, variants: opened.variants.map((row) => ({ ...row, price: "60,00" })) }, opened);
    expect(Object.keys(patch).sort()).toEqual(["format", "variants"]);
    expect(patch.variants).toEqual([expect.objectContaining({ id: "v1", salePriceCents: 6000, costPriceCents: 2100 })]);
  });

  it("mostra o que vale agora ao lado do digitado, só no que a pessoa mexeu", () => {
    const opened = formFromItem(simple);
    const typed = { ...opened, price: "55,00" };
    const rows = catalogDifferences({ ...simple, salePriceCents: 5290, description: "Outra" }, typed, changedCatalogPatch(typed, opened), () => "x");
    expect(rows.map((row) => [row.label, row.now.replace(/\s/gu, " "), row.typed.replace(/\s/gu, " ")])).toEqual([["Preço de venda", "R$ 52,90", "R$ 55,00"]]);
  });
});

describe("valores digitados", () => {
  it("separa os valores do atributo por vírgula, Tab ou Enter, sem repetir", () => {
    expect(splitAttributeValues("P, M\tG\nG ,  ")).toEqual(["P", "M", "G"]);
    expect(splitAttributeValues("azul, Azul")).toEqual(["azul"]);
  });

  it("converte dinheiro digitado em centavos inteiros", () => {
    expect(moneyInputToCents("10,90")).toBe(1090);
    expect(moneyInputToCents("R$ 1.234,56")).toBe(123456);
    expect(moneyInputToCents("")).toBeUndefined();
    expect(moneyInputToCents("abc")).toBeNull();
  });

  it("normaliza a quantidade para texto decimal com ponto", () => {
    expect(normalizeQuantity("2")).toBe("2");
    expect(normalizeQuantity("0,5")).toBe("0.5");
    expect(normalizeQuantity("1,25000")).toBe("1.25");
    expect(normalizeQuantity("-1")).toBeNull();
    expect(normalizeQuantity("0")).toBeNull();
  });
});

describe("grade de variações", () => {
  it("P, M, G × Azul, Preto gera 6 variações com SKU sugerido", () => {
    const grid = buildVariantGrid(
      [{ name: "Tamanho", values: ["P", "M", "G"] }, { name: "Cor", values: ["Azul", "Preto"] }],
      [],
      "cam",
    );
    expect(grid).toHaveLength(6);
    expect(grid[0]).toMatchObject({ attributes: { Tamanho: "P", Cor: "Azul" }, sku: "CAM-P-AZUL" });
    expect(grid.map((row) => row.sku)).toContain("CAM-G-PRETO");
  });

  it("refazer a grade mantém o que já foi preenchido na mesma combinação", () => {
    const first = buildVariantGrid([{ name: "Tamanho", values: ["P"] }], [], "CAM");
    const edited = [{ ...first[0]!, id: "v1", sku: "MEU-SKU", gtin: "7891234567895", price: "52,90" }];
    const again = buildVariantGrid([{ name: "Tamanho", values: ["P", "M"] }], edited, "CAM");
    expect(again[0]).toMatchObject({ id: "v1", sku: "MEU-SKU", gtin: "7891234567895", price: "52,90" });
    expect(again[1]).toMatchObject({ sku: "CAM-M" });
  });

  it("atributo sem nome ou sem valor não entra na grade", () => {
    expect(buildVariantGrid([{ name: "", values: ["P"] }, { name: "Cor", values: [] }], [], "X")).toEqual([]);
  });
});

describe("kit", () => {
  it("total do kit = soma de quantidade × preço no kit (2 × R$ 10 + 1 × R$ 5 = R$ 25)", () => {
    expect(kitTotalCents([
      { key: "a", componentItemId: "a", componentName: "A", quantity: "2", unitPrice: "10,00" },
      { key: "b", componentItemId: "b", componentName: "B", quantity: "1", unitPrice: "5" },
    ])).toBe(2500);
  });

  it("linha com quantidade ou preço inválido não soma", () => {
    expect(kitTotalCents([{ key: "a", componentItemId: "a", componentName: "A", quantity: "x", unitPrice: "10" }])).toBe(0);
  });
});

describe("validação na tela", () => {
  it("exige nome, código e preço válido", () => {
    const errors = validateCatalogForm({ ...emptyCatalogForm("produto"), price: "abc" });
    expect(errors.name).toMatch(/nome/i);
    expect(errors.sku).toMatch(/código/i);
    expect(errors.price).toMatch(/valor/i);
  });

  it("recusa kit que contém o próprio item", () => {
    const form = {
      ...emptyCatalogForm("kit"),
      name: "Kit", sku: "KIT", price: "0",
      kitComponents: [{ key: "k", componentItemId: "self", componentName: "Kit", quantity: "1", unitPrice: "1" }],
    };
    expect(validateCatalogForm(form, "self")["kit.components.0.componentItemId"]).toMatch(/ele mesmo/i);
  });

  it("kit sem componente e item com variação sem grade são recusados", () => {
    expect(validateCatalogForm({ ...emptyCatalogForm("kit"), name: "K", sku: "K", price: "1" }).kit).toBeTruthy();
    expect(validateCatalogForm({ ...emptyCatalogForm("produto"), format: "com_variacao", name: "C", sku: "C", price: "1" }).variants).toBeTruthy();
  });

  it("código fiscal com formato errado é apontado no campo", () => {
    const errors = validateCatalogForm({ ...emptyCatalogForm("produto"), name: "A", sku: "A", price: "1", ncm: "123" });
    expect(errors["fiscal.ncm"]).toMatch(/8 dígitos/u);
  });

  it("produto sem NCM só avisa (não bloqueia)", () => {
    const form = { ...emptyCatalogForm("produto"), name: "A", sku: "A", price: "1" };
    expect(validateCatalogForm(form)).toEqual({});
    expect(formWarnings(form)).toContain("Sem NCM: a nota fiscal vai pedir.");
    expect(formWarnings({ ...form, ncm: "1006.30.21" })).toEqual([]);
  });
});

describe("corpo enviado à API", () => {
  it("produto simples vai em centavos e com o NCM só em dígitos", () => {
    const payload = toCatalogPayload({
      ...emptyCatalogForm("produto"),
      name: " Arroz 5 kg ", sku: "ARZ-5", price: "29,90", cost: "18,00", ncm: "1006.30.21", origin: "0",
    });
    expect(payload).toMatchObject({
      type: "produto", format: "simples", name: "Arroz 5 kg", sku: "ARZ-5", unit: "UN",
      salePriceCents: 2990, costPriceCents: 1800, fiscal: { ncm: "10063021", origin: 0 }, variants: [], kit: null,
    });
  });

  it("serviço não leva NCM nem CEST", () => {
    const payload = toCatalogPayload({
      ...emptyCatalogForm("servico"), name: "Instalação", sku: "INST", price: "80", ncm: "10063021", serviceCodeLc116: "01.07",
    });
    expect(payload.fiscal).toEqual({ serviceCodeLc116: "01.07" });
    expect(payload.unit).toBe("UN");
  });

  it("variações e kit seguem o contrato da API", () => {
    const comVariacao = toCatalogPayload({
      ...emptyCatalogForm("produto"), format: "com_variacao", name: "Cam", sku: "CAM", price: "49,90",
      variants: [{ key: "1", id: "v1", attributes: { Tamanho: "P" }, sku: "CAM-P", gtin: "", price: "52,90", active: true }],
    });
    expect(comVariacao.variants).toEqual([{ id: "v1", attributes: { Tamanho: "P" }, sku: "CAM-P", salePriceCents: 5290, active: true }]);

    const kit = toCatalogPayload({
      ...emptyCatalogForm("kit"), name: "Kit", sku: "KIT", price: "",
      kitComponents: [{ key: "1", componentItemId: "c1", componentName: "A", quantity: "0,5", unitPrice: "10" }],
    });
    expect(kit.kit).toEqual({ pricing: "soma", components: [{ componentItemId: "c1", quantity: "0.5", unitPriceCents: 1000 }] });
    expect(kit.salePriceCents).toBe(500);
  });

  it("o formulário de edição volta com reais e códigos com máscara", () => {
    const form = formFromItem(ITEM);
    expect(form.price).toBe("49,90");
    expect(form.ncm).toBe("6109.10.00");
    expect(form.attributes).toEqual([{ name: "Tamanho", values: ["P"] }]);
    expect(form.variants[0]).toMatchObject({ id: "v1", sku: "CAM-P", price: "52,90" });
  });
});

describe("erros da API campo a campo", () => {
  it("só erros (não avisos) viram mensagem no campo", () => {
    expect(issuesToFieldErrors([
      { code: "SKU_INVALID", severity: "error", field: "sku", message: "SKU ruim" },
      { code: "NCM_MISSING", severity: "warning", field: "fiscal.ncm", message: "aviso" },
      { code: "VARIANTS_REQUIRED", severity: "error", message: "sem campo" },
    ])).toEqual({ sku: "SKU ruim", form: "sem campo" });
  });
});

describe("código de tributação nacional do serviço (cTribNac, ONB-T10)", () => {
  const servico = { ...emptyCatalogForm("servico"), name: "Suporte", sku: "SUP", price: "80", serviceCodeLc116: "01.07" };

  it("serviço leva o cTribNac só com dígitos; produto nunca leva", () => {
    expect(toCatalogPayload({ ...servico, cTribNac: "01.07.02" }).fiscal).toEqual({ serviceCodeLc116: "01.07", cTribNac: "010702" });
    expect(toCatalogPayload({ ...emptyCatalogForm("produto"), name: "Mesa", sku: "M", price: "1", ncm: "94036000", cTribNac: "01.07.02" }).fiscal)
      .toEqual({ ncm: "94036000" });
  });

  it("recusa formato errado e código de outro item da LC 116", () => {
    expect(validateCatalogForm({ ...servico, cTribNac: "10702" })["fiscal.cTribNac"]).toMatch(/6 dígitos/u);
    expect(validateCatalogForm({ ...servico, cTribNac: "01.01.01" })["fiscal.cTribNac"]).toMatch(/item 01\.07/u);
    expect(validateCatalogForm({ ...servico, cTribNac: "01.07.02" })["fiscal.cTribNac"]).toBeUndefined();
  });

  it("o item gravado volta com a máscara oficial", () => {
    const form = formFromItem({ ...ITEM, type: "servico", format: "simples", variants: [], fiscal: { serviceCodeLc116: "01.07", cTribNac: "010702" } });
    expect(form.cTribNac).toBe("01.07.02");
  });
});
