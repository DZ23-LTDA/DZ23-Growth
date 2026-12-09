import { screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi } from "@/test/parties";
import { preencher } from "@/test/preencher";
import type { UseAccessResult } from "@/features/access/useAccess";

import { TitleForm } from "./TitleForm";
import {
  CAT_ALUGUEL, CAT_VENDAS, DOC_ID, financeRoutes, makeDetail, makeSaleDetail, newFake, renderFinance, apiError, type FakeFinance,
} from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { current: null as unknown as UseAccessResult }, toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/components/ds/RecordHistory", () => ({ RecordHistory: () => <p>histórico</p> }));

const mockedApi = apiMock(api);
let server: FakeFinance;

function postsTo(path: string) {
  return server.calls.filter((call) => call.method === "POST" && call.path === path);
}

function open(direction: "receber" | "pagar", extra: Partial<Parameters<typeof TitleForm>[0]> = {}) {
  const onSaved = vi.fn();
  const onOpenChange = vi.fn();
  const view = renderFinance(<TitleForm direction={direction} open onOpenChange={onOpenChange} onSaved={onSaved} {...extra} />);
  return { ...view, onSaved, onOpenChange };
}

async function pickParty(user: UserEvent, label: "Cliente" | "Fornecedor", typed: string, name: string) {
  await user.click(screen.getByLabelText(label));
  await user.paste(typed);
  await user.click(await screen.findByRole("button", { name: new RegExp(name, "u") }));
}

async function fillPagar(user: UserEvent) {
  await pickParty(user, "Fornecedor", "Pad", "Padaria Sol");
  await preencher(user, screen.getByLabelText("Descrição"), "Aluguel de dezembro");
  await preencher(user, screen.getByLabelText("Valor (R$)"), "350,00");
  await user.selectOptions(await screen.findByRole("combobox", { name: "Categoria" }), CAT_ALUGUEL);
}

