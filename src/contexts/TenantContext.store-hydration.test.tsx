import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTenant } from "@/hooks/useTenant";
import { getActiveTenantId, setActiveTenantId } from "@/lib/tenantStorage";
import { useAuthStore } from "@/stores/authStore";
import type { Tenant } from "@/types/tenant";

import { TenantProvider } from "./TenantContext";

vi.mock("@/config/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/config/runtime")>();
  return { ...original, runtime: { ...original.runtime, USE_REST_API: true, API_MODE: "api" } };
});

const tenantA: Tenant = {
  company: {
    id: "empresa-a",
    name: "Alfa Comércio",
    slug: "alfa",
    plan: "growth",
    branding: { brandName: "Alfa Comércio", accent: "#2563eb" },
    createdAt: null,
  },
  workspace: { id: "w-a", companyId: "empresa-a", name: "Alfa", slug: "alfa" },
  membership: { id: "m-a", userId: "u1", companyId: "empresa-a", workspaceId: "w-a", role: "owner" },
};

/**
 * F02-FIX4 item 2: a empresa não fica mais salva no `dz23.auth`, então ao abrir o app o
 * TenantProvider nasce sem empresa e só a conhece quando o `/me` responde. As stores por empresa
 * precisam ir para a empresa da sessão nesse momento (antes, só a montagem fazia isso).
 */
describe("TenantProvider — stores por empresa seguem a empresa que o /me confirmou", () => {
  beforeEach(() => {
    localStorage.clear();
    useAuthStore.getState().clear();
    setActiveTenantId("outra-empresa");
  });

  afterEach(() => {
    // Desmonta antes de limpar a sessão: a limpeza mexe no estado do provider.
    cleanup();
    useAuthStore.getState().clear();
  });

  it("aponta as stores para a empresa da sessão quando ela chega depois da montagem", async () => {
    render(
      <TenantProvider navigateAfterSwitch={() => undefined}>
        <div />
      </TenantProvider>,
    );
    expect(getActiveTenantId()).toBe("outra-empresa");

    await act(async () => {
      useAuthStore.getState().setSession({ tenant: tenantA, companies: [tenantA.company], memberships: [tenantA.membership] });
    });

    expect(getActiveTenantId()).toBe("empresa-a");
  });

  // FECHO-W7: a tela era desenhada uma vez com a sessão já aberta e a empresa ainda vazia; cada leitura da moldura saía com a
  // chave vazia e de novo com a empresa certa (7 pedidos a mais em toda recarga).
  it("com a sessão aberta, a tela nunca vê a empresa vazia e cada leitura sai uma vez só", async () => {
    const read = vi.fn(async (companyId: string) => `lista de ${companyId}`);
    function Shell() {
      const signedIn = useAuthStore((state) => Boolean(state.tenant));
      const companyId = useTenant().tenant.company.id;
      useQuery({ queryKey: ["moldura", companyId], queryFn: () => read(companyId), enabled: signedIn });
      return null;
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TenantProvider navigateAfterSwitch={() => undefined}><Shell /></TenantProvider>
      </QueryClientProvider>,
    );
    await act(async () => {
      useAuthStore.getState().setSession({ tenant: tenantA, companies: [tenantA.company], memberships: [tenantA.membership] });
    });
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(read.mock.calls).toEqual([["empresa-a"]]);
  });
});
