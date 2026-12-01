import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";
import { fakeAccess } from "@/test/access";

import { AppShell } from "./AppShell";

const state = vi.hoisted(() => ({ branch: "comercio", authLoading: false }));

// O cabeçalho tem teste próprio (Topbar.test.tsx); aqui basta um controle focável dentro dele.
vi.mock("@/components/layout/Topbar", () => ({
  Topbar: () => (
    <header>
      <button type="button">Empresa A</button>
    </header>
  ),
}));
vi.mock("@/components/system/OfflineBanner", () => ({ OfflineBanner: () => null }));
vi.mock("@/components/pwa/PwaInstallPrompt", () => ({ PwaInstallPrompt: () => null }));
vi.mock("@/components/system/CommandPalette", () => ({ CommandPalette: () => null }));
vi.mock("@/components/system/GlobalApiErrorBridge", () => ({ GlobalApiErrorBridge: () => null }));
vi.mock("@/hooks/useTrackRecent", () => ({ useTrackRecent: () => undefined }));
vi.mock("@/config/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/config/runtime")>();
  return { ...original, runtime: { ...original.runtime, USE_REST_API: false, API_MODE: "mock" } };
});
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useWorkspaceModulesState: () => undefined }));
vi.mock("@/components/workspace/FavoriteSidebarSection", () => ({ FavoriteSidebarSection: () => null }));
vi.mock("@/services/hooks", () => ({
  useWhatsapp: () => ({ data: [] }),
  useTasks: () => ({ data: [] }),
}));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: state.authLoading
      ? null
      : { id: "u1", name: "Dona A", email: "dona@a.test", role: "admin", permissions: [] },
    loading: state.authLoading,
    setRole: vi.fn(),
  }),
}));
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  // O acesso chega junto da sessão (F1-C5): enquanto a sessão carrega, o acesso também.
  useAccess: () => fakeAccess({ status: state.authLoading ? "loading" : "ready" }),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({
    tenant: { company: { id: "empresa-a", name: "Empresa A", plan: "growth" }, membership: { role: "owner" } },
    tenants: [],
    switchTenant: vi.fn(),
  }),
}));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { BRANCH_PROFILES } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => BRANCH_PROFILES[state.branch as keyof typeof BRANCH_PROFILES] };
});

/** jsdom não aplica CSS: o shell decide o layout por `matchMedia`, que aqui segue `innerWidth`. */
function setViewport(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.matchMedia = ((query: string) => {
    const min = /min-width:\s*(\d+)px/u.exec(query);
    const max = /max-width:\s*(\d+)px/u.exec(query);
    const matches = (!min || width >= Number(min[1])) && (!max || width <= Number(max[1]));
    return {
      matches,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    } as MediaQueryList;
  }) as typeof window.matchMedia;
}

