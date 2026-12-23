import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { agentExecutionService } from "@/services/agent-execution.service";
import { AgentsPage } from "./AgentsPage";

const update = vi.fn();
const activeAgent = {
  id: "11111111-1111-4111-8111-111111111111",
  createdAt: "2026-07-26T00:00:00.000Z",
  name: "Sofia Vendas",
  type: "Vendas" as const,
  tone: "Natural",
  instructions: "Qualificar necessidades",
  channels: ["whatsapp"],
  autonomy: "Média" as const,
  active: true,
  logs: [],
};

vi.mock("@/config/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/config/runtime")>();
  return { ...actual, runtime: { ...actual.runtime, USE_REST_API: true } };
});
vi.mock("@/services/hooks/useEntityCrud", () => ({
  useEntityCrud: () => ({ items: [activeAgent, { ...activeAgent, id: "22222222-2222-4222-8222-222222222222", name: "Inativa", active: false }], create: vi.fn(), update, remove: vi.fn() }),
}));
vi.mock("@/services/agent-execution.service", () => ({ agentExecutionService: { test: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "company-test" } } }),
}));

describe("AgentsPage real execution", () => {
  beforeEach(() => {
    vi.mocked(agentExecutionService.test).mockResolvedValue({
      executionId: "execution-1", status: "completed", response: "Posso ajudar com sua necessidade.", provider: "ollama", model: "llama3.2",
    });
  });

  it("shows only a real provider response and never writes a local success log", async () => {
    const user = userEvent.setup();
    render(<AgentsPage />);
    const buttons = screen.getAllByRole("button", { name: "Testar" });
    expect(buttons[1]).toBeDisabled();
    await user.click(buttons[0]!);
    await user.type(screen.getByLabelText("Mensagem de teste"), "Quero entender o plano");
    await user.click(screen.getByRole("button", { name: "Executar teste real" }));

    expect(await screen.findByText("Posso ajudar com sua necessidade.")).toBeInTheDocument();
    expect(screen.getByText(/Inteligência usada: Ollama · llama3.2/u)).toBeInTheDocument();
    expect(agentExecutionService.test).toHaveBeenCalledWith(activeAgent.id, "Quero entender o plano");
    expect(update).not.toHaveBeenCalled();
  });
});
