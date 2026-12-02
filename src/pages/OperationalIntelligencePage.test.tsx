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
    state.timeline = [{ id: "event-1", source: "workspace", resource: "tasks", recordId: "task-1", action: "updated", title: "Maria", status: "active", occurredAt: "2026-07-27T10:00:00Z" }];
    renderPage();
    expect(await screen.findByText("1 ação da Sofia aguarda decisão")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Resolver/ })).toHaveAttribute("href", "/dashboard/aprovacoes");
    expect(await screen.findByText("Maria")).toBeInTheDocument();
    expect(screen.getByText("Atualizado")).toBeInTheDocument();
  });

  it("F2-I2: rotula em pt-BR os eventos de vendas e do funil e mostra a direção do financeiro", async () => {
    state.actions = [{ id: "contract:2", kind: "contract", priority: "medium", title: "2 contratos em rascunho aguardam ativação", explanation: "Ative.", count: 2, href: "/dashboard/vendas?aba=contratos", requiresApproval: true }];
    state.timeline = [
      { id: "sales:e1", source: "workspace", resource: "sales", recordId: "sale-1", action: "sales.created", title: "Venda nº 12", status: "confirmada", ownerId: "vendedor-1", occurredAt: "2026-12-02T10:04:00Z" },
      { id: "sales:e2", source: "workspace", resource: "sales", recordId: "sale-1", action: "sales.status_changed", title: "Venda nº 12", status: "cancelada", ownerId: "vendedor-1", occurredAt: "2026-12-02T10:03:00Z" },
      { id: "opportunity:h1", source: "workspace", resource: "opportunities", recordId: "opp-1", action: "opportunity.created", title: "Minha oportunidade", status: "aberta", ownerId: "vendedor-1", occurredAt: "2026-12-02T10:02:00Z" },
      { id: "opportunity:h2", source: "workspace", resource: "opportunities", recordId: "opp-1", action: "opportunity.stage_changed", title: "Minha oportunidade", status: "ganha", ownerId: "vendedor-1", occurredAt: "2026-12-02T10:01:00Z" },
      { id: "finance-1", source: "workspace", resource: "finance", recordId: "title-1", action: "updated", title: "Parcela 1", direction: "receber", ownerId: "vendedor-1", occurredAt: "2026-12-02T10:00:00Z" },
    ];
    renderPage();
    expect(await screen.findByText("Venda criada")).toBeInTheDocument();
    expect(screen.getByText("Situação da venda alterada")).toBeInTheDocument();
    expect(screen.getByText("Oportunidade criada")).toBeInTheDocument();
    expect(screen.getByText("Etapa da oportunidade alterada")).toBeInTheDocument();
    expect(screen.getAllByText("Venda").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Oportunidade").length).toBeGreaterThan(0);
    expect(screen.getByText("A receber")).toBeInTheDocument();
    expect(screen.queryByText("sales.created")).not.toBeInTheDocument();
    expect(screen.queryByText("opportunity.stage_changed")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Resolver/ })).toHaveAttribute("href", "/dashboard/vendas?aba=contratos");
  });

  it("F2-I2: o filtro de tipo oferece vendas e funil, não os recursos antigos", async () => {
    state.actions = [];
    state.timeline = [];
    // O jsdom não tem captura de ponteiro nem rolagem até o item; o Select do Radix usa os dois ao abrir.
    const prototype = Element.prototype as unknown as Record<string, unknown>;
    const missing = ["hasPointerCapture", "releasePointerCapture", "scrollIntoView"].filter((name) => typeof prototype[name] !== "function");
    for (const name of missing) prototype[name] = () => false;
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Operação em dia");
    await user.click(screen.getByRole("combobox", { name: "Tipo de registro" }));
    const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(options).toEqual(expect.arrayContaining(["Venda", "Oportunidade", "Financeiro"]));
    for (const legacy of ["Cliente", "Negócio", "Produto", "Contrato"]) expect(options).not.toContain(legacy);
    for (const name of missing) delete prototype[name];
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
