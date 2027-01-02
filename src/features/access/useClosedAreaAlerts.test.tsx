import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FakeAccessOptions } from "@/test/access";

import { ACCESS_PROFILES_ROUTE, useClosedAreaAlerts } from "./useClosedAreaAlerts";

const api = vi.hoisted(() => ({ list: vi.fn() }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("./useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});
vi.mock("@/services/access-profiles.service", () => ({ AccessProfilesApiClient: { list: api.list } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const profile = (id: string, resource: string, ownOnly: boolean) => ({ id, name: `Perfil ${id}`, presetKey: null, isSystem: false, memberCount: 1, grants: [{ resource, actions: ["view"], ownOnly }], scopes: { bankAccountIds: "all", costCenterIds: "all" } });
const mount = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderHook(() => useClosedAreaAlerts({ enabled: true }), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
};

beforeEach(() => { accessState.options = {}; api.list.mockReset(); });

describe("aviso de área que precisa de escolha", () => {
  it("um aviso por perfil com a marca antiga, com o caminho da tela; os outros perfis não avisam", async () => {
    api.list.mockResolvedValue([profile("a", "reconciliation", true), profile("b", "sales", true), profile("c", "reconciliation", false)]);
    const { result } = mount();
    await waitFor(() => expect(result.current.alerts).toHaveLength(1));
    expect(result.current.alerts[0]).toMatchObject({ id: "perfil-area-fechada:a", to: ACCESS_PROFILES_ROUTE });
    expect(result.current.alerts[0]!.detail).toContain("Conciliação bancária");
  });

  it("quem não administra perfis não recebe o aviso nem pede a lista", () => {
    accessState.options = { allow: ["sales"] };
    const { result } = mount();
    expect(result.current.alerts).toEqual([]);
    expect(api.list).not.toHaveBeenCalled();
  });
});
