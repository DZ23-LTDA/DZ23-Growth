import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { inboxState, setActive, toastError, loadThreads } = vi.hoisted(() => ({
  inboxState: {
    threads: [] as Array<{ id: string; status: string }>,
    loading: false,
    error: null as string | null,
    setActive: undefined as unknown,
    loadThreads: undefined as unknown,
  },
  setActive: vi.fn(),
  toastError: vi.fn(),
  loadThreads: vi.fn(async () => undefined),
}));

vi.mock("sonner", () => ({ toast: { error: toastError, success: vi.fn(), message: vi.fn() } }));
vi.mock("@/components/inbox/InboxConsole", () => ({ InboxConsole: () => <div>Console</div> }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
// F1-B7: a tela pede os números do atendimento da empresa atual (React Query + tenant).
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/config/runtime", () => ({ runtime: { USE_REST_API: true } }));
vi.mock("@/services/inbox-api-client", () => ({ InboxApiClient: { quality: () => new Promise(() => {}) } }));
vi.mock("@/stores/inboxStore", () => ({
  useInboxStore: (selector: (state: typeof inboxState) => unknown) => selector({ ...inboxState, setActive, loadThreads }),
}));
vi.mock("@/providers/useWorkspace", () => ({
  useWorkspace: () => ({ ready: true, preferences: {}, updatePreferences: vi.fn() }),
}));

import { InboxPage } from "./InboxPage";

const renderAt = (url: string) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter initialEntries={[url]}><InboxPage /></MemoryRouter></QueryClientProvider>);

describe("Atendimento abre a conversa achada na busca (F1-G3)", () => {
  beforeEach(() => {
    setActive.mockReset();
    toastError.mockReset();
    inboxState.threads = [{ id: "conv-1", status: "Aberta" }, { id: "conv-2", status: "Aberta" }];
    inboxState.loading = false;
    inboxState.error = null;
  });

  it("?registro=<id> seleciona a conversa", () => {
    renderAt("/dashboard/mensagens?registro=conv-2");
    expect(setActive).toHaveBeenCalledWith("conv-2");
  });

  it("espera a lista de conversas carregar antes de dizer que não achou", () => {
    inboxState.threads = [];
    inboxState.loading = true;
    renderAt("/dashboard/mensagens?registro=conv-2");
    expect(setActive).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });
});
