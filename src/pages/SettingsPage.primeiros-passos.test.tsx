/**
 * R-F6-77 (J2-D15): Configurações › Primeiros passos. O texto de quem não tem missão e o "Trazer de volta" existiam só no painel,
 * sem tela que os abrisse. Aqui monta a página que a ROTA entrega (registro de módulos), não o painel solto.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EffectiveAccess } from "../../backend/shared/src/access-control";
import type { MissionsResponse } from "@/app/modules/missions";
import { MODULE_REGISTRY } from "@/app/modules/registry";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { canAccess } from "@/features/access/useAccess";
import { expectNoAxeViolations } from "@/test/axe";

const state = vi.hoisted(() => ({ access: null as unknown, missions: null as unknown, posts: [] as string[], afterPost: null as unknown }));

vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...original, useAccess: () => ({
    access: state.access, status: "ready",
    can: (resource: Parameters<typeof canAccess>[1], action?: Parameters<typeof canAccess>[2]) => canAccess(state.access as EffectiveAccess, resource, action),
  }) };
});
vi.mock("@/lib/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api")>();
  return { ...original, api: { ...original.api,
    get: async (path: string) => {
      if (path === "/api/onboarding/missions") return { success: true, data: state.missions };
      if (path === "/api/demo-data") return { success: true, data: { loaded: false, records: 0, canManage: false } };
      throw new Error(`pedido inesperado: ${path}`);
    },
    post: async (path: string) => { state.posts.push(path); return { success: true, data: state.afterPost }; },
  } };
});

const access = (profileName: string, isOwner: boolean, grants: EffectiveAccess["grants"]): EffectiveAccess => ({
  profileId: `p-${profileName}`, profileName, isOwner, grants, scopes: { bankAccountIds: "all", costCenterIds: "all" },
});
const conferente = access("Conferente", false, [{ resource: "inventory", actions: ["view"], ownOnly: false }]);
const dono = access("Dono", true, []);
const tenant = { tenant: { company: { id: "empresa-a" } }, tenants: [], switchTenant: async () => undefined } as unknown as TenantContextValue;
const progress = (missions: MissionsResponse["missions"]): MissionsResponse => ({
  missions, done: missions.filter((item) => item.status === "feita").length, total: missions.filter((item) => item.status !== "dispensada").length,
});

async function openSettings(section: string) {
  const entry = MODULE_REGISTRY.find((item) => item.path === "/dashboard/configuracoes")!;
  expect(entry.access.everyMember).toBe(true);
  const { default: Page } = await entry.page!();
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TenantContext.Provider value={tenant}>
        <MemoryRouter initialEntries={[`/dashboard/configuracoes?section=${section}`]}><Page /></MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}
const NO_MISSION = "Os primeiros passos da empresa ficam com quem pode cadastrar e configurar. O seu perfil não tem nenhum para fazer.";

describe("Configurações › Primeiros passos (R-F6-77)", () => {
  beforeEach(() => { state.access = dono; state.missions = progress([]); state.posts = []; state.afterPost = null; });
  afterEach(cleanup);

  it("quem só vê o estoque acha a seção no menu, abre e lê por que não há missão para ele", async () => {
    state.access = conferente;
    const { container } = await openSettings("preferencias");
    const link = within(screen.getByRole("navigation")).getByRole("button", { name: "Primeiros passos" });
    await userEvent.click(link);
    expect(await screen.findByText(NO_MISSION)).toBeInTheDocument();
    expect(link).toHaveAttribute("aria-current", "page");
    expect(screen.queryByText("Sem permissão para ver esta tela")).not.toBeInTheDocument();
    expect(screen.queryByText(/0 de 0|Tudo pronto/u)).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  }, 60_000);

  it("quem concluiu tudo vê a missão dispensada e a traz de volta", async () => {
    state.missions = progress([{ id: "empresa", status: "feita" }, { id: "whatsapp", status: "dispensada" }]);
    state.afterPost = progress([{ id: "empresa", status: "feita" }, { id: "whatsapp", status: "a_fazer" }]);
    await openSettings("primeiros-passos");
    expect(await screen.findByText(/Tudo pronto!/u)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Mostrar dispensadas (1)" }));
    await userEvent.click(screen.getByRole("button", { name: "Trazer de volta: Conecte o WhatsApp da empresa" }));
    expect(state.posts).toEqual(["/api/onboarding/missions/whatsapp/restore"]);
    expect(await screen.findByText("1 de 2")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Conectar WhatsApp" })).toBeInTheDocument();
  });

  it("quem dispensou tudo não lê que concluiu nem '0 de 0', e pode trazer de volta", async () => {
    state.missions = progress([{ id: "empresa", status: "dispensada" }]);
    await openSettings("primeiros-passos");
    expect(await screen.findByText("Todos os primeiros passos foram dispensados.")).toBeInTheDocument();
    expect(screen.queryByText(/0 de 0|Tudo pronto/u)).not.toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mostrar dispensadas (1)" })).toBeInTheDocument();
  });

  it("o dono vê as missões com o progresso e os botões", async () => {
    state.missions = progress([{ id: "empresa", status: "feita" }, { id: "primeiro_cliente", status: "a_fazer" }]);
    await openSettings("primeiros-passos");
    expect(await screen.findByText("1 de 2")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Cadastrar cliente" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dispensar: Cadastre seu primeiro cliente" })).toBeInTheDocument();
  });
});
