import { hojeLocal } from "@/lib/date-br";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessAction, AccessResource } from "../../backend/shared/src/access-control";
import { addDays, startOfDayIso } from "@/features/appointments/api";
import { ApiError } from "@/lib/http/ApiError";

/**
 * A Sofia lê várias fontes da empresa. Teste com o QueryClient REAL do TanStack e os hooks reais de
 * dados (só a rede é falsa e responde 403 para o recurso que o perfil não vê, como o servidor).
 * - F1-FIX9: fonte que o perfil não vê não é pedida.
 * - F1-FIX12 (auditoria DeepSeek do FIX9, ALTO): consulta desligada com `placeholderData` deixava a
 *   tela em "Carregando a Sofia…" para sempre (Vendedor sem financeiro, Financeiro sem tarefas).
 * - F1-FIX12 item C: "Criar tarefa" só aparece para quem pode criar tarefa.
 */
let allowed: AccessResource[] = [];
let deniedActions: Array<readonly [AccessResource, AccessAction]> = [];
const requested: Record<string, number> = {};

function source(name: string, resource: AccessResource | AccessResource[], data: () => unknown) {
  return vi.fn(async () => {
    requested[name] = (requested[name] ?? 0) + 1;
    const resources = Array.isArray(resource) ? resource : [resource];
    if (!resources.some((item) => allowed.includes(item))) {
      throw new ApiError({ code: "forbidden", httpStatus: 403, message: "Sem permissão" });
    }
    return data();
  });
}

const overdue = { id: "f1", customer: "Padaria Sol", description: "Mensalidade", amount: 150, amountCents: 15_000, openCents: 15_000, direction: "receber", status: "vencida", createdAt: new Date().toISOString(), dueAt: new Date(Date.now() - 86_400_000).toISOString() };

let financeItems: Array<typeof overdue> = [overdue];

vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-1" } } }) }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/services/observability.service", () => ({ observabilityService: { sofiaSnapshot: vi.fn().mockResolvedValue({ runtime: {} }) } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ allow: allowed, denyActions: deniedActions }) };
});
// F2-I4: o "lead sem tarefa" vem das oportunidades abertas do funil novo (`/api/crm`), não do recurso
// antigo `contacts` (que não tem mais "Lead"). Produtos não entram: o estoque baixo volta com a F5.
const opportunities = source("opportunities", "sales", () => [
  { id: "o1", title: "Lead Novo", status: "aberta", partyId: "p1", valueCents: 0, stageName: "Novo lead", stageKind: "aberta", probabilityBp: 1000, updatedAt: new Date().toISOString() },
]);
vi.mock("@/features/crm/lookups", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  return {
    useOpportunityOptions: (options: { enabled?: boolean } = {}) =>
      useQuery({ queryKey: ["opportunity-options"], queryFn: () => opportunities(), enabled: options.enabled ?? true }),
  };
});
vi.mock("@/services/tasks.service", () => ({ tasksService: { list: source("tasks", "tasks", () => []), create: vi.fn(async (data: unknown) => data) } }));
// F3-C6: a leitura resumida do financeiro vem das parcelas novas; aqui só a rede é trocada.
vi.mock("@/features/finance/invoice-view", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/finance/invoice-view")>();
  return { ...original, listInvoices: source("finance", ["finance_receivables", "finance_payables"], () => ({ items: financeItems, truncated: false })) };
});
// F5-L1 (G-28): a agenda vem da agenda nova (GET /api/appointments, dia de Brasília). A antiga (JSON, /api/calendar) continua
// com um compromisso pendente que NÃO pode virar sugestão.
const agendaCalls: Array<{ from: string; to: string }> = [];
let agendaItems: Array<Record<string, unknown>> = [];
vi.mock("@/services/calendar.service", () => ({
  calendarService: { list: source("legacyCalendar", "calendar", () => [{ id: "antigo-1", title: "Compromisso só do JSON antigo", professional: "Ana", status: "agendado", startAt: new Date(Date.now() + 3_600_000).toISOString() }]) },
}));
vi.mock("@/features/appointments/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/appointments/api")>();
  const list = source("calendar", "calendar", () => agendaItems);
  return {
    ...original,
    listAppointments: vi.fn(async (params: { from: string; to: string }) => {
      agendaCalls.push({ from: params.from, to: params.to });
      return list();
    }),
  };
});
vi.mock("@/services/inventory.service", () => ({
  inventoryService: { getMeta: source("inventoryMeta", "inventory", () => ({})), getMovements: source("inventory", "inventory", () => []) },
}));

import { SofiaAiPage } from "./SofiaAiPage";

