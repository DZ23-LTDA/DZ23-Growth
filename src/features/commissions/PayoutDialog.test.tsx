import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";

import type { CommissionSummaryRow } from "./api";
import { PayoutDialog } from "./PayoutDialog";

const mocks = vi.hoisted(() => ({ create: vi.fn(), cancel: vi.fn() }));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  createPayout: mocks.create,
  cancelPayout: mocks.cancel,
}));

const ANA: CommissionSummaryRow = {
  salespersonId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", salespersonName: "Ana Souza", entryCount: 3,
  expectedCents: 30_000, releasedCents: 12_550, paidCents: 2_550, payableCents: 10_000,
};
const PERIOD = { from: "2026-12-01", to: "2026-12-31" };
const PAYOUT = {
  id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", salespersonId: ANA.salespersonId, periodFrom: PERIOD.from, periodTo: PERIOD.to,
  dueDate: "2026-12-10", totalCents: 10_000, payableRecordId: "fin-123", status: "aberto" as const, entryCount: 2,
};

function conflict(status: number, serverCode: string, message: string) {
  return new ApiError({ code: status === 422 ? "validation" : "conflict", httpStatus: status, message, details: { serverCode } });
}

beforeEach(() => {
  mocks.create.mockReset();
  mocks.cancel.mockReset();
});

function renderDialog(onChanged = vi.fn()) {
  const onOpenChange = vi.fn();
  const view = renderWithClient(<PayoutDialog open row={ANA} period={PERIOD} onOpenChange={onOpenChange} onChanged={onChanged} />);
  return { ...view, onChanged, onOpenChange };
}

describe("PayoutDialog (F2-G6)", () => {
  it("mostra a prévia do valor liberado e paga com idempotencyKey estável; link ao Financeiro", async () => {
    mocks.create.mockResolvedValue(PAYOUT);
    const user = userEvent.setup();
    const { onChanged } = renderDialog();
    const dialogo = await screen.findByRole("dialog", { name: "Pagar comissões de Ana Souza" });
    expect(within(dialogo).getByText("R$ 100,00")).toBeInTheDocument();
    expect(within(dialogo).getByText(/01\/12\/2026 a 31\/12\/2026/u)).toBeInTheDocument();
    await expectNoAxeViolations(dialogo);
    const vencimento = within(dialogo).getByLabelText("Vencimento do título");
    await user.clear(vencimento);
    await user.type(vencimento, "2026-12-10");
    await user.click(within(dialogo).getByRole("button", { name: "Confirmar pagamento" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    const [body, key] = mocks.create.mock.calls[0]!;
    expect(body).toEqual({ salespersonId: ANA.salespersonId, from: "2026-12-01", to: "2026-12-31", dueDate: "2026-12-10" });
    expect(key).toMatch(/^comissao-pagamento_/u);
    expect(await within(dialogo).findByText("Título a pagar criado no Financeiro.")).toBeInTheDocument();
    expect(within(dialogo).getByRole("link", { name: "Ver o título no Financeiro" })).toHaveAttribute("href", "/dashboard/financeiro?registro=fin-123");
    expect(onChanged).toHaveBeenCalled();
    await expectNoAxeViolations(dialogo);
  });

  it("falha de rede e nova tentativa reaproveitam a mesma chave (não cria 2 títulos)", async () => {
    mocks.create.mockRejectedValueOnce(new ApiError({ code: "network", message: "" })).mockResolvedValueOnce(PAYOUT);
    const user = userEvent.setup();
    renderDialog();
    const dialogo = await screen.findByRole("dialog", { name: "Pagar comissões de Ana Souza" });
    await user.click(within(dialogo).getByRole("button", { name: "Confirmar pagamento" }));
    expect(await within(dialogo).findByRole("alert")).toHaveTextContent("Sem conexão com o servidor. Confira a internet e tente de novo.");
    await user.click(within(dialogo).getByRole("button", { name: "Confirmar pagamento" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(2));
    expect(mocks.create.mock.calls[0]![1]).toBe(mocks.create.mock.calls[1]![1]);
  });

  it("422 nada a pagar vira mensagem e recarrega os números", async () => {
    mocks.create.mockRejectedValue(conflict(422, "COMMISSION_NOTHING_TO_PAY", "Não há comissão liberada a pagar neste período. Confira o período ou espere o recebimento das vendas."));
    const user = userEvent.setup();
    const { onChanged } = renderDialog();
    const dialogo = await screen.findByRole("dialog", { name: "Pagar comissões de Ana Souza" });
    await user.click(within(dialogo).getByRole("button", { name: "Confirmar pagamento" }));
    expect(await within(dialogo).findByRole("alert")).toHaveTextContent("Não há comissão liberada a pagar neste período. Confira o período ou espere o recebimento das vendas.");
    expect(onChanged).toHaveBeenCalled();
    expect(within(dialogo).getByRole("button", { name: "Confirmar pagamento" })).toBeDisabled();
  });

  it("vencimento vazio é barrado na tela, com foco no campo", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialogo = await screen.findByRole("dialog", { name: "Pagar comissões de Ana Souza" });
    const vencimento = within(dialogo).getByLabelText("Vencimento do título");
    await user.clear(vencimento);
    await user.click(within(dialogo).getByRole("button", { name: "Confirmar pagamento" }));
    expect(await within(dialogo).findByText("Informe o vencimento do título.")).toBeInTheDocument();
    expect(vencimento).toHaveFocus();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("desfazer pagamento: título com baixa parcial (409) explica e aponta o Financeiro", async () => {
    mocks.create.mockResolvedValue(PAYOUT);
    mocks.cancel.mockRejectedValue(conflict(409, "COMMISSION_PAYOUT_PARTIALLY_PAID", "O título deste pagamento já tem valor pago no Financeiro. Estorne a baixa lá primeiro e depois cancele o pagamento."));
    const user = userEvent.setup();
    renderDialog();
    const dialogo = await screen.findByRole("dialog", { name: "Pagar comissões de Ana Souza" });
    await user.click(within(dialogo).getByRole("button", { name: "Confirmar pagamento" }));
    await user.click(await within(dialogo).findByRole("button", { name: "Desfazer pagamento" }));
    expect(await within(dialogo).findByRole("alert")).toHaveTextContent("Estorne a baixa lá primeiro");
    expect(mocks.cancel).toHaveBeenCalledWith(PAYOUT.id);
    expect(within(dialogo).getAllByRole("link", { name: "Ver o título no Financeiro" }).length).toBeGreaterThan(0);
  });

  it("desfazer pagamento com sucesso avisa e recarrega", async () => {
    mocks.create.mockResolvedValue(PAYOUT);
    mocks.cancel.mockResolvedValue({ ...PAYOUT, status: "cancelado" });
    const user = userEvent.setup();
    const { onChanged } = renderDialog();
    const dialogo = await screen.findByRole("dialog", { name: "Pagar comissões de Ana Souza" });
    await user.click(within(dialogo).getByRole("button", { name: "Confirmar pagamento" }));
    await user.click(await within(dialogo).findByRole("button", { name: "Desfazer pagamento" }));
    expect(await within(dialogo).findByText("Pagamento desfeito. O título foi cancelado no Financeiro e as comissões voltaram a ficar a pagar.")).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(2);
  });
});
