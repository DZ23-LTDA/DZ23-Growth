import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BRANCH_PROFILES, type BranchProfileKey } from "@/app/modules/branch-profiles";
import { MODULE_REGISTRY, menuEntries } from "@/app/modules/registry";
import { useAuthStore } from "@/stores/authStore";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import type { User } from "@/types/auth";

import { Sidebar } from "./Sidebar";
import { MobileNav } from "./MobileNav";

const state = vi.hoisted(() => ({ branch: "nao_definido" as string, access: null as unknown, pinned: {} as Record<string, string[]>, update: vi.fn() }));

vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => state.access,
}));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: { id: "u1", name: "Dona A", email: "dona@a.test", role: "admin", permissions: [] } satisfies User,
    setRole: vi.fn(),
    loading: false,
  }),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "empresa-a", name: "Empresa A", plan: "growth" } }, tenants: [], switchTenant: vi.fn() }),
}));
// FIX-TELAS3 item 4: os itens fixados vêm da sessão (`/api/auth/me`); só a gravação passa pelas configurações da empresa.
vi.mock("@/services/company-settings.service", () => ({
  CompanySettingsApiClient: {
    get: async () => { throw new Error("o menu não deve ler as configurações da empresa"); },
    update: state.update,
  },
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), message: vi.fn(), success: vi.fn() }) }));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { BRANCH_PROFILES: profiles } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => profiles[state.branch as keyof typeof profiles] };
});
vi.mock("@/components/workspace/FavoriteSidebarSection", () => ({ FavoriteSidebarSection: () => null }));
vi.mock("@/services/hooks", () => ({ useWhatsapp: () => ({ data: [] }), useTasks: () => ({ data: [] }) }));


/** FIX-TELAS3 item 4: a lista fixada vem da sessão (`/api/auth/me` → `company.menuPinned`), não das configurações. */
function seedSession(pins: Record<string, string[]>) {
  useAuthStore.setState({
    companies: Object.entries(pins).map(([id, menuPinned]) => ({
      id, name: id, slug: id, plan: "growth", branding: { brandName: id, accent: "#2563eb" }, createdAt: null, businessBranch: null, menuPinned,
    })),
    tenant: null,
  } as never);
}

const PATH_OF = new Map(MODULE_REGISTRY.map((entry) => [entry.id, entry.path]));
const LABEL_OF = new Map(MODULE_REGISTRY.map((entry) => [entry.id, entry.label]));

