import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ModuleOffGate } from "./ModuleOffGate";

/*
 * F1-FIX16 item 1: o servidor nega o PDV com o módulo desligado na empresa (409
 * WORKSPACE_MODULE_NOT_INSTALLED). O front não oferece a tela do caixa nesse caso: mostra
 * "Módulo não instalado" (com o caminho para instalar) em vez de um caixa que só daria erro.
 */
const state = vi.hoisted(() => ({ activeMap: {} as Record<string, boolean> }));

vi.mock("./workspaceModulesApi", () => ({
  useEffectiveModuleActiveMap: () => state.activeMap,
  useWorkspaceModulesState: () => ({ activeMap: state.activeMap, activate: vi.fn() }),
}));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { role: "admin" } }) }));
vi.mock("@/components/sofia/SofiaMascot", () => ({ SofiaMascot: () => <span data-testid="sofia" /> }));

function renderGate() {
  return render(
    <MemoryRouter>
      <ModuleOffGate moduleId="pos">
        <h1>Tela do caixa</h1>
      </ModuleOffGate>
    </MemoryRouter>,
  );
}

describe("ModuleOffGate", () => {
  beforeEach(() => {
    state.activeMap = {};
  });

  it("módulo desligado na empresa: não mostra a tela, mostra 'Módulo não instalado'", () => {
    state.activeMap = { pos: false, products: true, finance: true };
    renderGate();
    expect(screen.queryByText("Tela do caixa")).toBeNull();
    expect(screen.getByRole("heading", { name: "Módulo não instalado" })).toBeTruthy();
    expect(screen.getByText("PDV / Frente de Caixa")).toBeTruthy();
  });

  it("módulo ligado: mostra a tela", () => {
    state.activeMap = { pos: true };
    renderGate();
    expect(screen.getByText("Tela do caixa")).toBeTruthy();
  });

  it("sem estado salvo (DEC-34, ativo por padrão): mostra a tela", () => {
    renderGate();
    expect(screen.getByText("Tela do caixa")).toBeTruthy();
  });
});