function renderShell() {
  return render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="/dashboard" element={<p>conteúdo do painel</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const originalMatchMedia = window.matchMedia;
const originalWidth = window.innerWidth;

describe("AppShell (F1-B4)", () => {
  beforeEach(() => {
    state.branch = "comercio";
    state.authLoading = false;
    setViewport(1280);
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: originalWidth });
    delete document.body.dataset.shellReady;
  });

  it("renderiza um único <main id='conteudo'> focável por programa", () => {
    renderShell();
    const main = screen.getByRole("main");
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(main).toHaveAttribute("id", "conteudo");
    expect(main).toHaveAttribute("tabindex", "-1");
    expect(main).toHaveTextContent("conteúdo do painel");
  });

  it("Tab a partir do topo foca primeiro o skip-link; Enter leva o foco ao conteúdo", async () => {
    const user = userEvent.setup();
    renderShell();

    await user.tab();
    const skip = screen.getByRole("link", { name: "Pular para o conteúdo" });
    expect(document.activeElement).toBe(skip);
    expect(skip).toHaveAttribute("href", "#conteudo");

    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("main"));
  });

  it("ordem: skip-link → cabeçalho → menu principal → conteúdo", () => {
    renderShell();
    const ordem = [
      screen.getByRole("link", { name: "Pular para o conteúdo" }),
      screen.getByRole("banner"),
      screen.getByRole("navigation", { name: "Menu principal" }),
      screen.getByRole("main"),
    ];
    for (let i = 1; i < ordem.length; i += 1) {
      expect(ordem[i - 1].compareDocumentPosition(ordem[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("em 1280 px mostra o menu lateral e não mostra a barra móvel", () => {
    renderShell();
    expect(screen.getByRole("navigation", { name: "Menu principal" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Atalhos" })).toBeNull();
  });

  it("em 390 px o menu lateral sai do DOM e a barra móvel tem 4 atalhos do ramo + Mais", async () => {
    setViewport(390);
    const user = userEvent.setup();
    renderShell();

    expect(screen.queryByRole("navigation", { name: "Menu principal" })).toBeNull();
    const barra = screen.getByRole("navigation", { name: "Atalhos" });
    const links = within(barra).getAllByRole("link");
    const botoes = within(barra).getAllByRole("button");
    expect(links.length + botoes.length).toBe(5);
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/dashboard",
      "/dashboard/caixa",
      "/dashboard/vendas",
      "/dashboard/produtos",
    ]);

    await user.click(within(barra).getByRole("button", { name: "Mais" }));
    const gaveta = await screen.findByRole("dialog");
    expect(within(gaveta).getByRole("navigation", { name: "Menu principal" })).toBeInTheDocument();
  });

  it("em 390 px nada do shell tem largura fixa maior que a tela (sem rolagem horizontal)", () => {
    setViewport(390);
    const { container } = renderShell();
    const larguraFixa = /(?:^|\s)(?:min-)?w-(\d+)(?:\s|$)|(?:^|\s)(?:min-)?w-\[(\d+)px\]/gu;
    const largos: string[] = [];
    for (const element of container.querySelectorAll<HTMLElement>("*")) {
      const classes = element.getAttribute("class") ?? "";
      for (const match of classes.matchAll(larguraFixa)) {
        const px = match[1] ? Number(match[1]) * 4 : Number(match[2]);
        if (px > 390) largos.push(`${element.tagName} ${classes}`);
      }
    }
    expect(largos).toEqual([]);
    const main = screen.getByRole("main");
    expect(main.className).toMatch(/(?:^|\s)min-w-0(?:\s|$)/u);
    // A barra fixa embaixo não pode cobrir o fim do conteúdo.
    expect(main.className).toMatch(/(?:^|\s)pb-24(?:\s|$)/u);
  });

  it("foco visível: o skip-link aparece ao receber foco e nenhum controle tira o contorno sem pôr um anel", () => {
    for (const width of [1280, 390]) {
      setViewport(width);
      const { container, unmount } = renderShell();
      const skip = screen.getByRole("link", { name: "Pular para o conteúdo" });
      expect(skip.className).toMatch(/(?:^|\s)sr-only(?:\s|$)/u);
      expect(skip.className).toMatch(/(?:^|\s)focus:not-sr-only(?:\s|$)/u);

      const focaveis = container.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, [tabindex]");
      expect(focaveis.length).toBeGreaterThan(3);
      for (const element of focaveis) {
        const classes = element.getAttribute("class") ?? "";
        if (/(?:^|\s)(?:focus:|focus-visible:)?outline-(?:none|hidden)(?:\s|$)/u.test(classes)) {
          expect(classes, `${element.tagName} ${element.textContent}`).toMatch(/focus-visible:ring-2/u);
        }
      }
      unmount();
    }
    // O contorno padrão vem do tema (B1) para todo :focus-visible.
    const theme = readFileSync(resolve(process.cwd(), "src/theme.css"), "utf8");
    expect(theme).toMatch(/:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus\)/u);
  });

  it("marca body[data-shell-ready] quando sessão, acesso e empresa carregaram", () => {
    state.authLoading = true;
    const { rerender, unmount } = renderShell();
    expect(document.body.dataset.shellReady).toBeUndefined();

    state.authLoading = false;
    act(() => {
      rerender(
        <MemoryRouter initialEntries={["/dashboard"]}>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/dashboard" element={<p>conteúdo do painel</p>} />
            </Route>
          </Routes>
        </MemoryRouter>,
      );
    });
    expect(document.body.dataset.shellReady).toBe("true");

    unmount();
    expect(document.body.dataset.shellReady).toBeUndefined();
  });

  it("não tem violações de acessibilidade (axe) em 1280 e 390 px", async () => {
    const { container, unmount } = renderShell();
    await expectNoAxeViolations(container);
    unmount();

    setViewport(390);
    const narrow = renderShell();
    await expectNoAxeViolations(narrow.container);
  });
});
