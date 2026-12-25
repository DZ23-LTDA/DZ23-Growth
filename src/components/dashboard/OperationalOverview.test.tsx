import { hojeLocal } from "@/lib/date-br";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { addDays, startOfDayIso } from "@/features/appointments/api";

import { OperationalOverview } from "./OperationalOverview";

/** Agendamento da agenda nova (formato da API) hoje, às `hour` em Brasília. */
function appointmentToday(id: string, title: string, hour: number, status = "agendado"): Record<string, unknown> {
  const startsAt = new Date(`${hojeLocal()}T${String(hour).padStart(2, "0")}:00:00-03:00`).toISOString();
  return {
    id, professionalMemberId: "membro-1", customerPartyId: null, serviceOrderId: null, businessUnitId: null, startsAt,
    endsAt: new Date(Date.parse(startsAt) + 3_600_000).toISOString(), durationMin: 60, status, type: "reuniao", title, notes: null,
    opportunityId: null, outsideWorkingHours: false, version: 1, createdAt: startsAt, updatedAt: startsAt,
  };
}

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
  // F5-L1 (G-28): a agenda antiga (JSON, /api/calendar) não é mais lida; se a tela voltar a usá-la, o compromisso
  // "só do JSON antigo" apareceria e o teste abaixo falha.
  useCalendar: () => query(state.calendar),
  useFinance: () => ({ ...query(state.finance), truncated: state.financeTruncated }),
  useDocuments: () => query(state.documents),
}));

// F5-L1 (G-28): os compromissos de hoje vêm da agenda nova (GET /api/appointments, dia de Brasília); só a rede é trocada.
const agenda = vi.hoisted(() => ({
  items: [] as Array<Record<string, unknown>>,
  calls: [] as Array<{ from: string; to: string }>,
  allowCalendar: true,
}));
vi.mock("@/features/appointments/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/appointments/api")>();
  return {
    ...original,
    listAppointments: vi.fn(async (params: { from: string; to: string }) => {
      agenda.calls.push({ from: params.from, to: params.to });
      return agenda.items;
    }),
  };
});
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-1" } } }) }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return {
    useAccess: () => fakeAccess({ deny: agenda.allowCalendar ? [] : ["calendar"] }),
  };
});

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
    agenda.items = [];
    agenda.calls = [];
    agenda.allowCalendar = true;
  });

  it("shows honest empty states without invented operational data", async () => {
    renderOverview();

    // The greeting used to be the literal "Bom dia", which greeted the owner
    // with "good morning" at one in the morning. It now follows the clock, so
    // this asserts the heading names the person and carries a valid greeting;
    // which greeting belongs to which hour is pinned in lib/greeting.test.ts.
    expect(screen.getByRole("heading", { name: /^(Bom dia|Boa tarde|Boa noite), Ana$/ })).toBeInTheDocument();
    // F5-L1 (G-28): a agenda nova é uma consulta de verdade; o painel sai do "carregando" quando ela responde.
    expect(await screen.findByText("Nenhum compromisso para hoje")).toBeInTheDocument();
    expect(screen.getByText("Nenhuma pendência urgente")).toBeInTheDocument();
    expect(screen.getByText("Nenhuma conversa recebida")).toBeInTheDocument();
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
    // F5-L1 (G-28): o compromisso de hoje vem da agenda nova; o do JSON antigo fica de fora.
    state.calendar = [{ id: "event-antigo", title: "Só no JSON antigo", startAt: now.toISOString() }];
    state.tasks = [{ id: "task-1", status: "open" }];
    state.conversations = [{ id: "chat-1", contactName: "Cliente Exemplo", unreadCount: 2 }];
    agenda.items = [appointmentToday("event-1", "Reunião", 14)];
    void now;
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

    expect(await screen.findByRole("link", { name: /1 tarefas em aberto/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /1 cobranças vencidas/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /1 documentos para revisar/ })).toBeInTheDocument();
    expect(screen.getByText("Cliente Exemplo")).toBeInTheDocument();
    expect(screen.getByText("2 mensagens novas")).toBeInTheDocument();
    expect(screen.getByText("R$ 1.250,00")).toBeInTheDocument();
    expect(screen.getByText("R$ 300,00")).toBeInTheDocument();
    expect(screen.queryByText("R$ 2.249,00")).not.toBeInTheDocument();
    expect(screen.queryByTestId("invoice-truncated-notice")).not.toBeInTheDocument();
    expect(screen.getByText("Funcionando")).toBeInTheDocument();
    expect(await screen.findByText("Reunião")).toBeInTheDocument();
    expect(screen.queryByText("Só no JSON antigo")).not.toBeInTheDocument();
    expect(
      await screen.findByRole("link", { name: /1 ações da Sofia aguardando aprovação/ }),
    ).toHaveAttribute("href", "/dashboard/aprovacoes");
  });

  it("G-28 (F5-L1): os compromissos de hoje vêm de GET /api/appointments (dia de Brasília); o que só existe no JSON antigo não aparece", async () => {
    const today = hojeLocal();
    agenda.items = [
      appointmentToday("novo-2", "Visita técnica", 15),
      appointmentToday("novo-1", "Reunião da agenda nova", 9),
      appointmentToday("novo-3", "Cancelado não conta", 10, "cancelado"),
    ];
    state.calendar = [
      { id: "antigo-1", title: "Compromisso só do JSON antigo", startAt: new Date().toISOString(), status: "agendado" },
    ];

    renderOverview();

    expect(await screen.findByText("Reunião da agenda nova")).toBeInTheDocument();
    expect(screen.getByText("Visita técnica")).toBeInTheDocument();
    expect(screen.queryByText("Cancelado não conta")).not.toBeInTheDocument();
    expect(screen.queryByText("Compromisso só do JSON antigo")).not.toBeInTheDocument();
    // Ordem do dia e horário de Brasília.
    const items = screen.getAllByText(/Reunião da agenda nova|Visita técnica/u).map((node) => node.textContent);
    expect(items).toEqual(["Reunião da agenda nova", "Visita técnica"]);
    expect(screen.getByText("09:00")).toBeInTheDocument();
    expect(agenda.calls).toEqual([{ from: startOfDayIso(today, "America/Sao_Paulo"), to: startOfDayIso(addDays(today, 1), "America/Sao_Paulo") }]);
  });

  it("G-28 (F5-L1): sem calendar.view a agenda não é pedida e o painel diz que é restrito (FIX-J2: antes dizia que a agenda estava livre)", async () => {
    agenda.allowCalendar = false;
    agenda.items = [appointmentToday("novo-1", "Não pode aparecer", 9)];

    renderOverview();

    expect(screen.getByText(/Você não vê a agenda/u)).toBeInTheDocument();
    expect(screen.queryByText("Nenhum compromisso para hoje")).not.toBeInTheDocument();
    expect(screen.queryByText("Não pode aparecer")).not.toBeInTheDocument();
    expect(agenda.calls).toEqual([]);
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
