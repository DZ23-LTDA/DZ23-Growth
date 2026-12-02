import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { prepareQuotePublicDocument } from "./quote-public-document";
import QuotePublicRoot from "./QuotePublicRoot";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  document.head.innerHTML = '<link rel="canonical" href="https://www.dz23.com.br/"><meta property="og:url" content="https://www.dz23.com.br/">';
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("raiz da página pública do orçamento (F2-G9)", () => {
  it("prepara o documento: sem referência, sem indexação, sem canônico, título próprio", () => {
    prepareQuotePublicDocument(document);
    expect(document.querySelector('meta[name="referrer"]')?.getAttribute("content")).toBe("no-referrer");
    expect(document.querySelector('meta[name="robots"]')?.getAttribute("content")).toBe("noindex, nofollow, noarchive");
    expect(document.querySelector('link[rel="canonical"]')).toBeNull();
    expect(document.querySelector('meta[property="og:url"]')).toBeNull();
    expect(document.title).toBe("Orçamento");
  });

  it("monta só a página do orçamento, sem o app autenticado (nenhuma chamada além da rota pública)", async () => {
    window.history.replaceState(null, "", "/orcamento/curto");
    render(<QuotePublicRoot />);
    expect(await screen.findByRole("heading", { level: 1, name: "Este link não vale mais" })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
