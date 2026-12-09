import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { BatchForm, type BatchFormMode } from "./BatchForm";
import { B_NOVO, ME, PAG_ALUGUEL, PAG_ENERGIA, PIX_KEY, batchesRoutes, linhaDe, newFake, type FakeBatches, DETAIL_APROVADO } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const mocked = apiMock(api);
let server: FakeBatches;
const onSaved = vi.fn();
const onOpenChange = vi.fn();

function setup(mode: BatchFormMode = { kind: "new", installmentIds: [PAG_ALUGUEL, PAG_ENERGIA] }, partial: Parameters<typeof newFake>[0] = {}) {
  server = newFake(partial);
  routeApi(mocked, batchesRoutes(server));
  return renderWithClient(<BatchForm open onOpenChange={onOpenChange} mode={mode} onSaved={onSaved} />);
}

const posts = () => server.calls.filter((call) => call.method === "POST" && call.path === "/api/finance/payment-batches");

beforeEach(() => {
  accessState.options = {};
  useAuthStore.setState({ user: { id: ME } as never });
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
  onSaved.mockReset();
  onOpenChange.mockReset();
  setViewport(1280);
});

async function fillValid(user: ReturnType<typeof userEvent.setup>) {
  const aluguel = await screen.findByRole("group", { name: /Aluguel do galpão/u });
  await user.type(within(aluguel).getByLabelText("Linha digitável do boleto"), linhaDe(300_000));
  const energia = screen.getByRole("group", { name: /Energia elétrica de novembro/u });
  await user.selectOptions(within(energia).getByLabelText("Como pagar"), "pix_chave");
  await user.type(within(energia).getByLabelText("Chave Pix do fornecedor"), PIX_KEY);
}

