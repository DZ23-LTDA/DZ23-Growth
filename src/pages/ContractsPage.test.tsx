import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it } from "vitest";

import { ContractsPage } from "./ContractsPage";

/**
 * F2-I4 — a tela antiga de contratos (recurso `contracts` em JSON) saiu. Os contratos recorrentes
 * moram na aba Contratos de Vendas (G5). Links e atalhos antigos continuam valendo: a página antiga
 * só redireciona, levando o `?registro=` (busca) e o `?novo=1` (atalho N K) para o destino novo.
 */
function Where() {
  const location = useLocation();
  return <p data-testid="destino">{`${location.pathname}${location.search}`}</p>;
}

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/dashboard/contratos" element={<ContractsPage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("ContractsPage antiga redireciona para Vendas › Contratos (F2-I4)", () => {
  it("/dashboard/contratos vai para /dashboard/vendas?aba=contratos", () => {
    renderAt("/dashboard/contratos");
    expect(screen.getByTestId("destino")).toHaveTextContent("/dashboard/vendas?aba=contratos");
  });

  it("?registro=<id> (busca) abre o contrato na aba Contratos", () => {
    renderAt("/dashboard/contratos?registro=k1");
    expect(screen.getByTestId("destino")).toHaveTextContent("/dashboard/vendas?aba=contratos&contrato=k1");
  });

  it("?novo=1 (atalho N K) abre o formulário único no modo contrato", () => {
    renderAt("/dashboard/contratos?novo=1");
    expect(screen.getByTestId("destino")).toHaveTextContent("/dashboard/vendas/novo?novo=contrato");
  });
});
