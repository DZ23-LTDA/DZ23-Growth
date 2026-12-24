import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AgentOperationsDialog } from "./AgentOperationsDialog";
import { createAgentToolIdempotencyKey } from "./agent-idempotency";

const api = vi.hoisted(() => ({
  toolsForAgent: vi.fn(), operations: vi.fn(), limits: vi.fn(), setLimits: vi.fn(),
  setTool: vi.fn(), executeTool: vi.fn(), operationAction: vi.fn(), setKillSwitch: vi.fn(),
}));

vi.mock("@/services/agent-execution.service", () => ({ agentExecutionService: api }));
vi.mock("@/features/crm/lookups", () => ({ listOpportunityOptions: vi.fn().mockResolvedValue([]) }));
vi.mock("@/services/automation-rules.service", () => ({ automationRulesService: { rules: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { id: "tenant-test", company: { id: "company-test" } } }) }));
// F1-FIX14: a tela só oferece o que o perfil pode; o padrão aqui é "pode tudo" (dono/administrador).
const accessOptions = vi.hoisted(() => ({ current: {} as import("@/test/access").FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessOptions.current) };
});

const agent = {
  id: "11111111-1111-4111-8111-111111111111",
  createdAt: "2026-07-26T10:00:00.000Z",
  name: "Sofia Operações",
  type: "Atendimento" as const,
  tone: "Natural",
  instructions: "",
  channels: ["whatsapp"],
  autonomy: "Média" as const,
  active: true,
  logs: [],
};

