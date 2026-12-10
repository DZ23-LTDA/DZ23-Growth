import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { ReconcileBadge } from "./ReconcileBadge";

describe("ReconcileBadge (selo de conferência)", () => {
  it("diferença zero: 'Confere com os lançamentos'", async () => {
    const { container } = render(<ReconcileBadge differenceCents={0} />);
    expect(screen.getByRole("status")).toHaveTextContent("Confere com os lançamentos");
    expect(screen.queryByRole("alert")).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("diferença diferente de zero nunca fica escondida: 'Diferença de R$ X — avise o suporte'", async () => {
    const { container } = render(<ReconcileBadge differenceCents={-1250} detail="Razão R$ 100,00 · Relatório R$ 112,50" />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Diferença de R$ 12,50 — avise o suporte");
    expect(alert).toHaveTextContent("Razão R$ 100,00 · Relatório R$ 112,50");
    expect(screen.queryByText("Confere com os lançamentos")).toBeNull();
    await expectNoAxeViolations(container);
  });
});
