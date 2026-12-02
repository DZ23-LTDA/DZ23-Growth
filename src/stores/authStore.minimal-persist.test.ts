import { afterEach, describe, expect, it } from "vitest";
import { useAuthStore } from "./authStore";

/**
 * F02-FIX4 item 2: o `localStorage` guarda só o que reabre a sessão (o id da sessão e a empresa
 * escolhida). Nome, e-mail, empresas, vínculos e acessos voltam pelo `/me` a cada abertura.
 */
const user = {
  id: "user-1",
  name: "Fulana de Tal",
  email: "fulana@empresa.test",
  role: "admin" as const,
  permissions: ["platform.read" as const],
};
const company = {
  id: "company-a",
  name: "Empresa Secreta Ltda",
  slug: "secreta",
  plan: "free" as const,
  branding: { brandName: "Secreta", accent: "#000000" },
  createdAt: "",
};
const tenant = {
  company,
  workspace: { id: "workspace-a", companyId: "company-a", name: "Secreta", slug: "secreta" },
  membership: { id: "membership-a", userId: "user-1", companyId: "company-a", workspaceId: "workspace-a", role: "admin" as const },
};

function persisted(): { state: Record<string, unknown>; version: number } | null {
  const raw = localStorage.getItem("dz23.auth");
  return raw ? (JSON.parse(raw) as { state: Record<string, unknown>; version: number }) : null;
}

describe("authStore — o que fica no navegador (F02-FIX4 item 2)", () => {
  afterEach(() => {
    useAuthStore.getState().clear();
    localStorage.clear();
  });

  it("persiste só o id da sessão e a empresa escolhida", () => {
    useAuthStore.getState().setSession({
      accessToken: "token-em-memoria",
      sessionId: "session-1",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      user,
      tenant,
      companies: [company],
      memberships: [tenant.membership],
      permissions: user.permissions,
      effectiveRole: "admin",
      onboardingRequired: false,
      nextRoute: null,
    });

    const saved = persisted();
    expect(saved?.state).toEqual({
      sessionId: "session-1",
      selectedTenantId: "workspace-a",
      selectedCompanyId: "company-a",
    });
    const serialized = localStorage.getItem("dz23.auth") ?? "";
    for (const leaked of ["Fulana", "fulana@empresa.test", "Empresa Secreta", "membership-a", "platform.read", "token-em-memoria"]) {
      expect(serialized).not.toContain(leaked);
    }
  });

  it("descarta nome, e-mail, empresas e acessos salvos por versões antigas, mantendo a sessão", async () => {
    localStorage.setItem(
      "dz23.auth",
      JSON.stringify({
        state: {
          sessionId: "session-antiga",
          selectedCompanyId: "company-a",
          selectedTenantId: "workspace-a",
          user,
          tenant,
          companies: [company],
          memberships: [tenant.membership],
          permissions: user.permissions,
          effectiveRole: "admin",
        },
        version: 3,
      }),
    );

    await useAuthStore.persist.rehydrate();

    const state = useAuthStore.getState();
    expect(state.sessionId).toBe("session-antiga");
    expect(state.selectedCompanyId).toBe("company-a");
    expect(state.user).toBeNull();
    expect(state.tenant).toBeNull();
    expect(state.companies).toEqual([]);
    expect(state.memberships).toEqual([]);
    expect(state.permissions).toEqual([]);
    const serialized = localStorage.getItem("dz23.auth") ?? "";
    expect(serialized).not.toContain("fulana@empresa.test");
    expect(serialized).not.toContain("Empresa Secreta");
  });

  it("clear() apaga a chave do navegador", () => {
    useAuthStore.getState().setSession({ sessionId: "session-1", user, tenant, companies: [company] });
    expect(localStorage.getItem("dz23.auth")).not.toBeNull();

    useAuthStore.getState().clear();

    expect(localStorage.getItem("dz23.auth")).toBeNull();
  });
});
