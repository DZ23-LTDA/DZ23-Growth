import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { OperationalIntelligencePage } from "./OperationalIntelligencePage";

const state = vi.hoisted(() => ({ actions: [] as Record<string, unknown>[], timeline: [] as Record<string, unknown>[], timelineCalls: [] as unknown[][] }));
vi.mock("@/services/operational-intelligence.service", () => ({
  operationalIntelligenceService: {
    nextBestActions: vi.fn(() => Promise.resolve(state.actions)),
    timeline: vi.fn((...args: unknown[]) => { state.timelineCalls.push(args); return Promise.resolve(state.timeline); }),
  },
}));

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter><OperationalIntelligencePage /></MemoryRouter></QueryClientProvider>);
}

describe("OperationalIntelligencePage", () => {
  it("shows evidence-backed actions and a unified Sofia/workspace timeline", async () => {
    state.actions = [{ id: "approval:1", kind: "approval", priority: "critical", title: "1 ação da Sofia aguarda decisão", explanation: "Revise antes da execução.", count: 1, href: "/dashboard/aprovacoes", requiresApproval: true }];
    state.timeline = [{ id: "event-1", source: "workspace", resource: "contacts", recordId: "contact-1", action: "updated", title: "Maria", status: "active", occurredAt: "2026-07-27T10:00:00Z" }];
    renderPage();
    expect(await screen.findByText("1 ação da Sofia aguarda decisão")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Resolver/ })).toHaveAttribute("href", "/dashboard/aprovacoes");
    expect(await screen.findByText("Maria")).toBeInTheDocument();
    expect(screen.getByText("Atualizado")).toBeInTheDocument();
  });

  it("does not invent recommendations when there are no operational signals", async () => {
    state.actions = [];
    state.timeline = [];
    renderPage();
    expect(await screen.findByText("Operação em dia")).toBeInTheDocument();
    expect(await screen.findByText("Nenhuma atividade registrada")).toBeInTheDocument();
  });

  it("queries a real entity timeline only after the user applies its record identifier", async () => {
    state.actions = [];
    state.timeline = [];
    state.timelineCalls = [];
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Operação em dia");

    await user.type(screen.getByRole("textbox", { name: "Identificador do registro" }), "contact-42");

    expect(state.timelineCalls.some((args) => JSON.stringify(args).includes("contact-42"))).toBe(false);
    await user.click(screen.getByRole("button", { name: "Filtrar linha do tempo" }));

    expect(await screen.findByText("Nenhum evento corresponde aos filtros desta empresa.")).toBeInTheDocument();
    expect(state.timelineCalls.at(-1)).toEqual([100, { recordId: "contact-42" }]);
  });
});
