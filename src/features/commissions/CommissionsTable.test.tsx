import { screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { renderWithClient, restoreViewport, setViewport } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";

import type { CommissionEntry } from "./api";
import { CommissionsTable } from "./CommissionsTable";

function entry(over: Partial<CommissionEntry> = {}): CommissionEntry {
  return {
    id: "e1", saleId: "s1", saleNumber: 42, saleIssueDate: "2026-12-03", saleItemId: "i1", itemId: "p1",
    salespersonId: "v1", ruleId: "r1", kind: "comissao", baseMode: "recebimento", baseCents: 100_000, percentBp: 1000,
    amountCents: 10_000, ownerId: "u-v1", reversedEntryId: null, paidCents: 0, status: "prevista",
    createdAt: "", updatedAt: "", releasedCents: 5_000, payableCents: 5_000, ...over,
  };
}

const ROWS = [
  entry(),
  entry({ id: "e2", saleNumber: 43, saleIssueDate: "2026-12-04", ruleId: null, percentBp: 450, baseMode: "faturamento", amountCents: 4_500, releasedCents: 4_500, paidCents: 4_500, payableCents: 0, status: "paga" }),
  entry({ id: "e3", saleNumber: 40, saleIssueDate: "2026-11-20", kind: "estorno", amountCents: -2_000, releasedCents: -2_000, payableCents: -2_000 }),
];
const RULES = [{ id: "r1", scope: "item" as const }];

afterEach(() => restoreViewport());

describe("CommissionsTable (F2-G6)", () => {
  it("mostra venda, regra aplicada, base, valores e situação por linha", async () => {
    setViewport(1280);
    const { container } = renderWithClient(
      <CommissionsTable rows={ROWS} state="ready" rules={RULES} salespersonName={() => "Ana Souza"} showSalesperson />,
    );
    const tabela = screen.getByRole("table", { name: "Comissões por venda" });
    expect(within(tabela).getByText("Venda nº 42")).toBeInTheDocument();
    expect(within(tabela).getByText("03/12/2026")).toBeInTheDocument();
    expect(within(tabela).getByText("Regra: item, 10 %")).toBeInTheDocument();
    expect(within(tabela).getByText("Regra: padrão do vendedor, 4,5 %")).toBeInTheDocument();
    expect(within(tabela).getByText("Estorno de comissão já paga")).toBeInTheDocument();
    expect(within(tabela).getAllByText("Ana Souza").length).toBe(3);
    expect(within(tabela).getByText("R$ 100,00")).toBeInTheDocument();
    expect(within(tabela).getByText("Base: recebimento")).toBeInTheDocument();
    expect(within(tabela).getByText("Paga")).toBeInTheDocument();
    expect(within(tabela).getAllByText("-R$ 20,00")).toHaveLength(2);
    await expectNoAxeViolations(container);
  });

  it("vendedor (só as suas) não vê a coluna de vendedor; 390 px vira cartões", async () => {
    setViewport(390);
    const { container } = renderWithClient(
      <CommissionsTable rows={ROWS} state="ready" rules={RULES} salespersonName={() => "Ana Souza"} showSalesperson={false} />,
    );
    const lista = screen.getByRole("list", { name: "Comissões por venda" });
    expect(within(lista).getByText("Venda nº 42")).toBeInTheDocument();
    expect(within(lista).queryByText("Ana Souza")).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});
