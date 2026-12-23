import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { InboxThread } from "@/stores/inboxStore";

import { SofiaSuggestionsPanel } from "./SofiaSuggestionsPanel";

const analyze = vi.hoisted(() => vi.fn());
vi.mock("@/services/inbox-api-client", () => ({ InboxApiClient: { analyze } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => ({ "sofia-ai": true }) }));
vi.mock("@/features/parties/lookups", () => ({ usePartyClients: () => ({ data: [] }) }));
vi.mock("@/features/crm/lookups", () => ({ useOpportunityOptions: () => ({ data: [] }) }));
vi.mock("@/services/hooks", () => ({
  useCreateTask: () => ({ mutate: vi.fn() }), useFinance: () => ({ data: [] }), useKnowledgeBase: () => ({ data: [] }), useTasks: () => ({ data: [] }),
}));

const thread: InboxThread = {
  id: "t-1", customer: "Cliente SINTETICO", channel: "WhatsApp", priority: "Média", status: "Aberta", assignee: null, tags: [], unread: false,
  slaDueAt: "2099-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  messages: [{ id: "m-1", author: "customer", body: "Quero saber da entrega", at: "2026-01-01T00:00:00.000Z" }], notes: [],
};
const answer = { intent: "operations", urgency: "normal", sentiment: "neutral", summary: "Quero saber da entrega", suggestedReply: "Olá", action: "suggest", approvalRequired: false, reasonCode: "X", contextStatus: "available", contextReferences: [] };

function show() {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SofiaSuggestionsPanel thread={thread} /></QueryClientProvider>);
}

describe("etiquetas das sugestões da Sofia (PONTOS-W2)", () => {
  beforeEach(() => analyze.mockReset());

  it("aparecem em português simples", async () => {
    analyze.mockResolvedValue(answer);
    const { container } = show();
    expect(await screen.findByText("Pedido ou entrega")).toBeInTheDocument();
    expect(screen.getByText("Urgência normal")).toBeInTheDocument();
    expect(screen.getByText("Tom neutro")).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/operations|neutral/u);
  });

  it("valor que a tela não conhece não aparece cru", async () => {
    analyze.mockResolvedValue({ ...answer, intent: "logistics_v2", urgency: "p0", sentiment: "mixed" });
    const { container } = show();
    expect(await screen.findByText("Assunto não identificado")).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/logistics_v2|p0|mixed/u);
  });
});
