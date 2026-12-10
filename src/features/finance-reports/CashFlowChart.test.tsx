import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { buildChartPoints } from "./chart-points";
import { CashFlowChart } from "./CashFlowChart";
import { cashFlow } from "./test-fixtures";

describe("CashFlowChart", () => {
  it("os pontos do gráfico têm os mesmos centavos das linhas (saídas para baixo do zero)", () => {
    const { rows } = cashFlow();
    const points = buildChartPoints(rows, "mes");
    expect(points).toHaveLength(rows.length);
    points.forEach((point, index) => {
      const row = rows[index]!;
      expect(point.period).toBe(row.period);
      expect(point.realizedIn).toBe(row.realizedInCents);
      expect(point.plannedIn).toBe(row.plannedInCents);
      expect(point.realizedOut).toBe(-row.realizedOutCents);
      expect(point.plannedOut).toBe(-row.plannedOutCents);
      expect(point.closingRealized).toBe(row.closingRealizedCents);
      expect(point.closingProjected).toBe(row.closingProjectedCents);
    });
    expect(points[0]!.label).toBe("dez/2026");
  });

  it("é uma imagem com resumo falado, ligada à tabela equivalente, com legenda dos seis itens", async () => {
    const { container } = render(<><CashFlowChart rows={cashFlow().rows} granularity="mes" tableId="tabela-fluxo" /><table id="tabela-fluxo"><caption>Tabela</caption><tbody><tr><td>x</td></tr></tbody></table></>);
    const image = screen.getByRole("img");
    expect(image).toHaveAttribute("aria-describedby", "tabela-fluxo");
    expect(image).toHaveAccessibleName(/saldo realizado no fim R\$ 1\.058,27/i);
    expect(image).toHaveAccessibleName(/saldo projetado no fim R\$ 1\.858,27/i);
    for (const name of ["Entradas realizadas", "Entradas previstas", "Saídas realizadas", "Saídas previstas", "Saldo realizado", "Saldo projetado"]) {
      expect(screen.getByText(name)).toBeInTheDocument();
    }
    await expectNoAxeViolations(container);
  });
});
