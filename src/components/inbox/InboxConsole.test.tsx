import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { InboxConsole } from "./InboxConsole";

const state = vi.hoisted(() => ({
  store: {
    threads: [] as Array<{ id: string }>,
    activeId: null as string | null,
    loading: false,
    error: null as string | null,
    partialError: null as string | null,
    loadThreads: vi.fn<(options?: { silent?: boolean }) => Promise<void>>(),
    setActive: vi.fn<(id: string | null) => void>(),
  },
}));

const authState = vi.hoisted(() => ({ loading: false, isAuthenticated: true }));
const accessState = vi.hoisted(() => ({ allowed: new Set<string>(["inbox:view", "inbox:create"]) }));

// PONTOS-W2: os nomes vêm da lista de pessoas da empresa no servidor (GET /api/users).
vi.mock("@/features/audit/useAuditActorNames", () => ({
  useAuditActorNames: () => ({ members: [{ id: "8a1f0000-0000-4000-8000-000000000002", name: "Carla Dias" }] }),
}));
// FIX-F7-W2B: quem pode receber a conversa vem de GET /api/inbox/v2/conversations/:id/assignees.
vi.mock("./useInboxAssignees", () => ({
  useInboxAssignees: () => ({ data: [], isPending: false, isError: false, refetch: vi.fn() }),
}));

vi.mock("@/features/access/useAccess", () => ({
  useAccess: () => ({
    can: (resource: string, action = "view") => accessState.allowed.has(`${resource}:${action}`),
    access: null,
    status: "ready",
  }),
}));

vi.mock("@/stores/inboxStore", () => ({
  useInboxStore: (selector: (value: typeof state.store) => unknown) => selector(state.store),
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => authState,
}));

vi.mock("@/components/inbox/ConversationList", () => ({
  ConversationList: ({ onSelect }: { onSelect: (id: string) => void }) => (
    <button type="button" onClick={() => onSelect("thread-1")}>Abrir conversa de teste</button>
  ),
}));

vi.mock("@/components/inbox/ConversationPanel", () => ({
  ConversationPanel: () => <div>Conteúdo da conversa</div>,
}));

vi.mock("@/components/inbox/CustomerContextPanel", () => ({
  CustomerContextPanel: () => <div>Dados do cliente</div>,
}));

vi.mock("@/components/whatsapp/NewConversationDialog", () => ({
  NewConversationDialog: ({ open, onCreated }: { open: boolean; onCreated: (id: string) => void }) => (
    open ? <button type="button" onClick={() => onCreated("thread-new")}>Confirmar nova conversa</button> : null
  ),
}));

