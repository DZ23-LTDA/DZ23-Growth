import { describe, expect, it } from "vitest";

// The production verifier is a Node ESM script outside the browser TypeScript build.
// @ts-expect-error The runtime module deliberately has no application declaration file.
import { extractVisibleText } from "../../scripts/lib/html-visible-text.mjs";

describe("extractVisibleText", () => {
  it("keeps visible page copy and removes markup", () => {
    expect(extractVisibleText("<main><h1>Empresa simples</h1><p>Venda mais.</p></main>"))
      .toBe("Empresa simples Venda mais.");
  });

  it("treats script and style bodies as opaque content", () => {
    const html = '<h1>Início</h1><script>"<style>não visível</style>"</script><style>.x::after{content:"oculto"}</style><p>Fim</p>';

    expect(extractVisibleText(html)).toBe("Início Fim");
  });

  it("does not assemble executable tags through repeated replacement", () => {
    const html = '<p>Antes</p><script>const payload = "<scr" + "ipt>";</script><p>Depois</p>';

    expect(extractVisibleText(html)).toBe("Antes Depois");
  });

  it("handles uppercase tags and an unclosed opaque block conservatively", () => {
    expect(extractVisibleText("<H1>Visível</H1><STYLE>segredo")).toBe("Visível");
  });
});