function renderMenu(branch: BranchProfileKey, access = fakeAccess()) {
  state.branch = branch;
  state.access = access;
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <MemoryRouter initialEntries={["/dashboard"]}>
        <Sidebar />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const nav = () => screen.getByRole("navigation", { name: "Menu principal" });
const hrefs = () => within(nav()).getAllByRole("link").map((link) => link.getAttribute("href"));
const maisButton = () => within(nav()).getByRole("button", { name: /^Mais/u });
const maisGroup = () => within(nav()).getByRole("group", { name: "Mais itens" });
const pathsOf = (list: string[]) => list.map((id) => PATH_OF.get(id as never));

const PRINCIPAL = {
  comercio: ["inicio", "caixa", "vendas", "produtos", "estoque", "compras", "fornecedores", "financeiro", "cobrancas", "bancos", "notas", "atendimento", "clientes", "comissoes", "relatorios", "sofia", "configuracoes"],
  servicos: ["inicio", "agenda", "ordens-servico", "atendimento", "clientes", "vendas", "funil", "financeiro", "cobrancas", "fluxo-dre", "notas", "tarefas", "documentos", "relatorios", "sofia", "configuracoes"],
  industria: ["inicio", "produtos", "estoque", "compras", "fornecedores", "vendas", "financeiro", "bancos", "pagamentos", "fluxo-dre", "notas", "clientes", "relatorios", "sofia", "configuracoes"],
  misto: ["inicio", "vendas", "caixa", "agenda", "ordens-servico", "produtos", "funil", "financeiro", "cobrancas", "bancos", "notas", "atendimento", "clientes", "estoque", "compras", "fornecedores", "relatorios", "sofia", "configuracoes"],
  nao_definido: ["inicio", "clientes", "vendas", "financeiro", "notas", "relatorios", "sofia", "configuracoes"],
} as const;

describe("Sidebar com menu por ramo (decisão da dona, 08/12/2026)", () => {
  beforeEach(() => {
    localStorage.clear();
    state.pinned = {};
    seedSession({ "empresa-a": [] });
    state.update.mockReset();
    state.update.mockImplementation(async (companyId: string, patch: { menuPinned: string[] }) => {
      state.pinned[companyId] = patch.menuPinned;
      return { tenantId: "t", companyId, menuPinned: patch.menuPinned };
    });
  });

  it.each(Object.keys(PRINCIPAL) as BranchProfileKey[])("ramo %s: o menu principal mostra só os itens do ramo; 'Mais' começa recolhido", (key) => {
    renderMenu(key);
    // Início, depois as seções seguindo a ordem do ramo; comparamos como conjunto + primeiro item.
    expect([...hrefs()].sort()).toEqual([...pathsOf([...PRINCIPAL[key]])].sort());
    expect(maisButton()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: "Mais itens" })).toBeNull();
  });

  it("FIX-TELAS1 item 8: 'Mais' recolhido não aponta para um grupo que não existe (aria-controls só com o grupo no DOM)", async () => {
    const user = userEvent.setup();
    renderMenu("servicos");
    expect(maisButton()).not.toHaveAttribute("aria-controls");
    await user.click(maisButton());
    const controls = maisButton().getAttribute("aria-controls");
    expect(controls).toBeTruthy();
    expect(document.getElementById(controls!)).toBe(maisGroup());
    await user.click(maisButton());
    expect(maisButton()).not.toHaveAttribute("aria-controls");
  });

  it("'Mais' aberto lista exatamente o resto, e sempre que o menu tem itens fora do ramo", async () => {
    const user = userEvent.setup();
    renderMenu("servicos");
    await user.click(maisButton());
    expect(maisButton()).toHaveAttribute("aria-expanded", "true");
    const resto = menuEntries().map((entry) => entry.id).filter((id) => !(PRINCIPAL.servicos as readonly string[]).includes(id));
    const links = within(maisGroup()).getAllByRole("link").map((link) => link.getAttribute("href"));
    expect(links.sort()).toEqual(pathsOf(resto).sort());
    expect(links).toContain("/dashboard/caixa");
  });

  it("nenhum item sai do alcance: menu principal + 'Mais' = todos que a permissão deixa ver", async () => {
    const user = userEvent.setup();
    renderMenu("industria");
    await user.click(maisButton());
    expect([...hrefs()].sort()).toEqual(menuEntries().map((entry) => entry.path).sort());
  });

  it("usuário sem permissão não vê o item nem em 'Mais'", async () => {
    const user = userEvent.setup();
    renderMenu("servicos", fakeAccess({ deny: ["pos"] }));
    await user.click(maisButton());
    expect(hrefs()).not.toContain("/dashboard/caixa");
    expect(within(maisGroup()).queryByRole("link", { name: /Caixa/u })).toBeNull();
  });

  it("sem nada fora do ramo para a pessoa ver, não existe o grupo 'Mais'", () => {
    renderMenu("comercio", fakeAccess({ allow: ["finance_receivables", "pos"] }));
    expect(hrefs()).toEqual(["/dashboard", "/dashboard/caixa", "/dashboard/financeiro", "/dashboard/configuracoes"]);
    expect(screen.queryByRole("button", { name: /^Mais/u })).toBeNull();
  });

  it("fixar um item de 'Mais' o leva ao menu principal e desafixar o devolve", async () => {
    const user = userEvent.setup();
    renderMenu("servicos");
    expect(hrefs()).not.toContain("/dashboard/estoque");
    await user.click(maisButton());
    await user.click(within(maisGroup()).getByRole("button", { name: "Fixar Estoque no menu principal" }));
    await waitFor(() => expect(state.update).toHaveBeenCalledWith("empresa-a", { menuPinned: ["estoque"] }));
    expect(hrefs()).toContain("/dashboard/estoque");
    expect(within(nav()).queryByRole("group", { name: "Mais itens" })?.querySelector('a[href="/dashboard/estoque"]') ?? null).toBeNull();

    await user.click(within(nav()).getByRole("button", { name: "Tirar Estoque do menu principal" }));
    expect(within(maisGroup()).getByRole("link", { name: /Estoque/u })).toBeInTheDocument();
    await waitFor(() => expect(state.update).toHaveBeenLastCalledWith("empresa-a", { menuPinned: [] }));
  });

  it("sem settings.edit o alfinete fica desabilitado com a dica e não chama o servidor (FIX-TELAS2 J1)", async () => {
    const user = userEvent.setup();
    renderMenu("servicos", fakeAccess({ denyActions: [["settings", "edit"]] }));
    await user.click(maisButton());
    const pin = within(maisGroup()).getByRole("button", { name: /^Fixar Estoque no menu principal/u });
    expect(pin).toBeDisabled();
    expect(pin).toHaveAccessibleName(/Só quem edita as configurações da empresa/u);
    await user.click(pin);
    expect(state.update).not.toHaveBeenCalled();
  });

  it("o que a empresa fixou vale na próxima visita e em qualquer aparelho (vem do /me, por empresa)", async () => {
    seedSession({ "empresa-a": ["estoque"], "empresa-b": ["caixa"] });
    renderMenu("servicos");
    await waitFor(() => expect(hrefs()).toContain("/dashboard/estoque"));
    expect(hrefs()).not.toContain("/dashboard/caixa");
  });

  it("a busca do menu encontra também os itens de 'Mais'", async () => {
    const user = userEvent.setup();
    renderMenu("servicos");
    await user.type(screen.getByRole("searchbox", { name: "Buscar no menu" }), "estoq");
    expect(hrefs()).toContain("/dashboard/estoque");
  });

  it("o selo 'Para o seu ramo' continua só nos destaques", () => {
    renderMenu("comercio");
    const comSelo = within(nav()).getAllByRole("link").filter((link) => within(link).queryByText("Para o seu ramo")).map((link) => link.getAttribute("href"));
    // F5-J1: Estoque e Compras entram nos destaques do comércio (no lugar de Financeiro e Notas fiscais, da F4).
    expect(comSelo.sort()).toEqual(["/dashboard/caixa", "/dashboard/compras", "/dashboard/estoque", "/dashboard/vendas"].sort());
  });

  it("sem violações de acessibilidade (axe) com 'Mais' recolhido e aberto, em cada ramo", async () => {
    const user = userEvent.setup();
    for (const key of Object.keys(PRINCIPAL) as BranchProfileKey[]) {
      const { container, unmount } = renderMenu(key);
      await expectNoAxeViolations(container);
      await user.click(maisButton());
      await expectNoAxeViolations(container);
      unmount();
    }
  });
});

