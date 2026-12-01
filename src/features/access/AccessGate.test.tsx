import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { AccessGate } from "./AccessGate";
import type { UseAccessResult } from "./useAccess";

const state = vi.hoisted(() => ({ result: null as unknown }));

vi.mock("./useAccess", () => ({ useAccess: () => state.result }));

function accessWith(allowed: Array<[string, string]>, status: UseAccessResult["status"] = "ready"): UseAccessResult {
  return {
    status,
    access: null,
    can: (resource, action = "view") => allowed.some(([r, a]) => r === resource && a === action),
  };
}

function renderGate(node: React.ReactNode) {
  return render(<MemoryRouter>{node}</MemoryRouter>);
}

describe("AccessGate", () => {
  beforeEach(() => {
    state.result = accessWith([]);
  });

  it("mostra a tela quando o perfil tem a ação (ver, por padrão)", () => {
    state.result = accessWith([["customers", "view"]]);
    renderGate(<AccessGate resource="customers"><p>Lista de clientes</p></AccessGate>);
    expect(screen.getByText("Lista de clientes")).toBeInTheDocument();
  });

  it("sem 'ver' no recurso, nega com o estado 'sem permissão' e diz o que fazer", async () => {
    const { container } = renderGate(<AccessGate resource="finance_payables"><p>Contas a pagar</p></AccessGate>);
    expect(screen.queryByText("Contas a pagar")).toBeNull();
    expect(screen.getByRole("heading", { name: "Sem permissão para ver esta tela" })).toBeInTheDocument();
    // F1-FIX6 item 5: o mesmo texto da B3 ("Peça acesso a quem administra a empresa…").
    expect(screen.getByText("O seu perfil de acesso não inclui esta tela. Peça acesso a quem administra a empresa: a liberação fica em Configurações › Usuários e perfis.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Voltar ao Início" })).toHaveAttribute("href", "/dashboard");
    await expectNoAxeViolations(container);
  });

  it("respeita a ação pedida (criar)", () => {
    state.result = accessWith([["products", "view"]]);
    renderGate(<AccessGate resource="products" action="create"><p>Novo produto</p></AccessGate>);
    expect(screen.queryByText("Novo produto")).toBeNull();
  });

  it("enquanto o acesso chega com a sessão, mostra carregando (nunca a tela nem o 'sem permissão')", () => {
    state.result = accessWith([], "loading");
    renderGate(<AccessGate resource="customers"><p>Lista de clientes</p></AccessGate>);
    expect(screen.queryByText("Lista de clientes")).toBeNull();
    expect(screen.queryByText("Sem permissão para ver esta tela")).toBeNull();
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("sem acesso lido do servidor, mostra erro com ação de tentar de novo (falha fechada)", () => {
    state.result = accessWith([], "error");
    renderGate(<AccessGate resource="customers"><p>Lista de clientes</p></AccessGate>);
    expect(screen.queryByText("Lista de clientes")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/não foi possível confirmar o seu acesso/i);
    expect(screen.getByRole("button", { name: /tentar de novo/i })).toBeInTheDocument();
  });

  it("'todo membro' passa sem olhar o perfil (Início)", () => {
    renderGate(<AccessGate everyMember resource="reports"><p>Início</p></AccessGate>);
    expect(screen.getByText("Início")).toBeInTheDocument();
  });
});
