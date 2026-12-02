import { describe, expect, it } from "vitest";

import { quoteTokenFromPath } from "./quote-public-path";
import { resolveSearchIndexPolicy } from "./search-index-policy";

describe("caminho público do orçamento (F2-G9, QUOTE_PUBLIC_PATH da C9)", () => {
  it("reconhece /orcamento/<token> e devolve o token", () => {
    expect(quoteTokenFromPath("/orcamento/abc_DEF-123")).toBe("abc_DEF-123");
    expect(quoteTokenFromPath("/orcamento/abc/")).toBe("abc");
  });

  it("não reconhece outros caminhos", () => {
    expect(quoteTokenFromPath("/orcamento/")).toBeNull();
    expect(quoteTokenFromPath("/orcamento")).toBeNull();
    expect(quoteTokenFromPath("/dashboard/orcamento/abc")).toBeNull();
    expect(quoteTokenFromPath("/orcamento/a/b")).toBeNull();
  });

  it("nunca é indexável, nem no host público (fora do conjunto canônico)", () => {
    expect(resolveSearchIndexPolicy("www.dz23.com.br", "/orcamento/abc")).toEqual({ indexable: false });
    expect(resolveSearchIndexPolicy("app.dz23.com.br", "/orcamento/abc")).toEqual({ indexable: false });
  });
});
