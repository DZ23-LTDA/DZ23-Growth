import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { CreatePayableDialog, type CreatePayableDialogProps } from "./CreatePayableDialog";
import { CAT_COMPRAS, CC_LOJA, NOTE_1, PAYABLE_DOC, makeReceived, makeSuggestion, newReceivedFake, receivedRoutes, type FakeReceived } from "./received-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let fake: FakeReceived;

function renderDialog(extra: Partial<CreatePayableDialogProps> = {}) {
  const props: CreatePayableDialogProps = { open: true, onOpenChange: vi.fn(), note: fake.notes[0]!, establishmentName: "Matriz", ...extra };
  return { ...renderFiscal(<CreatePayableDialog {...props} />, "/dashboard/fiscal?aba=recebidas"), props };
}

const payableCalls = () => mockedApi.post.mock.calls.filter((call) => String(call[0]).endsWith("/payable"));
const launch = () => screen.findByRole("button", { name: "Lançar conta a pagar" });

async function pickCategory(user: ReturnType<typeof userEvent.setup>) {
  // As categorias chegam do servidor depois que o diálogo abre.
  await screen.findByRole("option", { name: "Compras de mercadoria" });
  await user.selectOptions(screen.getByLabelText("Categoria"), CAT_COMPRAS);
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  fake = newReceivedFake({ notes: [makeReceived({ id: NOTE_1 })] });
  routeApi(mockedApi, receivedRoutes(fake));
});

