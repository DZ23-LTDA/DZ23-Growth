import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import type { AccessProfileDto } from "@/services/access-profiles.service";

import { AccessProfilesPage } from "./AccessProfilesPage";

/*
 * F1-FIX7 item 8: só quem é dono vê a opção "Dono" no seletor de perfil da pessoa. O servidor já
 * nega a um administrador dar o perfil Dono; a tela não oferece o que vai falhar.
 */
const accessState = vi.hoisted(() => ({ isOwner: false }));
// T-O18-05: o guarda é da rota; `can` só decide se as contas e os centros de custo são pedidos (FIX-J2). Aqui nega tudo.
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => ({
    status: "ready",
    access: { profileId: "p", profileName: accessState.isOwner ? "Dono" : "Administrador", isOwner: accessState.isOwner, grants: [], scopes: { bankAccountIds: "all", costCenterIds: "all" } },
    can: () => false,
  }),
}));

const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  assignMember: vi.fn(),
  members: vi.fn(),
  costCenters: vi.fn(),
}));

vi.mock("@/services/access-profiles.service", () => ({
  AccessProfilesApiClient: {
    list: api.list,
    create: api.create,
    update: api.update,
    remove: api.remove,
    assignMember: api.assignMember,
  },
}));
vi.mock("@/services/team.service", () => ({ TeamApiClient: { list: api.members } }));
vi.mock("@/services/team-second-factor.service", () => ({ TeamSecondFactorApiClient: { policy: async () => ({ requiredForAll: false }), requests: async () => [] } }));
vi.mock("@/features/finance-settings/api", () => ({ listCostCenters: api.costCenters }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const dono: AccessProfileDto = {
  id: "p-dono", name: "Dono", presetKey: "dono", isSystem: true, memberCount: 1,
  grants: [], scopes: { bankAccountIds: "all", costCenterIds: "all" },
};
const vendedor: AccessProfileDto = {
  id: "p-vendedor", name: "Vendedor", presetKey: "vendedor", isSystem: true, memberCount: 2,
  grants: [
    { resource: "customers", actions: ["view", "create", "edit"], ownOnly: false },
    { resource: "sales", actions: ["view", "create", "edit"], ownOnly: true },
  ],
  scopes: { bankAccountIds: "all", costCenterIds: "all" },
};
const contador: AccessProfileDto = {
  id: "p-contador", name: "Contador", presetKey: "contador", isSystem: true, memberCount: 1,
  grants: [{ resource: "fiscal_setup", actions: ["view", "edit"], ownOnly: false }], scopes: { bankAccountIds: "all", costCenterIds: "all" },
};
const caixaAntigo: AccessProfileDto = {
  id: "p-caixa", name: "Caixa antigo", presetKey: null, isSystem: false, memberCount: 1,
  grants: [{ resource: "pos", actions: ["view"], ownOnly: false }],
  scopes: { bankAccountIds: "all", costCenterIds: "all" },
};

function conflict(serverCode: string, status = 409): ApiError {
  return new ApiError({ code: status === 403 ? "forbidden" : "conflict", httpStatus: status, message: "x", details: { serverCode } });
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <AccessProfilesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.list.mockResolvedValue([dono, vendedor, contador, caixaAntigo]);
  api.members.mockResolvedValue([
    { id: "u-ana", name: "Ana Souza", email: "ana@a.test", role: "Dono", status: "Ativo" },
    { id: "u-bruno", name: "Bruno Lima", email: "bruno@a.test", role: "Atendente", status: "Ativo" },
  ]);
  api.costCenters.mockResolvedValue([{ id: "cc-loja", name: "Loja" }]);
});

describe("seletor de perfil da pessoa: opção Dono (F1-FIX7)", () => {
  it("administrador (não dono) não vê as opções Dono e Contador; vê os outros perfis", async () => {
    accessState.isOwner = false;
    renderPage();
    const select = await screen.findByLabelText("Perfil de Ana Souza");
    const options = within(select).getAllByRole("option").map((option) => option.textContent);
    expect(options).not.toContain("Dono");
    expect(options).not.toContain("Contador");
    expect(screen.getByText("Só um dono da empresa dá ou tira o perfil Contador.")).toBeInTheDocument();
    expect(options).toEqual(expect.arrayContaining(["Vendedor", "Caixa antigo"]));
  });

  it("o dono vê as opções Dono e Contador", async () => {
    accessState.isOwner = true;
    renderPage();
    const select = await screen.findByLabelText("Perfil de Ana Souza");
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual(expect.arrayContaining(["Dono", "Contador"]));
    expect(screen.queryByText(/dá ou tira o perfil Contador/u)).toBeNull();
  });
});
