import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi } from "@/test/parties";
import { preencher } from "@/test/preencher";
import type { FakeAccessOptions } from "@/test/access";

import { RescheduleDialog } from "./RescheduleDialog";
import { RenegotiateDialog } from "./RenegotiateDialog";
import { TitleDetail } from "./TitleDetail";
import {
  BAIXA_1, DOC_ID, PARC_1, apiError, financeRoutes, makeDetail, makeSaleDetail, newFake, paidDetail, renderFinance, type FakeFinance,
} from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions }, toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: make } = await import("@/test/access");
  return { useAccess: () => make(mocks.access.options) };
});
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/components/ds/RecordHistory", () => ({ RecordHistory: (props: { resource: string; recordId: string }) => <p>histórico de {props.resource} {props.recordId}</p> }));

const mockedApi = apiMock(api);
let server: FakeFinance;

function postsTo(suffix: string) {
  return server.calls.filter((call) => call.method === "POST" && call.path.endsWith(suffix));
}

const chamadasCom = (sufixo: string) => mockedApi.post.mock.calls.filter((call) => String(call[0]).endsWith(sufixo)) as unknown as Array<[string, { idempotencyKey: string }, { idempotencyKey?: string }]>;

function renderDetail(props: Partial<Parameters<typeof TitleDetail>[0]> = {}) {
  const onEdit = vi.fn();
  const onClose = vi.fn();
  const view = renderFinance(<TitleDetail documentId={DOC_ID} onClose={onClose} onEdit={onEdit} {...props} />);
  return { ...view, onEdit, onClose };
}

