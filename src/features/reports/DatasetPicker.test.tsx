import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { DatasetPicker } from "./DatasetPicker";
import { DATASET_TITULOS, DATASET_VENDAS_ITENS } from "./test-utils-builder";

describe("DatasetPicker — só os conjuntos que o servidor liberou", () => {
  it("lista exatamente os conjuntos recebidos, cada um com o módulo e a base do período", () => {
    render(<DatasetPicker datasets={[DATASET_VENDAS_ITENS, DATASET_TITULOS]} value="vendas_itens" onChange={() => undefined} />);
    const group = screen.getByRole("radiogroup", { name: "Conjunto de dados" });
    expect(group).toBeInTheDocument();
    expect(screen.getAllByRole("radio").map((radio) => (radio as HTMLInputElement).value)).toEqual(["vendas_itens", "titulos_financeiros"]);
    expect(screen.getByRole("radio", { name: /Vendas por item/u })).toBeChecked();
    expect(screen.getByText(/Período pela data de emissão/u)).toBeInTheDocument();
    expect(screen.getByText(/Período pela competência/u)).toBeInTheDocument();
  });

  it("um conjunto que o servidor não mandou nunca aparece", () => {
    render(<DatasetPicker datasets={[DATASET_VENDAS_ITENS]} value="vendas_itens" onChange={() => undefined} />);
    expect(screen.queryByText("Títulos financeiros")).toBeNull();
    expect(screen.getAllByRole("radio")).toHaveLength(1);
  });

  it("escolher outro conjunto avisa a chave dele", async () => {
    const onChange = vi.fn();
    render(<DatasetPicker datasets={[DATASET_VENDAS_ITENS, DATASET_TITULOS]} value="vendas_itens" onChange={onChange} />);
    await userEvent.setup().click(screen.getByRole("radio", { name: /Títulos financeiros/u }));
    expect(onChange).toHaveBeenCalledWith("titulos_financeiros");
  });

  it("sem nenhum conjunto: explica o motivo e o próximo passo", () => {
    render(<DatasetPicker datasets={[]} value="" onChange={() => undefined} />);
    expect(screen.getByText(/Nenhum conjunto de dados disponível/u)).toBeInTheDocument();
    expect(screen.getByText(/módulo/u)).toBeInTheDocument();
  });

  it("não tem violação de acessibilidade", async () => {
    const { container } = render(<DatasetPicker datasets={[DATASET_VENDAS_ITENS, DATASET_TITULOS]} value="vendas_itens" onChange={() => undefined} />);
    await expectNoAxeViolations(container);
  });
});
