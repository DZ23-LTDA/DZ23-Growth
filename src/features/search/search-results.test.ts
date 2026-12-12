import { describe, expect, it } from "vitest";

import type { SearchRecordResult } from "@/services/search.service";

import { FISCAL_SEARCH_AVAILABLE_FROM, searchResultHref } from "./search-results";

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
