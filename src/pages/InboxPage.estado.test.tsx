import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";

/**
 * Estado da tela de Atendimento.
 * - F1-FIX9: depende da lista de conversas; os números de qualidade são um bloco auxiliar.
 * - F1-FIX12 item 6 (auditoria Codex do FIX9): a tela fazia uma 2ª consulta das conversas, além da
 *   carga da caixa (store) — 2 GETs por abertura — e, se só essa consulta falhasse, trocava a caixa
 *   inteira pela tela de erro mesmo com conversas na store. Agora a store é a fonte única: um GET
 *   por abertura, erro passageiro não tira a caixa, e "sem permissão" vem da própria carga.
 *
 * Store REAL; a caixa falsa faz o que a de verdade faz ao montar (pede a carga, salvo
 * `initialLoad={false}`).
 */
const api = vi.hoisted(() => ({
  listThreads: vi.fn(),
  quality: vi.fn(),
}));

vi.mock("@/components/inbox/InboxConsole", async () => {
  const { useInboxStore } = await import("@/stores/inboxStore");
  return {
    // Igual à caixa de verdade: só pede a carga ao montar quando `initialLoad` não é falso.
    InboxConsole: ({ initialLoad = true }: { initialLoad?: boolean }) => {
      const loadThreads = useInboxStore((s) => s.loadThreads);
      useEffect(() => { if (initialLoad) void loadThreads(); }, [initialLoad, loadThreads]);
      return <div>Console das conversas</div>;
    },
  };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/config/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/config/runtime")>();
  return { ...original, runtime: { ...original.runtime, USE_REST_API: true } };
});
vi.mock("@/services/inbox-api-client", () => ({ InboxApiClient: api }));
vi.mock("@/providers/useWorkspace", () => ({ useWorkspace: () => ({ ready: true, preferences: {}, updatePreferences: vi.fn() }) }));

import { useInboxStore } from "@/stores/inboxStore";
import { InboxPage } from "./InboxPage";

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter><InboxPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

const thread = { id: "c1", customer: "Joana", status: "Aberta", channel: "WhatsApp", priority: "Média", messages: [], tags: [], updatedAt: new Date().toISOString() };

describe("Atendimento: estado pela carga única das conversas (F1-FIX9/F1-FIX12)", () => {
  beforeEach(() => {
    api.listThreads.mockReset();
    api.quality.mockReset();
    useInboxStore.setState({ threads: [], activeId: null, loading: false, error: null, partialError: null, forbidden: false });
  });

  it("uma abertura faz UM pedido das conversas (sem consulta duplicada)", async () => {
    api.listThreads.mockResolvedValue([thread]);
    api.quality.mockResolvedValue({ volume: 0, resolved: 0, slaBreaches: 0 });
    renderPage();

    expect(await screen.findByText("Console das conversas")).toBeInTheDocument();
    await waitFor(() => expect(useInboxStore.getState().threads).toHaveLength(1));
    expect(api.listThreads).toHaveBeenCalledTimes(1);
  });

  it("qualidade falhando deixa a caixa na tela e marca só o bloco de qualidade", async () => {
    api.listThreads.mockResolvedValue([thread]);
    api.quality.mockRejectedValue(new ApiError({ code: "server", httpStatus: 500, message: "falhou" }));
    renderPage();

    expect(await screen.findByText("Console das conversas")).toBeInTheDocument();
    expect(await screen.findByText(/indicadores de qualidade indisponíveis/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^tentar de novo$/i })).not.toBeInTheDocument();
  });

  it("lista de conversas negada (403): tela sem permissão, sem a caixa", async () => {
    api.listThreads.mockRejectedValue(new ApiError({ code: "forbidden", httpStatus: 403, message: "negado" }));
    api.quality.mockResolvedValue({ volume: 3, resolved: 1, slaBreaches: 0 });
    renderPage();

    expect(await screen.findByText(/peça acesso a quem administra a empresa/i)).toBeInTheDocument();
    expect(screen.queryByText("Console das conversas")).not.toBeInTheDocument();
    expect(api.listThreads).toHaveBeenCalledTimes(1);
  });

  it("falha passageira com conversas já na store: a caixa continua (não vira tela de erro)", async () => {
    useInboxStore.setState({ threads: [thread as never] });
    api.listThreads.mockRejectedValue(new ApiError({ code: "server", httpStatus: 500, message: "fora" }));
    api.quality.mockResolvedValue({ volume: 0, resolved: 0, slaBreaches: 0 });
    renderPage();

    await waitFor(() => expect(api.listThreads).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Console das conversas")).toBeInTheDocument();
    expect(screen.queryByText("Não foi possível carregar")).not.toBeInTheDocument();
  });

  it("lista vazia: explica e mantém a caixa para começar uma conversa", async () => {
    api.listThreads.mockResolvedValue([]);
    api.quality.mockResolvedValue({ volume: 0, resolved: 0, slaBreaches: 0 });
    renderPage();

    expect(await screen.findByText("Nenhuma conversa ainda")).toBeInTheDocument();
    expect(screen.getByText("Console das conversas")).toBeInTheDocument();
    expect(api.listThreads).toHaveBeenCalledTimes(1);
  });
});
