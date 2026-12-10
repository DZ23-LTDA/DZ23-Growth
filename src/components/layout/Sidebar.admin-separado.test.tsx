import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { fakeAccess } from "@/test/access";
import type { AppRole, User } from "@/types/auth";

import { Sidebar } from "./Sidebar";

/**
 * ADM-SEP: o painel comum não mostra o grupo da plataforma (o Admin Master tem domínio próprio) e
 * o seletor "Ver como (dev)" não oferece papel de plataforma.
 */
const state = vi.hoisted(() => ({ user: null as unknown }));

vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => fakeAccess(),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "empresa-a", name: "Empresa A", plan: "growth" } }, tenants: [], switchTenant: vi.fn() }),
}));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: state.user, setRole: vi.fn(), loading: false }),
}));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { BRANCH_PROFILES: profiles } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => profiles.comercio };
});
vi.mock("@/components/workspace/FavoriteSidebarSection", () => ({ FavoriteSidebarSection: () => null }));
vi.mock("@/services/hooks", () => ({
  useWhatsapp: () => ({ data: [] }),
  useTasks: () => ({ data: [] }),
}));

function platformUser(role: string): User {
  return {
    id: "dona",
    name: "Dona",
    email: "dona@dz23.com.br",
    role: role as AppRole,
    permissions: ["platform.admin", "platform.read"],
    isPlatformAdmin: true,
  };
}

function renderSidebar(user: User) {
  state.user = user;
  return render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <Sidebar />
    </MemoryRouter>,
  );
}

describe("Sidebar sem Admin Master (ADM-SEP)", () => {
  it.each(["platform_owner", "super_admin"])("para o papel %s, o menu comum não tem grupo nem links da plataforma", (role) => {
    renderSidebar(platformUser(role));
    const nav = screen.getByRole("navigation", { name: "Menu principal" });
    expect(within(nav).queryByText("Super Admin DZ23")).not.toBeInTheDocument();
    expect(within(nav).queryByText(/Dono da Plataforma/u)).not.toBeInTheDocument();
    const hrefs = within(nav).getAllByRole("link").map((link) => link.getAttribute("href") ?? "");
    expect(hrefs.some((href) => href.startsWith("/dashboard/administracao"))).toBe(false);
    expect(hrefs.some((href) => href.startsWith("/admin"))).toBe(false);
  });

  it("o seletor 'Ver como (dev)' não oferece papel de plataforma", () => {
    renderSidebar(platformUser("platform_owner"));
    const select = screen.getByLabelText("Ver como (dev)") as HTMLSelectElement;
    const options = [...select.options];
    expect(options.length).toBeGreaterThan(1);
    for (const option of options) {
      expect(["platform_owner", "super_admin"]).not.toContain(option.value);
      expect(option.textContent).not.toMatch(/Dono da Plataforma|Super Admin/u);
    }
  });
});