describe("CreatePayableDialog — conta a pagar sugerida (F4-I4)", () => {
  it("mostra as parcelas do XML, o fornecedor e o total que o servidor sugeriu", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Lançar conta a pagar" });
    expect(await within(dialog).findByLabelText("Vencimento da parcela 1")).toHaveValue("2026-12-30");
    expect(within(dialog).getByLabelText("Valor da parcela 1 (R$)")).toHaveValue("500,01");
    expect(within(dialog).getByLabelText("Vencimento da parcela 2")).toHaveValue("2027-01-30");
    expect(within(dialog).getByLabelText("Valor da parcela 2 (R$)")).toHaveValue("500,00");
    expect(within(dialog).getByText(/Parcelas lidas do XML da nota/u)).toBeInTheDocument();
    const summary = within(dialog).getByRole("group", { name: "Resumo da conta a pagar" });
    expect(within(summary).getByText("Moinho Sul Ltda")).toBeInTheDocument();
    expect(within(summary).getByText(/R\$\s*1\.000,01/u)).toBeInTheDocument();
    expect(within(summary).getByText(/será cadastrado com os dados do XML/u)).toBeInTheDocument();
    expect(within(summary).getByText("4521")).toBeInTheDocument();
  });

  it("nota sem parcelas no XML: uma parcela pelo valor da nota, dito com clareza", async () => {
    fake.suggestion = makeSuggestion({ source: "total", installments: [{ number: "001", dueDate: "2026-12-05", amountCents: 100001 }] });
    renderDialog();
    expect(await screen.findByText(/A nota não traz parcelas: uma parcela pelo valor da nota/u)).toBeInTheDocument();
    expect(screen.queryByLabelText("Vencimento da parcela 2")).toBeNull();
  });

  it("avisos do servidor e boletos do DDA aparecem como sugestão, sem ação", async () => {
    fake.suggestion = makeSuggestion({
      warnings: ["O XML traz duplicatas com data anterior à emissão."],
      ddaMatches: [{ id: "dda-1", amountCents: 50001, dueDate: "2026-12-30", beneficiaryName: "Moinho Sul", matches: "parcela", installmentNumber: "001" }],
    });
    renderDialog();
    expect(await screen.findByText("O XML traz duplicatas com data anterior à emissão.")).toBeInTheDocument();
    const dda = screen.getByRole("region", { name: "Boletos do DDA com o mesmo valor" });
    expect(dda).toHaveTextContent("Moinho Sul");
    expect(dda).toHaveTextContent("30/12/2026");
    expect(within(dda).queryByRole("button")).toBeNull();
  });

  it("a categoria é obrigatória e só oferece categorias de despesa", async () => {
    const user = userEvent.setup();
    renderDialog();
    const button = await launch();
    expect(button).toBeDisabled();
    const select = screen.getByLabelText("Categoria");
    expect(within(select).queryByRole("option", { name: "Vendas" })).toBeNull();
    await pickCategory(user);
    expect(button).toBeEnabled();
  });

  it("lança com a categoria, o centro de custo e a chave; sem editar, as parcelas ficam por conta do servidor", async () => {
    const user = userEvent.setup();
    renderDialog();
    await pickCategory(user);
    await user.selectOptions(screen.getByLabelText("Centro de custo"), CC_LOJA);
    await user.click(await launch());
    await waitFor(() => expect(payableCalls()).toHaveLength(1));
    const body = payableCalls()[0]![1] as { categoryId: string; costCenterId?: string; installments?: unknown; idempotencyKey: string };
    expect(body).toMatchObject({ categoryId: CAT_COMPRAS, costCenterId: CC_LOJA });
    expect(body.installments).toBeUndefined();
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect(await screen.findByText(/Conta a pagar lançada/u)).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Ver a conta a pagar" });
    expect(link).toHaveAttribute("href", `/dashboard/financeiro?aba=pagar&registro=${PAYABLE_DOC}`);
  });

  it("permite ajustar vencimentos e valores desde que a soma feche com o total; manda os centavos", async () => {
    const user = userEvent.setup();
    renderDialog();
    await pickCategory(user);
    const first = await screen.findByLabelText("Valor da parcela 1 (R$)");
    await user.clear(first);
    await user.type(first, "600,01");
    // Só uma parcela mudou: a soma não fecha e o botão fica desligado, com a diferença em reais.
    expect(screen.getByText(/Passa R\$\s*100,00 do total da nota/u)).toBeInTheDocument();
    expect(await launch()).toBeDisabled();
    const second = screen.getByLabelText("Valor da parcela 2 (R$)");
    await user.clear(second);
    await user.type(second, "400,00");
    const due = screen.getByLabelText("Vencimento da parcela 2");
    await user.clear(due);
    await user.type(due, "2027-02-15");
    expect(screen.getByText(/A soma das parcelas fecha com o total da nota/u)).toBeInTheDocument();
    await user.click(await launch());
    await waitFor(() => expect(payableCalls()).toHaveLength(1));
    expect((payableCalls()[0]![1] as { installments: unknown }).installments).toEqual([
      { dueDate: "2026-12-30", amountCents: 60001 },
      { dueDate: "2027-02-15", amountCents: 40000 },
    ]);
  });

  it("valor que não é dinheiro não deixa lançar", async () => {
    const user = userEvent.setup();
    renderDialog();
    await pickCategory(user);
    const first = await screen.findByLabelText("Valor da parcela 1 (R$)");
    await user.clear(first);
    await user.type(first, "abc");
    expect(screen.getByText(/Confira o valor da parcela 1/u)).toBeInTheDocument();
    expect(await launch()).toBeDisabled();
  });

  it("já lançada: avisa, mostra o link para o título e não oferece lançar de novo", async () => {
    fake.notes = [makeReceived({ id: NOTE_1, payableDocumentId: PAYABLE_DOC })];
    renderDialog({ note: fake.notes[0]! });
    expect(await screen.findByText(/Esta nota já virou conta a pagar/u)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Ver a conta a pagar" })).toHaveAttribute("href", `/dashboard/financeiro?aba=pagar&registro=${PAYABLE_DOC}`);
    expect(screen.queryByRole("button", { name: "Lançar conta a pagar" })).toBeNull();
  });

  it("outra pessoa lançou ao mesmo tempo (409): mostra a mensagem e o link da conta que já existe", async () => {
    const user = userEvent.setup();
    renderDialog();
    await pickCategory(user);
    fake.forced.set(`POST /api/fiscal/v2/received/${NOTE_1}/payable`, () => {
      throw apiError(409, "PAYABLE_ALREADY_CREATED", "Esta nota recebida já virou conta a pagar. Abra a conta pelo link da nota em vez de lançar outra.", { payableDocumentId: PAYABLE_DOC });
    });
    await user.click(await launch());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Esta nota recebida já virou conta a pagar");
    expect(within(alert).getByRole("link", { name: "Ver a conta a pagar" })).toHaveAttribute("href", `/dashboard/financeiro?aba=pagar&registro=${PAYABLE_DOC}`);
  });

  it("FIX-O10B: recebimento feito à mão com conta (409): mostra o aviso e leva ao vínculo em Compras, sem lançar outra conta", async () => {
    const user = userEvent.setup();
    renderDialog();
    await pickCategory(user);
    fake.forced.set(`POST /api/fiscal/v2/received/${NOTE_1}/payable`, () => {
      throw apiError(409, "FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT", "Este fornecedor tem recebimento de compra lançado à mão, sem nota ligada, que já gerou conta a pagar.", { openManualReceipts: 1 });
    });
    await user.click(await launch());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("recebimento de compra lançado à mão");
    expect(within(alert).getByRole("link", { name: "Ligar a nota ao recebimento em Compras" })).toHaveAttribute("href", "/dashboard/compras?aba=notas");
  });
  it("o servidor recusou as parcelas (422): a mensagem dele aparece e dá para corrigir", async () => {
    const user = userEvent.setup();
    renderDialog();
    await pickCategory(user);
    fake.forced.set(`POST /api/fiscal/v2/received/${NOTE_1}/payable`, () => {
      throw apiError(422, "FISCAL_RECEIVED_PAYABLE_INVALID", "Dados da conta a pagar inválidos: confira a categoria, os vencimentos e se as parcelas somam o valor da nota.");
    });
    await user.click(await launch());
    expect(await screen.findByRole("alert")).toHaveTextContent("Dados da conta a pagar inválidos");
    expect(await launch()).toBeEnabled();
  });

  it("nota que não vira conta (409 não permitida): mensagem do servidor", async () => {
    const user = userEvent.setup();
    renderDialog();
    await pickCategory(user);
    fake.forced.set(`POST /api/fiscal/v2/received/${NOTE_1}/payable`, () => {
      throw apiError(409, "FISCAL_RECEIVED_PAYABLE_NOT_ALLOWED", "Esta nota não vira conta a pagar: ela foi desconhecida, cancelada, denegada ou não tem valor.");
    });
    await user.click(await launch());
    expect(await screen.findByRole("alert")).toHaveTextContent("Esta nota não vira conta a pagar");
  });

  it("duplicatas do XML somam diferente do total da nota (422): mostra os dois valores e a diferença e só reenvia com a confirmação da pessoa", async () => {
    const user = userEvent.setup();
    fake.noteTotalCents = 105000;
    renderDialog();
    await pickCategory(user);
    await user.click(await launch());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Total da nota\s*R\$\s*1\.050,00/u);
    expect(alert).toHaveTextContent(/Soma das parcelas\s*R\$\s*1\.000,01/u);
    expect(alert).toHaveTextContent(/Diferença\s*R\$\s*49,99/u);
    expect(payableCalls()).toHaveLength(1);
    expect((payableCalls()[0]![1] as { acceptTotalMismatch?: boolean }).acceptTotalMismatch).toBeUndefined();
    // Sem a confirmação, o botão não deixa lançar.
    const confirmBox = screen.getByRole("checkbox", { name: "Confirmo lançar com valor diferente do total da nota" });
    expect(confirmBox).not.toBeChecked();
    expect(await launch()).toBeDisabled();
    await user.click(confirmBox);
    expect(await launch()).toBeEnabled();
    await user.click(await launch());
    await waitFor(() => expect(payableCalls()).toHaveLength(2));
    const second = payableCalls()[1]![1] as { acceptTotalMismatch?: boolean; categoryId: string; idempotencyKey: string };
    expect(second).toMatchObject({ categoryId: CAT_COMPRAS, acceptTotalMismatch: true });
    expect(second.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect(await screen.findByText(/Conta a pagar lançada/u)).toBeInTheDocument();
  });

it("a confirmação da divergência cai se a pessoa mexer nas parcelas depois do aviso (a conta é outra)", async () => {
    const user = userEvent.setup();
    fake.noteTotalCents = 105000;
    renderDialog();
    await pickCategory(user);
    await user.click(await launch());
    await user.click(await screen.findByRole("checkbox", { name: "Confirmo lançar com valor diferente do total da nota" }));
    const first = screen.getByLabelText("Valor da parcela 1 (R$)");
    await user.clear(first);
    await user.type(first, "550,01");
    expect(screen.queryByRole("checkbox", { name: "Confirmo lançar com valor diferente do total da nota" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("nota de homologação (409): explica que não vira conta a pagar e não oferece lançar de novo", async () => {
    const user = userEvent.setup();
    renderDialog();
    await pickCategory(user);
    fake.forced.set(`POST /api/fiscal/v2/received/${NOTE_1}/payable`, () => {
      throw apiError(409, "FISCAL_RECEIVED_PAYABLE_HOMOLOGATION", "Nota de homologação (teste junto à SEFAZ, sem valor fiscal) não vira conta a pagar. Lance a conta pela nota de produção ou à mão em Contas a pagar.", { environment: "homologacao" });
    });
    await user.click(await launch());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Nota de homologação");
    expect(alert).toHaveTextContent("não vira conta a pagar");
    expect(screen.queryByRole("button", { name: "Lançar conta a pagar" })).toBeNull();
    expect(screen.getByRole("button", { name: "Fechar" })).toBeInTheDocument();
  });

  it("nota de homologação já aberta no diálogo: avisa antes, sem formulário nem botão de lançar", async () => {
    fake.notes = [makeReceived({ id: NOTE_1, environment: "homologacao" })];
    renderDialog({ note: fake.notes[0]! });
    expect(await screen.findByText(/Nota de homologação.*não vira conta a pagar/su)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Lançar conta a pagar" })).toBeNull();
    expect(screen.queryByLabelText("Vencimento da parcela 1")).toBeNull();
  });

  it("clique duplo manda uma requisição só", async () => {
    const user = userEvent.setup();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const base = receivedRoutes(fake);
    routeApi(mockedApi, { ...base, post: async (path, body) => { await gate; return base.post!(path, body); } });
    renderDialog();
    await pickCategory(user);
    await user.dblClick(await launch());
    release?.();
    await waitFor(() => expect(payableCalls()).toHaveLength(1));
  });

  it("erro ao buscar a sugestão: mensagem e 'Tentar de novo'", async () => {
    const user = userEvent.setup();
    let fail = true;
    fake.forced.set(`GET /api/fiscal/v2/received/${NOTE_1}/payable-suggestion`, () => {
      if (fail) throw apiError(503, "INTERNAL", "Não foi possível ler o XML guardado da nota.");
      return { success: true, data: { suggestion: makeSuggestion() } };
    });
    renderDialog();
    expect(await screen.findByText("Não foi possível ler o XML guardado da nota.")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByLabelText("Vencimento da parcela 1")).toBeInTheDocument();
  });

  it("sem violações de acessibilidade com o aviso de divergência aberto", async () => {
    const user = userEvent.setup();
    fake.noteTotalCents = 105000;
    const view = renderDialog();
    await pickCategory(user);
    await user.click(await launch());
    await screen.findByRole("checkbox", { name: "Confirmo lançar com valor diferente do total da nota" });
    await expectNoAxeViolations(view.container);
  });
  it("sem violações de acessibilidade", async () => {
    const view = renderDialog();
    await screen.findByLabelText("Vencimento da parcela 1");
    await expectNoAxeViolations(view.container);
  });
});
