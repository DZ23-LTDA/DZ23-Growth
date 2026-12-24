import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { agentExecutionService, type AgentToolOperation } from "@/services/agent-execution.service";
import { SofiaApprovalsPage } from "./SofiaApprovalsPage";

vi.mock("@/services/agent-execution.service", () => ({
  agentExecutionService: {
    operations: vi.fn(),
    operationAction: vi.fn(),
  },
}));
// F1-B7: "Preparar nova ação" só aparece para quem pode criar ações da Sofia.
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/services/hooks", () => ({ useAgents: () => ({ data: [{ id: "22222222-2222-4222-8222-222222222222", name: "Sofia Vendas", active: true }], isLoading: false }) }));
vi.mock("@/components/agents/AgentOperationsDialog", () => ({ AgentOperationsDialog: ({ agent }: { agent: { name: string } | null }) => agent ? <div>Preparando com {agent.name}</div> : null }));

const pending: AgentToolOperation = {
  id: "11111111-1111-4111-8111-111111111111",
  agentId: "22222222-2222-4222-8222-222222222222",
  toolName: "whatsapp.send",
  requestedBy: "Administrador",
  approvalClass: "human_required",
  status: "pending_approval",
  explanation: "Enviar proposta comercial pelo WhatsApp para contato final 1234.",
  costUnits: 2,
  createdAt: "2026-07-27T12:00:00.000Z",
  expiresAt: "2026-07-27T12:30:00.000Z",
};

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><SofiaApprovalsPage /></QueryClientProvider>);
}

describe("SofiaApprovalsPage", () => {
  beforeEach(() => {
    vi.mocked(agentExecutionService.operations).mockResolvedValue([pending]);
  });

  it("shows pending external actions with context and an explicit review action", async () => {
    renderPage();
    expect((await screen.findAllByText(pending.explanation)).length).toBeGreaterThan(0);
    expect(screen.getByText("Aguardando aprovação")).toBeInTheDocument();
    expect(screen.getByText("Custo: 2 unidade(s)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Revisar e aprovar" })).toBeEnabled();
  });

  it("prepares a new protected action from the same approval center", async () => {
    renderPage();
    const prepare = await screen.findByRole("button", { name: "Preparar nova ação" });
    expect(screen.getByRole("combobox", { name: "Agente que preparará a ação" })).toBeEnabled();
    fireEvent.click(prepare);
    expect(await screen.findByText("Preparando com Sofia Vendas")).toBeInTheDocument();
  });

  it("PONTOS-W2: ferramenta, agente, pessoa e falha aparecem em palavras; código novo não aparece cru", async () => {
    vi.mocked(agentExecutionService.operations).mockResolvedValue([
      { ...pending, toolName: "whatsapp.send_text", requestedBy: "8a1f0000-0000-4000-8000-000000000001" },
      { ...pending, id: "op-2", agentId: "33333333-3333-4333-8333-333333333333", toolName: "ferramenta.nova", status: "failed", errorCode: "CODIGO_NOVO" },
      { ...pending, id: "op-3", status: "situacao_nova" as AgentToolOperation["status"] },
    ]);
    const { container } = renderPage();
    fireEvent.mouseDown(await screen.findByRole("tab", { name: "Todas" }), { button: 0 });
    expect(await screen.findByText("Ferramenta: Enviar mensagem pelo WhatsApp")).toBeInTheDocument();
    expect(screen.getAllByText("Ferramenta: Ação da Sofia").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Sofia Vendas").length).toBeGreaterThan(0);
    expect(screen.getByText("Agente removido")).toBeInTheDocument();
    expect(screen.getByText("Pessoa da equipe")).toBeInTheDocument();
    expect(screen.getByText("Situação não informada")).toBeInTheDocument();
    expect(screen.getByText("A ação não foi concluída. Confira os dados e tente de novo.")).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/send_text|ferramenta\.nova|CODIGO_NOVO|situacao_nova|8a1f0000|33333333/u);
  });

  it("F7-C5: mostra a prévia e aprova com o resumo dela; na recusa, busca a prévia nova", async () => {
    const previewed: AgentToolOperation = { ...pending, previewHash: "a".repeat(64), preview: { resumo: "Criar um orçamento para SINTETICO Ana", valorCents: 9980, destinatario: "SINTETICO Ana", efeitos: ["2 x Bolo: R$ 99,80"], reversivel: true } };
    vi.mocked(agentExecutionService.operations).mockReset().mockResolvedValue([previewed]);
    vi.mocked(agentExecutionService.operationAction).mockRejectedValue(new Error("ACTION_PREVIEW_STALE"));
    renderPage();
    expect(await screen.findByText("Criar um orçamento para SINTETICO Ana")).toBeInTheDocument();
    expect(screen.getByText("2 x Bolo: R$ 99,80")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Revisar e aprovar" }));
    fireEvent.click(await screen.findByRole("button", { name: "Aprovar e executar" }));
    await waitFor(() => expect(agentExecutionService.operationAction).toHaveBeenCalledWith(previewed.id, "approve", "a".repeat(64)));
    await waitFor(() => expect(vi.mocked(agentExecutionService.operations).mock.calls.length).toBeGreaterThan(1));
  });

  it("fails closed when the approval feed cannot be loaded", async () => {
    vi.mocked(agentExecutionService.operations).mockRejectedValueOnce(new Error("offline"));
    renderPage();
    expect(await screen.findByText("Não foi possível carregar as aprovações")).toBeInTheDocument();
  });
});
