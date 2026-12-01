import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { updatePreferences, inboxState, workspaceState } = vi.hoisted(() => ({
  updatePreferences: vi.fn(),
  inboxState: { threads: [] as Array<{ status: string }>, loadThreads: async () => undefined },
  workspaceState: { ready: true, preferences: {} as Record<string, unknown> },
}));

vi.mock("@/components/inbox/InboxConsole", () => ({ InboxConsole: () => <div>Console</div> }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
// F1-B7: a tela pede os números do atendimento da empresa atual (React Query + tenant).
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/stores/inboxStore", () => ({ useInboxStore: (selector: (state: typeof inboxState) => unknown) => selector(inboxState) }));
vi.mock("@/providers/useWorkspace", () => ({
  useWorkspace: () => ({
    ready: workspaceState.ready,
    preferences: workspaceState.preferences,
    updatePreferences,
  }),
}));

import { InboxPage } from "./InboxPage";

const pendingLayout = {
  preferences: {
    showFavorites: true,
    showRecents: true,
    recentsLimit: 8,
    favoritesCollapsed: false,
    recentsCollapsed: false,
    initialOnboarding: {
      profileSavedAt: "2026-07-27T00:00:00.000Z",
      activationStatus: "conversation_pending",
      company: { name: "Empresa", segment: "", phone: "", site: "", cnpj: "", cep: "" },
      skill: "",
      attendance: "hibrido",
      hours: "09h-18h",
    },
  },
};

describe("InboxPage onboarding progress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inboxState.threads = [];
    workspaceState.ready = true;
    workspaceState.preferences = pendingLayout.preferences;
    updatePreferences.mockReset();
  });

  it("guides the user while the first real conversation has not arrived", async () => {
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><InboxPage /></MemoryRouter></QueryClientProvider>);
    expect(await screen.findByText("Última etapa: receba a primeira conversa")).toBeInTheDocument();
    expect(updatePreferences).not.toHaveBeenCalled();
  });

  it("persists completion when the first conversation appears", async () => {
    inboxState.threads = [{ status: "Aberta" }];
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><InboxPage /></MemoryRouter></QueryClientProvider>);
    await waitFor(() => expect(updatePreferences).toHaveBeenCalledWith(expect.objectContaining({
      initialOnboarding: expect.objectContaining({ activationStatus: "complete", completedAt: expect.any(String) }),
    })));
    await waitFor(() => expect(screen.queryByText("Última etapa: receba a primeira conversa")).not.toBeInTheDocument());
  });
});
