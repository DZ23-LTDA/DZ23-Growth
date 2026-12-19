import { describe, expect, it } from "vitest";

import type { SearchRecordResult } from "@/services/search.service";

import { FISCAL_SEARCH_AVAILABLE_FROM, SERVICE_ORDER_SEARCH_AVAILABLE_FROM, searchResultHref } from "./search-results";

const NOTA: SearchRecordResult = {
  type: "fiscal_document",
  id: "aaaaaaaa-0000-4000-8000-000000000001",
  title: "Nota 1234",
  subtitle: "Padaria Sol",
  href: "/dashboard/fiscal?registro=aaaaaaaa-0000-4000-8000-000000000001",
};

describe("busca da nota fiscal (F4-I7)", () => {
  it("a nota fiscal entra na busca a partir da F4", () => {
    expect(FISCAL_SEARCH_AVAILABLE_FROM).toBe("F4");
  });

  it("a partir da F4, achar a nota (por número, chave ou cliente) abre o detalhe dela", () => {
    expect(searchResultHref(NOTA, "F4")).toBe("/dashboard/fiscal/aaaaaaaa-0000-4000-8000-000000000001");
    expect(searchResultHref(NOTA, "F5")).toBe("/dashboard/fiscal/aaaaaaaa-0000-4000-8000-000000000001");
  });

  it("antes da F4 o detalhe ainda não existe: vale o endereço que o servidor mandou", () => {
    expect(searchResultHref(NOTA, "F3")).toBe(NOTA.href);
  });

  it("os outros tipos seguem o endereço do servidor, em qualquer fase", () => {
    const cliente: SearchRecordResult = { type: "customer", id: "c1", title: "Maria", href: "/dashboard/contatos?registro=c1" };
    expect(searchResultHref(cliente, "F4")).toBe(cliente.href);
  });

  it("id com caracteres especiais é escapado no caminho", () => {
    expect(searchResultHref({ ...NOTA, id: "a/b c" }, "F4")).toBe("/dashboard/fiscal/a%2Fb%20c");
  });
});

/**
 * F5-H3: a ordem de serviço na busca (por número e cliente) abre o detalhe dela a partir da F5; o pedido de compra abre o pedido
 * pelo `?registro=` que o servidor já manda (a tela de Compras o trata); o produto leva ao cadastro.
 */
const OS: SearchRecordResult = {
  type: "service_order",
  id: "bbbbbbbb-0000-4000-8000-000000000001",
  title: "Ordem de serviço OS-000001",
  subtitle: "Maria Souza · Em execução",
  href: "/dashboard/ordens-de-servico?registro=bbbbbbbb-0000-4000-8000-000000000001",
};

describe("busca da ordem de serviço, do pedido de compra e do produto com saldo (F5-H3)", () => {
  it("a ordem de serviço entra na busca a partir da F5 e abre o detalhe da OS", () => {
    expect(SERVICE_ORDER_SEARCH_AVAILABLE_FROM).toBe("F5");
    expect(searchResultHref(OS, "F5")).toBe("/dashboard/ordens-de-servico/bbbbbbbb-0000-4000-8000-000000000001");
  });

  it("antes da F5 o detalhe não existe no menu: vale o endereço que o servidor mandou", () => {
    expect(searchResultHref(OS, "F4")).toBe(OS.href);
  });

  it("id da OS com caracteres especiais é escapado no caminho", () => {
    expect(searchResultHref({ ...OS, id: "a/b c" }, "F5")).toBe("/dashboard/ordens-de-servico/a%2Fb%20c");
  });

  it("pedido de compra e produto seguem o endereço do servidor (a tela abre o registro pelo ?registro=)", () => {
    const pedido: SearchRecordResult = { type: "purchase", id: "po-1", title: "Compra PC-000001", subtitle: "Distribuidora Joia", href: "/dashboard/compras?registro=po-1" };
    const produto: SearchRecordResult = { type: "product", id: "p-1", title: "Farinha", subtitle: "FAR-1 · Saldo 12,500", href: "/dashboard/produtos?registro=p-1" };
    expect(searchResultHref(pedido, "F5")).toBe(pedido.href);
    expect(searchResultHref(produto, "F5")).toBe(produto.href);
  });
});
