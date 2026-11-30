import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  COMPANY_EMAIL_GENERAL,
  COMPANY_LEGAL_NAME,
  COMPANY_POSTAL_CODE,
  COMPANY_TAX_ID,
  COMPANY_WHATSAPP_DISPLAY,
} from "@/config/company";

import { PERGUNTAS_FREQUENTES } from "@/config/faq";

import { StructuredData } from "./StructuredData";

/**
 * Dados estruturados são afirmações factuais sobre a empresa, lidas por
 * máquina. Um CNPJ errado ou uma nota de avaliação inventada não é um detalhe
 * de SEO — é informação falsa publicada em nome do DZ23.
 *
 * Estes testes cobram duas coisas: que o conteúdo venha da fonte única de
 * dados cadastrais, e que nada de inverificável entre junto.
 */

function grafoPublicado(): { "@graph": Array<Record<string, unknown>> } {
  const script = document.getElementById("dz23-dados-estruturados");
  if (!script?.textContent) throw new Error("o JSON-LD não foi publicado no head");
  return JSON.parse(script.textContent) as { "@graph": Array<Record<string, unknown>> };
}

function no(tipo: string): Record<string, unknown> {
  const encontrado = grafoPublicado()["@graph"].find((item) => item["@type"] === tipo);
  if (!encontrado) throw new Error(`nó ${tipo} ausente`);
  return encontrado;
}

describe("dados estruturados", () => {
  it("publica um JSON-LD válido no head", () => {
    render(<StructuredData />);
    const grafo = grafoPublicado();
    expect(grafo["@graph"].map((item) => item["@type"])).toEqual([
      "Organization",
      "WebSite",
      "FAQPage",
      "SoftwareApplication",
    ]);
  });

  it("os dados cadastrais vêm da fonte única, não de uma cópia", () => {
    render(<StructuredData />);
    const org = no("Organization");
    expect(org.legalName).toBe(COMPANY_LEGAL_NAME);
    expect(org.taxID).toBe(COMPANY_TAX_ID);
    expect(org.email).toBe(COMPANY_EMAIL_GENERAL);
    expect(org.telephone).toBe(COMPANY_WHATSAPP_DISPLAY);
    expect((org.address as Record<string, unknown>).postalCode).toBe(COMPANY_POSTAL_CODE);
  });

  it("separa cidade e estado em campos próprios", () => {
    render(<StructuredData />);
    const endereco = no("Organization").address as Record<string, unknown>;
    expect(endereco.addressLocality).toBe("Águas Lindas de Goiás");
    expect(endereco.addressRegion).toBe("GO");
    expect(endereco.addressCountry).toBe("BR");
  });

  it("não declara nada que ninguém consegue sustentar", () => {
    render(<StructuredData />);
    // Avaliação, nota, contagem de resenhas e preço são tratados pelo Google
    // como fato. Sem uma fonte real por trás, publicar isso é inventar.
    const serializado = JSON.stringify(grafoPublicado());
    for (const proibido of [
      "aggregateRating", "ratingValue", "reviewCount", "review",
      "price", "priceCurrency", "offers", "Offer",
    ]) {
      expect(serializado).not.toContain(proibido);
    }
  });

  it("usa a origem canônica em toda URL declarada", () => {
    render(<StructuredData />);
    for (const item of grafoPublicado()["@graph"]) {
      for (const campo of ["@id", "url", "logo"]) {
        const valor = item[campo];
        if (typeof valor === "string") {
          expect(valor.startsWith("https://www.dz23.com.br/")).toBe(true);
        }
      }
    }
  });

  it("as dúvidas declaradas são as mesmas que a página mostra", () => {
    render(<StructuredData />);
    const perguntas = no("FAQPage").mainEntity as Array<Record<string, unknown>>;
    expect(perguntas).toHaveLength(PERGUNTAS_FREQUENTES.length);
    perguntas.forEach((item, indice) => {
      expect(item.name).toBe(PERGUNTAS_FREQUENTES[indice]!.pergunta);
      expect((item.acceptedAnswer as Record<string, unknown>).text)
        .toBe(PERGUNTAS_FREQUENTES[indice]!.resposta);
    });
  });

  it("remove o script ao desmontar, sem deixar duplicata", () => {
    const { unmount } = render(<StructuredData />);
    expect(document.getElementById("dz23-dados-estruturados")).not.toBeNull();
    unmount();
    expect(document.getElementById("dz23-dados-estruturados")).toBeNull();
  });

  it("montar duas vezes não duplica o bloco", () => {
    render(<StructuredData />);
    render(<StructuredData />);
    expect(document.querySelectorAll("#dz23-dados-estruturados")).toHaveLength(1);
  });
});
