import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { DocumentTotals } from "./DocumentTotals";

const totals = { itemsCents: 100_000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 100_000 };
/** O rótulo do valor em destaque e o valor, como a pessoa os lê. */
const destaque = () => {
  const value = screen.getByTestId("total-documento");
  return [value.previousElementSibling?.textContent, value.textContent?.replace(/\s/gu, " ")];
};

describe("R27-D1: o valor em destaque é o que o cliente paga", () => {
  it("venda, pedido e orçamento: \"Cliente paga\", sem nenhum item novo de conta", async () => {
    const { container } = render(<DocumentTotals totals={totals} />);
    expect(destaque()).toEqual(["Cliente paga", "R$ 1.000,00"]);
    await expectNoAxeViolations(container);
  });

  it("imposto por fora: o detalhe vem antes do valor que o cliente paga", () => {
    render(<DocumentTotals totals={{ ...totals, taxesOnTopCents: 8_610, totalCents: 108_610 }} />);
    expect(screen.getByRole("region", { name: "Totais" })).toHaveTextContent(/Impostos por foraR\$\s86,10Cliente pagaR\$\s1\.086,10/u);
  });

  it("recorrente: o que o cliente paga em cada cobrança", () => {
    render(<DocumentTotals totals={totals} recurring />);
    expect(destaque()).toEqual(["Cliente paga em cada cobrança", "R$ 1.000,00"]);
  });

  it.each([[false, "Total sem os impostos por fora"], [true, "Valor de cada cobrança, sem os impostos por fora"]])(
    "enquanto os impostos por fora não entraram, a tela não promete o que o cliente paga (recorrente: %s)",
    (recurring, label) => {
      render(<DocumentTotals totals={totals} recurring={recurring} beforeTaxes />);
      expect(destaque()[0]).toBe(label);
      expect(screen.getByRole("region", { name: "Totais" })).not.toHaveTextContent("Cliente paga");
    },
  );
});
