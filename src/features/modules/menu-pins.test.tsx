import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { useAuthStore } from "@/stores/authStore";
import { fakeAccess } from "@/test/access";

import { LEGACY_PINS_KEY_PREFIX, parsePins, useMenuPins } from "./menu-pins";

const state = vi.hoisted(() => ({
  access: null as unknown,
  get: vi.fn(),
  update: vi.fn(),
  toastError: vi.fn(),
  toastMessage: vi.fn(),
}));

vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => state.access,
}));
vi.mock("@/services/company-settings.service", () => ({
  CompanySettingsApiClient: { get: state.get, update: state.update },
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: state.toastError, message: state.toastMessage, success: vi.fn() }) }));

function tenantOf(id: string): TenantContextValue {
  return { tenant: { company: { id } } as never, tenants: [], switchTenant: async () => undefined };
}

/** A sessão (o `/api/auth/me`) já traz `company.menuPinned`: é de lá que o hook lê. */
function seedSession(pins: Record<string, string[]>) {
  useAuthStore.setState({
    companies: Object.entries(pins).map(([id, menuPinned]) => ({
      id, name: id, slug: id, plan: "free", branding: { brandName: id, accent: "#2563eb" }, createdAt: null, businessBranch: null, menuPinned,
    })),
    tenant: null,
  } as never);
}

const pinsOf = (id = "empresa-a") => useAuthStore.getState().companies.find((company) => company.id === id)?.menuPinned;

function setup(companyId = "empresa-a") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  let current = companyId;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantOf(current)}>{children}</TenantContext.Provider>
    </QueryClientProvider>
  );
  const view = renderHook(() => useMenuPins(), { wrapper });
  return { ...view, client, switchTo: (id: string) => { current = id; view.rerender(); } };
}

const settingsOf = (menuPinned: string[]) => ({ tenantId: "t", companyId: "x", menuPinned });

beforeEach(() => {
  localStorage.clear();
  state.access = fakeAccess();
  state.get.mockReset();
  state.update.mockReset();
  state.toastError.mockReset();
  state.toastMessage.mockReset();
  seedSession({ "empresa-a": [] });
});

describe("FIX-TELAS3 item 4: itens fixados no menu vêm do /api/auth/me (company.menuPinned)", () => {
  it("lê menuPinned da empresa na sessão, ignora id que o registro não conhece e nunca consulta as configurações", async () => {
    seedSession({ "empresa-a": ["estoque", "modulo_fantasma", "caixa", "estoque"] });
    const { result } = setup();
    await waitFor(() => expect(result.current.pinned.size).toBe(2));
    expect([...result.current.pinned]).toEqual(["estoque", "caixa"]);
    expect(state.get).not.toHaveBeenCalled();
  });

  it("sem fixados gravados (lista vazia no /me) o menu não tem nada fixado", () => {
    const { result } = setup();
    expect(result.current.pinned.size).toBe(0);
  });

  it("fixar manda PATCH { menuPinned } e já aparece antes de o servidor responder (otimista)", async () => {
    seedSession({ "empresa-a": ["estoque"] });
    let release: (value: unknown) => void = () => undefined;
    state.update.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const { result } = setup();
    await waitFor(() => expect(result.current.pinned.has("estoque")).toBe(true));

    act(() => result.current.pin("caixa"));
    await waitFor(() => expect(result.current.pinned.has("caixa")).toBe(true));
    expect(state.update).toHaveBeenCalledWith("empresa-a", { menuPinned: ["estoque", "caixa"] });
    expect(pinsOf()).toEqual(["estoque", "caixa"]);
    await act(async () => release(settingsOf(["estoque", "caixa"])));
    expect([...result.current.pinned]).toEqual(["estoque", "caixa"]);
  });

  it("desafixar manda a lista sem o item", async () => {
    seedSession({ "empresa-a": ["estoque", "caixa"] });
    state.update.mockResolvedValue(settingsOf(["caixa"]));
    const { result } = setup();
    await waitFor(() => expect(result.current.pinned.size).toBe(2));
    act(() => result.current.unpin("estoque"));
    await waitFor(() => expect(state.update).toHaveBeenCalledWith("empresa-a", { menuPinned: ["caixa"] }));
    await waitFor(() => expect([...result.current.pinned]).toEqual(["caixa"]));
  });

  it("erro do servidor desfaz a escolha e avisa: 'Não deu para fixar agora'", async () => {
    seedSession({ "empresa-a": ["estoque"] });
    state.update.mockRejectedValue(new Error("falhou"));
    const { result } = setup();
    await waitFor(() => expect(result.current.pinned.has("estoque")).toBe(true));
    act(() => result.current.pin("caixa"));
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith("Não deu para fixar agora"));
    expect([...result.current.pinned]).toEqual(["estoque"]);
    expect(pinsOf()).toEqual(["estoque"]);
  });

  it("sem settings.edit: canEdit é falso, com a dica; fixar não chama o servidor", async () => {
    state.access = fakeAccess({ denyActions: [["settings", "edit"]] });
    seedSession({ "empresa-a": ["estoque"] });
    const { result } = setup();
    await waitFor(() => expect(result.current.pinned.has("estoque")).toBe(true));
    expect(result.current.canEdit).toBe(false);
    expect(result.current.editHint).toBe("Só quem edita as configurações da empresa fixa itens no menu.");
    act(() => result.current.pin("caixa"));
    expect(state.update).not.toHaveBeenCalled();
    expect(state.toastMessage).toHaveBeenCalledWith("Só quem edita as configurações da empresa fixa itens no menu.");
  });

  it("cada empresa vê só os seus fixados", async () => {
    seedSession({ "empresa-a": ["estoque"], "empresa-b": ["caixa"] });
    const { result, switchTo } = setup("empresa-a");
    await waitFor(() => expect([...result.current.pinned]).toEqual(["estoque"]));
    switchTo("empresa-b");
    await waitFor(() => expect([...result.current.pinned]).toEqual(["caixa"]));
  });

  it("depois de gravar, o cache das configurações (se a tela de Configurações já o carregou) acompanha", async () => {
    seedSession({ "empresa-a": [] });
    state.update.mockResolvedValue(settingsOf(["estoque"]));
    const { result, client } = setup();
    client.setQueryData(["company-settings", "empresa-a"], settingsOf([]));
    act(() => result.current.pin("estoque"));
    await waitFor(() => expect(client.getQueryData<{ menuPinned: string[] }>(["company-settings", "empresa-a"])?.menuPinned).toEqual(["estoque"]));
  });
});

