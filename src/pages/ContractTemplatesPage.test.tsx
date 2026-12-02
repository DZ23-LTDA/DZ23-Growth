import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

/**
 * F2-I4 — "Usar modelo" não cria mais contrato no recurso antigo `contracts` (com cliente "A definir"):
 * abre o formulário único de vendas no modo contrato, e "Voltar aos contratos" vai para a aba nova.
 */
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/contracts/TemplatePreviewDrawer", () => ({
  TemplatePreviewDrawer: ({ template, onUse }: { template: { id: string } | null; onUse: (r: unknown) => void }) =>
    template ? (
      <button type="button" onClick={() => onUse({ title: "Prestação de serviços", sections: [{ id: "s", title: "Objeto", body: "Texto" }], templateId: template.id })}>
        Usar modelo
      </button>
    ) : null,
}));

import { ContractTemplatesPage } from "./ContractTemplatesPage";

function Where() {
  const location = useLocation();
  return <p data-testid="destino">{`${location.pathname}${location.search}`}</p>;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/dashboard/contratos/modelos"]}>
      <Routes>
        <Route path="/dashboard/contratos/modelos" element={<ContractTemplatesPage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("Biblioteca de modelos de contrato (F2-I4)", () => {
  it("\"Usar modelo\" abre o formulário único de vendas no modo contrato", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getAllByRole("button", { name: "Abrir" })[0]!);
    await user.click(screen.getByRole("button", { name: "Usar modelo" }));
    expect(screen.getByTestId("destino")).toHaveTextContent("/dashboard/vendas/novo?novo=contrato");
  });

  it("\"Voltar aos contratos\" leva à aba Contratos de Vendas", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: /Voltar aos contratos/u }));
    expect(screen.getByTestId("destino")).toHaveTextContent("/dashboard/vendas?aba=contratos");
  });
});