const VENDEDOR: AccessResource[] = ["sofia", "customers", "products", "sales", "inbox", "tasks", "calendar"];
const FINANCEIRO: AccessResource[] = ["sofia", "finance_receivables", "finance_payables", "bank_accounts", "customers", "purchases", "fiscal", "reports", "audit", "documents"];

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter><SofiaAiPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

async function settled() {
  await waitFor(() => expect(screen.queryByText("Carregando a Sofia…")).not.toBeInTheDocument());
}

describe("Sofia por perfil (F1-FIX9/F1-FIX12, QueryClient real)", () => {
  beforeEach(() => {
    for (const key of Object.keys(requested)) delete requested[key];
    deniedActions = [];
    localStorage.clear();
  });

  it("perfil que vê só vendas usa a Sofia (pronta) sem pedir o resto", async () => {
    allowed = ["sofia", "sales"];
    renderPage();
    await settled();

    expect(await screen.findByText("Sugestões da Sofia")).toBeInTheDocument();
    expect(screen.queryByText("Sem permissão para ver esta tela")).not.toBeInTheDocument();
    for (const name of ["tasks", "finance", "calendar", "inventoryMeta"]) {
      expect(requested[name] ?? 0, name).toBe(0);
    }
    expect(requested.opportunities).toBeGreaterThan(0);
  });

  it("Vendedor (sem financeiro): a Sofia fica pronta e sugere contatar o lead (oportunidade aberta sem tarefa)", async () => {
    allowed = VENDEDOR;
    renderPage();
    await settled();

    expect(await screen.findByText("Lead Novo")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Criar tarefa/u })).toBeInTheDocument();
    expect(requested.finance ?? 0).toBe(0);
  });

  it("Financeiro (sem tarefas, agenda e produtos): a Sofia fica pronta com a fatura vencida, sem 'Criar tarefa'", async () => {
    allowed = FINANCEIRO;
    renderPage();
    await settled();

    expect(await screen.findByText("Padaria Sol")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Criar tarefa/u })).not.toBeInTheDocument();
    for (const name of ["tasks", "calendar", "opportunities"]) expect(requested[name] ?? 0, name).toBe(0);
  });

  it("G-28 (F5-L1): o agendamento pendente vem de GET /api/appointments do dia (Brasília); o que só existe no JSON antigo não aparece", async () => {
    allowed = VENDEDOR;
    const today = hojeLocal();
    const startsAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    agendaItems = [
      { id: "novo-1", professionalMemberId: "membro-1", customerPartyId: null, serviceOrderId: null, businessUnitId: null, startsAt,
        endsAt: new Date(Date.parse(startsAt) + 3_600_000).toISOString(), durationMin: 60, status: "agendado", type: "visita",
        title: "Visita da agenda nova", notes: null, opportunityId: null, outsideWorkingHours: false, version: 1, createdAt: startsAt, updatedAt: startsAt },
    ];
    agendaCalls.length = 0;
    renderPage();
    await settled();

    expect(await screen.findByText("Visita da agenda nova")).toBeInTheDocument();
    expect(screen.queryByText("Compromisso só do JSON antigo")).not.toBeInTheDocument();
    expect(requested.legacyCalendar ?? 0).toBe(0);
    expect(agendaCalls).toContainEqual({ from: startOfDayIso(today, "America/Sao_Paulo"), to: startOfDayIso(addDays(today, 1), "America/Sao_Paulo") });
    agendaItems = [];
  });

  it("FIX-O17D (T-O16-05): fatura aberta com vencimento 21/12 não vira cobrança às 22h de 20/12 em Brasília; a vencida do servidor continua", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T01:00:00Z"));
    try {
      allowed = FINANCEIRO;
      financeItems = [
        { ...overdue, id: "f-aberta", customer: "Cliente Aberta", status: "aberta", dueAt: "2026-12-21" },
        { ...overdue, id: "f-vencida", customer: "Cliente Vencida", status: "vencida", dueAt: "2026-12-21" },
      ];
      renderPage();
      await settled();

      expect(await screen.findByText("Cliente Vencida")).toBeInTheDocument();
      expect(screen.queryByText("Cliente Aberta")).not.toBeInTheDocument();
    } finally {
      financeItems = [overdue];
      vi.useRealTimers();
    }
  });

  it("vê tarefas mas não pode criar: 'Criar tarefa' some (F1-FIX12 item C)", async () => {
    allowed = VENDEDOR;
    deniedActions = [["tasks", "create"]];
    renderPage();
    await settled();

    expect(await screen.findByText("Lead Novo")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Criar tarefa/u })).not.toBeInTheDocument();
  });
});
