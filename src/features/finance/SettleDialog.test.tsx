import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi } from "@/test/parties";
import { preencher } from "@/test/preencher";
import type { UseAccessResult } from "@/features/access/useAccess";

import { SettleDialog, type SettleTarget } from "./SettleDialog";
import { CONTA_ITAU, DUE_2_DAYS, PARC_1, PARC_2, apiError, financeRoutes, newFake, renderFinance, type FakeFinance } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { current: null as unknown as UseAccessResult }, toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const mockedApi = apiMock(api);
let server: FakeFinance;

const ALUGUEL: SettleTarget = { installmentId: PARC_1, description: "Aluguel do espaço", dueDate: "2026-12-10", openCents: 40000, direction: "receber", expectedBankAccountId: null, paymentMethod: null };

function renderDialog(targets: SettleTarget[] = [ALUGUEL]) {
  const onDone = vi.fn();
  const onOpenChange = vi.fn();
  const view = renderFinance(<SettleDialog open onOpenChange={onOpenChange} targets={targets} onDone={onDone} />);
  return { ...view, onDone, onOpenChange };
}

describe("SettleDialog — Marcar como pago (F3-I1)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    mocks.access.current = fakeAccess();
    server = newFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, financeRoutes(server));
    mocks.toast.success.mockReset();
    mocks.toast.error.mockReset();
  });

  it("2 dias de atraso: mostra multa R$ 8,00 e juros R$ 0,27, calculados pelo servidor na data escolhida", async () => {
    renderDialog();
    const multa = await screen.findByLabelText("Multa (R$)");
    expect(multa).toHaveValue("8,00");
    expect(screen.getByLabelText("Juros (R$)")).toHaveValue("0,27");
    expect(screen.getByLabelText("Valor da parcela (R$)")).toHaveValue("400,00");
    expect(screen.getByText("Total a pagar: R$ 408,27")).toBeInTheDocument();
    expect(screen.getByText("Atrasada há 2 dias.")).toBeInTheDocument();
    const call = server.calls.find((c) => c.path === `/api/finance/installments/${PARC_1}/amount-due`);
    expect(call?.query?.payDate).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
  });

  it("trocar a data pede o cálculo de novo ao servidor", async () => {
    // O diálogo abre com "Pago em" = hoje; o relógio fica fora de 10/12/2026 para a troca ser troca de verdade.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T15:00:00.000Z"));
    const user = userEvent.setup();
    renderDialog();
    await screen.findByLabelText("Multa (R$)");
    server.amountDue = { principalCents: 40000, fineCents: 0, interestCents: 0, discountCents: 0, totalCents: 40000, lateDays: 0 };
    fireEvent.change(screen.getByLabelText("Pago em"), { target: { value: "2026-12-10" } });
    await waitFor(() => expect(screen.getByLabelText("Multa (R$)")).toHaveValue("0,00"));
    expect(screen.getByText("Total a pagar: R$ 400,00")).toBeInTheDocument();
    expect(server.calls.filter((c) => c.path.endsWith("/amount-due")).some((c) => c.query?.payDate === "2026-12-10")).toBe(true);
  });

  it("confirmar sem mexer nos valores deixa o servidor calcular (só data, conta, forma e chave)", async () => {
    const user = userEvent.setup();
    const { onDone } = renderDialog();
    await screen.findByLabelText("Multa (R$)");
    await user.selectOptions(screen.getByLabelText("Conta do pagamento"), CONTA_ITAU);
    await user.selectOptions(screen.getByLabelText("Forma do pagamento"), "pix");
    await user.click(screen.getByRole("button", { name: "Marcar como pago" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const post = server.calls.find((c) => c.method === "POST" && c.path === `/api/finance/installments/${PARC_1}/settle`)!;
    const body = post.body as Record<string, unknown>;
    expect(body).toMatchObject({ bankAccountId: CONTA_ITAU, method: "pix" });
    expect(String(body.idempotencyKey).length).toBeGreaterThanOrEqual(8);
    expect(body).not.toHaveProperty("fineCents");
    expect(body).not.toHaveProperty("interestCents");
    expect(body).not.toHaveProperty("principalCents");
  });

  it("ajustar a multa manda só o que mudou, em centavos inteiros", async () => {
    const user = userEvent.setup();
    renderDialog();
    await screen.findByLabelText("Multa (R$)");
    await user.selectOptions(screen.getByLabelText("Conta do pagamento"), CONTA_ITAU);
    await preencher(user, screen.getByLabelText("Multa (R$)"), "0,00");
    expect(await screen.findByText("Total a pagar: R$ 400,27")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Marcar como pago" }));
    await waitFor(() => expect(server.calls.some((c) => c.path.endsWith("/settle"))).toBe(true));
    const body = server.calls.find((c) => c.path.endsWith("/settle"))!.body as Record<string, unknown>;
    expect(body.fineCents).toBe(0);
    expect(body).not.toHaveProperty("interestCents");
  });

  it("pagamento a menor: avisa que o sistema abate juros, depois multa, depois o valor da parcela", async () => {
    const user = userEvent.setup();
    renderDialog();
    await screen.findByLabelText("Multa (R$)");
    await preencher(user, screen.getByLabelText("Valor da parcela (R$)"), "100,00");
    expect(await screen.findByText(/juros, depois a multa, depois o valor da parcela/iu)).toBeInTheDocument();
  });

  it("várias parcelas: soma o que o servidor calculou para cada uma e não deixa ajustar um por um", async () => {
    const user = userEvent.setup();
    const outra: SettleTarget = { ...ALUGUEL, installmentId: PARC_2, description: "Mensalidade" };
    server.amountDue = DUE_2_DAYS;
    renderDialog([ALUGUEL, outra]);
    expect(await screen.findByText("2 parcelas · Total a pagar: R$ 816,54")).toBeInTheDocument();
    expect(screen.queryByLabelText("Multa (R$)")).toBeNull();
    await user.selectOptions(screen.getByLabelText("Conta do pagamento"), CONTA_ITAU);
    await user.click(screen.getByRole("button", { name: "Marcar como pago" }));
    await waitFor(() => expect(server.calls.filter((c) => c.path.endsWith("/settle"))).toHaveLength(2));
    const keys = server.calls.filter((c) => c.path.endsWith("/settle")).map((c) => (c.body as { idempotencyKey: string }).idempotencyKey);
    expect(new Set(keys).size).toBe(2);
  });

  it("FIX-TELAS1 item 13: falha na 2ª parcela mantém o diálogo aberto com o resultado; repetir paga só a que faltou, com a mesma chave", async () => {
    const user = userEvent.setup();
    const outra: SettleTarget = { ...ALUGUEL, installmentId: PARC_2, description: "Mensalidade" };
    server.amountDue = DUE_2_DAYS;
    let second = 0;
    server.overrides.set(`POST /api/finance/installments/${PARC_2}/settle`, () => {
      second += 1;
      if (second === 1) throw apiError(500, "INTERNAL", "Falha passageira.");
      return { success: true, data: { settlement: { id: "s2" }, installment: { id: PARC_2 } } };
    });
    const { onDone, onOpenChange } = renderDialog([ALUGUEL, outra]);
    await screen.findByText("2 parcelas · Total a pagar: R$ 816,54");
    await user.selectOptions(screen.getByLabelText("Conta do pagamento"), CONTA_ITAU);
    await user.click(screen.getByRole("button", { name: "Marcar como pago" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("1 de 2 parcelas foram pagas");
    expect(alert).toHaveTextContent("Parou em \"Mensalidade\"");
    expect(onDone).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    const results = screen.getByRole("list", { name: "Resultado por parcela" });
    expect(results).toHaveTextContent(/Aluguel do espaço.*paga/u);
    expect(results).toHaveTextContent(/Mensalidade.*faltou/u);

    await user.click(screen.getByRole("button", { name: "Repetir as que faltam (1)" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const settles = server.calls.filter((c) => c.path.endsWith("/settle"));
    expect(settles.filter((c) => c.path.includes(PARC_1))).toHaveLength(1);
    const again = settles.filter((c) => c.path.includes(PARC_2));
    expect(again).toHaveLength(2);
    expect((again[0]!.body as { idempotencyKey: string }).idempotencyKey).toBe((again[1]!.body as { idempotencyKey: string }).idempotencyKey);
  });

  it("erro do servidor aparece e o diálogo continua aberto", async () => {
    const user = userEvent.setup();
    server.overrides.set("POST " + `/api/finance/installments/${PARC_1}/settle`, () => {
      throw apiError(422, "SETTLEMENT_EXCEEDS_OPEN", "O valor pago passa do que está em aberto.");
    });
    const { onDone } = renderDialog();
    await screen.findByLabelText("Multa (R$)");
    await user.selectOptions(screen.getByLabelText("Conta do pagamento"), CONTA_ITAU);
    await user.click(screen.getByRole("button", { name: "Marcar como pago" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("O valor pago passa do que está em aberto.");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("acessibilidade (axe)", async () => {
    renderDialog();
    await screen.findByLabelText("Multa (R$)");
    await expectNoAxeViolations(document.body);
  });
});