describe("InboxConsole", () => {
  beforeEach(() => {
    state.store.threads = [];
    state.store.activeId = null;
    state.store.loading = false;
    state.store.error = null;
    state.store.partialError = null;
    state.store.loadThreads.mockReset();
    state.store.loadThreads.mockResolvedValue(undefined);
    state.store.setActive.mockReset();
    authState.loading = false;
    authState.isAuthenticated = true;
    accessState.allowed = new Set(["inbox:view", "inbox:create"]);
  });

  // F1-FIX6 item 10: o botão de criar só aparece para quem pode criar conversas (o servidor decide).
  it("hides 'Nova conversa' when the profile cannot create in the inbox", () => {
    accessState.allowed = new Set(["inbox:view"]);
    render(<MemoryRouter><InboxConsole /></MemoryRouter>);
    expect(screen.queryByRole("button", { name: "Nova conversa" })).not.toBeInTheDocument();

    state.store.threads = [{ id: "thread-1" }];
    state.store.activeId = "thread-1";
    render(<MemoryRouter><InboxConsole /></MemoryRouter>);
    expect(screen.queryByRole("button", { name: "Nova conversa" })).not.toBeInTheDocument();
  });

  // F1-FIX15 item 4: a administração do atendimento só aparece para quem pode configurar a empresa
  // (settings.edit) ou manter etiquetas e macros (inbox.create); nunca para quem só lê.
  it("hides the inbox administration from who can neither configure nor create", () => {
    state.store.threads = [{ id: "thread-1" }];
    state.store.activeId = "thread-1";
    accessState.allowed = new Set(["inbox:view"]);
    const { unmount } = render(<MemoryRouter><InboxConsole /></MemoryRouter>);
    expect(screen.queryByRole("button", { name: "Configurar atendimento" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Etiquetas e respostas rápidas" })).not.toBeInTheDocument();
    unmount();

    accessState.allowed = new Set(["inbox:view", "inbox:create"]);
    const second = render(<MemoryRouter><InboxConsole /></MemoryRouter>);
    expect(screen.queryByRole("button", { name: "Configurar atendimento" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Etiquetas e respostas rápidas" })).toBeVisible();
    second.unmount();

    accessState.allowed = new Set(["inbox:view", "settings:edit"]);
    render(<MemoryRouter><InboxConsole /></MemoryRouter>);
    expect(screen.getByRole("button", { name: "Configurar atendimento" })).toBeVisible();
  });

  it("waits for the persisted session refresh before loading conversations", async () => {
    authState.loading = true;
    const { rerender } = render(<MemoryRouter><InboxConsole /></MemoryRouter>);

    expect(state.store.loadThreads).not.toHaveBeenCalled();

    authState.loading = false;
    rerender(<MemoryRouter><InboxConsole /></MemoryRouter>);

    await waitFor(() => expect(state.store.loadThreads).toHaveBeenCalledTimes(1));
  });

  it("offers a real retry action after a loading failure", async () => {
    state.store.error = "Serviço temporariamente indisponível.";

    render(<MemoryRouter><InboxConsole /></MemoryRouter>);
    state.store.loadThreads.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Tentar novamente" }));

    await waitFor(() => expect(state.store.loadThreads).toHaveBeenCalledTimes(1));
  });

  it("guides an empty workspace to the WhatsApp setup", () => {
    render(<MemoryRouter><InboxConsole /></MemoryRouter>);

    expect(screen.getByRole("link", { name: "Configurar WhatsApp" })).toHaveAttribute(
      "href",
      "/dashboard/whatsapp",
    );
  });

  it("keeps stale conversations visible and identifies a partial refresh", () => {
    state.store.threads = [{ id: "thread-1" }];
    state.store.activeId = "thread-1";
    state.store.partialError = "Exibindo os últimos dados confirmados.";
    render(<MemoryRouter><InboxConsole /></MemoryRouter>);
    expect(screen.getByRole("status")).toHaveTextContent("últimos dados confirmados");
    expect(screen.getAllByRole("button", { name: "Abrir conversa de teste" }).length).toBeGreaterThan(0);
  });

  it("starts a new conversation from the unified inbox and opens it", async () => {
    render(<MemoryRouter><InboxConsole /></MemoryRouter>);

    fireEvent.click(screen.getByRole("button", { name: "Nova conversa" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar nova conversa" }));

    await waitFor(() => expect(state.store.loadThreads).toHaveBeenCalledWith({ silent: true }));
    expect(state.store.setActive).toHaveBeenCalledWith("thread-new");
  });

  it("refreshes conversations silently when the operator returns to the window", async () => {
    render(<MemoryRouter><InboxConsole /></MemoryRouter>);
    state.store.loadThreads.mockClear();

    fireEvent.focus(window);

    await waitFor(() => expect(state.store.loadThreads).toHaveBeenCalledWith({ silent: true }));
  });

  it("opens the selected conversation in the mobile conversation tab", () => {
    state.store.threads = [{ id: "thread-1" }];
    state.store.activeId = "thread-1";

    render(<MemoryRouter><InboxConsole /></MemoryRouter>);
    fireEvent.click(screen.getAllByRole("button", { name: "Abrir conversa de teste" })[0]);

    expect(state.store.setActive).toHaveBeenCalledWith("thread-1");
    expect(screen.getByRole("tab", { name: "Conversa" })).toHaveAttribute("data-state", "active");
  });

  it("keeps the desktop columns bounded to the viewport for internal scrolling", () => {
    state.store.threads = [{ id: "thread-1" }];
    state.store.activeId = "thread-1";

    const { container } = render(<MemoryRouter><InboxConsole /></MemoryRouter>);
    const desktopGrid = container.querySelector(".lg\\:grid");

    expect(desktopGrid).toHaveClass(
      "min-h-0",
      "overflow-hidden",
      "lg:h-[calc(100dvh-14rem)]",
      "lg:max-h-[44rem]",
    );
  });
});
