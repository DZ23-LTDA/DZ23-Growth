import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import {
  B_AGUARDANDO, B_ENVIADO, DDA_1, DDA_2, DETAIL_APROVADO, HASH_1, ME, PAG_ALUGUEL, PAG_ENERGIA, PAG_FRETE,
  PIX_KEY, PARTNER_OFF_TEXT, batchesRoutes, makeApproval, makeBatchItem, makeDetail, newFake, type FakeBatches,
} from "@/features/payment-batches/test-fixtures";
import { api } from "@/lib/api";
import { PaymentBatchesPage } from "@/pages/PaymentBatchesPage";
import { useAuthStore } from "@/stores/authStore";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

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

function setup(partial: Parameters<typeof newFake>[0] = {}, url = "/dashboard/pagamentos", prepare?: (fake: FakeBatches) => void) {
  server = newFake(partial);
  prepare?.(server);
  routeApi(mocked, batchesRoutes(server));
  return renderWithClient(<PaymentBatchesPage />, url);
}

const calls = (method: string, pattern: RegExp) => server.calls.filter((call) => call.method === method && pattern.test(call.path));

beforeEach(() => {
  accessState.options = {};
  useAuthStore.setState({ user: { id: ME } as never });
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
  setViewport(1280);
});

async function openBatch(user: ReturnType<typeof userEvent.setup>, name: RegExp) {
  const row = await screen.findByRole("row", { name });
  await user.click(within(row).getByRole("button", { name: /Abrir lote/u }));
  return screen.findByRole("dialog");
}

describe("Pagamentos em lote — lista (F3-I6)", () => {
  it("mostra os lotes com número, data, itens, total, alçada e situação em texto", async () => {
    setup();
    const row = await screen.findByRole("row", { name: /Fornecedores da semana/u });
    expect(within(row).getByText("Lote nº 12")).toBeInTheDocument();
    expect(within(row).getByText("12/12/2026")).toBeInTheDocument();
    expect(within(row).getByText(/R\$\s*8\.000,00/u)).toBeInTheDocument();
    expect(within(row).getByText("Aguardando aprovação")).toBeInTheDocument();
    expect(within(row).getByText("0 de 2 aprovações")).toBeInTheDocument();
    expect(document.title).toBe("Pagamentos em lote — DZ23");
    expect(screen.getByRole("heading", { level: 1, name: "Pagamentos em lote" })).toBeInTheDocument();
  });

  it("chama o servidor com a página grande e nunca mostra dado de outra empresa (chave com a empresa)", async () => {
    const { client } = setup();
    await screen.findByRole("row", { name: /Fornecedores da semana/u });
    const keys = client.getQueryCache().getAll().map((query) => query.queryKey);
    expect(keys.some((key) => key[0] === "payment-batches" && key[1] === "empresa-a")).toBe(true);
    expect(server.calls.find((call) => call.path === "/api/finance/payment-batches")?.query).toMatchObject({ pageSize: 200 });
  });

  it("avisa quando há aviso de 'esperando aprovação' e o botão filtra pela situação no servidor", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Fornecedores da semana/u });
    expect(screen.getByRole("status", { name: "Lotes esperando aprovação" })).toHaveTextContent("Há 1 lote esperando aprovação");
    await user.click(screen.getByRole("button", { name: "Ver os lotes esperando aprovação" }));
    await waitFor(() => expect(server.calls.some((call) => call.path === "/api/finance/payment-batches" && call.query?.status === "aguardando_aprovacao")).toBe(true));
    expect(screen.getByLabelText("Situação do lote")).toHaveValue("aguardando_aprovacao");
    await waitFor(() => expect(screen.queryByRole("row", { name: /Pago na sexta/u })).not.toBeInTheDocument());
  });

  it("FIX7b: quando o servidor diz truncated, a faixa pede para filtrar pela situação", async () => {
    setup({ truncatedBatches: true });
    expect(await screen.findByText("Há mais itens do que a lista mostra: filtre pela situação")).toBeInTheDocument();
  });

  it("sem truncated não há faixa", async () => {
    setup();
    await screen.findByRole("row", { name: /Fornecedores da semana/u });
    expect(screen.queryByText(/Há mais itens do que a lista mostra/u)).not.toBeInTheDocument();
  });

  it("vazio: explica e mostra a próxima ação", async () => {
    setup({ details: [] });
    expect(await screen.findByText("Nenhum lote ainda")).toBeInTheDocument();
    expect(screen.getByText(/Junte contas a pagar num lote/u)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Novo lote|Montar o primeiro lote/u }).length).toBeGreaterThan(0);
  });

  it("erro do servidor: mostra a mensagem e 'Tentar de novo' que refaz a leitura", async () => {
    setup({}, "/dashboard/pagamentos", (fake) => fake.overrides.set("GET /api/finance/payment-batches", () => { throw apiError(500, "INTERNAL", "O servidor tropeçou."); }));
    const user = userEvent.setup();
    expect(await screen.findByText(/Não foi possível carregar/u)).toBeInTheDocument();
    server.overrides.delete("GET /api/finance/payment-batches");
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("row", { name: /Fornecedores da semana/u })).toBeInTheDocument();
  });

  it("sem payment_batches.view: tela de sem permissão e nenhuma leitura", async () => {
    accessState.options = { deny: ["payment_batches"] };
    setup();
    expect(await screen.findByText(/não inclui esta tela/u)).toBeInTheDocument();
    expect(mocked.get).not.toHaveBeenCalled();
  });

  it("sem payment_batches.create não há 'Novo lote'", async () => {
    accessState.options = { denyActions: [["payment_batches", "create"]] };
    setup();
    await screen.findByRole("row", { name: /Fornecedores da semana/u });
    expect(screen.queryByRole("button", { name: "Novo lote" })).not.toBeInTheDocument();
  });

  it("390 px: sem tabela, cada lote vira um cartão que abre o detalhe", async () => {
    setViewport(390);
    setup();
    const user = userEvent.setup();
    const list = await screen.findByRole("list", { name: "Lotes de pagamento" });
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await user.click(within(list).getByRole("button", { name: /Lote nº 12/u }));
    expect(await screen.findByRole("dialog", { name: "Lote nº 12" })).toBeInTheDocument();
  });

  it("axe: lista larga e em cartões", async () => {
    const wide = setup();
    await screen.findByRole("row", { name: /Fornecedores da semana/u });
    await expectNoAxeViolations(wide.container);
    wide.unmount();
    setViewport(390);
    const narrow = setup();
    await screen.findByRole("list", { name: "Lotes de pagamento" });
    await expectNoAxeViolations(narrow.container);
  });
});

