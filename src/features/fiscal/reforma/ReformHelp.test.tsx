import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import catalog from "../../../../backend/data/regras-fiscais/reforma.json";
import { ReformHelp } from "./ReformHelp";

/** O primeiro dia de cobrança é o do catálogo de regras: se a data mudar lá, este texto precisa mudar junto. */
const charge = catalog.regras.find((rule) => rule.id === "nacional.cbs.referencia-2027")!;
const brDate = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("pt-BR", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

describe("Ajuda sobre CBS e IBS (REQ-R27-047)", () => {
  it("abre pelo teclado ou toque e explica os nomes, a data, o preço, o centavo e o que fazer na dúvida", async () => {
    const { container } = render(<ReformHelp />);
    const summary = screen.getByText("Ajuda: o que muda com CBS e IBS em 2027");
    expect(summary.tagName).toBe("SUMMARY");
    expect(summary).toHaveClass("min-h-[44px]");
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    await userEvent.click(summary);
    expect(details.open).toBe(true);
    const text = details.textContent!;
    for (const name of ["Contribuição sobre Bens e Serviços", "Imposto sobre Bens e Serviços", "Microempreendedor Individual", "Programa de Integração Social",
      "Imposto sobre Produtos Industrializados", "substituição tributária", "Cliente paga", "ajuste de centavo", "contador"]) expect(text).toContain(name);
    expect(text).toContain(`A cobrança começa em ${brDate(charge.validFrom).replace(/^1 /u, "1º ")}`);
    const dayBefore = new Date(Date.parse(`${charge.validFrom}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    expect(text).toContain(`Até ${brDate(dayBefore)} é teste`);
    expect(screen.getByRole("link", { name: /Comunicado oficial de 23\/12\/2026/u })).toHaveAttribute("href", "https://www.cgibs.gov.br/comite-gestor-do-ibs-e-receita-federal-emitem-comunicado-conjunto-sobre-adiamento-da-reforma-tributaria");
    await expectNoAxeViolations(container);
  });
});
