import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { REPORT_FILTER_FIELDS, ReportFilters, defaultFiltersFor, requiresWholeMonths } from "./ReportFilters";

describe("ReportFilters — só os filtros que o servidor aceita em cada relatório", () => {
  it("cada relatório tem filtros e valores padrão válidos para o servidor", () => {
    expect(defaultFiltersFor("vendas")).toEqual({ canal: "todos", agruparPor: "canal" });
    expect(defaultFiltersFor("compras")).toEqual({ agruparPor: "fornecedor" });
    expect(defaultFiltersFor("cmv")).toEqual({ agruparPor: "produto" });
    expect(defaultFiltersFor("contratos")).toEqual({ agruparPor: "contrato" });
    expect(defaultFiltersFor("dre_gerencial")).toEqual({ basis: "competencia" });
    expect(defaultFiltersFor("fluxo_caixa")).toEqual({ granularity: "dia" });
    expect(defaultFiltersFor("indicadores")).toEqual({});
    expect(defaultFiltersFor("relatorio_novo_do_servidor")).toEqual({});
    expect(Object.keys(REPORT_FILTER_FIELDS)).toEqual(expect.arrayContaining(["vendas", "compras", "cmv", "contratos", "estoque", "dre_gerencial", "fluxo_caixa"]));
  });

  it("DRE e fluxo mensal só aceitam meses inteiros (R-F6-13)", () => {
    expect(requiresWholeMonths("dre_gerencial", {})).toBe(true);
    expect(requiresWholeMonths("fluxo_caixa", { granularity: "mes" })).toBe(true);
    expect(requiresWholeMonths("fluxo_caixa", { granularity: "dia" })).toBe(false);
    expect(requiresWholeMonths("vendas", {})).toBe(false);
  });

  it("mostra um seletor por filtro, com o valor atual, e avisa a mudança", async () => {
    const onChange = vi.fn();
    const { container } = render(<ReportFilters reportKey="vendas" values={{ canal: "todos", agruparPor: "canal" }} onChange={onChange} />);
    expect(screen.getByLabelText("Canal")).toHaveValue("todos");
    expect(screen.getByLabelText("Agrupar por")).toHaveValue("canal");
    await userEvent.setup().selectOptions(screen.getByLabelText("Agrupar por"), "vendedor");
    expect(onChange).toHaveBeenCalledWith("agruparPor", "vendedor");
    await expectNoAxeViolations(container);
  });

  it("estoque tem a data da posição (opcional)", async () => {
    const onChange = vi.fn();
    render(<ReportFilters reportKey="estoque" values={{}} onChange={onChange} />);
    const date = screen.getByLabelText("Posição em");
    expect(date).toHaveValue("");
    await userEvent.setup().type(date, "2026-12-15");
    expect(onChange).toHaveBeenLastCalledWith("data", "2026-12-15");
  });

  it("relatório sem filtro próprio não desenha nada", () => {
    const { container } = render(<ReportFilters reportKey="indicadores" values={{}} onChange={() => undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});
