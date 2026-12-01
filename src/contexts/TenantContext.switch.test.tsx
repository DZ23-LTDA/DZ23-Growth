import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { useTenant } from "@/hooks/useTenant";
import { queryClient } from "@/lib/query-client";
import { registerTenantStore, setActiveTenantId, tenantStorage } from "@/lib/tenantStorage";
import { useAuthStore } from "@/stores/authStore";
import type { Company, Membership, Tenant } from "@/types/tenant";

import { TenantProvider } from "./TenantContext";

vi.mock("@/config/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/config/runtime")>();
  return { ...original, runtime: { ...original.runtime, USE_REST_API: true, API_MODE: "api" } };
});

const switchCompany = vi.fn();
vi.mock("@/services/auth/company-session-api-client", () => ({
  CompanySessionApiClient: { switchCompany: (companyId: string) => switchCompany(companyId) },
}));

/* -------------------------------------------------------------------------- */
/* Duas empresas do mesmo login                                               */
/* -------------------------------------------------------------------------- */

const companyA: Company = {
  id: "empresa-a",
  name: "Alfa Comércio",
  slug: "alfa",
  plan: "growth",
  branding: { brandName: "Alfa Comércio", accent: "#2563eb" },
  createdAt: null,
};
const companyB: Company = {
  id: "empresa-b",
  name: "Beta Serviços",
  slug: "beta",
  plan: "growth",
  branding: { brandName: "Beta Serviços", accent: "#2563eb" },
  createdAt: null,
};
const membershipA: Membership = { id: "m-a", userId: "u1", companyId: "empresa-a", workspaceId: "w-a", role: "owner" };
const membershipB: Membership = { id: "m-b", userId: "u1", companyId: "empresa-b", workspaceId: "w-b", role: "owner" };
const tenantA: Tenant = {
  company: companyA,
  workspace: { id: "w-a", companyId: "empresa-a", name: "Alfa", slug: "alfa" },
  membership: membershipA,
};

/** Corpo que `POST /api/auth/session/company` devolve (E1): o `/me` da B + token novo. */
function meBodyForB() {
  return {
    user: { userId: "u1", name: "Dona", status: "active" },
    tenant: { tenantId: "t1" },
    // O servidor ordena por nome: a A continua primeiro mesmo com a sessão na B.
    companies: [
      { id: "empresa-a", companyId: "empresa-a", tenantId: "t1", name: "Alfa Comércio", businessBranch: "comercio", role: "company_owner", profileName: null },
      { id: "empresa-b", companyId: "empresa-b", tenantId: "t1", name: "Beta Serviços", businessBranch: "servicos", role: "company_owner", profileName: null },
    ],
    activeCompanyId: "empresa-b",
    access: {
      profileId: "perfil-b",
      profileName: "Atendente",
      isOwner: false,
      grants: [{ resource: "inbox", actions: ["view"], ownOnly: false }],
      scopes: { bankAccountIds: "all", costCenterIds: "all" },
    },
    memberships: { tenantRole: "tenant_owner", companyRole: "company_owner", status: "active", roles: [] },
    permissions: [],
    effectiveRole: "tenant_owner",
    currentSession: { sessionId: "sess-b" },
    onboardingRequired: false,
    nextRoute: null,
    accessToken: "token-b",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    sessionId: "sess-b",
  };
}

/* -------------------------------------------------------------------------- */
/* Uma "tela" que mostra lista do servidor, store por empresa e painel aberto  */
/* -------------------------------------------------------------------------- */

interface DraftState {
  items: string[];
}

let useDraftStore: ReturnType<typeof createDraftStore>;
let storeSeq = 0;
function createDraftStore() {
  storeSeq += 1;
  const store = create<DraftState>()(
    persist(() => ({ items: [] as string[] }), { name: `e2_rascunhos_${storeSeq}`, storage: tenantStorage }),
  );
  registerTenantStore(store);
  return { store, name: `e2_rascunhos_${storeSeq}` };
}

/** Lista "do servidor": o que volta depende do token da sessão, como no backend. */
const contactsByToken: Record<string, () => Promise<string[]>> = {};
function fetchContacts(): Promise<string[]> {
  const token = useAuthStore.getState().accessToken ?? "";
  const fn = contactsByToken[token];
  return fn ? fn() : Promise.resolve([]);
}

const renders: string[] = [];

