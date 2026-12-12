import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import { FiscalCodeField } from "./FiscalCodeField";
import { renderWithClient } from "./test-utils";

const mocks = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("./api", async (original) => ({ ...(await original<typeof import("./api")>()), searchFiscalCodes: mocks.search }));

function Harness({ warning }: { warning?: string }) {
  const [value, setValue] = useState("");
  return (
    <>
      <FiscalCodeField type="ncm" label="NCM" value={value} onChange={setValue} warning={value ? undefined : warning} />
      <output data-testid="valor">{value}</output>
    </>
  );
}

beforeEach(() => mocks.search.mockReset());

describe("FiscalCodeField (F2-G2)", () => {
  it("busca 'arroz' pela descrição, mostra o código com máscara e preenche ao escolher", async () => {
    mocks.search.mockResolvedValue([{ code: "10063021", description: "Arroz semibranqueado ou branqueado, parboilizado" }]);
    const user = userEvent.setup();
    const { container } = renderWithClient(<Harness />);
    await preencher(user, screen.getByLabelText("NCM"), "arroz");
    const opcao = await screen.findByRole("button", { name: /1006\.30\.21.*Arroz semibranqueado/u });
    expect(mocks.search).toHaveBeenCalledWith("ncm", "arroz");
    await expectNoAxeViolations(container);
    await user.click(opcao);
    expect(screen.getByTestId("valor")).toHaveTextContent("1006.30.21");
    expect(screen.getByText(/Arroz semibranqueado ou branqueado/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /1006\.30\.21/u })).not.toBeInTheDocument();
  });

  it("avisa que a nota vai pedir o NCM quando está vazio, sem bloquear", () => {
    renderWithClient(<Harness warning="Sem NCM: a nota fiscal vai pedir." />);
    expect(screen.getByText("Sem NCM: a nota fiscal vai pedir.")).toBeInTheDocument();
    expect(screen.getByLabelText("NCM")).not.toHaveAttribute("aria-invalid", "true");
  });

  it("nada achado e limite de consultas viram mensagem clara", async () => {
    mocks.search.mockResolvedValueOnce([]);
    const user = userEvent.setup();
    renderWithClient(<Harness />);
    await preencher(user, screen.getByLabelText("NCM"), "zzz");
    expect(await screen.findByText(/Nenhum código encontrado/u)).toBeInTheDocument();
    mocks.search.mockRejectedValueOnce(new ApiError({ code: "rate_limited", httpStatus: 429, message: "Muitas" }));
    await preencher(user, screen.getByLabelText("NCM"), "feij");
    await waitFor(() => expect(screen.getByText(/Muitas buscas em pouco tempo/u)).toBeInTheDocument());
  });

  it.each([
    ["cenq" as const, "Enquadramento do IPI (cEnq)", "999", "Tributação normal IPI; Outros"],
    ["pais_bacen" as const, "País (tabela do Banco Central)", "1058", "BRASIL"],
    ["nfcom_cclass" as const, "Classificação do item da NFCom", "0801101", "Serviço de comunicação"],
  ])("tipo %s: o campo e a lista levam o rótulo certo e a busca vai para a tabela do tipo", async (type, name, code, description) => {
    mocks.search.mockResolvedValue([{ code, description }]);
    const user = userEvent.setup();
    function Typed() {
      const [value, setValue] = useState("");
      return <FiscalCodeField type={type} label={name} value={value} onChange={setValue} />;
    }
    const { container } = renderWithClient(<Typed />);
    const input = screen.getByLabelText(name);
    expect(input).toHaveAttribute("placeholder", `Código ou descrição (${name})`);
    await preencher(user, input, code.slice(0, 2));
    expect(await screen.findByRole("list", { name: `Códigos encontrados (${name})` })).toBeInTheDocument();
    expect(mocks.search).toHaveBeenCalledWith(type, code.slice(0, 2));
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: new RegExp(`${code}.*${description}`, "u") }));
    expect(input).toHaveValue(code);
  });

  it("código completo digitado não dispara busca", async () => {
    const user = userEvent.setup();
    renderWithClient(<Harness />);
    await preencher(user, screen.getByLabelText("NCM"), "10063021");
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(mocks.search).not.toHaveBeenCalled();
  });
});