describe("menu móvel (390 px)", () => {
  beforeEach(() => localStorage.clear());

  it("a barra mostra os 4 primeiros itens do ramo + Mais (que abre o menu completo)", () => {
    state.branch = "servicos";
    state.access = fakeAccess();
    render(
      <MemoryRouter>
        <MobileNav onOpenMenu={() => {}} />
      </MemoryRouter>,
    );
    const barra = screen.getByRole("navigation", { name: "Atalhos" });
    expect(within(barra).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(
      // F5-J1: Ordens de serviço vem logo depois da Agenda em serviços.
      pathsOf(["inicio", "agenda", "ordens-servico", "atendimento"]),
    );
    expect(within(barra).getByRole("button", { name: "Mais" })).toBeInTheDocument();
  });

  it("a gaveta usa o mesmo menu do ramo, com 'Mais' recolhido, e passa no axe", async () => {
    state.branch = "comercio";
    state.access = fakeAccess();
    const { container } = render(
      <MemoryRouter>
        <Sidebar mobile />
      </MemoryRouter>,
    );
    expect([...hrefs()].sort()).toEqual([...pathsOf([...PRINCIPAL.comercio])].sort());
    expect(maisButton()).toHaveAttribute("aria-expanded", "false");
    expect(LABEL_OF.size).toBeGreaterThan(0);
    await expectNoAxeViolations(container);
  });
});
