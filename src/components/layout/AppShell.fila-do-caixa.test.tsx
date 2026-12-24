import { act, render } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakePosService, setNavigatorOnline } from "@/features/pos/test-utils";
import { posLastShiftStorageKey } from "@/features/pos/storage-keys";
import type { FakeAccessOptions } from "@/test/access";

import { AppShell } from "./AppShell";

/*
 * J2-D16: vendeu sem internet, fechou o caixa e depois abriu OUTRA tela com internet: a fila sobe pelo shell, sem ninguém abrir o
 * caixa. Só em aparelho que já abriu turno nesta empresa; na tela do caixa quem cuida é a própria tela.
 */
const mocks = vi.hoisted(() => ({ access: {} as FakeAccessOptions, service: null as null | ReturnType<typeof import("@/features/pos/test-utils").fakePosService> }));
vi.mock("@/services/pos.service", () => ({
  get posService() {
    return mocks.service!.posService;
  },
}));
vi.mock("@/config/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/config/runtime")>();
  return { ...original, runtime: { ...original.runtime, USE_REST_API: true } };
});
vi.mock("@/components/layout/Topbar", () => ({ Topbar: () => null }));
vi.mock("@/components/layout/Sidebar", () => ({ Sidebar: () => null }));
vi.mock("@/components/layout/MobileNav", () => ({ MobileNav: () => null }));
vi.mock("@/components/system/OfflineBanner", () => ({ OfflineBanner: () => null }));
vi.mock("@/components/pwa/PwaInstallPrompt", () => ({ PwaInstallPrompt: () => null }));
vi.mock("@/components/system/CommandPalette", () => ({ CommandPalette: () => null }));
vi.mock("@/components/system/GlobalApiErrorBridge", () => ({ GlobalApiErrorBridge: () => null }));
vi.mock("@/hooks/useTrackRecent", () => ({ useTrackRecent: () => undefined }));
vi.mock("@/hooks/useMe", () => ({ useMe: () => undefined }));
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useWorkspaceModulesState: () => undefined }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { id: "u1" }, loading: false }) }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access) };
});

const open = (path: string) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes><Route element={<AppShell />}><Route path="*" element={<p>tela</p>} /></Route></Routes>
  </MemoryRouter>,
);
/** Tempo para o módulo do envio carregar sob demanda e a fila ser lida. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });

describe("AppShell — a fila do caixa sobe também de outra tela (J2-D16)", () => {
  const sync = () => mocks.service!.posService.syncOffline;
  beforeEach(() => {
    mocks.access = {};
    mocks.service = fakePosService();
    mocks.service.summary.pending = 1;
    sync().mockImplementation(async () => {
      mocks.service!.summary.pending = 0;
      return { accepted: 1, pending: 0, rejected: 0, stopped: null, retryInMs: null, synced: 1, at: "2026-12-23T12:00:00.000Z" };
    });
    window.localStorage.clear();
    window.localStorage.setItem(posLastShiftStorageKey("empresa-a", "terminal-1"), "turno-1");
    setNavigatorOnline(true);
  });
  afterEach(() => { setNavigatorOnline(true); window.localStorage.clear(); });

  it("em outra tela, com venda na fila: envia uma vez", async () => {
    open("/dashboard/vendas");
    await vi.waitFor(() => expect(sync()).toHaveBeenCalledTimes(1));
    await settle();
    expect(sync()).toHaveBeenCalledTimes(1);
  });

  it("aberta sem internet: envia quando ela volta", async () => {
    setNavigatorOnline(false);
    open("/dashboard/vendas");
    await settle();
    expect(sync()).not.toHaveBeenCalled();
    setNavigatorOnline(true);
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await vi.waitFor(() => expect(sync()).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["na tela do caixa (ela cuida da fila)", "/dashboard/caixa", {}, true],
    ["sem permissão de vender no caixa", "/dashboard/vendas", { denyActions: [["pos", "create"]] }, true],
    ["em aparelho que nunca abriu turno nesta empresa", "/dashboard/vendas", {}, false],
  ] as Array<[string, string, FakeAccessOptions, boolean]>)("não faz nada %s", async (_caso, path, access, usedHere) => {
    mocks.access = access;
    if (!usedHere) {
      window.localStorage.clear();
      window.localStorage.setItem(posLastShiftStorageKey("empresa-b", "terminal-1"), "turno-1");
    }
    open(path);
    await settle();
    expect(mocks.service!.posService.offline.summary).not.toHaveBeenCalled();
    expect(sync()).not.toHaveBeenCalled();
  });
});
