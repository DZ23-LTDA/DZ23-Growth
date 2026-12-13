import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { CtribnacField } from "./CtribnacField";
import { renderWithClient } from "./test-utils";

const mocks = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("./api", async (original) => ({ ...(await original<typeof import("./api")>()), searchFiscalCodes: mocks.search }));

function Harness({ lc116, start = "" }: { lc116: string; start?: string }) {
  const [value, setValue] = useState(start);
  return (
    <>
      <CtribnacField serviceCodeLc116={lc116} value={value} onChange={setValue} />
      <output data-testid="valor">{value}</output>
    </>
  );
}

beforeEach(() => mocks.search.mockReset());

describe("CtribnacField (código de tributação nacional, ONB-T10)", () => {
  it("um só código para o item da LC 116: sugere e preenche só quando a pessoa aceita", async () => {
    mocks.search.mockResolvedValue([{ code: "010101", description: "Análise e desenvolvimento de sistemas." }]);
    const user = userEvent.setup();
    const { container } = renderWithClient(<Harness lc116="01.01" />);
    const usar = await screen.findByRole("button", { name: /Usar 01\.01\.01/u });
    expect(mocks.search).toHaveBeenCalledWith("ctribnac", "0101");
    expect(screen.getByTestId("valor")).toHaveTextContent("");
    await expectNoAxeViolations(container);
    await user.click(usar);
    expect(screen.getByTestId("valor")).toHaveTextContent("01.01.01");
  });

  it("mais de um código: não sugere; exige a escolha entre as opções do item", async () => {
    mocks.search.mockResolvedValue([
      { code: "010701", description: "Suporte técnico presencial." },
      { code: "010702", description: "Suporte técnico remoto." },
    ]);
    const user = userEvent.setup();
    renderWithClient(<Harness lc116="01.07" />);
    const select = await screen.findByLabelText("Código de tributação nacional (cTribNac)");
    expect(await screen.findByText(/2 códigos para o item 01\.07: escolha um/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Usar/u })).not.toBeInTheDocument();
    await user.selectOptions(select, "01.07.02");
    expect(screen.getByTestId("valor")).toHaveTextContent("01.07.02");
  });

  it("sem item da LC 116: não consulta e explica o que falta", async () => {
    renderWithClient(<Harness lc116="" />);
    expect(screen.getByText(/Informe o código do serviço \(LC 116\)/u)).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("código já gravado aparece escolhido", async () => {
    mocks.search.mockResolvedValue([{ code: "010701", description: "Presencial." }, { code: "010702", description: "Remoto." }]);
    renderWithClient(<Harness lc116="01.07" start="01.07.01" />);
    await waitFor(() => expect(screen.getByLabelText("Código de tributação nacional (cTribNac)")).toHaveValue("01.07.01"));
  });
});