function Screen() {
  const { tenant, switchTenant } = useTenant();
  const contacts = useQuery({ queryKey: ["contacts"], queryFn: fetchContacts });
  const drafts = useDraftStore.store((s) => s.items);
  const [panelOpen, setPanelOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const names = contacts.data ?? [];
  renders.push(`${tenant.company.name} | ${names.join(", ")} | ${drafts.join(", ")} | ${panelOpen ? "painel" : ""}`);

  return (
    <div>
      <p data-testid="empresa">{tenant.company.name}</p>
      <ul aria-label="Clientes">
        {names.map((name) => (
          <li key={name}>{name}</li>
        ))}
      </ul>
      <p data-testid="rascunhos">{drafts.join(", ")}</p>
      <button type="button" onClick={() => setPanelOpen(true)}>
        Abrir painel
      </button>
      {panelOpen ? <div role="dialog" aria-label="Detalhes">Cliente Alfa Um em detalhe</div> : null}
      <button
        type="button"
        onClick={() => {
          switchTenant("empresa-b").catch((reason: unknown) => setError(String((reason as Error).message)));
        }}
      >
        Trocar para B
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}

function renderApp(navigateAfterSwitch = vi.fn()) {
  render(
    <QueryClientProvider client={queryClient}>
      <TenantProvider navigateAfterSwitch={navigateAfterSwitch}>
        <Screen />
      </TenantProvider>
    </QueryClientProvider>,
  );
  return navigateAfterSwitch;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  renders.length = 0;
  queryClient.clear();
  switchCompany.mockReset();
  for (const key of Object.keys(contactsByToken)) delete contactsByToken[key];

  setActiveTenantId("empresa-a");
  // Rascunho guardado de cada empresa (a B também já tinha o seu).
  const nextName = `e2_rascunhos_${storeSeq + 1}`;
  localStorage.setItem(`${nextName}::empresa-a`, JSON.stringify({ state: { items: ["Rascunho Alfa"] }, version: 0 }));
  localStorage.setItem(`${nextName}::empresa-b`, JSON.stringify({ state: { items: ["Rascunho Beta"] }, version: 0 }));
  useDraftStore = createDraftStore();

  useAuthStore.setState({
    accessToken: "token-a",
    sessionId: "sess-a",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    user: { id: "u1", name: "Dona", email: "dona@teste.local", role: "admin", permissions: [] },
    tenant: tenantA,
    companies: [companyA, companyB],
    memberships: [membershipA, membershipB],
    selectedCompanyId: "empresa-a",
    selectedTenantId: "w-a",
    ready: true,
  });
});

afterEach(() => {
  queryClient.clear();
});

describe("TenantProvider — troca de empresa sem resíduo (F1-E2)", () => {
  it("depois da troca nenhum dado da empresa A aparece em nenhum render, nem no primeiro", async () => {
    contactsByToken["token-a"] = () => Promise.resolve(["Cliente Alfa Um", "Cliente Alfa Dois"]);
    contactsByToken["token-b"] = () => Promise.resolve(["Cliente Beta Um"]);
    switchCompany.mockResolvedValue(meBodyForB());
    const navigate = renderApp();
    const user = userEvent.setup();

    expect(await screen.findByText("Cliente Alfa Um")).toBeInTheDocument();
    expect(screen.getByTestId("rascunhos")).toHaveTextContent("Rascunho Alfa");
    await user.click(screen.getByRole("button", { name: "Abrir painel" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    const before = renders.length;
    await user.click(screen.getByRole("button", { name: "Trocar para B" }));

    expect(await screen.findByText("Cliente Beta Um")).toBeInTheDocument();
    expect(screen.getByTestId("empresa")).toHaveTextContent("Beta Serviços");
    expect(screen.getByTestId("rascunhos")).toHaveTextContent("Rascunho Beta");

    // Todo render da B — inclusive o primeiro — sem nada da A.
    const afterSwitch = renders.slice(before).filter((line) => line.startsWith("Beta Serviços"));
    expect(afterSwitch.length).toBeGreaterThan(0);
    for (const line of afterSwitch) expect(line).not.toMatch(/Alfa|painel/u);
    expect(document.body.textContent).not.toMatch(/Alfa/u);

    // Diálogo/painel aberto na A foi fechado; foi para o Início.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(navigate).toHaveBeenCalledWith("/dashboard");

    // Sessão reemitida no servidor (E1) e adotada no navegador.
    expect(switchCompany).toHaveBeenCalledWith("empresa-b");
    const auth = useAuthStore.getState();
    expect(auth.accessToken).toBe("token-b");
    expect(auth.sessionId).toBe("sess-b");
    expect(auth.selectedCompanyId).toBe("empresa-b");
    expect(auth.tenant?.company.id).toBe("empresa-b");

    // O rascunho da B continua guardado e o da A não vazou para a chave da B.
    const savedB = localStorage.getItem(`${useDraftStore.name}::empresa-b`) ?? "";
    expect(savedB).toContain("Rascunho Beta");
    expect(savedB).not.toContain("Alfa");
  });

  it("o acesso da empresa A não fica valendo na B: chega o da B junto com a sessão (F1-C5)", async () => {
    useAuthStore.setState({
      access: { profileId: "perfil-a", profileName: "Dono", isOwner: true, grants: [], scopes: { bankAccountIds: "all", costCenterIds: "all" } },
      accessCompanyId: "empresa-a",
    });
    switchCompany.mockResolvedValue(meBodyForB());
    renderApp();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Trocar para B" }));
    expect(await screen.findByText("Beta Serviços")).toBeInTheDocument();

    const auth = useAuthStore.getState();
    expect(auth.access?.profileName).toBe("Atendente");
    expect(auth.access?.isOwner).toBe(false);
    expect(auth.accessCompanyId).toBe("empresa-b");
  });

  it("resposta da empresa A que chega depois da troca não aparece na B", async () => {
    const lateA = deferred<string[]>();
    contactsByToken["token-a"] = () => lateA.promise;
    contactsByToken["token-b"] = () => Promise.resolve(["Cliente Beta Um"]);
    switchCompany.mockResolvedValue(meBodyForB());
    renderApp();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Trocar para B" }));
    expect(await screen.findByText("Cliente Beta Um")).toBeInTheDocument();

    await act(async () => {
      lateA.resolve(["Cliente Alfa Atrasado"]);
      await lateA.promise;
    });

    expect(screen.queryByText("Cliente Alfa Atrasado")).not.toBeInTheDocument();
    expect(queryClient.getQueryData(["contacts"])).toEqual(["Cliente Beta Um"]);
  });

  it("enquanto o servidor responde, a tela não mistura empresas e mostra que está trocando", async () => {
    contactsByToken["token-a"] = () => Promise.resolve(["Cliente Alfa Um"]);
    contactsByToken["token-b"] = () => Promise.resolve(["Cliente Beta Um"]);
    const server = deferred<ReturnType<typeof meBodyForB>>();
    switchCompany.mockReturnValue(server.promise);
    renderApp();
    const user = userEvent.setup();
    expect(await screen.findByText("Cliente Alfa Um")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Trocar para B" }));
    expect(screen.getByRole("status")).toHaveTextContent(/Trocando para Beta Serviços/u);
    // Ninguém renderiza "Beta" com dados da A enquanto espera.
    expect(renders.some((line) => line.startsWith("Beta Serviços") && line.includes("Alfa"))).toBe(false);

    await act(async () => {
      server.resolve(meBodyForB());
      await server.promise;
    });
    expect(await screen.findByText("Cliente Beta Um")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("se o servidor recusa a troca, continua na A, sem limpar nada, e o erro chega a quem pediu", async () => {
    contactsByToken["token-a"] = () => Promise.resolve(["Cliente Alfa Um"]);
    switchCompany.mockRejectedValue(new Error("Você não tem acesso ativo a esta empresa."));
    const navigate = renderApp();
    const user = userEvent.setup();
    expect(await screen.findByText("Cliente Alfa Um")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Trocar para B" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Você não tem acesso ativo a esta empresa.");
    expect(screen.getByTestId("empresa")).toHaveTextContent("Alfa Comércio");
    expect(screen.getByText("Cliente Alfa Um")).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
    expect(useAuthStore.getState().accessToken).toBe("token-a");
    expect(useAuthStore.getState().selectedCompanyId).toBe("empresa-a");
  });

  it("escolher a empresa em que já está não chama o servidor", async () => {
    let tenantApi: ReturnType<typeof useTenant> | null = null;
    function Capture() {
      tenantApi = useTenant();
      return null;
    }
    render(
      <QueryClientProvider client={queryClient}>
        <TenantProvider navigateAfterSwitch={vi.fn()}>
          <Capture />
        </TenantProvider>
      </QueryClientProvider>,
    );
    await act(async () => {
      await tenantApi!.switchTenant("empresa-a");
    });
    expect(switchCompany).not.toHaveBeenCalled();
    await waitFor(() => expect(useAuthStore.getState().selectedCompanyId).toBe("empresa-a"));
  });
});