describe("TitleForm — conta a receber e a pagar (F3-I1)", () => {
  beforeEach(() => {
    mocks.access.current = fakeAccess();
    server = newFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, financeRoutes(server));
    mocks.toast.success.mockReset();
    mocks.toast.error.mockReset();
    window.localStorage.clear();
  });

  it("abre com o nome certo e os rótulos da direção (Cliente / Fornecedor)", async () => {
    const view = open("receber");
    expect(screen.getByRole("dialog", { name: "Nova conta a receber" })).toBeInTheDocument();
    expect(screen.getByLabelText("Cliente")).toBeInTheDocument();
    view.unmount();
    open("pagar");
    expect(screen.getByRole("dialog", { name: "Nova conta a pagar" })).toBeInTheDocument();
    expect(screen.getByLabelText("Fornecedor")).toBeInTheDocument();
  });

  it("FIX-TELAS1 item 14: com o padrão da empresa ainda a caminho, multa e juros trocam para o padrão dela quando chega (se a pessoa não mexeu)", async () => {
    const original = mockedApi.get.getMockImplementation()!;
    let release: () => void = () => undefined;
    mockedApi.get.mockImplementation(async (path: string, arg?: unknown) => {
      if (path === "/api/finance/settings") {
        await new Promise<void>((resolve) => { release = resolve; });
        return { success: true, data: { settings: { defaultFineBp: 300, defaultInterestMonthlyBp: 150 } } };
      }
      return original(path, arg);
    });
    open("pagar");
    const fine = await screen.findByLabelText("Multa (%)");
    expect(fine).toHaveValue("2");
    release();
    await waitFor(() => expect(screen.getByLabelText("Multa (%)")).toHaveValue("3"));
    expect(screen.getByLabelText("Juros ao mês (%)")).toHaveValue("1,5");
  });

  it("FIX-TELAS1 item 14: se a pessoa já mexeu na multa, o padrão que chega depois não a sobrescreve", async () => {
    const original = mockedApi.get.getMockImplementation()!;
    let release: () => void = () => undefined;
    mockedApi.get.mockImplementation(async (path: string, arg?: unknown) => {
      if (path === "/api/finance/settings") {
        await new Promise<void>((resolve) => { release = resolve; });
        return { success: true, data: { settings: { defaultFineBp: 300, defaultInterestMonthlyBp: 150 } } };
      }
      return original(path, arg);
    });
    const user = userEvent.setup();
    open("pagar");
    await preencher(user, await screen.findByLabelText("Multa (%)"), "5");
    release();
    await waitFor(() => expect(screen.getByLabelText("Juros ao mês (%)")).toHaveValue("1,5"));
    expect(screen.getByLabelText("Multa (%)")).toHaveValue("5");
  });

  it("parcelas que não somam desabilitam 'Salvar' e mostram a diferença em reais", async () => {
    const user = userEvent.setup();
    open("pagar");
    await fillPagar(user);
    await user.click(screen.getByRole("radio", { name: "Parcelado" }));
    await preencher(user, screen.getByLabelText("Número de parcelas"), "2");
    await user.click(screen.getByRole("button", { name: "Editar parcelas" }));
    const segunda = screen.getByLabelText("Valor da parcela 2");
    await preencher(user, segunda, "174,99");
    expect(await screen.findByText("Faltam R$ 0,01 para fechar o total.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Salvar" })).toBeDisabled();
    await preencher(user, segunda, "175,00");
    await waitFor(() => expect(screen.getByRole("button", { name: "Salvar" })).toBeEnabled());
    expect(screen.queryByText(/Faltam R\$/u)).toBeNull();
  });

  it("rateio 60/40 de R$ 350,00 mostra R$ 210,00 e R$ 140,00", async () => {
    const user = userEvent.setup();
    open("pagar");
    await fillPagar(user);
    await user.click(screen.getByRole("checkbox", { name: "Dividir entre categorias e centros" }));
    await user.click(screen.getByRole("radio", { name: "Por %" }));
    await preencher(user, screen.getByLabelText("Percentual da linha 1"), "60");
    await preencher(user, screen.getByLabelText("Percentual da linha 2"), "40");
    expect(await screen.findByText("R$ 210,00")).toBeInTheDocument();
    expect(screen.getByText("R$ 140,00")).toBeInTheDocument();
  });

  it("clique duplo em 'Salvar' manda UMA requisição; repetir depois de falha de rede leva a MESMA chave", async () => {
    const user = userEvent.setup();
    let release = () => undefined as void;
    server.hold.promise = new Promise<void>((resolve) => { release = resolve; });
    const { onSaved } = open("pagar");
    await fillPagar(user);
    await user.dblClick(screen.getByRole("button", { name: "Salvar" }));
    expect(postsTo("/api/finance/documents")).toHaveLength(1);
    release();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(postsTo("/api/finance/documents")).toHaveLength(1);
    expect((postsTo("/api/finance/documents")[0]!.body as { idempotencyKey: string }).idempotencyKey).toMatch(/^.{8,}/u);
  });

  it("falha de rede e nova tentativa: a mesma chave de idempotência", async () => {
    const user = userEvent.setup();
    let attempts = 0;
    server.overrides.set("POST /api/finance/documents", () => {
      attempts += 1;
      if (attempts === 1) throw new Error("rede caiu");
      return { success: true, data: { document: server.detail } };
    });
    const { onSaved } = open("pagar");
    await fillPagar(user);
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const [first, second] = postsTo("/api/finance/documents");
    expect((first!.body as { idempotencyKey: string }).idempotencyKey).toBe((second!.body as { idempotencyKey: string }).idempotencyKey);
  });

  it("erro 409 mostra a mensagem do servidor, sem fechar o painel", async () => {
    const user = userEvent.setup();
    server.overrides.set("POST /api/finance/documents", () => {
      throw apiError(409, "FINANCE_DUPLICATE_SOURCE", "Já existe um título para esta origem.");
    });
    const { onOpenChange, onSaved } = open("pagar");
    await fillPagar(user);
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Já existe um título para esta origem.");
    expect(onSaved).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("título da venda: selo 'Veio da Venda nº 123', valor travado com o porquê e link para a venda", async () => {
    const user = userEvent.setup();
    server.detail = makeSaleDetail();
    open("receber", { editing: makeSaleDetail() });
    const dialog = screen.getByRole("dialog", { name: "Editar lançamento" });
    expect(within(dialog).getByText("Veio da Venda nº 123")).toBeInTheDocument();
    const valor = within(dialog).getByLabelText("Valor (R$)");
    expect(valor).toBeDisabled();
    expect(valor).toHaveAccessibleDescription(/Altere pela venda/u);
    expect(dialog).toHaveTextContent("Este título veio da Venda nº 123. Altere pela venda.");
    // FIX-TELAS2 item 2: o próprio selo é o link (um só, sem repetir o destino).
    expect(within(dialog).getByRole("link", { name: "Veio da Venda nº 123" })).toHaveAttribute("href", "/dashboard/vendas?documento=venda-123");
    expect(within(dialog).queryByRole("link", { name: "Venda nº 123" })).toBeNull();
    expect(within(dialog).getByLabelText("Competência")).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "PATCH")).toBe(true));
    const patch = server.calls.find((call) => call.method === "PATCH")!;
    expect(patch.path).toBe(`/api/finance/documents/${DOC_ID}`);
    expect(Object.keys(patch.body as object).sort()).toEqual(["description", "documentNumber", "notes"]);
  });

  it("título manual sem baixa: valor travado (muda por renegociação), mas competência e rateio livres", () => {
    open("receber", { editing: makeDetail() });
    const dialog = screen.getByRole("dialog", { name: "Editar lançamento" });
    expect(within(dialog).queryByText(/Veio d/u)).toBeNull();
    expect(within(dialog).getByLabelText("Valor (R$)")).toBeDisabled();
    expect(within(dialog).getByLabelText("Competência")).toBeEnabled();
  });

  it("categoria sugerida ao escolher a pessoa: 'Sugerido: Aluguel'", async () => {
    const user = userEvent.setup();
    server.suggestion = { categoryId: CAT_ALUGUEL, categoryName: "Aluguel", source: "historico", uses: 4 };
    open("pagar");
    await pickParty(user, "Fornecedor", "Pad", "Padaria Sol");
    expect(await screen.findByText("Sugerido: Aluguel")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Categoria" })).toHaveValue(CAT_ALUGUEL);
    expect(server.calls.some((call) => call.path === "/api/finance/suggestions/category" && call.query?.direction === "pagar" && call.query?.partyId)).toBe(true);
  });

  it("multa acima de 2% para pessoa física em conta a receber: aviso e nada é enviado", async () => {
    const user = userEvent.setup();
    open("receber");
    await pickParty(user, "Cliente", "Mar", "Maria Souza");
    await preencher(user, screen.getByLabelText("Descrição"), "Conserto");
    await preencher(user, screen.getByLabelText("Valor (R$)"), "100,00");
    await user.selectOptions(await screen.findByRole("combobox", { name: "Categoria" }), CAT_VENDAS);
    await preencher(user, screen.getByLabelText("Multa (%)"), "3");
    expect(await screen.findByText(/multa.*2 ?%.*pessoa física/iu)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    expect(postsTo("/api/finance/documents")).toHaveLength(0);
  });

  it("'Já está pago' pede a conta e manda settleNow junto", async () => {
    const user = userEvent.setup();
    open("pagar");
    await fillPagar(user);
    await user.click(screen.getByRole("checkbox", { name: "Já está pago" }));
    await user.selectOptions(await screen.findByLabelText("Conta do pagamento"), "cccccccc-0000-4000-8000-000000000001");
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(postsTo("/api/finance/documents")).toHaveLength(1));
    expect(postsTo("/api/finance/documents")[0]!.body).toMatchObject({
      settleNow: { bankAccountId: "cccccccc-0000-4000-8000-000000000001", method: expect.any(String) },
    });
  });

  it("'Salvar e criar outro igual' usa o /clone e deixa o painel aberto com o rascunho do título salvo", async () => {
    const user = userEvent.setup();
    const { onSaved } = open("pagar");
    await fillPagar(user);
    await user.click(screen.getByRole("button", { name: "Salvar e criar outro igual" }));
    await waitFor(() => expect(postsTo(`/api/finance/documents/${DOC_ID}/clone`)).toHaveLength(1));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("dialog", { name: "Nova conta a pagar" })).toBeInTheDocument();
    expect(await screen.findByLabelText("Descrição")).toHaveValue("Aluguel do espaço");
  });

  it("quem só pode criar não vê 'Já está pago' (o servidor também exige editar)", () => {
    mocks.access.current = fakeAccess({ denyActions: [["finance_payables", "edit"]] });
    open("pagar");
    expect(screen.queryByRole("checkbox", { name: "Já está pago" })).toBeNull();
  });

  it("acessibilidade (axe): formulário novo e título travado", async () => {
    const novo = open("pagar");
    await expectNoAxeViolations(document.body);
    novo.unmount();
    open("receber", { editing: makeSaleDetail() });
    await expectNoAxeViolations(document.body);
  });
});