describe("Pagamentos em lote — aprovação (F3-I6)", () => {
  it("quem montou vê 'Aprovar' desabilitado com o motivo", async () => {
    setup({ details: [makeDetail({ batch: { itemsUpdatedBy: ME, createdBy: ME } })] });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    const approve = within(panel).getByRole("button", { name: "Aprovar" });
    expect(approve).toBeDisabled();
    const reason = within(panel).getByText("Você montou ou alterou este lote, então outra pessoa precisa aprovar.");
    expect(approve.getAttribute("aria-describedby")).toContain(reason.id);
    await user.click(approve);
    expect(calls("POST", /approve$/u)).toHaveLength(0);
  });

  it("quem já aprovou esta versão vê 'Aprovar' desabilitado com o motivo", async () => {
    setup({ details: [makeDetail({ approvals: [makeApproval({ approverId: ME })] })] });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    expect(within(panel).getByRole("button", { name: "Aprovar" })).toBeDisabled();
    expect(within(panel).getByText("Você já aprovou esta versão. A próxima aprovação precisa ser de outra pessoa.")).toBeInTheDocument();
    expect(within(panel).getByText("Aprovações: 1 de 2")).toBeInTheDocument();
  });

  it("mostra a alçada ('Precisa de 2 aprovações') e os itens com alvo mascarado", async () => {
    setup();
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    expect(within(panel).getByText("Precisa de 2 aprovações")).toBeInTheDocument();
    const items = within(panel).getByRole("list", { name: "Itens do lote" });
    expect(within(items).getByText("Aluguel do galpão")).toBeInTheDocument();
    expect(within(items).getByText("Energia elétrica de novembro")).toBeInTheDocument();
    expect(within(items).getByText(/fo…@exemplo\.test/u)).toBeInTheDocument();
    expect(panel.textContent).not.toContain(PIX_KEY);
    expect(within(panel).getByText(/R\$\s*8\.000,00/u)).toBeInTheDocument();
  });

  it("outra pessoa aprova: pede confirmação com o total e a conta, manda o hash que viu e mostra o novo andamento", async () => {
    setup();
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    await user.click(within(panel).getByRole("button", { name: "Aprovar" }));
    const confirm = await screen.findByRole("dialog", { name: "Aprovar este lote?" });
    expect(within(confirm).getByText(/R\$\s*8\.000,00/u)).toBeInTheDocument();
    expect(within(confirm).getByText(/Itaú empresa/u)).toBeInTheDocument();
    expect(calls("POST", /approve$/u)).toHaveLength(0);
    await user.click(within(confirm).getByRole("button", { name: "Sim, aprovar" }));
    await waitFor(() => expect(calls("POST", /approve$/u)).toHaveLength(1));
    expect(calls("POST", /approve$/u)[0]!.body).toMatchObject({ itemsHash: HASH_1 });
    expect(await screen.findByText("Aprovações: 1 de 2")).toBeInTheDocument();
    expect(toasts.success).toHaveBeenCalledWith("Aprovado. Falta 1 aprovação.");
    // acabou de aprovar: não aprova de novo
    expect(within(await screen.findByRole("dialog", { name: "Lote nº 12" })).getByRole("button", { name: "Aprovar" })).toBeDisabled();
  });

  it("a última aprovação libera o lote: 'Aprovado' e 'Pagar agora'", async () => {
    setup({ details: [makeDetail({ approvals: [makeApproval({ approverId: "usuario-3" })] })] });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    await user.click(within(panel).getByRole("button", { name: "Aprovar" }));
    await user.click(await screen.findByRole("button", { name: "Sim, aprovar" }));
    expect(await screen.findByRole("button", { name: "Pagar agora" })).toBeInTheDocument();
    expect(toasts.success).toHaveBeenCalledWith("Lote aprovado. Já pode pagar.");
  });

  it("aprovação velha (409): mostra a mensagem do servidor e recarrega o lote", async () => {
    setup({}, "/dashboard/pagamentos", (fake) => fake.overrides.set(`POST /api/finance/payment-batches/${B_AGUARDANDO}/approve`, () => {
      throw apiError(409, "PAYMENT_APPROVAL_STALE", "O lote mudou depois que você o abriu. Recarregue, confira os itens e aprove de novo.");
    }));
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    await user.click(within(panel).getByRole("button", { name: "Aprovar" }));
    await user.click(await screen.findByRole("button", { name: "Sim, aprovar" }));
    expect(await screen.findByText(/O lote mudou depois que você o abriu/u)).toBeInTheDocument();
    await waitFor(() => expect(calls("GET", new RegExp(`payment-batches/${B_AGUARDANDO}$`, "u")).length).toBeGreaterThan(1));
  });

  it("o servidor recusa quem montou (403): a mensagem aparece e nada muda", async () => {
    setup({}, "/dashboard/pagamentos", (fake) => fake.overrides.set(`POST /api/finance/payment-batches/${B_AGUARDANDO}/approve`, () => {
      throw apiError(403, "PAYMENT_APPROVER_IS_CREATOR", "Quem montou ou alterou o lote não aprova. Peça a outra pessoa com permissão de aprovar.");
    }));
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    await user.click(within(panel).getByRole("button", { name: "Aprovar" }));
    await user.click(await screen.findByRole("button", { name: "Sim, aprovar" }));
    expect(await screen.findByText(/Quem montou ou alterou o lote não aprova/u)).toBeInTheDocument();
  });

  it("recusar pede o motivo (mínimo 3 letras) e só então manda", async () => {
    setup();
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    await user.click(within(panel).getByRole("button", { name: "Recusar" }));
    const dialog = await screen.findByRole("dialog", { name: "Recusar o lote" });
    await user.click(within(dialog).getByRole("button", { name: "Recusar lote" }));
    expect(calls("POST", /reject$/u)).toHaveLength(0);
    await user.type(within(dialog).getByLabelText("Motivo"), "Valor errado");
    await user.click(within(dialog).getByRole("button", { name: "Recusar lote" }));
    await waitFor(() => expect(calls("POST", /reject$/u)).toHaveLength(1));
    expect(calls("POST", /reject$/u)[0]!.body).toMatchObject({ reason: "Valor errado", itemsHash: HASH_1 });
    await waitFor(() => expect(within(screen.getByRole("dialog", { name: "Lote nº 12" })).getByTestId("batch-status")).toHaveTextContent("Recusado"));
  });

  it("sem payment_batches.approve não há 'Aprovar' nem 'Recusar'", async () => {
    accessState.options = { denyActions: [["payment_batches", "approve"]] };
    setup();
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    expect(within(panel).queryByRole("button", { name: "Aprovar" })).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Recusar" })).not.toBeInTheDocument();
  });

  it("390 px: a aprovação inteira funciona no celular (abrir, conferir, aprovar, confirmar)", async () => {
    setViewport(390);
    setup();
    const user = userEvent.setup();
    const list = await screen.findByRole("list", { name: "Lotes de pagamento" });
    await user.click(within(list).getByRole("button", { name: /Lote nº 12/u }));
    const panel = await screen.findByRole("dialog", { name: "Lote nº 12" });
    expect(within(panel).getByText(/R\$\s*8\.000,00/u)).toBeInTheDocument();
    expect(within(panel).getByRole("list", { name: "Itens do lote" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Aprovar" }));
    const confirm = await screen.findByRole("dialog", { name: "Aprovar este lote?" });
    await user.click(within(confirm).getByRole("button", { name: "Sim, aprovar" }));
    expect(await screen.findByText("Aprovações: 1 de 2")).toBeInTheDocument();
    expect(toasts.success).toHaveBeenCalledWith("Aprovado. Falta 1 aprovação.");
  });

  it("390 px: o link do lote (?lote=) já abre o painel de aprovação", async () => {
    setViewport(390);
    setup({}, `/dashboard/pagamentos?lote=${B_AGUARDANDO}`);
    const panel = await screen.findByRole("dialog", { name: "Lote nº 12" });
    expect(within(panel).getByRole("button", { name: "Aprovar" })).toBeEnabled();
  });

  it("axe: painel de aprovação (largo e 390 px) e confirmação", async () => {
    const wide = setup();
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    await expectNoAxeViolations(wide.container);
    await user.click(within(panel).getByRole("button", { name: "Aprovar" }));
    await screen.findByRole("dialog", { name: "Aprovar este lote?" });
    await expectNoAxeViolations(wide.container);
    wide.unmount();
    setViewport(390);
    const narrow = setup({}, `/dashboard/pagamentos?lote=${B_AGUARDANDO}`);
    await screen.findByRole("dialog", { name: "Lote nº 12" });
    await expectNoAxeViolations(narrow.container);
  });
});

describe("Pagamentos em lote — mudar itens, enviar e pagar (F3-I6)", () => {
  it("mudar item depois de aprovar apaga as aprovações e a tela avisa", async () => {
    setup({ details: [DETAIL_APROVADO] });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Folha de fornecedores/u);
    expect(within(panel).getByText("Aprovações: 2 de 2")).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Mudar itens" }));
    const form = await screen.findByRole("dialog", { name: /Mudar os itens do lote nº 10/u });
    expect(within(form).getByText(/apaga as aprovações já dadas/u)).toBeInTheDocument();
    const chave = within(form).getByLabelText("Chave Pix do fornecedor");
    await user.clear(chave);
    await user.type(chave, "nova-chave@exemplo.test");
    await user.click(within(form).getByRole("button", { name: "Salvar mudanças" }));
    await waitFor(() => expect(calls("PATCH", /items$/u)).toHaveLength(1));
    expect(await screen.findByText("As aprovações foram apagadas porque o lote mudou")).toBeInTheDocument();
    expect(within(await screen.findByRole("dialog", { name: "Lote nº 10" })).getByText("Aprovações: 0 de 2")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pagar agora" })).not.toBeInTheDocument();
  });

  it("'Pagar agora' só aparece com o lote aprovado (e a quem pode editar)", async () => {
    setup();
    const user = userEvent.setup();
    const aguardando = await openBatch(user, /Fornecedores da semana/u);
    expect(within(aguardando).queryByRole("button", { name: "Pagar agora" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    const aprovado = await openBatch(user, /Folha de fornecedores/u);
    expect(within(aprovado).getByRole("button", { name: "Pagar agora" })).toBeInTheDocument();
  });

  it("sem payment_batches.edit não há 'Pagar agora'", async () => {
    accessState.options = { denyActions: [["payment_batches", "edit"]] };
    setup();
    const user = userEvent.setup();
    const panel = await openBatch(user, /Folha de fornecedores/u);
    expect(within(panel).queryByRole("button", { name: "Pagar agora" })).not.toBeInTheDocument();
  });

  it("'Pagar agora' pede confirmação repetindo o total e a conta, e só então envia", async () => {
    setup();
    const user = userEvent.setup();
    const panel = await openBatch(user, /Folha de fornecedores/u);
    await user.click(within(panel).getByRole("button", { name: "Pagar agora" }));
    const confirm = await screen.findByRole("dialog", { name: "Pagar agora?" });
    expect(within(confirm).getByText(/Vai pagar R\$\s*8\.000,00 da conta Itaú empresa: 2 itens/u)).toBeInTheDocument();
    expect(calls("POST", /send$/u)).toHaveLength(0);
    await user.click(within(confirm).getByRole("button", { name: /Pagar R\$\s*8\.000,00 agora/u }));
    await waitFor(() => expect(calls("POST", /send$/u)).toHaveLength(1));
    expect(await screen.findByText("Enviado ao banco: 1 pago e 1 agendado.")).toBeInTheDocument();
    const items = within(await screen.findByRole("dialog", { name: "Lote nº 10" })).getByRole("list", { name: "Itens do lote" });
    expect(within(items).getByText("Agendado no banco")).toBeInTheDocument();
    expect(within(items).getByText("Pago")).toBeInTheDocument();
  });

  it("clique duplo em 'Pagar R$ … agora' manda um envio só", async () => {
    let release: () => void = () => undefined;
    setup({}, "/dashboard/pagamentos", (fake) => { fake.hold.promise = new Promise<void>((resolve) => { release = resolve; }); });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Folha de fornecedores/u);
    await user.click(within(panel).getByRole("button", { name: "Pagar agora" }));
    const confirm = await screen.findByRole("dialog", { name: "Pagar agora?" });
    const button = within(confirm).getByRole("button", { name: /Pagar R\$\s*8\.000,00 agora/u });
    await user.dblClick(button);
    expect(calls("POST", /send$/u)).toHaveLength(1);
    await act(async () => { release(); });
    await screen.findByText(/Enviado ao banco: /u);
    expect(calls("POST", /send$/u)).toHaveLength(1);
  });

  it("sem parceiro conectado: 'Pronto, aguardando credencial' e o lote continua aprovado", async () => {
    setup({ noPartner: true });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Folha de fornecedores/u);
    await user.click(within(panel).getByRole("button", { name: "Pagar agora" }));
    await user.click(await screen.findByRole("button", { name: /Pagar R\$\s*8\.000,00 agora/u }));
    expect(await screen.findByText(/Pronto, aguardando credencial/u)).toBeInTheDocument();
    expect(within(await screen.findByRole("dialog", { name: "Lote nº 10" })).getByRole("button", { name: "Pagar agora" })).toBeInTheDocument();
  });

  it("resultado por item: o que falhou diz o motivo e o item 'a conferir' pode ser resolvido", async () => {
    const detail = makeDetail({
      batch: { id: B_ENVIADO, number: 9, status: "interrompido", attentionReason: "Há item que precisa ser conferido no parceiro.", description: "Pago na sexta" },
      items: [
        makeBatchItem({ batchId: B_ENVIADO, status: "falhou", failureReason: "Saldo insuficiente na conta." }),
        makeBatchItem({ id: "c2000000-0000-4000-8000-000000000002", batchId: B_ENVIADO, line: 2, installmentId: PAG_ENERGIA, amountCents: 500_000, method: "pix_chave", target: PIX_KEY, description: "Energia elétrica de novembro", status: "verificar" }),
      ],
      approvals: [makeApproval({ batchId: B_ENVIADO }), makeApproval({ batchId: B_ENVIADO, approverId: "usuario-4" })],
    });
    setup({ details: [detail] });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Pago na sexta/u);
    expect(within(panel).getByText("Saldo insuficiente na conta.")).toBeInTheDocument();
    expect(within(panel).getByText("Há item que precisa ser conferido no parceiro.")).toBeInTheDocument();
    expect(within(panel).getByText("A conferir")).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: /Conferir item 2/u }));
    const dialog = await screen.findByRole("dialog", { name: "Conferir o item 2" });
    await user.click(within(dialog).getByRole("radio", { name: "Foi pago" }));
    await user.type(within(dialog).getByLabelText("Código do pagamento no banco"), "pay_123");
    await user.type(within(dialog).getByLabelText("Motivo"), "Conferi no extrato do banco");
    await user.click(within(dialog).getByRole("button", { name: "Salvar conferência" }));
    await waitFor(() => expect(calls("POST", /items\/2\/resolve$/u)).toHaveLength(1));
    expect(calls("POST", /resolve$/u)[0]!.body).toMatchObject({ outcome: "pago", providerPaymentId: "pay_123", reason: "Conferi no extrato do banco" });
  });

  /* F3-FIX16 (A1): cancelar no parceiro o pagamento agendado de um item. */
  const scheduledDetail = () => makeDetail({
    batch: { id: B_ENVIADO, number: 9, status: "enviado", description: "Pago na sexta" },
    items: [
      makeBatchItem({ batchId: B_ENVIADO, status: "agendado", provider: "parceiro_asaas", providerPaymentId: "bill:abc123", description: "Aluguel de dezembro" }),
      makeBatchItem({ id: "c2000000-0000-4000-8000-000000000002", batchId: B_ENVIADO, line: 2, installmentId: PAG_ENERGIA, amountCents: 500_000, method: "pix_chave", target: PIX_KEY,
        description: "Energia elétrica de novembro", status: "pago" }),
    ],
    approvals: [makeApproval({ batchId: B_ENVIADO }), makeApproval({ batchId: B_ENVIADO, approverId: "usuario-4" })],
  });

  it("FIX16: item agendado tem 'Cancelar pagamento agendado'; pede confirmação e motivo e só então manda", async () => {
    setup({ details: [scheduledDetail()] });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Pago na sexta/u);
    expect(within(panel).queryByRole("button", { name: /Cancelar pagamento agendado do item 2/u })).not.toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: /Cancelar pagamento agendado do item 1/u }));
    const dialog = await screen.findByRole("dialog", { name: "Cancelar o pagamento agendado" });
    expect(within(dialog).getByText(/R\$\s*3\.000,00/u)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Sim, cancelar o pagamento" }));
    expect(calls("POST", /cancel-scheduled$/u)).toHaveLength(0);
    await user.type(within(dialog).getByLabelText("Motivo"), "Fornecedor mandou nota de crédito");
    await user.click(within(dialog).getByRole("button", { name: "Sim, cancelar o pagamento" }));
    await waitFor(() => expect(calls("POST", /items\/1\/cancel-scheduled$/u)).toHaveLength(1));
    expect(calls("POST", /cancel-scheduled$/u)[0]!.body).toEqual({ reason: "Fornecedor mandou nota de crédito" });
    expect(await within(panel).findByText(/Cancelado por você.*Fornecedor mandou nota de crédito/u)).toBeInTheDocument();
    expect(toasts.success).toHaveBeenCalledWith("Pagamento agendado cancelado. A conta ficou livre.");
  });

  it("FIX16: o parceiro recusa (já pago) → a mensagem aparece na janela e nada muda", async () => {
    setup({ details: [scheduledDetail()] }, "/dashboard/pagamentos", (fake) => {
      fake.overrides.set(`POST /api/finance/payment-batches/${B_ENVIADO}/items/1/cancel-scheduled`, () => {
        throw apiError(409, "PAYMENT_PARTNER_CANCEL_REFUSED", "O parceiro não cancelou: este pagamento já foi pago no parceiro. Nada mudou no DZ23.");
      });
    });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Pago na sexta/u);
    await user.click(within(panel).getByRole("button", { name: /Cancelar pagamento agendado do item 1/u }));
    const dialog = await screen.findByRole("dialog", { name: "Cancelar o pagamento agendado" });
    await user.type(within(dialog).getByLabelText("Motivo"), "Nota de crédito");
    await user.click(within(dialog).getByRole("button", { name: "Sim, cancelar o pagamento" }));
    expect(await within(dialog).findByText(/já foi pago no parceiro/u)).toBeInTheDocument();
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("FIX16: sem payment_batches.approve não há 'Cancelar pagamento agendado'", async () => {
    accessState.options = { denyActions: [["payment_batches", "approve"]] };
    setup({ details: [scheduledDetail()] });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Pago na sexta/u);
    expect(within(panel).queryByRole("button", { name: /Cancelar pagamento agendado/u })).not.toBeInTheDocument();
  });

  it("rascunho: 'Enviar para aprovação' manda e o lote passa a aguardar", async () => {
    setup();
    const user = userEvent.setup();
    const panel = await openBatch(user, /Rascunho da semana/u);
    await user.click(within(panel).getByRole("button", { name: "Enviar para aprovação" }));
    await waitFor(() => expect(calls("POST", /submit$/u)).toHaveLength(1));
    await waitFor(() => expect(within(screen.getByRole("dialog", { name: "Lote nº 11" })).getByTestId("batch-status")).toHaveTextContent("Aguardando aprovação"));
  });

  it("cancelar o lote pede o motivo", async () => {
    setup();
    const user = userEvent.setup();
    const panel = await openBatch(user, /Rascunho da semana/u);
    await user.click(within(panel).getByRole("button", { name: "Cancelar lote" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancelar o lote" });
    await user.type(within(dialog).getByLabelText("Motivo"), "Não vai mais pagar");
    await user.click(within(dialog).getByRole("button", { name: "Sim, cancelar o lote" }));
    await waitFor(() => expect(calls("POST", /cancel$/u)).toHaveLength(1));
    expect(calls("POST", /cancel$/u)[0]!.body).toEqual({ reason: "Não vai mais pagar" });
  });

  it("lote enviado não oferece mudar nem cancelar", async () => {
    setup();
    const user = userEvent.setup();
    const panel = await openBatch(user, /Pago na sexta/u);
    expect(within(panel).queryByRole("button", { name: "Mudar itens" })).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Cancelar lote" })).not.toBeInTheDocument();
    expect(within(panel).getByText("Concluído")).toBeInTheDocument();
  });

  it("Esc fecha o painel e devolve o foco ao botão que abriu", async () => {
    setup();
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /Fornecedores da semana/u });
    const opener = within(row).getByRole("button", { name: /Abrir lote/u });
    await user.click(opener);
    await screen.findByRole("dialog", { name: "Lote nº 12" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });

  it("?novo=1&parcelas=… abre o formulário com as contas escolhidas na lista de contas a pagar (junção)", async () => {
    setup({}, `/dashboard/pagamentos?novo=1&parcelas=${PAG_ALUGUEL},${PAG_ENERGIA}`);
    const form = await screen.findByRole("dialog", { name: "Novo lote de pagamento" });
    expect(await within(form).findByRole("group", { name: /Aluguel do galpão/u })).toBeInTheDocument();
    expect(within(form).getByRole("group", { name: /Energia elétrica de novembro/u })).toBeInTheDocument();
    expect(within(form).queryByRole("group", { name: /Frete de novembro/u })).not.toBeInTheDocument();
  });

  it("?novo=1 sem payment_batches.create não abre o formulário", async () => {
    accessState.options = { denyActions: [["payment_batches", "create"]] };
    setup({}, "/dashboard/pagamentos?novo=1");
    await screen.findByRole("row", { name: /Fornecedores da semana/u });
    expect(screen.queryByRole("dialog", { name: "Novo lote de pagamento" })).not.toBeInTheDocument();
  });
});

describe("Pagamentos em lote — DDA (F3-I6)", () => {
  async function openDda(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole("tab", { name: "Boletos contra a empresa (DDA)" }));
    return screen.findByRole("row", { name: /Distribuidora Aurora/u });
  }

  it("lista os boletos novos com beneficiário, documento mascarado, valor e vencimento", async () => {
    setup();
    const user = userEvent.setup();
    const row = await openDda(user);
    expect(within(row).getByText(/R\$\s*1\.250,00/u)).toBeInTheDocument();
    expect(within(row).getByText("18/12/2026")).toBeInTheDocument();
    expect(within(row).getByText(/0001-95/u)).toBeInTheDocument();
    expect(row.textContent).not.toContain("12.345.678");
    expect(screen.getByLabelText("Situação do boleto")).toHaveValue("novo");
  });

  it("'Lançar' vira conta a pagar e o item some da caixa", async () => {
    setup();
    const user = userEvent.setup();
    const row = await openDda(user);
    await user.click(within(row).getByRole("button", { name: /Lançar/u }));
    const dialog = await screen.findByRole("dialog", { name: "Lançar como conta a pagar" });
    await user.selectOptions(within(dialog).getByLabelText("Categoria"), "Aluguel");
    await user.click(within(dialog).getByRole("button", { name: "Lançar conta a pagar" }));
    await waitFor(() => expect(calls("POST", new RegExp(`dda/${DDA_1}/launch$`, "u"))).toHaveLength(1));
    expect(calls("POST", /launch$/u)[0]!.body).toMatchObject({ categoryId: "aaaaaaaa-0000-4000-8000-000000000001" });
    await waitFor(() => expect(screen.queryByRole("row", { name: /Distribuidora Aurora/u })).not.toBeInTheDocument());
    expect(toasts.success).toHaveBeenCalledWith("Boleto lançado como conta a pagar.");
  });

  it("'Lançar' sem categoria não envia e diz o que falta", async () => {
    setup();
    const user = userEvent.setup();
    const row = await openDda(user);
    await user.click(within(row).getByRole("button", { name: /Lançar/u }));
    const dialog = await screen.findByRole("dialog", { name: "Lançar como conta a pagar" });
    await user.click(within(dialog).getByRole("button", { name: "Lançar conta a pagar" }));
    expect(await within(dialog).findByText("Escolha a categoria da despesa.")).toBeInTheDocument();
    expect(calls("POST", /launch$/u)).toHaveLength(0);
  });

  it("a sugestão liga o boleto à conta parecida com um clique", async () => {
    setup();
    const user = userEvent.setup();
    await openDda(user);
    const row = await screen.findByRole("row", { name: /Transportes Rápido/u });
    expect(within(row).getByText(/Parece a conta “Frete de novembro”/u)).toBeInTheDocument();
    await user.click(within(row).getByRole("button", { name: /Ligar a esta conta/u }));
    await waitFor(() => expect(calls("POST", new RegExp(`dda/${DDA_2}/link$`, "u"))).toHaveLength(1));
    expect(calls("POST", /link$/u)[0]!.body).toEqual({ installmentId: PAG_FRETE });
    await waitFor(() => expect(screen.queryByRole("row", { name: /Transportes Rápido/u })).not.toBeInTheDocument());
  });

  it("'Ligar a uma conta' busca contas a pagar do mesmo valor e liga", async () => {
    setup();
    const user = userEvent.setup();
    await openDda(user);
    const row = await screen.findByRole("row", { name: /Transportes Rápido/u });
    await user.click(within(row).getByRole("button", { name: /Ligar a uma conta/u }));
    const dialog = await screen.findByRole("dialog", { name: "Ligar a uma conta" });
    expect(await within(dialog).findByRole("radio", { name: /Frete de novembro/u })).toBeInTheDocument();
    expect(within(dialog).queryByRole("radio", { name: /Aluguel do galpão/u })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("radio", { name: /Frete de novembro/u }));
    await user.click(within(dialog).getByRole("button", { name: "Ligar" }));
    await waitFor(() => expect(calls("POST", /link$/u)).toHaveLength(1));
  });

  it("'Ignorar' pede o motivo", async () => {
    setup();
    const user = userEvent.setup();
    const row = await openDda(user);
    await user.click(within(row).getByRole("button", { name: /Ignorar/u }));
    const dialog = await screen.findByRole("dialog", { name: "Ignorar este boleto" });
    await user.type(within(dialog).getByLabelText("Motivo"), "Não conheço o fornecedor");
    await user.click(within(dialog).getByRole("button", { name: "Ignorar boleto" }));
    await waitFor(() => expect(calls("POST", /ignore$/u)).toHaveLength(1));
    expect(calls("POST", /ignore$/u)[0]!.body).toEqual({ reason: "Não conheço o fornecedor" });
    await waitFor(() => expect(screen.queryByRole("row", { name: /Distribuidora Aurora/u })).not.toBeInTheDocument());
  });

  it("boleto com linha inválida mostra o aviso do servidor e não deixa lançar nem ligar", async () => {
    setup();
    const user = userEvent.setup();
    await openDda(user);
    const row = await screen.findByRole("row", { name: /Gráfica Delta/u });
    expect(within(row).getByText(/A linha digitável não confere/u)).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: /Lançar/u })).toBeDisabled();
    expect(within(row).getByRole("button", { name: /Ligar a uma conta/u })).toBeDisabled();
    expect(within(row).getByRole("button", { name: /Ignorar/u })).toBeEnabled();
  });

  it("'Sincronizar agora' busca no parceiro e diz quantos boletos chegaram", async () => {
    setup();
    const user = userEvent.setup();
    await openDda(user);
    await user.click(screen.getByRole("button", { name: "Sincronizar agora" }));
    await waitFor(() => expect(calls("POST", /dda\/sync$/u)).toHaveLength(1));
    expect(toasts.success).toHaveBeenCalledWith("Buscamos no banco: 1 boleto novo.");
  });

  it("FIX-TELAS3: sem parceiro, a lista responde 200 com partner: mostra a caixa com a mensagem do servidor e os boletos guardados", async () => {
    setup({ noPartner: true });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "Boletos contra a empresa (DDA)" }));
    expect(await screen.findByText("Pronto, aguardando credencial")).toBeInTheDocument();
    expect(screen.getByText(PARTNER_OFF_TEXT)).toBeInTheDocument();
    expect(await screen.findByRole("row", { name: /Distribuidora Aurora/u })).toBeInTheDocument();
  });

  it("FIX-TELAS3: sem parceiro, o botão de sincronizar continua e o 503 vira aviso (só ali)", async () => {
    setup({ noPartner: true });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "Boletos contra a empresa (DDA)" }));
    await user.click(await screen.findByRole("button", { name: "Sincronizar agora" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(PARTNER_OFF_TEXT));
  });

  it("FIX-TELAS3: com parceiro conectado não aparece a caixa de credencial", async () => {
    setup();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "Boletos contra a empresa (DDA)" }));
    await screen.findByRole("row", { name: /Distribuidora Aurora/u });
    expect(screen.queryByText("Pronto, aguardando credencial")).not.toBeInTheDocument();
  });

  it("FIX7b: DDA truncado mostra a mesma faixa", async () => {
    setup({ truncatedDda: true });
    const user = userEvent.setup();
    await openDda(user);
    expect(screen.getByText("Há mais itens do que a lista mostra: filtre pela situação")).toBeInTheDocument();
  });

  it("caixa vazia: diz que está tudo resolvido", async () => {
    setup({ dda: [] });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "Boletos contra a empresa (DDA)" }));
    expect(await screen.findByText("Nenhum boleto novo no DDA")).toBeInTheDocument();
  });

  it("sem payment_batches.create não há 'Lançar', 'Ligar', 'Ignorar' nem 'Sincronizar agora'", async () => {
    accessState.options = { denyActions: [["payment_batches", "create"]] };
    setup();
    const user = userEvent.setup();
    const row = await openDda(user);
    expect(within(row).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sincronizar agora" })).not.toBeInTheDocument();
  });

  it("390 px: os boletos viram cartões com as três ações", async () => {
    setViewport(390);
    setup();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "Boletos contra a empresa (DDA)" }));
    const list = await screen.findByRole("list", { name: "Boletos do DDA" });
    const card = within(list).getAllByRole("listitem")[0]!;
    expect(within(card).getByRole("button", { name: /Lançar/u })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /Ligar a uma conta/u })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /Ignorar/u })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("axe: DDA largo, em cartões e com o diálogo de lançar", async () => {
    const wide = setup();
    const user = userEvent.setup();
    const row = await openDda(user);
    await expectNoAxeViolations(wide.container);
    await user.click(within(row).getByRole("button", { name: /Lançar/u }));
    await screen.findByRole("dialog", { name: "Lançar como conta a pagar" });
    await expectNoAxeViolations(wide.container);
    wide.unmount();
    setViewport(390);
    const narrow = setup();
    await user.click(await screen.findByRole("tab", { name: "Boletos contra a empresa (DDA)" }));
    await screen.findByRole("list", { name: "Boletos do DDA" });
    await expectNoAxeViolations(narrow.container);
  });
});

