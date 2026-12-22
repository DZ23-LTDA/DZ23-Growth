import { describe, expect, it } from "vitest";

import { MODULE_REGISTRY } from "@/app/modules/registry";
import type { CanAccess } from "@/app/modules/shortcuts";

import { SEARCH_TYPE_LABELS, buildCreateItems, searchTypeLabel } from "./command-palette-model";
import type { SearchRecordType } from "@/services/search.service";
import { SEARCH_TYPES } from "../../../backend/api/src/search/search-text";

/**
 * F2-I4: os tipos novos da busca (F2-I1) ganham rótulo próprio na paleta: fornecedor e oportunidade
 * (funil). `sale` agora é o documento de venda (`/dashboard/vendas?documento=`), não mais a
 * oportunidade do recurso antigo `deals`.
 */
describe("rótulos dos tipos da busca na paleta (F2-I4)", () => {
  it("fornecedor, oportunidade e venda têm rótulos próprios", () => {
    expect(searchTypeLabel("supplier").label).toBe("Fornecedor");
    expect(searchTypeLabel("opportunity").label).toBe("Oportunidade");
    expect(searchTypeLabel("sale").label).toBe("Venda");
  });

  it("F3-I8: o título do financeiro aparece como 'Título' na paleta", () => {
    expect(searchTypeLabel("finance").label).toBe("Título");
  });

  it("todo tipo que o servidor devolve tem rótulo (nenhum cai em \"Registro\")", () => {
    for (const type of SEARCH_TYPES) {
      expect(SEARCH_TYPE_LABELS[type as SearchRecordType], type).toBeDefined();
    }
  });

  it("F5-H3: pedido de compra e ordem de serviço têm rótulo próprio", () => {
    expect(searchTypeLabel("purchase").label).toBe("Pedido de compra");
    expect(searchTypeLabel("service_order").label).toBe("Ordem de serviço");
    expect(searchTypeLabel("product").label).toBe("Produto");
  });
});

/**
 * F5-H3: "Criar" da paleta segue a mesma regra do menu "Novo" e dos atalhos: na F5 entram "Novo pedido de compra" e "Nova OS"
 * (só com permissão, só para quem vê a tela) e o "Nova compra" antigo sai (um item só para a mesma coisa).
 */
describe("seção Criar da paleta na F5 (F5-H3)", () => {
  const visible = MODULE_REGISTRY;
  const can = (...allowed: Array<[string, string]>): CanAccess => (resource, action) => allowed.some(([r, a]) => r === resource && a === action);

  it("na F4 nenhum dos dois novos aparece e a 'Nova compra' continua (F5-J1: a virada tornou a F5 a fase atual)", () => {
    const labels = buildCreateItems(visible, "", () => true, "F4").map((item) => item.label);
    expect(labels).toContain("Nova compra");
    expect(labels).not.toContain("Novo pedido de compra");
    expect(labels).not.toContain("Nova OS");
  });

  it("na fase atual (F5, depois da virada da J1) os dois novos aparecem sem pedir a fase e a 'Nova compra' sai", () => {
    const labels = buildCreateItems(visible, "", () => true).map((item) => item.label);
    expect(labels).toEqual(expect.arrayContaining(["Novo pedido de compra", "Nova OS"]));
    expect(labels).not.toContain("Nova compra");
  });

  it("na F5 aparecem os dois novos, com o destino certo, e a 'Nova compra' sai", () => {
    const items = buildCreateItems(visible, "", () => true, "F5");
    const labels = items.map((item) => item.label);
    expect(labels).toContain("Novo pedido de compra");
    expect(labels).toContain("Nova OS");
    expect(labels).not.toContain("Nova compra");
    expect(items.find((item) => item.id === "pedido_compra")?.href).toBe("/dashboard/compras?novo=1");
    expect(items.find((item) => item.id === "os")?.href).toBe("/dashboard/ordens-de-servico?novo=1");
  });

  it("só com permissão de criar: a OS exige service_orders.create e o pedido, purchases.create; o termo 'ordem' acha a OS", () => {
    expect(buildCreateItems(visible, "", can(["customers", "create"]), "F5").map((item) => item.id)).not.toEqual(expect.arrayContaining(["os", "pedido_compra"]));
    expect(buildCreateItems(visible, "", can(["service_orders", "create"]), "F5").map((item) => item.id)).toEqual(["os"]);
    expect(buildCreateItems(visible, "", can(["purchases", "create"]), "F5").map((item) => item.id)).toEqual(["pedido_compra"]);
    expect(buildCreateItems(visible, "ordem de servico", () => true, "F5").map((item) => item.id)).toContain("os");
  });
});
