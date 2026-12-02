import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { expectNoAxeViolations } from "@/test/axe";
import { PosQuotesPanel } from "./PosQuotesPanel";
import type { Quote } from "@/types/posAdvanced";

/*
 * F2-F2: orçamentos do PDV no domínio de vendas. Na aba Avançado › Orçamentos:
 *   - "Converter" leva o orçamento ao carrinho (a venda é feita PELO CAIXA; o orçamento vira
 *     "convertido" com a venda quando ela é finalizada) — não marca convertido sozinho;
 *   - "Excluir" virou "Cancelar" (o domínio não apaga: o orçamento fica no histórico de Vendas);
 *   - só orçamento aberto tem ação; a situação aparece por extenso.
 */
function quote(overrides: Partial<Quote>): Quote {
  return {
    id: "q-1", number: "0001", createdAt: "2026-12-02T12:00:00.000Z", validUntil: "2026-12-09",
    items: [{ productId: "p-1", name: "Corte", quantity: 1, unitPrice: 60 }], discount: 0, total: 60, status: "aberto",
    ...overrides,
  };
}

const quotes: Quote[] = [
  quote({ id: "q-1", number: "0001", clientName: "Maria Cliente" }),
  quote({ id: "q-2", number: "0002", status: "convertido", convertedSaleId: "venda-9" }),
  quote({ id: "q-3", number: "0003", status: "cancelado" }),
  quote({ id: "q-4", number: "0004", status: "expirado" }),
];

describe("PosQuotesPanel (F2-F2)", () => {
  it("Converter leva o orçamento aberto ao carrinho; Cancelar cancela; fechados não têm ação", async () => {
    const onConvert = vi.fn();
    const onCancel = vi.fn();
    render(<PosQuotesPanel quotes={quotes} salesCount={3} onConvert={onConvert} onCancel={onCancel} canConvert canCancel />);

    const open = screen.getByRole("row", { name: /0001/u });
    expect(within(open).getByText("Aberto")).toBeInTheDocument();
    fireEvent.click(within(open).getByRole("button", { name: "Converter no caixa" }));
    expect(onConvert).toHaveBeenCalledWith(quotes[0]);
    fireEvent.click(within(open).getByRole("button", { name: "Cancelar orçamento" }));
    expect(onCancel).toHaveBeenCalledWith(quotes[0]);

    for (const [number, label] of [["0002", "Convertido"], ["0003", "Cancelado"], ["0004", "Expirado"]] as const) {
      const row = screen.getByRole("row", { name: new RegExp(number, "u") });
      expect(within(row).getByText(label)).toBeInTheDocument();
      expect(within(row).queryByRole("button")).toBeNull();
    }
    expect(screen.queryByRole("button", { name: /excluir/iu })).toBeNull();
  });

  it("explica que a venda é feita pelo caixa e que cancelar mantém o histórico em Vendas; sem violações de acessibilidade", async () => {
    const { container } = render(<PosQuotesPanel quotes={quotes} salesCount={0} onConvert={vi.fn()} onCancel={vi.fn()} canConvert canCancel />);
    expect(screen.getByText(/finalize a venda no caixa/iu)).toBeInTheDocument();
    expect(screen.getByText(/continua no histórico de Vendas/iu)).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("F2-FIX13: sem permissão (sales.edit), Converter e Cancelar somem — o servidor negaria", () => {
    const { rerender } = render(<PosQuotesPanel quotes={quotes} salesCount={0} onConvert={vi.fn()} onCancel={vi.fn()} canConvert={false} canCancel={false} />);
    expect(screen.queryByRole("button", { name: "Converter no caixa" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancelar orçamento" })).toBeNull();
    rerender(<PosQuotesPanel quotes={quotes} salesCount={0} onConvert={vi.fn()} onCancel={vi.fn()} canConvert canCancel={false} />);
    expect(screen.getByRole("button", { name: "Converter no caixa" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancelar orçamento" })).toBeNull();
  });

  it("lista vazia mostra o aviso", () => {
    render(<PosQuotesPanel quotes={[]} salesCount={2} onConvert={vi.fn()} onCancel={vi.fn()} canConvert canCancel />);
    expect(screen.getByText(/Sem orçamentos/u)).toBeInTheDocument();
  });
});
