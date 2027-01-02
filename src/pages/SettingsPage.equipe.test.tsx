/** PEND-331: Configurações › Equipe na tabela do computador. Só o dono dá, tira ou devolve o acesso do Contador (o servidor recusa aos outros). */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EffectiveAccess } from "../../backend/shared/src/access-control";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { canAccess } from "@/features/access/useAccess";

const state = vi.hoisted(() => ({ access: null as unknown, members: [] as unknown[] }));

vi.mock("@/config/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/config/runtime")>();
  return { ...original, runtime: { ...original.runtime, USE_REST_API: true } };
});
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...original, useAccess: () => ({
    access: state.access, status: "ready",
    can: (resource: Parameters<typeof canAccess>[1], action?: Parameters<typeof canAccess>[2]) => canAccess(state.access as EffectiveAccess, resource, action),
  }) };
});
vi.mock("@/services/team.service", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/team.service")>();
  return { ...original, TeamApiClient: { ...original.TeamApiClient, list: async () => state.members } };
});

const { SettingsPage } = await import("./SettingsPage");

const access = (isOwner: boolean): EffectiveAccess => ({ profileId: "p", profileName: isOwner ? "Dono" : "Administrador", isOwner,
  grants: [{ resource: "settings", actions: ["view", "create", "edit", "delete"], ownOnly: false }] as EffectiveAccess["grants"], scopes: { bankAccountIds: "all", costCenterIds: "all" } });
const tenant = { tenant: { company: { id: "empresa-a" } }, tenants: [], switchTenant: async () => undefined } as unknown as TenantContextValue;
const member = (name: string, role: string, status: string) => ({ id: name, name, email: `${name.toLowerCase()}@example.com`, role, status });

async function rows(isOwner: boolean) {
  state.access = access(isOwner);
  state.members = [member("Bia", "Contador", "Bloqueado"), member("Caio", "Contador", "Ativo"), member("Duda", "Atendente", "Bloqueado")];
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TenantContext.Provider value={tenant}><MemoryRouter initialEntries={["/dashboard/configuracoes?section=equipe"]}><SettingsPage /></MemoryRouter></TenantContext.Provider>
    </QueryClientProvider>,
  );
  const table = within(await screen.findByTestId("settings-team-desktop-table"));
  await table.findByText("Bia");
  return (name: string) => within(table.getByText(name).closest("tr")!).getAllByRole("combobox").map((field) => !field.hasAttribute("disabled") && !field.hasAttribute("data-disabled"));
}

describe("Configurações › Equipe no computador", () => {
  afterEach(cleanup);

  it("quem não é o dono não muda o papel do contador nem desbloqueia, mas bloqueia e mexe nos outros", async () => {
    const enabled = await rows(false);
    expect(enabled("Bia"), "bloqueado: papel e status").toEqual([false, false]);
    expect(enabled("Caio"), "ativo: papel e status").toEqual([false, true]);
    expect(enabled("Duda")).toEqual([true, true]);
  }, 60_000);

  it("o dono muda o papel e devolve o acesso", async () => {
    const enabled = await rows(true);
    for (const name of ["Bia", "Caio", "Duda"]) expect(enabled(name), name).toEqual([true, true]);
  }, 60_000);
});
