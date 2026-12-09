import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { OperationalOverview } from "./OperationalOverview";

const state = vi.hoisted(() => ({
  tasks: [] as Record<string, unknown>[],
  conversations: [] as Record<string, unknown>[],
  calendar: [] as Record<string, unknown>[],
  finance: [] as Record<string, unknown>[],
  documents: [] as Record<string, unknown>[],
  integrations: [] as { providerId: string; status: string }[],
  approvals: [] as Record<string, unknown>[],
  financeTruncated: false,
}));

const query = (data: unknown) => ({ data, isLoading: false });

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { name: "Ana Souza" } }),
}));

vi.mock("@/services/hooks", () => ({
  useTasks: () => query(state.tasks),
  useWhatsapp: () => query(state.conversations),
  useCalendar: () => query(state.calendar),
  useFinance: () => ({ ...query(state.finance), truncated: state.financeTruncated }),
  useDocuments: () => query(state.documents),
}));

vi.mock("@/services/integration-connections.service", () => ({
  useIntegrationConnections: () => query(state.integrations),
}));

vi.mock("@/services/agent-execution.service", () => ({
  agentExecutionService: {
    operations: vi.fn(() => Promise.resolve(state.approvals)),
  },
}));

function renderOverview() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <OperationalOverview />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("OperationalOverview", () => {
  beforeEach(() => {
    state.tasks = [];
    state.conversations = [];
    state.calendar = [];
    state.finance = [];
    state.financeTruncated = false;
    state.documents = [];
    state.integrations = [];
    state.approvals = [];
  });

  it("shows honest empty states without invented operational data", () => {
    renderOverview();

    // The greeting used to be the literal "Bom dia", which greeted the owner
    // with "good morning" at one in the morning. It now follows the clock, so
    // this asserts the heading names the person and carries a valid greeting;
    // which greeting belongs to which hour is pinned in lib/greeting.test.ts.
    expect(screen.getByRole("heading", { name: /^(Bom dia|Boa tarde|Boa noite), Ana$/ })).toBeInTheDocument();
    expect(screen.getByText("Nenhuma pendência urgente")).toBeInTheDocument();
    expect(screen.getByText("Nenhuma conversa recebida")).toBeInTheDocument();
    expect(screen.getByText("Nenhum compromisso para hoje")).toBeInTheDocument();
    expect(screen.getByText("Resumo ainda indisponível")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Conectar WhatsApp" })).toHaveAttribute(
      "href",
      "/dashboard/whatsapp",
    );
    // WhatsApp, notas (Focus NFe) e e-mail; cobrança é do Stripe gerenciado pelo DZ23 (D10).
    expect(screen.getAllByText("Aguardando conexão")).toHaveLength(3);
  });

  it("derives attention, finance and integration status from real records", async () => {
    const now = new Date();
    state.tasks = [{ id: "task-1", status: "open" }];
    state.conversations = [{ id: "chat-1", contactName: "Cliente Exemplo", unreadCount: 2 }];
    state.calendar = [
      {
        id: "event-1",
        title: "Reunião",
        startAt: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 14).toISOString(),
      },
    ];
    // F3-FIX12: parcelas no formato real (centavos); a conta a PAGAR paga e a vencida não entram em "Recebido"/"A receber".
    state.finance = [
      { id: "paid-1", status: "paga", direction: "receber", amount: 1250, amountCents: 125_000, openCents: 0, paidAt: "2026-12-01", dueAt: "2026-11-30", createdAt: "2026-11-01T00:00:00.000Z" },
      { id: "due-1", status: "vencida", direction: "receber", amount: 300, amountCents: 30_000, openCents: 30_000, dueAt: "2026-11-01", createdAt: "2026-10-01T00:00:00.000Z" },
      { id: "pay-1", status: "paga", direction: "pagar", amount: 999, amountCents: 99_900, openCents: 0, paidAt: "2026-12-02", dueAt: "2026-12-02", createdAt: "2026-11-01T00:00:00.000Z" },
      { id: "pay-2", status: "vencida", direction: "pagar", amount: 77, amountCents: 7_700, openCents: 7_700, dueAt: "2026-11-02", createdAt: "2026-11-01T00:00:00.000Z" },
    ];
    state.documents = [{ id: "doc-1", status: "pending_review" }];
    state.integrations = [{ providerId: "meta_whatsapp", status: "connected" }];
    state.approvals = [{ id: "approval-1", status: "pending_approval" }];

    renderOverview();

    expect(screen.getByRole("link", { name: /1 tarefas em aberto/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /1 cobranças vencidas/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /1 documentos para revisar/ })).toBeInTheDocument();
    expect(screen.getByText("Cliente Exemplo")).toBeInTheDocument();
    expect(screen.getByText("2 mensagens novas")).toBeInTheDocument();
    expect(screen.getByText("R$ 1.250,00")).toBeInTheDocument();
    expect(screen.getByText("R$ 300,00")).toBeInTheDocument();
    expect(screen.queryByText("R$ 2.249,00")).not.toBeInTheDocument();
    expect(screen.queryByTestId("invoice-truncated-notice")).not.toBeInTheDocument();
    expect(screen.getByText("Funcionando")).toBeInTheDocument();
    expect(
      await screen.findByRole("link", { name: /1 ações da Sofia aguardando aprovação/ }),
    ).toHaveAttribute("href", "/dashboard/aprovacoes");
  });

  it("F3-FIX12: leitura truncada no teto mostra o aviso de total incompleto", () => {
    state.finance = [
      { id: "paid-1", status: "paga", direction: "receber", amount: 10, amountCents: 1_000, openCents: 0, paidAt: "2026-12-01", dueAt: "2026-11-30", createdAt: "2026-11-01T00:00:00.000Z" },
    ];
    state.financeTruncated = true;
    renderOverview();
    expect(screen.getByTestId("invoice-truncated-notice")).toHaveTextContent("os totais podem estar incompletos");
  });
});
