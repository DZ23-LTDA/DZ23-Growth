import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { POS_COMMISSIONS_PATH, POS_REPORTS_PATH, PosReportsShortcut } from "./PosReportsShortcut";

const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions }, modules: { crm: true } as Record<string, boolean> }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
// F5-R1: a seção "Vendas" de Relatórios só existe com o módulo CRM ligado (ReportsPage: isActive("crm") && can("sales")).
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => mocks.modules }));

function renderShortcut() {
  return render(<MemoryRouter initialEntries={["/dashboard/caixa?aba=avancado"]}><PosReportsShortcut /></MemoryRouter>);
}

describe("PosReportsShortcut — atalho do caixa para os relatórios do servidor (FIX-O9 G-03)", () => {
  beforeEach(() => {
    mocks.access.options = {};
    mocks.modules = { crm: true };
  });

  it("F5-R1: com o módulo CRM desligado a seção Vendas de Relatórios não existe — o atalho para lá some; o de Comissões fica", () => {
    mocks.modules = { crm: false, pos: true };
    renderShortcut();
    expect(screen.queryByRole("link", { name: "Vendas por período, vendedor e item" })).toBeNull();
    expect(screen.getByRole("link", { name: "Comissões do período" })).toBeInTheDocument();
  });

  it("F5-R1: sem CRM e sem comissões, nada aparece (o relatório do caixa fica no painel da própria aba)", () => {
    mocks.modules = { pos: true };
    mocks.access.options = { deny: ["commissions"] };
    const { container } = renderShortcut();
    expect(container).toBeEmptyDOMElement();
  });

  it("leva a Relatórios › Vendas e a Comissões, com nome claro e sem número calculado na tela", async () => {
    const { container } = renderShortcut();
    const section = screen.getByRole("region", { name: "Relatórios de vendas" });
    expect(screen.getByRole("link", { name: "Vendas por período, vendedor e item" })).toHaveAttribute("href", POS_REPORTS_PATH);
    expect(screen.getByRole("link", { name: "Comissões do período" })).toHaveAttribute("href", POS_COMMISSIONS_PATH);
    expect(section.textContent).not.toMatch(/R\$|\d/u);
    await expectNoAxeViolations(container);
  });

  it("sem acesso a vendas, o atalho de Relatórios some e o de Comissões fica", () => {
    mocks.access.options = { deny: ["sales"] };
    renderShortcut();
    expect(screen.queryByRole("link", { name: "Vendas por período, vendedor e item" })).toBeNull();
    expect(screen.getByRole("link", { name: "Comissões do período" })).toBeInTheDocument();
  });

  it("sem a página de relatórios nem comissões, nada aparece (nenhum link para tela proibida)", () => {
    mocks.access.options = { deny: ["reports", "commissions"] };
    const { container } = renderShortcut();
    expect(container).toBeEmptyDOMElement();
  });
});
