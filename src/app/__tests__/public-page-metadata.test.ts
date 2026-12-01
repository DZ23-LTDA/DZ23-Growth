import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { PAGINAS_PUBLICAS, comMetadadosProprios } from "../../../scripts/lib/public-pages.mjs";
import { TRIAL_DAYS } from "../../../backend/shared/src/plan-matrix";

/**
 * F1-B5 (A22): cada página pública sai do pré-render com título, descrição,
 * canonical e prévia social próprios. Antes o `twitter:*` não era reescrito e
 * /termos, /privacidade e /excluir-conta anunciavam a descrição da home no
 * cartão de compartilhamento.
 */

const RAIZ = resolve(import.meta.dirname, "../../..");
const INDEX_HTML = readFileSync(resolve(RAIZ, "index.html"), "utf8");

function pagina(rota: string) {
  const encontrada = PAGINAS_PUBLICAS.find((item) => item.rota === rota);
  if (!encontrada) throw new Error(`${rota} não está na lista de pré-renderização`);
  return encontrada;
}

function meta(html: string, atributo: "name" | "property", nome: string): string | undefined {
  const tag = new RegExp(`<meta[^>]*${atributo}="${nome}"[^>]*>`, "u").exec(html)?.[0];
  return tag ? /content="([^"]*)"/u.exec(tag)?.[1] : undefined;
}

describe("metadados por página no pré-render", () => {
  it("FIX1: a descrição de /precos usa os dias grátis da fonte única (TRIAL_DAYS), sem número fixo", () => {
    expect(pagina("/precos").descricao).toContain(`${TRIAL_DAYS} dias grátis`);
    const fonte = readFileSync(resolve(RAIZ, "scripts/lib/public-pages.mjs"), "utf8");
    expect(fonte).not.toMatch(/[0-9]+ dias grátis/u);
  });

  it("preços têm página própria pré-renderizada em /precos", () => {
    expect(pagina("/precos").arquivo).toBe("precos/index.html");
  });

  it("gera twitter:description diferente em /termos e /privacidade", () => {
    const termos = comMetadadosProprios(INDEX_HTML, pagina("/termos"));
    const privacidade = comMetadadosProprios(INDEX_HTML, pagina("/privacidade"));

    expect(meta(termos, "name", "twitter:description")).toBe(pagina("/termos").descricao);
    expect(meta(privacidade, "name", "twitter:description")).toBe(pagina("/privacidade").descricao);
    expect(meta(termos, "name", "twitter:description")).not.toBe(meta(privacidade, "name", "twitter:description"));
  });

  it.each(PAGINAS_PUBLICAS.map((item) => item.rota))("%s sai com description, og e twitter próprios", (rota) => {
    const { titulo, descricao } = pagina(rota);
    const url = rota === "/" ? "https://www.dz23.com.br/" : `https://www.dz23.com.br${rota}`;
    const html = comMetadadosProprios(INDEX_HTML, pagina(rota));

    expect(/<title>([^<]*)<\/title>/u.exec(html)?.[1]).toBe(titulo);
    expect(meta(html, "name", "description")).toBe(descricao);
    expect(meta(html, "property", "og:title")).toBe(titulo);
    expect(meta(html, "property", "og:description")).toBe(descricao);
    expect(meta(html, "property", "og:url")).toBe(url);
    expect(meta(html, "name", "twitter:title")).toBe(titulo);
    expect(meta(html, "name", "twitter:description")).toBe(descricao);
    expect(/<link[^>]*rel="canonical"[^>]*href="([^"]+)"/u.exec(html)?.[1]).toBe(url);
  });

  it("nenhuma descrição pública se repete entre páginas", () => {
    const descricoes = PAGINAS_PUBLICAS.map((item) => item.descricao);
    expect(new Set(descricoes).size).toBe(descricoes.length);
  });

  it("falha alto quando o HTML base perde uma tag que deveria ser reescrita", () => {
    const semTwitter = INDEX_HTML.replace(/<meta[^>]*name="twitter:description"[^>]*>/u, "");
    expect(() => comMetadadosProprios(semTwitter, pagina("/termos"))).toThrow(/twitter:description/u);
  });
});
