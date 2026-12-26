import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DashboardRevenueChart } from "./DashboardRevenueChart";

/** F7-LOTE-IA: o lado do financeiro que o perfil não vê chega vazio (`null`) e não aparece como R$ 0,00. */
const table = () => screen.getByRole("table");
const headers = () => within(table()).getAllByRole("columnheader").map((cell) => cell.textContent);
const money = (text: string | null) => text?.replace(/\s/gu, " ");

// O jsdom não calcula tamanho; sem ele o gráfico mede 0 × 0 e não desenha nada.
beforeEach(() => { vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 300)); });
afterEach(() => { vi.restoreAllMocks(); });

describe("DashboardRevenueChart", () => {
  it("quem vê os dois lados: as duas colunas e os dois totais", () => {
    render(<DashboardRevenueChart loading={false} data={[{ period: "2026-11", revenue: 100, expenses: 0 }, { period: "2026-12", revenue: 50, expenses: 30 }]} />);
    expect(headers()).toEqual(["Mês", "Recebido", "Despesas"]);
    expect(money(screen.getByText(/^Total:/u).textContent)).toBe("Total: recebido de R$ 150,00 e despesas de R$ 30,00.");
    expect(screen.getByRole("img", { name: "Gráfico mensal do recebido e das despesas" })).toBeInTheDocument();
  });

  it.each([
    ["só o recebido", { revenue: 100, expenses: null }, "Recebido", "Total: recebido de R$ 100,00.", "Gráfico mensal do recebido"],
    ["só as despesas", { revenue: null, expenses: 30 }, "Despesas", "Total: despesas de R$ 30,00.", "Gráfico mensal das despesas"],
  ])("%s: uma coluna, um total e nenhum zero no lugar do outro", (_name, values, column, total, label) => {
    render(<DashboardRevenueChart loading={false} data={[{ period: "2026-12", ...values }]} />);
    expect(headers()).toEqual(["Mês", column]);
    expect(within(table()).getAllByRole("cell")).toHaveLength(1);
    expect(money(screen.getByText(/^Total:/u).textContent)).toBe(total);
    expect(screen.getByRole("img", { name: label })).toBeInTheDocument();
    expect(money(table().textContent)).not.toContain("R$ 0,00");
  });
});
