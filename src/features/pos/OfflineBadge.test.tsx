import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { OfflineBadge } from "./OfflineBadge";

describe("OfflineBadge — selo de conexão e fila (F5-D7, ADR-0008 §2.9)", () => {
  it("selo offline mostra o número da fila", async () => {
    const { container } = render(<OfflineBadge offline pending={3} problems={0} />);
    expect(screen.getByRole("status")).toHaveTextContent("Sem internet — 3 vendas na fila");
    await expectNoAxeViolations(container);
  });

  it("com internet e fila: vendas esperando envio; uma venda no singular", () => {
    const { rerender } = render(<OfflineBadge offline={false} pending={2} problems={0} />);
    expect(screen.getByRole("status")).toHaveTextContent("2 vendas esperando internet");
    rerender(<OfflineBadge offline pending={1} problems={0} />);
    expect(screen.getByRole("status")).toHaveTextContent("Sem internet — 1 venda na fila");
  });

  it("com internet e sem fila não aparece; pendências do servidor aparecem à parte", () => {
    const { rerender } = render(<OfflineBadge offline={false} pending={0} problems={0} />);
    expect(screen.queryByRole("status")).toBeNull();
    rerender(<OfflineBadge offline={false} pending={0} problems={2} />);
    expect(screen.getByRole("status")).toHaveTextContent("2 pendências no caixa");
  });

  it("G-14: sem internet e com a fila vazia diz só \"Sem internet\" (nada de \"0 vendas na fila\")", () => {
    const { rerender } = render(<OfflineBadge offline pending={0} problems={0} />);
    expect(screen.getByRole("status")).toHaveTextContent(/^Sem internet$/u);
    rerender(<OfflineBadge offline pending={0} problems={1} />);
    expect(screen.getByRole("status")).toHaveTextContent(/^Sem internet · 1 pendência$/u);
  });
});