describe("TitleDetail — parcelas, pagamentos e desfazer pagamento (F3-I1)", () => {
  beforeEach(() => {
    mocks.access.options = {};
    server = newFake({ detail: paidDetail() });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, financeRoutes(server));
    mocks.toast.success.mockReset();
    mocks.toast.error.mockReset();
    mocks.toast.warning.mockReset();
    mocks.toast.info.mockReset();
  });

  it("mostra parcelas, pagamentos (quem, quando, conta), anexos e o histórico do título", async () => {
    renderDetail();
    const dialog = await screen.findByRole("dialog", { name: "Detalhes do lançamento" });
    expect(await within(dialog).findByText("Aluguel do espaço")).toBeInTheDocument();
    expect(within(dialog).getByRole("heading", { name: "Parcelas" })).toBeInTheDocument();
    expect(within(dialog).getByRole("heading", { name: "Pagamentos" })).toBeInTheDocument();
    expect(await within(dialog).findByText(/Itaú empresa/u)).toBeInTheDocument();
    expect(within(dialog).getAllByText("10/12/2026", { exact: false }).length).toBeGreaterThan(0);
    expect(within(dialog).getByRole("heading", { name: "Anexos" })).toBeInTheDocument();
    expect(within(dialog).getByText(`histórico de fin_documents ${DOC_ID}`)).toBeInTheDocument();
  });

  it("'Desfazer pagamento' pede motivo e manda o estorno com chave de idempotência", async () => {
    const user = userEvent.setup();
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Desfazer pagamento" }));
    const dialog = await screen.findByRole("dialog", { name: "Desfazer pagamento" });
    await user.click(within(dialog).getByRole("button", { name: "Desfazer pagamento" }));
    expect(await within(dialog).findByText(/Explique o motivo/u)).toBeInTheDocument();
    expect(postsTo("/reverse")).toHaveLength(0);
    await preencher(user, within(dialog).getByLabelText("Motivo"), "Valor lançado na conta errada");
    await user.click(within(dialog).getByRole("button", { name: "Desfazer pagamento" }));
    await waitFor(() => expect(postsTo(`/api/finance/settlements/${BAIXA_1}/reverse`)).toHaveLength(1));
    expect(postsTo("/reverse")[0]!.body).toMatchObject({ reason: "Valor lançado na conta errada", idempotencyKey: expect.stringMatching(/.{8,}/u) });
  });

  it("FIX-TELAS2 item 12: o estorno manda a MESMA chave no corpo e no pedido HTTP, e o reenvio depois de erro de rede reaproveita a chave", async () => {
    const user = userEvent.setup();
    let falhar = true;
    server.overrides.set(`POST /api/finance/settlements/${BAIXA_1}/reverse`, () => {
      if (falhar) { falhar = false; throw apiError(0, "network", "Sem conexão"); }
      return { success: true, data: { settlement: paidDetail().settlements[0], installment: paidDetail().installments[0] } };
    });
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Desfazer pagamento" }));
    const dialog = await screen.findByRole("dialog", { name: "Desfazer pagamento" });
    await preencher(user, within(dialog).getByLabelText("Motivo"), "Valor lançado na conta errada");
    await user.click(within(dialog).getByRole("button", { name: "Desfazer pagamento" }));
    await waitFor(() => expect(chamadasCom("/reverse")).toHaveLength(1));
    await within(dialog).findByRole("alert");
    await user.click(within(dialog).getByRole("button", { name: "Desfazer pagamento" }));
    await waitFor(() => expect(chamadasCom("/reverse")).toHaveLength(2));
    const [primeira, segunda] = chamadasCom("/reverse");
    expect(primeira![1].idempotencyKey).toMatch(/^estorno_/u);
    expect(primeira![2]).toMatchObject({ idempotencyKey: primeira![1].idempotencyKey });
    expect(segunda![1].idempotencyKey).toBe(primeira![1].idempotencyKey);
    expect(segunda![2]).toMatchObject({ idempotencyKey: primeira![1].idempotencyKey });
  });

  it("vendedor (sem 'aprovar') não vê o botão 'Desfazer pagamento'", async () => {
    mocks.access.options = { denyActions: [["finance_receivables", "approve"]] };
    renderDetail();
    await screen.findByRole("heading", { name: "Pagamentos" });
    expect(screen.queryByRole("button", { name: "Desfazer pagamento" })).toBeNull();
  });

  it("pagamento já desfeito não oferece desfazer de novo", async () => {
    const base = paidDetail();
    server.detail = { ...base, settlements: [...base.settlements, { ...base.settlements[0]!, id: "88888888-0000-4000-8000-000000000001", kind: "estorno", reversalOf: BAIXA_1, reason: "erro" }] };
    renderDetail();
    await screen.findByRole("heading", { name: "Pagamentos" });
    expect(screen.queryByRole("button", { name: "Desfazer pagamento" })).toBeNull();
    expect(screen.getByText("Desfeito")).toBeInTheDocument();
  });

  it("erro do servidor ao desfazer aparece no diálogo", async () => {
    const user = userEvent.setup();
    server.overrides.set(`POST /api/finance/settlements/${BAIXA_1}/reverse`, () => {
      throw apiError(409, "SETTLEMENT_ALREADY_REVERSED", "Este pagamento já foi desfeito.");
    });
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Desfazer pagamento" }));
    const dialog = await screen.findByRole("dialog", { name: "Desfazer pagamento" });
    await preencher(user, within(dialog).getByLabelText("Motivo"), "Conta errada");
    await user.click(within(dialog).getByRole("button", { name: "Desfazer pagamento" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Este pagamento já foi desfeito.");
  });

  it("título da venda: selo, link para a venda e sem 'Excluir'; 'Editar' abre a edição", async () => {
    const user = userEvent.setup();
    server.detail = makeSaleDetail();
    const { onEdit } = renderDetail();
    const dialog = await screen.findByRole("dialog", { name: "Detalhes do lançamento" });
    expect(await within(dialog).findByText("Veio da Venda nº 123")).toBeInTheDocument();
    // FIX-TELAS2 item 2: o próprio selo é o link (um só, sem repetir o destino).
    expect(within(dialog).getByRole("link", { name: "Veio da Venda nº 123" })).toHaveAttribute("href", "/dashboard/vendas?documento=venda-123");
    expect(within(dialog).queryByRole("link", { name: "Venda nº 123" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Excluir/u })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Editar" }));
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ locked: true }));
  });

  it("detalhe indisponível mostra o erro do servidor com 'Tentar de novo'", async () => {
    server.overrides.set(`GET /api/finance/documents/${DOC_ID}`, () => {
      throw apiError(404, "FINANCE_DOCUMENT_NOT_FOUND", "Título não encontrado.");
    });
    renderDetail();
    expect(await screen.findByText("Não foi possível abrir este lançamento")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("acessibilidade (axe)", async () => {
    renderDetail();
    await screen.findByRole("heading", { name: "Pagamentos" });
    await expectNoAxeViolations(document.body);
  });
});

describe("Reprogramar e cancelar com cobrança viva: o aviso certo para cada situação (F3-I1)", () => {
  const target = { installmentId: PARC_1, description: "Aluguel do espaço", dueDate: "2026-12-10" };

  beforeEach(() => {
    mocks.access.options = {};
    server = newFake({ detail: makeDetail() });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, financeRoutes(server));
    mocks.toast.success.mockReset();
    mocks.toast.warning.mockReset();
    mocks.toast.info.mockReset();
  });

  async function reschedule(charges: unknown[]) {
    const user = userEvent.setup();
    server.overrides.set(`POST /api/finance/installments/${PARC_1}/reschedule`, () => ({ success: true, data: { installment: server.detail.installments[0], charges } }));
    const onDone = vi.fn();
    renderFinance(<RescheduleDialog open onOpenChange={vi.fn()} target={target} onDone={onDone} />);
    fireEvent.change(screen.getByLabelText("Novo vencimento"), { target: { value: "2026-12-20" } });
    await preencher(user, screen.getByLabelText("Motivo"), "Cliente pediu mais prazo");
    await user.click(screen.getByRole("button", { name: "Reprogramar" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    return onDone;
  }

  it("sem cobrança: só confirma", async () => {
    await reschedule([]);
    expect(mocks.toast.success).toHaveBeenCalled();
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });

  it("cobrança 'cancelada': informa que foi cancelada junto", async () => {
    await reschedule([{ installmentId: PARC_1, status: "cancelada", chargeId: "c1" }]);
    expect(mocks.toast.success).toHaveBeenCalledWith(expect.stringMatching(/cobrança.*cancelada/iu));
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });

  it("cobrança 'encerrada': é informativo (não vira erro nem alerta)", async () => {
    await reschedule([{ installmentId: PARC_1, status: "encerrada", chargeId: "c1", message: "A tentativa de cobrança anterior não estava viva" }]);
    expect(mocks.toast.warning).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.toast.success).toHaveBeenCalled();
    expect(mocks.toast.info).toHaveBeenCalledWith(expect.stringMatching(/não havia cobrança/iu));
  });

  it("cobrança 'falhou': a parcela mudou mas a cobrança continua viva — avisa para cancelar em Cobranças", async () => {
    await reschedule([{ installmentId: PARC_1, status: "falhou", chargeId: "c1", code: "CHARGE_NOT_CANCELLED", message: "continua ativa" }]);
    expect(mocks.toast.warning).toHaveBeenCalledWith(expect.stringMatching(/cancele.*em Cobranças/iu), expect.anything());
  });

  it("cobrança que estava sendo enviada: diz que o sistema cancela, não manda a pessoa cancelar", async () => {
    await reschedule([{ installmentId: PARC_1, status: "falhou", chargeId: "c1", code: "CHARGE_BEING_SENT" }]);
    expect(mocks.toast.warning).toHaveBeenCalledTimes(1);
    expect(mocks.toast.warning).toHaveBeenCalledWith(expect.stringMatching(/sistema cancela/iu), expect.anything());
  });

  it("renegociar: mostra o que muda (parcelas antigas viram 'renegociada') e envia ajuste em centavos", async () => {
    const user = userEvent.setup();
    server.overrides.set("POST /api/finance/renegotiations", () => ({ success: true, data: { document: server.detail, charges: [{ installmentId: PARC_1, status: "falhou", chargeId: "c1" }] } }));
    const onDone = vi.fn();
    renderFinance(<RenegotiateDialog open onOpenChange={vi.fn()} onDone={onDone} items={[{ installmentId: PARC_1, description: "Aluguel", dueDate: "2026-12-10", openCents: 40000, partyId: "p", direction: "receber" }]} />);
    expect(screen.getByText("Em aberto: R$ 400,00")).toBeInTheDocument();
    await preencher(user, screen.getByLabelText("Juros ou desconto (R$)"), "-10,00");
    expect(await screen.findByText("Novo total: R$ 390,00")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "Parcelado" }));
    await preencher(user, screen.getByLabelText("Número de parcelas"), "3");
    await preencher(user, screen.getByLabelText("Motivo"), "Acordo de 3 vezes");
    await user.click(screen.getByRole("button", { name: "Renegociar" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const body = server.calls.find((c) => c.path === "/api/finance/renegotiations")!.body as { adjustmentCents: number; installments: Array<{ amountCents: number }>; installmentIds: string[] };
    expect(body.adjustmentCents).toBe(-1000);
    expect(body.installmentIds).toEqual([PARC_1]);
    expect(body.installments.map((p) => p.amountCents)).toEqual([13000, 13000, 13000]);
    expect(mocks.toast.warning).toHaveBeenCalledWith(expect.stringMatching(/cancele.*em Cobranças/iu), expect.anything());
  });

  it("FIX-TELAS2 item 12: a renegociação manda a chave no corpo e no pedido HTTP, e o reenvio depois de falha de rede usa a MESMA chave", async () => {
    const user = userEvent.setup();
    let falhar = true;
    server.overrides.set("POST /api/finance/renegotiations", () => {
      if (falhar) { falhar = false; throw apiError(0, "network", "Sem conexão"); }
      return { success: true, data: { document: server.detail, charges: [] } };
    });
    const onDone = vi.fn();
    renderFinance(<RenegotiateDialog open onOpenChange={vi.fn()} onDone={onDone} items={[{ installmentId: PARC_1, description: "Aluguel", dueDate: "2026-12-10", openCents: 40000, partyId: "p", direction: "receber" }]} />);
    await preencher(user, screen.getByLabelText("Motivo"), "Acordo de 3 vezes");
    await user.click(screen.getByRole("button", { name: "Renegociar" }));
    await waitFor(() => expect(chamadasCom("/renegotiations")).toHaveLength(1));
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "Renegociar" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const [primeira, segunda] = chamadasCom("/renegotiations");
    expect(primeira![1].idempotencyKey).toMatch(/^renegociacao_/u);
    expect(primeira![2]).toMatchObject({ idempotencyKey: primeira![1].idempotencyKey });
    expect(segunda![1].idempotencyKey).toBe(primeira![1].idempotencyKey);
    expect(segunda![2]).toMatchObject({ idempotencyKey: primeira![1].idempotencyKey });
  });
});