describe("FIX-TELAS3 — lotes: conferência, nomes e lista", () => {
  const dois = () => makeDetail({
    batch: { id: B_ENVIADO, number: 9, status: "interrompido", attentionReason: "Há itens para conferir.", description: "Pago na sexta" },
    items: [
      makeBatchItem({ batchId: B_ENVIADO, status: "verificar" }),
      makeBatchItem({ id: "c2000000-0000-4000-8000-000000000002", batchId: B_ENVIADO, line: 2, installmentId: PAG_ENERGIA, amountCents: 500_000, method: "pix_chave", target: PIX_KEY, description: "Energia elétrica de novembro", status: "verificar" }),
    ],
    approvals: [makeApproval({ batchId: B_ENVIADO }), makeApproval({ batchId: B_ENVIADO, approverId: "usuario-4" })],
  });

  it("1a: salvar a conferência do item 1 e abrir o item 2 traz os campos vazios", async () => {
    setup({ details: [dois()] });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Pago na sexta/u);
    await user.click(within(panel).getByRole("button", { name: /Conferir item 1/u }));
    let dialog = await screen.findByRole("dialog", { name: "Conferir o item 1" });
    await user.click(within(dialog).getByRole("radio", { name: "Foi pago" }));
    await user.type(within(dialog).getByLabelText("Código do pagamento no banco"), "pay_999");
    await user.type(within(dialog).getByLabelText("Motivo"), "Conferi no extrato");
    await user.click(within(dialog).getByRole("button", { name: "Salvar conferência" }));
    await waitFor(() => expect(calls("POST", /items\/1\/resolve$/u)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Conferir o item 1" })).not.toBeInTheDocument());
    await user.click(within(await screen.findByRole("dialog", { name: "Lote nº 9" })).getByRole("button", { name: /Conferir item 2/u }));
    dialog = await screen.findByRole("dialog", { name: "Conferir o item 2" });
    expect(within(dialog).getByRole("radio", { name: "Foi pago" })).not.toBeChecked();
    expect(within(dialog).getByRole("radio", { name: "Não foi pago" })).not.toBeChecked();
    expect(within(dialog).queryByLabelText("Código do pagamento no banco")).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText("Motivo")).toHaveValue("");
  });

  it("1a: preencher, fechar sem salvar e abrir de novo (o mesmo ou outro item) começa limpo", async () => {
    setup({ details: [dois()] });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Pago na sexta/u);
    await user.click(within(panel).getByRole("button", { name: /Conferir item 1/u }));
    let dialog = await screen.findByRole("dialog", { name: "Conferir o item 1" });
    await user.click(within(dialog).getByRole("radio", { name: "Não foi pago" }));
    await user.type(within(dialog).getByLabelText("Motivo"), "Rascunho de motivo");
    await user.click(within(dialog).getByRole("button", { name: "Voltar" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Conferir o item 1" })).not.toBeInTheDocument());
    await user.click(within(await screen.findByRole("dialog", { name: "Lote nº 9" })).getByRole("button", { name: /Conferir item 1/u }));
    dialog = await screen.findByRole("dialog", { name: "Conferir o item 1" });
    expect(within(dialog).getByRole("radio", { name: "Não foi pago" })).not.toBeChecked();
    expect(within(dialog).getByLabelText("Motivo")).toHaveValue("");
  });

  it("1d: decisões mostram o nome de quem decidiu; sem nome, 'outra pessoa'; a própria, 'você'", async () => {
    setup({ details: [makeDetail({ approvals: [
      makeApproval({ approverId: "usuario-3", approverName: "Carla Souza" }),
      makeApproval({ approverId: "usuario-4", approverName: null, decidedAt: "2026-12-08T16:00:00.000Z" }),
      makeApproval({ approverId: ME, approverName: "Eu mesma", decision: "recusado", reason: "Valor errado", decidedAt: "2026-12-08T17:00:00.000Z" }),
    ] })] });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    expect(within(panel).getByText(/Aprovado por Carla Souza em/u)).toBeInTheDocument();
    expect(within(panel).getByText(/Aprovado por outra pessoa em/u)).toBeInTheDocument();
    expect(within(panel).getByText(/Recusado por você em .*: Valor errado/u)).toBeInTheDocument();
  });

  it("1d: o detalhe mostra quem criou e quem mexeu nos itens", async () => {
    setup({ details: [makeDetail({ batch: { createdByName: "Ana Lima", itemsUpdatedByName: "Bruno Dias" } })] });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    expect(within(panel).getByText("Criado por")).toBeInTheDocument();
    expect(within(panel).getByText("Ana Lima")).toBeInTheDocument();
    expect(within(panel).getByText("Itens alterados por")).toBeInTheDocument();
    expect(within(panel).getByText("Bruno Dias")).toBeInTheDocument();
  });

  it("1d: sem nome (null), as linhas de 'Criado por' nem aparecem", async () => {
    setup();
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    expect(within(panel).queryByText("Criado por")).not.toBeInTheDocument();
    expect(within(panel).queryByText("Itens alterados por")).not.toBeInTheDocument();
  });

  it("1d: o item mostra o fornecedor (partyName) quando houver", async () => {
    setup({ details: [makeDetail({ items: [makeBatchItem({ partyName: "Imobiliária Central" })] })] });
    const user = userEvent.setup();
    const panel = await openBatch(user, /Fornecedores da semana/u);
    const items = within(panel).getByRole("list", { name: "Itens do lote" });
    expect(within(items).getByText("Imobiliária Central")).toBeInTheDocument();
    expect(within(items).getByText(/Aluguel do galpão/u)).toBeInTheDocument();
  });

  it("1d: a lista mostra '1 de 2 aprovações' (approvalsCount / requiredApprovals)", async () => {
    setup({ details: [makeDetail({ approvals: [makeApproval()] })] });
    const row = await screen.findByRole("row", { name: /Fornecedores da semana/u });
    expect(within(row).getByText("1 de 2 aprovações")).toBeInTheDocument();
  });

  it("1d: no celular o cartão da lista também diz '1 de 2 aprovações'", async () => {
    setViewport(390);
    setup({ details: [makeDetail({ approvals: [makeApproval()] })] });
    const list = await screen.findByRole("list", { name: "Lotes de pagamento" });
    expect(within(list).getByText(/1 de 2 aprovações/u)).toBeInTheDocument();
  });
});