describe("FIX-TELAS2 item 1: migração única do navegador para o servidor", () => {
  const key = `${LEGACY_PINS_KEY_PREFIX}empresa-a`;

  it("servidor vazio + itens no navegador + settings.edit: envia uma vez e apaga a chave local", async () => {
    localStorage.setItem(key, JSON.stringify(["estoque", "caixa", "fantasma"]));
    state.update.mockResolvedValue(settingsOf(["estoque", "caixa"]));
    const { result } = setup();
    await waitFor(() => expect(state.update).toHaveBeenCalledWith("empresa-a", { menuPinned: ["estoque", "caixa"] }));
    await waitFor(() => expect(localStorage.getItem(key)).toBeNull());
    await waitFor(() => expect([...result.current.pinned]).toEqual(["estoque", "caixa"]));
    expect(state.update).toHaveBeenCalledTimes(1);
  });

  it("sem settings.edit: não envia e não apaga (a escolha antiga fica para quem pode)", async () => {
    state.access = fakeAccess({ denyActions: [["settings", "edit"]] });
    localStorage.setItem(key, JSON.stringify(["estoque"]));
    const { result } = setup();
    await waitFor(() => expect(result.current.canEdit).toBe(false));
    expect(state.update).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).not.toBeNull();
    expect(result.current.pinned.size).toBe(0);
  });

  it("servidor já tem itens: o servidor vence, nada é enviado e a chave local velha é apagada", async () => {
    localStorage.setItem(key, JSON.stringify(["caixa"]));
    seedSession({ "empresa-a": ["estoque"] });
    const { result } = setup();
    await waitFor(() => expect(result.current.pinned.has("estoque")).toBe(true));
    await waitFor(() => expect(localStorage.getItem(key)).toBeNull());
    expect(state.update).not.toHaveBeenCalled();
  });

  it("se o envio da migração falha, a chave local fica (tenta de novo na próxima visita)", async () => {
    localStorage.setItem(key, JSON.stringify(["estoque"]));
    state.update.mockRejectedValue(new Error("falhou"));
    setup();
    await waitFor(() => expect(state.update).toHaveBeenCalled());
    expect(localStorage.getItem(key)).not.toBeNull();
  });
});

describe("parsePins", () => {
  it("aceita lista de texto e descarta lixo, repetidos e ids desconhecidos", () => {
    expect(parsePins(["estoque", "estoque", 7, "modulo_fantasma", "caixa"])).toEqual(["estoque", "caixa"]);
    expect(parsePins(undefined)).toEqual([]);
    expect(parsePins("não é lista")).toEqual([]);
  });
});
