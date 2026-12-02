import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { SaleOriginLink, SaleReceivablesLinks } from "./SaleLinks";

const renderIn = (ui: React.ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>);

describe("ligação Financeiro ↔ venda (F2-G8)", () => {
  it("SaleOriginLink: 'Venda nº 123' leva ao detalhe da venda; título de outra origem não mostra nada", () => {
    const { container, rerender } = renderIn(<SaleOriginLink record={{ origin: "venda", saleId: "v-1", saleNumber: 123 }} />);
    expect(screen.getByRole("link", { name: "Venda nº 123" })).toHaveAttribute("href", "/dashboard/vendas?documento=v-1");
    rerender(<MemoryRouter><SaleOriginLink record={{ origin: "manual" }} /></MemoryRouter>);
    expect(container).toBeEmptyDOMElement();
  });

  it("SaleOriginLink sem número gravado: 'Ver a venda'", () => {
    renderIn(<SaleOriginLink record={{ origin: "venda", saleId: "v-1" }} />);
    expect(screen.getByRole("link", { name: "Ver a venda" })).toHaveAttribute("href", "/dashboard/vendas?documento=v-1");
  });

  it("SaleReceivablesLinks: cada parcela da venda abre o título no Financeiro, com situação e valor", async () => {
    const { container } = renderIn(
      <SaleReceivablesLinks
        saleNumber={7}
        receivables={[
          { installment: 2, receivableId: "f-2", status: "vencida", amountCents: 5000, paidCents: 0, dueDate: "2026-11-30" },
          { installment: 1, receivableId: "f-1", status: "paga", amountCents: 5000, paidCents: 5000, dueDate: "2026-10-30" },
        ]}
      />,
    );
    const list = screen.getByRole("list", { name: "Contas a receber da Venda nº 7" });
    const items = within(list).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Parcela 1");
    expect(items[0]).toHaveTextContent("Paga");
    expect(items[1]).toHaveTextContent("Vencida");
    expect(items[1]).toHaveTextContent("R$ 50,00");
    expect(items[1]).toHaveTextContent("30/11/2026");
    expect(within(items[1]).getByRole("link", { name: "Abrir parcela 2 no Financeiro" })).toHaveAttribute("href", "/dashboard/financeiro?registro=f-2");
    await expectNoAxeViolations(container);
  });

  it("SaleReceivablesLinks sem títulos não desenha nada", () => {
    const { container } = renderIn(<SaleReceivablesLinks saleNumber={7} receivables={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
