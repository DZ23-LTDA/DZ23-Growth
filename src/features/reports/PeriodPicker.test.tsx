import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { PeriodPicker, isPeriodValid, type PeriodValue } from "./PeriodPicker";

const MES_ATUAL: PeriodValue = { preset: "mes_atual", from: "", to: "" };

describe("PeriodPicker — presets e período personalizado", () => {
  it("oferece os presets do servidor, com o nome em português", () => {
    render(<PeriodPicker value={MES_ATUAL} onChange={() => undefined} />);
    const select = screen.getByLabelText("Período");
    const labels = Array.from(select.querySelectorAll("option")).map((option) => option.textContent);
    expect(labels).toEqual(expect.arrayContaining(["Hoje", "Ontem", "Últimos 7 dias", "Últimos 30 dias", "Mês atual", "Mês anterior", "Trimestre atual", "Ano atual", "Ano anterior", "Personalizado"]));
    expect(select).toHaveValue("mes_atual");
  });

  it("escolher outro preset avisa a tela com o preset e sem datas", async () => {
    const onChange = vi.fn();
    render(<PeriodPicker value={MES_ATUAL} onChange={onChange} />);
    await userEvent.setup().selectOptions(screen.getByLabelText("Período"), "ultimos_30_dias");
    expect(onChange).toHaveBeenCalledWith({ preset: "ultimos_30_dias", from: "", to: "" });
  });

  it("personalizado mostra De e Até; data inicial depois da final mostra o erro e o período fica inválido", () => {
    const onChange = vi.fn();
    const value: PeriodValue = { preset: "personalizado", from: "2026-12-10", to: "2026-12-01" };
    render(<PeriodPicker value={value} onChange={onChange} />);
    expect(screen.getByLabelText("De")).toHaveValue("2026-12-10");
    expect(screen.getByLabelText("Até")).toHaveValue("2026-12-01");
    expect(screen.getByText("A data inicial vem depois da final.")).toBeInTheDocument();
    expect(isPeriodValid(value)).toBe(false);
    fireEvent.change(screen.getByLabelText("De"), { target: { value: "2026-11-30" } });
    expect(onChange).toHaveBeenCalledWith({ preset: "personalizado", from: "2026-11-30", to: "2026-12-01" });
  });

  it("isPeriodValid: preset sempre vale; personalizado exige as duas datas, na ordem", () => {
    expect(isPeriodValid(MES_ATUAL)).toBe(true);
    expect(isPeriodValid({ preset: "personalizado", from: "", to: "2026-12-01" })).toBe(false);
    expect(isPeriodValid({ preset: "personalizado", from: "2026-12-01", to: "2026-12-01" })).toBe(true);
  });

  it("meses inteiros (DRE e fluxo mensal): só presets de mês fechado e personalizado por mês, que vira primeiro e último dia", () => {
    const onChange = vi.fn();
    render(<PeriodPicker value={{ preset: "personalizado", from: "2026-10-01", to: "2026-11-30" }} onChange={onChange} wholeMonths />);
    const labels = Array.from(screen.getByLabelText("Período").querySelectorAll("option")).map((option) => option.textContent);
    expect(labels).toEqual(["Mês anterior", "Ano anterior", "Personalizado"]);
    expect(screen.getByLabelText("De (mês)")).toHaveValue("2026-10");
    expect(screen.getByLabelText("Até (mês)")).toHaveValue("2026-11");
    fireEvent.change(screen.getByLabelText("Até (mês)"), { target: { value: "2027-02" } });
    expect(onChange).toHaveBeenCalledWith({ preset: "personalizado", from: "2026-10-01", to: "2027-02-28" });
  });

  it("sem violação de acessibilidade", async () => {
    const { container } = render(<PeriodPicker value={{ preset: "personalizado", from: "2026-12-01", to: "2026-12-10" }} onChange={() => undefined} />);
    await expectNoAxeViolations(container);
  });
});
