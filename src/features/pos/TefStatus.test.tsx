import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { tefStatusText } from "./tef-status";
import { TefStatus } from "./TefStatus";
import { makeTef } from "./test-utils";

describe("TefStatus — estado da cobrança na maquininha (F5-D7)", () => {
  it("cada estado tem o texto do plano", () => {
    expect(tefStatusText(makeTef({ status: "pendente", nsu: null }))).toBe("Aguardando cartão…");
    expect(tefStatusText(makeTef({ status: "aprovada", nsu: "123456" }))).toBe("Aprovada — NSU 123456");
    expect(tefStatusText(makeTef({ status: "negada", nsu: null, declineReason: "Cartão vencido" }))).toBe("Negada — Cartão vencido");
    expect(tefStatusText(makeTef({ status: "negada", nsu: null, declineReason: null }))).toBe("Negada — a maquininha não informou o motivo");
    expect(tefStatusText(makeTef({ status: "incerta", nsu: null }))).toBe("Situação incerta — consultando, não cobre de novo");
    expect(tefStatusText(makeTef({ status: "cancelada" }))).toBe("Cobrança desfeita");
  });

  it("G-14: NSU vazio ou só com espaços vira \"não informado\"", () => {
    expect(tefStatusText(makeTef({ status: "aprovada", nsu: "" }))).toBe("Aprovada — NSU não informado");
    expect(tefStatusText(makeTef({ status: "aprovada", nsu: "   " }))).toBe("Aprovada — NSU não informado");
  });

  // G-17: um estado por teste (um `render` só): o axe e o `screen` olham só a árvore daquele estado.
  it("incerta: mostra o botão Consultar e chama a consulta", async () => {
    const onCheck = vi.fn();
    const { container } = render(<TefStatus transaction={makeTef({ status: "incerta", nsu: null })} onCheck={onCheck} checking={false} />);
    expect(screen.getByRole("status")).toHaveTextContent("Situação incerta — consultando, não cobre de novo");
    await userEvent.click(screen.getByRole("button", { name: "Consultar a maquininha" }));
    expect(onCheck).toHaveBeenCalled();
    await expectNoAxeViolations(container);
  });

  it("aprovada: mostra bandeira e só os 4 últimos dígitos, sem o botão Consultar", async () => {
    const { container } = render(<TefStatus transaction={makeTef({ status: "aprovada" })} onCheck={vi.fn()} checking={false} />);
    expect(screen.getByRole("status")).toHaveTextContent("Aprovada — NSU 123456");
    expect(screen.getByText(/VISA final 1234/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Consultar a maquininha" })).toBeNull();
    await expectNoAxeViolations(container);
  });
});