describe("AgentOperationsDialog", () => {
  it("creates backend-compatible idempotency keys for dotted tool names", () => {
    const key = createAgentToolIdempotencyKey(agent.id, "tasks.create");

    expect(key).toMatch(/^[A-Za-z0-9:_-]{8,128}$/u);
    expect(key).toContain(":tasks_create:");
  });

  it("loads and updates real tenant and agent limits", async () => {
    api.toolsForAgent.mockResolvedValue([]);
    api.operations.mockResolvedValue([]);
    api.limits.mockResolvedValue({
      tenant: { executionsPerHour: 80, costUnitsPerHour: 70, concurrentTools: 4 },
      agent: { agentId: agent.id, executionsPerHour: 20, costUnitsPerHour: 15, concurrentTools: 2 },
    });
    api.setLimits.mockResolvedValue(undefined);

    render(<AgentOperationsDialog agent={agent} onClose={vi.fn()} />);

    expect(await screen.findByDisplayValue("80")).toBeInTheDocument();
    expect(screen.getByDisplayValue("20")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Execuções/hora", { selector: "#agent-executions" }), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar limites de agente" }));

    await waitFor(() => expect(api.setLimits).toHaveBeenCalledWith({
      agentId: agent.id,
      executionsPerHour: 25,
      costUnitsPerHour: 15,
      concurrentTools: 2,
    }));
  });

  it("sem settings.edit não oferece configurar limites nem ferramentas; sem sofia.approve não aprova (F1-FIX14)", async () => {
    accessOptions.current = { denyActions: [["settings", "edit"], ["sofia", "approve"]] };
    try {
      api.toolsForAgent.mockResolvedValue([]);
      api.operations.mockResolvedValue([{ id: "op-1", agentId: agent.id, toolName: "tasks.create", status: "pending_approval", requestedBy: "8a1f0000-0000-4000-8000-000000000001", approvalClass: "human_required", explanation: "Criar tarefa", createdAt: new Date().toISOString() }]);
      api.limits.mockResolvedValue({ tenant: { executionsPerHour: 80, costUnitsPerHour: 70, concurrentTools: 4 }, agent: { agentId: agent.id, executionsPerHour: 20, costUnitsPerHour: 15, concurrentTools: 2 } });
      render(<AgentOperationsDialog agent={agent} onClose={vi.fn()} />);
      expect(await screen.findByDisplayValue("80")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Salvar limites de agente" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Desligar tudo" })).toBeDisabled();
      expect(await screen.findByRole("button", { name: "Aprovar" })).toBeDisabled();
      // PONTOS-W2: situação e pessoa em palavras.
      expect(screen.getByText("Aguardando aprovação")).toBeInTheDocument();
      expect(screen.getByText(/Solicitada por Pessoa da equipe/u)).toBeInTheDocument();
    } finally {
      accessOptions.current = {};
    }
  });

  it("exposes the protected commercial, financial, legal, document and automation operations", async () => {
    api.toolsForAgent.mockResolvedValue([
      { name: "deals.apply_discount", title: "Aplicar desconto em oportunidade", description: "Desconto", enabled: true, reversible: false, externalEffect: false },
      { name: "finance.create_receivable", title: "Criar cobrança a receber", description: "Cobrança", enabled: true, reversible: false, externalEffect: false },
      { name: "contracts.create_draft", title: "Criar minuta de contrato", description: "Contrato", enabled: true, reversible: false, externalEffect: false },
      { name: "documents.create_draft", title: "Criar documento em rascunho", description: "Documento", enabled: true, reversible: false, externalEffect: false },
      { name: "automations.set_enabled", title: "Ativar ou pausar automação", description: "Automação", enabled: true, reversible: false, externalEffect: false },
    ]);
    api.operations.mockResolvedValue([]);
    api.limits.mockResolvedValue({ tenant: { executionsPerHour: 80, costUnitsPerHour: 70, concurrentTools: 4 }, agent: { agentId: agent.id, executionsPerHour: 20, costUnitsPerHour: 15, concurrentTools: 2 } });

    render(<AgentOperationsDialog agent={agent} onClose={vi.fn()} />);

    expect(await screen.findAllByText("Aplicar desconto em oportunidade")).toHaveLength(2);
    expect(screen.getAllByText("Criar cobrança a receber")).toHaveLength(2);
    expect(screen.getAllByText("Criar minuta de contrato")).toHaveLength(2);
    expect(screen.getAllByText("Criar documento em rascunho")).toHaveLength(2);
    expect(screen.getAllByText("Ativar ou pausar automação")).toHaveLength(2);
    expect(screen.getAllByText(/aprovação obrigatória/i)).toHaveLength(5);
  });

  it("F7-C5: aprova com o resumo da prévia que está na tela; ferramenta sem formulário só aparece para ligar", async () => {
    api.toolsForAgent.mockResolvedValue([{ name: "quotes.create", title: "Criar orçamento", description: "Orçamento", enabled: true, reversible: true, externalEffect: false, requiresApproval: true }]);
    api.operations.mockResolvedValue([{ id: "op-9", agentId: agent.id, toolName: "whatsapp.send_text", status: "pending_approval", requestedBy: "u1", approvalClass: "human_required", explanation: "Enviar", createdAt: new Date().toISOString(),
      previewHash: "b".repeat(64), preview: { resumo: "Enviar uma mensagem de WhatsApp", valorCents: null, destinatario: "5500900000001", efeitos: ["Texto: SINTETICO oi"], reversivel: false } }]);
    api.limits.mockResolvedValue({ tenant: { executionsPerHour: 80, costUnitsPerHour: 70, concurrentTools: 4 }, agent: { agentId: agent.id, executionsPerHour: 20, costUnitsPerHour: 15, concurrentTools: 2 } });
    api.operationAction.mockResolvedValue({ delivery: { estado: "na_fila", rotulo: "Na fila" } });
    render(<AgentOperationsDialog agent={agent} onClose={vi.fn()} />);
    expect(await screen.findByText("Texto: SINTETICO oi")).toBeInTheDocument();
    expect(screen.getAllByText("Criar orçamento")).toHaveLength(1);
    expect(screen.getByText(/aprovação obrigatória/iu)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Aprovar" }));
    await waitFor(() => expect(api.operationAction).toHaveBeenCalledWith("op-9", "approve", "b".repeat(64)));
  });
});
