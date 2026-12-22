import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BRANCH_PROFILES, type BranchProfileKey } from "@/app/modules/branch-profiles";
import { menuEntries } from "@/app/modules/registry";
import { expectNoAxeViolations } from "@/test/axe";
import { fakeAccess } from "@/test/access";
import type { User } from "@/types/auth";

import { Sidebar } from "./Sidebar";

const state = vi.hoisted(() => ({
  branch: "nao_definido" as string,
  user: null as unknown,
  access: null as unknown,
  counterCalls: { whatsapp: [] as boolean[], tasks: [] as boolean[] },
}));

vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => state.access,
}));

vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "empresa-a", name: "Empresa A", plan: "growth" } }, tenants: [], switchTenant: vi.fn() }),
}));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: state.user, setRole: vi.fn(), loading: false }),
}));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { BRANCH_PROFILES: profiles } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => profiles[state.branch as keyof typeof profiles] };
});
vi.mock("@/components/workspace/FavoriteSidebarSection", () => ({ FavoriteSidebarSection: () => null }));
vi.mock("@/services/hooks", () => ({
  useWhatsapp: (options: { enabled?: boolean } = {}) => {
    state.counterCalls.whatsapp.push(options.enabled !== false);
    return { data: [] };
  },
  useTasks: (options: { enabled?: boolean } = {}) => {
    state.counterCalls.tasks.push(options.enabled !== false);
    return { data: [] };
  },
}));

function makeUser(): User {
  return { id: "u1", name: "Dona A", email: "dona@a.test", role: "admin", permissions: [] };
}

function renderSidebar(branch: BranchProfileKey, user: User = makeUser(), access = fakeAccess()) {
  state.branch = branch;
  state.user = user;
  state.access = access;
  return render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <Sidebar />
    </MemoryRouter>,
  );
}

function menuLinks(): HTMLAnchorElement[] {
  const nav = screen.getByRole("navigation", { name: "Menu principal" });
  return within(nav).getAllByRole("link") as HTMLAnchorElement[];
}

const hrefs = () => menuLinks().map((link) => link.getAttribute("href"));

describe("Sidebar (F1-B4)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("com ramo comércio, o primeiro item depois do Início é Caixa", () => {
    renderSidebar("comercio");
    expect(hrefs().slice(0, 2)).toEqual(["/dashboard", "/dashboard/caixa"]);
  });

  it("com ramo serviços, o primeiro item depois do Início é Agenda", () => {
    renderSidebar("servicos");
    expect(hrefs().slice(0, 2)).toEqual(["/dashboard", "/dashboard/agenda"]);
  });

  it("o ramo decide o menu principal, mas nenhum item sai do alcance: principal + 'Mais' = todos (DEC-63 revista, 08/12/2026)", async () => {
    const todos = menuEntries().map((entry) => entry.path).sort();
    for (const branch of Object.keys(BRANCH_PROFILES) as BranchProfileKey[]) {
      const { unmount } = renderSidebar(branch);
      const mais = screen.queryByRole("button", { name: /^Mais/u });
      if (mais) await userEvent.click(mais);
      expect([...hrefs()].sort(), branch).toEqual(todos);
      unmount();
    }
  });

  it("mostra o selo 'Para o seu ramo' só nos itens em destaque do ramo", () => {
    renderSidebar("comercio");
    const comSelo = menuLinks()
      .filter((link) => within(link).queryByText("Para o seu ramo"))
      .map((link) => link.getAttribute("href"));
    expect(comSelo.sort()).toEqual(
      // F5-J1: comércio destaca Caixa, Estoque e Compras (e Vendas).
      ["/dashboard/caixa", "/dashboard/compras", "/dashboard/estoque", "/dashboard/vendas"].sort(),
    );
  });

  it("F3-J1: o selo 'Para o seu ramo' usa a cor do texto do menu (a cor de destaque dava contraste 4,2:1 no escuro e no claro, abaixo dos 4,5:1 do AA)", () => {
    renderSidebar("comercio");
    const selos = screen.getAllByText("Para o seu ramo");
    expect(selos.length).toBeGreaterThan(0);
    for (const selo of selos) {
      expect(selo.className).toContain("text-sidebar-foreground");
      expect(selo.className).not.toMatch(/(^|\s)text-primary(\s|$)/u);
    }
  });

  it("sem ramo definido não há selo", () => {
    renderSidebar("nao_definido");
    expect(screen.queryByText("Para o seu ramo")).toBeNull();
  });

  it("item sem permissão de ver não aparece; os demais continuam", () => {
    renderSidebar("comercio", makeUser(), fakeAccess({ deny: ["pos"] }));
    expect(hrefs()).not.toContain("/dashboard/caixa");
    expect(hrefs().slice(0, 2)).toEqual(["/dashboard", "/dashboard/vendas"]);
    // O Caixa é do ramo e some; os demais do menu principal continuam (e "Mais" não o oferece).
    expect(hrefs()).toHaveLength(BRANCH_PROFILES.comercio.mainMenu.length - 1);
  });

  it("não esconde item por módulo 'instalado' nem por plano (D18)", () => {
    renderSidebar("nao_definido");
    expect(screen.queryByText("Bloqueado")).toBeNull();
    expect(hrefs().some((href) => href?.startsWith("/planos"))).toBe(false);
  });

  it("recolhido, todo link continua com nome acessível", () => {
    localStorage.setItem("dz23.sidebar.collapsed", "1");
    renderSidebar("comercio");
    for (const link of menuLinks()) {
      expect(link).toHaveAccessibleName(/\S/u);
    }
    const caixa = menuLinks().find((link) => link.getAttribute("href") === "/dashboard/caixa");
    expect(caixa).toHaveAccessibleName(/Caixa/u);
  });

  it("não tem violações de acessibilidade (axe)", async () => {
    const { container } = renderSidebar("comercio");
    await expectNoAxeViolations(container);
  });
});

describe("Sidebar: contadores respeitam o perfil (F1-FIX9)", () => {
  beforeEach(() => {
    state.counterCalls.whatsapp = [];
    state.counterCalls.tasks = [];
  });

  it("perfil sem atendimento e sem tarefas (Contador, Financeiro) não pede as conversas nem as tarefas", () => {
    // O servidor responderia 403 e o aviso global de "sem permissão" cobriria a tela inteira.
    renderSidebar("comercio", makeUser(), fakeAccess({ deny: ["inbox", "tasks"] }));
    // F1-FIX12 item E: controle positivo — os hooks dos contadores FORAM chamados (a lista não está
    // vazia por falta de chamada), e todas as chamadas vieram desligadas.
    expect(state.counterCalls.whatsapp.length).toBeGreaterThan(0);
    expect(state.counterCalls.tasks.length).toBeGreaterThan(0);
    expect(state.counterCalls.whatsapp.some(Boolean)).toBe(false);
    expect(state.counterCalls.tasks.some(Boolean)).toBe(false);
  });

  it("perfil com atendimento e tarefas pede os contadores", () => {
    renderSidebar("comercio", makeUser(), fakeAccess());
    expect(state.counterCalls.whatsapp.some(Boolean)).toBe(true);
    expect(state.counterCalls.tasks.some(Boolean)).toBe(true);
  });
});
