import { beforeEach, describe, expect, it } from "vitest";
import { applySearchIndexPolicy, resolveSearchIndexPolicy } from "./search-index-policy";

function resetHead() {
  document.head.innerHTML = `
    <link rel="canonical" href="https://www.dz23.com.br/" />
    <meta property="og:url" content="https://www.dz23.com.br/" />
  `;
}

describe("search index policy", () => {
  beforeEach(resetHead);

  it.each([
    ["/", "https://www.dz23.com.br/"],
    ["/termos", "https://www.dz23.com.br/termos"],
    ["/privacidade/", "https://www.dz23.com.br/privacidade"],
    ["/excluir-conta", "https://www.dz23.com.br/excluir-conta"],
    // F1-B5 (A22): preços têm página própria e são o canônico; /#precos só rola na landing.
    ["/precos", "https://www.dz23.com.br/precos"],
    ["/precos/", "https://www.dz23.com.br/precos"],
  ])("keeps the prerendered public route %s indexable with its own canonical", (pathname, expected) => {
    expect(resolveSearchIndexPolicy("www.dz23.com.br", pathname)).toEqual({
      indexable: true,
      canonical: expected,
    });

    applySearchIndexPolicy(document, "www.dz23.com.br", pathname);

    expect(document.querySelector('meta[name="robots"]')).toBeNull();
    expect(document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href).toBe(expected);
  });

  it.each(["/auth/login", "/checkout", "/checkout/success", "/pricing", "/pricing/checkout", "/onboarding", "/auth/invite"])(
    "blocks the stateful public route %s and removes the inherited home canonical",
    (pathname) => {
      applySearchIndexPolicy(document, "www.dz23.com.br", pathname);

      expect(document.querySelector<HTMLMetaElement>('meta[name="robots"]')?.content).toBe("noindex, nofollow");
      expect(document.querySelector('link[rel="canonical"]')).toBeNull();
      expect(document.querySelector('meta[property="og:url"]')).toBeNull();
    },
  );

  it("blocks every path on the authenticated app host, including its root", () => {
    applySearchIndexPolicy(document, "APP.DZ23.COM.BR.", "/");

    expect(document.querySelector<HTMLMetaElement>('meta[name="robots"]')?.content).toBe("noindex, nofollow");
    expect(document.querySelector('link[rel="canonical"]')).toBeNull();
    expect(document.querySelector('meta[property="og:url"]')).toBeNull();
  });

  it.each(["qa.dz23.com.br", "preview.example.net", "127.0.0.1"])(
    "fails closed on the non-public host %s even at the root",
    (hostname) => {
      applySearchIndexPolicy(document, hostname, "/");

      expect(document.querySelector<HTMLMetaElement>('meta[name="robots"]')?.content).toBe("noindex, nofollow");
      expect(document.querySelector('link[rel="canonical"]')).toBeNull();
    },
  );

  it("allows the explicit loopback prerender capture to generate public HTML", () => {
    applySearchIndexPolicy(document, "127.0.0.1", "/privacidade", { prerenderCapture: true });

    expect(document.querySelector('meta[name="robots"]')).toBeNull();
    expect(document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href).toBe(
      "https://www.dz23.com.br/privacidade",
    );
  });

  it("restores the correct canonical after client navigation back to a public page", () => {
    applySearchIndexPolicy(document, "www.dz23.com.br", "/checkout");
    applySearchIndexPolicy(document, "www.dz23.com.br", "/termos");

    expect(document.querySelector('meta[name="robots"]')).toBeNull();
    expect(document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href).toBe(
      "https://www.dz23.com.br/termos",
    );
    expect(document.querySelectorAll('link[rel="canonical"]')).toHaveLength(1);
    expect(document.querySelector<HTMLMetaElement>('meta[property="og:url"]')?.content).toBe(
      "https://www.dz23.com.br/termos",
    );
  });
});