describe("BatchForm — montar o lote (F3-I6)", () => {
  it("começa com as contas escolhidas, a conta de saída padrão e o total", async () => {
    setup();
    const form = await screen.findByRole("dialog", { name: "Novo lote de pagamento" });
    expect(await within(form).findByRole("group", { name: /Aluguel do galpão/u })).toBeInTheDocument();
    expect(within(form).getByLabelText("Conta de saída")).toHaveValue("cccccccc-0000-4000-8000-000000000001");
    expect(within(form).getByText("Total do lote")).toBeInTheDocument();
    expect(within(form).getByText(/R\$\s*8\.000,00/u)).toBeInTheDocument();
  });

  it("faixa da alçada: acima de R$ 5.000,00 diz 'Precisa de 2 aprovações'; abaixo, 1", async () => {
    setup();
    const form = await screen.findByRole("dialog", { name: "Novo lote de pagamento" });
    expect(await within(form).findByText("Precisa de 2 aprovações")).toBeInTheDocument();
    await userEvent.setup().click(within(form).getByRole("button", { name: /Tirar do lote: Energia/u }));
    expect(await within(form).findByText("Precisa de 1 aprovação")).toBeInTheDocument();
  });

  it("sem acesso às alçadas (403), não inventa o número de aprovações", async () => {
    setup(undefined, { policies: "forbidden" });
    const form = await screen.findByRole("dialog", { name: "Novo lote de pagamento" });
    await within(form).findByRole("group", { name: /Aluguel do galpão/u });
    expect(within(form).queryByText(/Precisa de \d aprova/u)).not.toBeInTheDocument();
    expect(await within(form).findByText(/O número de aprovações aparece quando você enviar para aprovação/u)).toBeInTheDocument();
  });

  it("linha digitável inválida mostra o erro e não envia", async () => {
    setup({ kind: "new", installmentIds: [PAG_ALUGUEL] });
    const user = userEvent.setup();
    const aluguel = await screen.findByRole("group", { name: /Aluguel do galpão/u });
    const campo = within(aluguel).getByLabelText("Linha digitável do boleto");
    await user.type(campo, "12345");
    await user.tab();
    expect(await within(aluguel).findByText("Linha digitável inválida. Confira os números do boleto.")).toBeInTheDocument();
    expect(campo).toHaveAttribute("aria-invalid", "true");
    await user.click(screen.getByRole("button", { name: "Salvar rascunho" }));
    expect(posts()).toHaveLength(0);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Corrija 1 item/u);
  });

  it("boleto com valor diferente do da conta mostra os dois valores", async () => {
    setup({ kind: "new", installmentIds: [PAG_ALUGUEL] });
    const user = userEvent.setup();
    const aluguel = await screen.findByRole("group", { name: /Aluguel do galpão/u });
    await user.type(within(aluguel).getByLabelText("Linha digitável do boleto"), linhaDe(299_999));
    await user.tab();
    expect(await within(aluguel).findByText("O valor do boleto (R$ 2.999,99) é diferente do valor da conta (R$ 3.000,00).")).toBeInTheDocument();
  });

  it("boleto vencido antes da data do pagamento pede o boleto atualizado", async () => {
    setup({ kind: "new", installmentIds: [PAG_ALUGUEL] });
    const user = userEvent.setup();
    const aluguel = await screen.findByRole("group", { name: /Aluguel do galpão/u });
    await user.type(within(aluguel).getByLabelText("Linha digitável do boleto"), linhaDe(300_000, "2026-11-20"));
    await user.tab();
    expect(await within(aluguel).findByText(/Boleto vencido: peça o boleto atualizado ao fornecedor/u)).toBeInTheDocument();
  });

  it("chave Pix inválida diz quais chaves valem", async () => {
    setup({ kind: "new", installmentIds: [PAG_ENERGIA] });
    const user = userEvent.setup();
    const energia = await screen.findByRole("group", { name: /Energia elétrica de novembro/u });
    await user.selectOptions(within(energia).getByLabelText("Como pagar"), "pix_chave");
    await user.type(within(energia).getByLabelText("Chave Pix do fornecedor"), "isso nao e chave");
    await user.tab();
    expect(await within(energia).findByText(/Chave Pix inválida\. Use CPF, CNPJ, e-mail/u)).toBeInTheDocument();
  });

  it("salva o rascunho com o corpo certo e chave de idempotência", async () => {
    setup();
    const user = userEvent.setup();
    await fillValid(user);
    await user.click(screen.getByRole("button", { name: "Salvar rascunho" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toMatchObject({
      bankAccountId: "cccccccc-0000-4000-8000-000000000001",
      items: [
        { installmentId: PAG_ALUGUEL, method: "boleto", target: linhaDe(300_000) },
        { installmentId: PAG_ENERGIA, method: "pix_chave", target: PIX_KEY },
      ],
    });
    expect((posts()[0]!.body as { idempotencyKey: string }).idempotencyKey.length).toBeGreaterThanOrEqual(8);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onSaved.mock.calls[0]![1]).toEqual({ submitted: false });
    expect(server.calls.some((call) => /submit$/u.test(call.path))).toBe(false);
  });

  it("'Salvar e enviar para aprovação' monta e manda para aprovação", async () => {
    setup();
    const user = userEvent.setup();
    await fillValid(user);
    await user.click(screen.getByRole("button", { name: "Salvar e enviar para aprovação" }));
    await waitFor(() => expect(server.calls.some((call) => /submit$/u.test(call.path))).toBe(true));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onSaved.mock.calls[0]![1]).toEqual({ submitted: true });
  });

  it("clique duplo em 'Salvar' manda uma requisição só, com uma chave", async () => {
    let release: () => void = () => undefined;
    setup();
    server.hold.promise = new Promise<void>((resolve) => { release = resolve; });
    const user = userEvent.setup();
    await fillValid(user);
    await user.dblClick(screen.getByRole("button", { name: "Salvar rascunho" }));
    expect(posts()).toHaveLength(1);
    await act(async () => { release(); });
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(posts()).toHaveLength(1);
  });

  it("nova tentativa depois de falha de rede usa a MESMA chave; mudar o lote muda a chave", async () => {
    setup();
    let first = true;
    server.overrides.set("POST /api/finance/payment-batches", () => {
      if (first) { first = false; throw new Error("Failed to fetch"); }
      return undefined;
    });
    const user = userEvent.setup();
    await fillValid(user);
    await user.click(screen.getByRole("button", { name: "Salvar rascunho" }));
    expect(await screen.findByText(/Sem conexão com o servidor/u)).toBeInTheDocument();
    // a 2ª tentativa cai no servidor falso real (o override devolve undefined → sem resposta): trocamos para o normal
    server.overrides.delete("POST /api/finance/payment-batches");
    await user.click(screen.getByRole("button", { name: "Salvar rascunho" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const keys = posts().map((call) => (call.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("422 por item: a mensagem do servidor aparece na linha certa", async () => {
    setup({ kind: "new", installmentIds: [PAG_ALUGUEL, PAG_ENERGIA] });
    server.overrides.set("POST /api/finance/payment-batches", () => {
      throw apiError(422, "PAYMENT_BATCH_ITEMS_INVALID", "Há itens com problema.", { items: [{ line: 2, installmentId: PAG_ENERGIA, code: "PAYMENT_TARGET_INVALID", message: "Chave Pix recusada pelo servidor." }] });
    });
    const user = userEvent.setup();
    await fillValid(user);
    await user.click(screen.getByRole("button", { name: "Salvar rascunho" }));
    const energia = await screen.findByRole("group", { name: /Energia elétrica de novembro/u });
    expect(await within(energia).findByText("Chave Pix recusada pelo servidor.")).toBeInTheDocument();
  });

  it("parcela em outro lote (409) mostra a mensagem do servidor", async () => {
    setup();
    server.overrides.set("POST /api/finance/payment-batches", () => {
      throw apiError(409, "PAYMENT_BATCH_INSTALLMENT_IN_OTHER_BATCH", "A parcela já está em outro lote vivo. Tire-a de lá (ou cancele aquele lote) antes.");
    });
    const user = userEvent.setup();
    await fillValid(user);
    await user.click(screen.getByRole("button", { name: "Salvar rascunho" }));
    expect(await screen.findByText(/A parcela já está em outro lote vivo/u)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("busca contas a pagar em aberto e adiciona ao lote (sem repetir a que já está)", async () => {
    setup({ kind: "new", installmentIds: [PAG_ALUGUEL] });
    const user = userEvent.setup();
    const form = await screen.findByRole("dialog", { name: "Novo lote de pagamento" });
    await within(form).findByRole("group", { name: /Aluguel do galpão/u });
    await user.type(within(form).getByRole("searchbox", { name: "Buscar conta a pagar" }), "frete");
    const add = await within(form).findByRole("button", { name: /Adicionar Frete de novembro/u });
    expect(within(form).queryByRole("button", { name: /Adicionar Aluguel/u })).not.toBeInTheDocument();
    await user.click(add);
    expect(await within(form).findByRole("group", { name: /Frete de novembro/u })).toBeInTheDocument();
  });

  it("lote sem nenhuma conta não salva e diz o que fazer", async () => {
    setup({ kind: "new" });
    const user = userEvent.setup();
    await screen.findByRole("dialog", { name: "Novo lote de pagamento" });
    await user.click(screen.getByRole("button", { name: "Salvar rascunho" }));
    expect(await screen.findByText("Adicione pelo menos uma conta a pagar ao lote.")).toBeInTheDocument();
    expect(posts()).toHaveLength(0);
  });

  it("modo editar: traz os alvos atuais, avisa que as aprovações somem e manda só os itens (PATCH)", async () => {
    setup({ kind: "edit", detail: structuredClone(DETAIL_APROVADO) }, { details: [DETAIL_APROVADO] });
    const user = userEvent.setup();
    const form = await screen.findByRole("dialog", { name: /Mudar os itens do lote nº 10/u });
    expect(within(form).getByText(/apaga as aprovações já dadas/u)).toBeInTheDocument();
    expect(within(form).getByLabelText("Conta de saída")).toBeDisabled();
    expect(within(form).getByLabelText("Linha digitável do boleto")).toHaveValue(linhaDe(300_000));
    await user.click(within(form).getByRole("button", { name: "Salvar mudanças" }));
    await waitFor(() => expect(server.calls.filter((call) => call.method === "PATCH")).toHaveLength(1));
    expect(server.calls.find((call) => call.method === "PATCH")!.body).toMatchObject({ scheduledFor: "2026-12-12" });
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it("390 px: o formulário cabe, sem tabela, e passa no axe", async () => {
    setViewport(390);
    const view = setup();
    await screen.findByRole("group", { name: /Aluguel do galpão/u });
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await expectNoAxeViolations(view.container);
  });

  it("axe com erros de campo visíveis", async () => {
    const view = setup({ kind: "new", installmentIds: [PAG_ALUGUEL] });
    const user = userEvent.setup();
    const aluguel = await screen.findByRole("group", { name: /Aluguel do galpão/u });
    await user.type(within(aluguel).getByLabelText("Linha digitável do boleto"), "123");
    await user.click(screen.getByRole("button", { name: "Salvar rascunho" }));
    await screen.findByText("Linha digitável inválida. Confira os números do boleto.");
    await expectNoAxeViolations(view.container);
  });

  it("FIX-TELAS3 1c: a alçada vem da rota nova (payment_batches.create) e nunca da antiga", async () => {
    setup();
    const form = await screen.findByRole("dialog", { name: "Novo lote de pagamento" });
    expect(await within(form).findByText("Precisa de 2 aprovações")).toBeInTheDocument();
    expect(server.calls.some((call) => call.path === "/api/finance/payment-batches/approval-policies")).toBe(true);
    expect(server.calls.some((call) => call.path === "/api/finance/approval-policies")).toBe(false);
  });

  it("FIX-TELAS3 1c: sem payment_batches.create a alçada nem é pedida", async () => {
    accessState.options = { denyActions: [["payment_batches", "create"]] };
    setup();
    const form = await screen.findByRole("dialog", { name: "Novo lote de pagamento" });
    await within(form).findByRole("group", { name: /Aluguel do galpão/u });
    expect(server.calls.some((call) => /approval-policies/u.test(call.path))).toBe(false);
  });

  it("FIX-TELAS3 1b: criou, 'enviar para aprovação' falhou e as linhas não mudaram: repete só o envio do MESMO lote", async () => {
    setup();
    let failSubmit = true;
    server.overrides.set(`POST /api/finance/payment-batches/${B_NOVO}/submit`, () => {
      if (failSubmit) { failSubmit = false; throw apiError(503, "PAYMENT_PROVIDER_NOT_CONFIGURED", "Serviço fora do ar."); }
      return undefined;
    });
    const user = userEvent.setup();
    await fillValid(user);
    await user.click(screen.getByRole("button", { name: "Salvar e enviar para aprovação" }));
    expect(await screen.findByText(/O lote foi salvo como rascunho; tente mandar de novo\./u)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    server.overrides.delete(`POST /api/finance/payment-batches/${B_NOVO}/submit`);
    await user.click(screen.getByRole("button", { name: "Salvar e enviar para aprovação" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(posts()).toHaveLength(1);
    expect(server.calls.filter((call) => call.method === "PATCH")).toHaveLength(0);
    expect(server.calls.filter((call) => new RegExp(`${B_NOVO}/submit$`, "u").test(call.path))).toHaveLength(2);
    expect(onSaved.mock.calls[0]![1]).toEqual({ submitted: true });
  });

  it("FIX-TELAS3 1b: criou, o envio falhou e as linhas mudaram: altera os itens do MESMO lote (PATCH), sem criar outro", async () => {
    setup();
    let failSubmit = true;
    server.overrides.set(`POST /api/finance/payment-batches/${B_NOVO}/submit`, () => {
      if (failSubmit) { failSubmit = false; throw apiError(503, "PAYMENT_PROVIDER_NOT_CONFIGURED", "Serviço fora do ar."); }
      return undefined;
    });
    const user = userEvent.setup();
    await fillValid(user);
    await user.click(screen.getByRole("button", { name: "Salvar e enviar para aprovação" }));
    await screen.findByText(/O lote foi salvo como rascunho/u);
    await user.click(screen.getByRole("button", { name: /Tirar do lote: Energia/u }));
    server.overrides.delete(`POST /api/finance/payment-batches/${B_NOVO}/submit`);
    await user.click(screen.getByRole("button", { name: "Salvar e enviar para aprovação" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(posts()).toHaveLength(1);
    const patches = server.calls.filter((call) => call.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]!.path).toBe(`/api/finance/payment-batches/${B_NOVO}/items`);
    expect((patches[0]!.body as { items: unknown[] }).items).toHaveLength(1);
    expect(onSaved.mock.calls[0]![1]).toEqual({ submitted: true });
  });
});
