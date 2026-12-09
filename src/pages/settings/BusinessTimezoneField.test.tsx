import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { BusinessTimezoneField } from "./BusinessTimezoneField";

describe("FIX-TELAS2 item 5: campo 'Fuso horário da empresa'", () => {
  it("mostra o fuso atual e todas as zonas brasileiras, com o aviso do que muda", () => {
    render(<BusinessTimezoneField value="America/Manaus" onChange={() => undefined} />);
    const select = screen.getByLabelText("Fuso horário da empresa");
    expect(select).toHaveValue("America/Manaus");
    expect(within(select).getAllByRole("option")).toHaveLength(16);
    expect(within(select).getByRole("option", { name: "Rio Branco (UTC−5)" })).toBeInTheDocument();
    const aviso = screen.getByText(/Muda o que é “hoje”, os vencimentos e o horário em que a régua de cobrança envia/u);
    expect(select).toHaveAccessibleDescription(aviso.textContent ?? "");
  });

  it("avisa a escolha de outro fuso", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<BusinessTimezoneField value="America/Sao_Paulo" onChange={onChange} />);
    await user.selectOptions(screen.getByLabelText("Fuso horário da empresa"), "America/Rio_Branco");
    expect(onChange).toHaveBeenCalledWith("America/Rio_Branco");
  });

  it("fuso que não está na lista fica como opção própria (não troca o que o servidor tem)", () => {
    render(<BusinessTimezoneField value="Europe/Lisbon" onChange={() => undefined} />);
    const select = screen.getByLabelText("Fuso horário da empresa");
    expect(select).toHaveValue("Europe/Lisbon");
    expect(within(select).getAllByRole("option")).toHaveLength(17);
  });

  it("desabilitado enquanto salva ou sem permissão, e passa no axe", async () => {
    const { container } = render(<BusinessTimezoneField value="America/Sao_Paulo" onChange={() => undefined} disabled />);
    expect(screen.getByLabelText("Fuso horário da empresa")).toBeDisabled();
    await expectNoAxeViolations(container);
  });
});
