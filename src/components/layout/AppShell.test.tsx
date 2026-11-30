import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { AppShell } from "./AppShell";

// O teste é do marco <main> do painel; as partes do layout que dependem de sessão/API ficam fora.
vi.mock("@/components/layout/Sidebar", () => ({ Sidebar: () => <nav aria-label="Menu lateral" /> }));
vi.mock("@/components/layout/Topbar", () => ({ Topbar: () => <header /> }));
vi.mock("@/components/system/OfflineBanner", () => ({ OfflineBanner: () => null }));
vi.mock("@/components/pwa/PwaInstallPrompt", () => ({ PwaInstallPrompt: () => null }));
vi.mock("@/components/system/CommandPalette", () => ({ CommandPalette: () => null }));
vi.mock("@/components/system/GlobalApiErrorBridge", () => ({ GlobalApiErrorBridge: () => null }));
vi.mock("@/hooks/useTrackRecent", () => ({ useTrackRecent: () => undefined }));
vi.mock("@/config/runtime", () => ({ runtime: { USE_REST_API: false } }));
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useWorkspaceModulesState: () => undefined }));

describe("AppShell", () => {
  // F0-D9 (auditoria Codex da E1): o <main> do painel é o alvo do link "pular para o conteúdo"
  // (#main-content); tabIndex -1 deixa o foco cair nele sem entrar na ordem do Tab.
  it("renderiza um único <main> com id main-content e focável por programa", () => {
    render(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="/dashboard" element={<p>conteúdo do painel</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    const main = screen.getByRole("main");
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(main).toHaveAttribute("id", "main-content");
    expect(main).toHaveAttribute("tabindex", "-1");
    expect(main).toHaveTextContent("conteúdo do painel");
    main.focus();
    expect(document.activeElement).toBe(main);
  });
});
