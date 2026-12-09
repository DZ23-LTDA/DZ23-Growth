import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { RecurrencesList } from "./RecurrencesList";
import { CAT_ALUGUEL, apiError, financeRoutes, newFake, renderFinance, type FakeFinance } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions }, toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("sonner", () => ({ toast: mocks.toast }));

const mockedApi = apiMock(api);
let server: FakeFinance;
const REC_ID = "12121212-0000-4000-8000-000000000001";

const RECURRENCE = {
  id: REC_ID, direction: "pagar", partyId: null, description: "Aluguel da loja", frequency: "mensal", dayOfMonth: 5, startDate: "2026-12-05",
  end: { mode: "sem_fim" }, generatedCount: 2, skippedCount: 0, nextDate: "2027-01-05", generateDaysBefore: 5, status: "ativa", ownerId: "usuario-1",
  template: { allocations: [{ categoryId: CAT_ALUGUEL, costCenterId: null, amountCents: 250000 }], paymentMethod: "boleto" },
  createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z", createdBy: "usuario-1", updatedBy: null,
  totalCents: 250000, upcoming: ["2027-01-05", "2027-02-05", "2027-03-05"],
};

describe("RecurrencesList — contas fixas (F3-I1)", () => {
  beforeEach(() => {
    server = newFake();
    server.overrides.set("GET /api/finance/recurrences", () => ({ success: true, data: { items: [RECURRENCE], partial: false } }));
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, financeRoutes(server));
    mocks.access.options = {};
    mocks.toast.success.mockReset();
  });

  it("lista a conta fixa com valor, frequência, próxima data e as próximas datas", async () => {
    renderFinance(<RecurrencesList />);
    expect(await screen.findByText("Aluguel da loja")).toBeInTheDocument();
    const row = screen.getByText("Aluguel da loja").closest("article") as HTMLElement;
    expect(row).toHaveTextContent("R$ 2.500,00");
    expect(row).toHaveTextContent("Todo mês, dia 5");
    expect(row).toHaveTextContent("A pagar");
    expect(row).toHaveTextContent("Próxima: 05/01/2027");
    expect(row).toHaveTextContent("Ativa");
    expect(row).toHaveTextContent("Sem data para terminar");
  });

  it("FIX-TELAS1 item 7: perfil que só vê 'A pagar' não vê conta fixa a receber nem pede a direção que não vê", async () => {
    const receber = { ...RECURRENCE, id: "12121212-0000-4000-8000-000000000002", direction: "receber", description: "Mensalidade do cliente" };
    server.overrides.set("GET /api/finance/recurrences", () => ({ success: true, data: { items: [RECURRENCE, receber], partial: false } }));
    mocks.access.options = { denyActions: [["finance_receivables", "view"]] };
    renderFinance(<RecurrencesList />);
    expect(await screen.findByText("Aluguel da loja")).toBeInTheDocument();
    expect(screen.queryByText("Mensalidade do cliente")).not.toBeInTheDocument();
    const call = server.calls.find((c) => c.method === "GET" && c.path === "/api/finance/recurrences")!;
    expect(call.query).toMatchObject({ direction: "pagar" });
  });

  it("'Pausar' manda a pausa; depois a lista é atualizada", async () => {
    const user = userEvent.setup();
    renderFinance(<RecurrencesList />);
    await user.click(await screen.findByRole("button", { name: "Pausar Aluguel da loja" }));
    await waitFor(() => expect(server.calls.some((c) => c.method === "POST" && c.path === `/api/finance/recurrences/${REC_ID}/pause`)).toBe(true));
    expect(mocks.toast.success).toHaveBeenCalled();
  });

  it("'Encerrar' pede confirmação antes", async () => {
    const user = userEvent.setup();
    renderFinance(<RecurrencesList />);
    await user.click(await screen.findByRole("button", { name: "Encerrar Aluguel da loja" }));
    const alert = await screen.findByRole("alertdialog");
    expect(server.calls.some((c) => c.path.endsWith("/end"))).toBe(false);
    await user.click(within(alert).getByRole("button", { name: "Encerrar" }));
    await waitFor(() => expect(server.calls.some((c) => c.path === `/api/finance/recurrences/${REC_ID}/end`)).toBe(true));
  });

  it("sem permissão de editar não aparecem as ações", async () => {
    mocks.access.options = { denyActions: [["finance_payables", "edit"], ["finance_receivables", "edit"]] };
    renderFinance(<RecurrencesList />);
    await screen.findByText("Aluguel da loja");
    expect(screen.queryByRole("button", { name: /Pausar/u })).toBeNull();
  });

  it("vazio: explica como criar uma conta fixa (formulário com 'Repetir')", async () => {
    server.overrides.set("GET /api/finance/recurrences", () => ({ success: true, data: { items: [], partial: false } }));
    renderFinance(<RecurrencesList />);
    expect(await screen.findByText("Nenhuma conta fixa")).toBeInTheDocument();
  });

  it("erro do servidor: mensagem e 'Tentar de novo'", async () => {
    server.overrides.set("GET /api/finance/recurrences", () => { throw apiError(500, "INTERNAL", "Falhou."); });
    renderFinance(<RecurrencesList />);
    expect(await screen.findByText("Não foi possível carregar as contas fixas")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("acessibilidade (axe)", async () => {
    renderFinance(<RecurrencesList />);
    await screen.findByText("Aluguel da loja");
    await expectNoAxeViolations(document.body);
  });
});
