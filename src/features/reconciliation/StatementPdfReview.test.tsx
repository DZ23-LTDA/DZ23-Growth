import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, renderWithProviders, routeApi, setViewport } from "@/test/parties";

import type { PdfBatch } from "./api";
import { ACCOUNT_A, makeBatch, makePdfLine } from "./reconciliation.fixtures";
import { buildReviewLines, computeTotals, effectiveLine, type LineEdit } from "./pdf-review-logic";
import { StatementPdfReview } from "./StatementPdfReview";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const matchMediaOriginal = window.matchMedia;
const BATCH_ID = "99999999-0000-4000-8000-000000000001";
const BASE = `/api/finance/bank-accounts/${ACCOUNT_A}/statements/pdf/${BATCH_ID}`;
const LINE3 = "ffffffff-0000-4000-8000-000000000003";
const state = vi.hoisted(() => ({ batch: null as unknown }));

function reviewPosts() {
  return mockedApi.post.mock.calls.filter(([path]) => path === `${BASE}/review`).map(([, body]) => body as Record<string, unknown>);
}

function setup(props: { batch?: PdfBatch } = {}) {
  state.batch = props.batch ?? makeBatch();
  const onClose = vi.fn();
  const onImported = vi.fn();
  const user = userEvent.setup();
  const view = renderWithProviders(
    <StatementPdfReview bankAccountId={ACCOUNT_A} bankAccountName="Conta principal" batchId={BATCH_ID} onClose={onClose} onImported={onImported} />,
  );
  return { user, view, onClose, onImported };
}

const rowOf = (lineNo: number) => screen.getByLabelText(`Descrição da linha ${lineNo}`).closest("tr") as HTMLElement;

describe("StatementPdfReview (F3-I3 · extrato em PDF F3-PDF)", () => {
  beforeEach(() => {
    setViewport(1280);
    accessState.options = { allow: ["reconciliation"] };
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, {
      get: (path) => {
        if (path === BASE) return ok(state.batch);
        throw new Error(`GET inesperado ${path}`);
      },
      post: (path) => {
        if (path === `${BASE}/review`) return ok({ batchId: BATCH_ID, status: "importado", importId: "imp-9", newLines: 2, duplicateLines: 1, importedLines: 3, excludedLines: 0, differenceCents: -3_000, differenceAccepted: true });
        if (path === `${BASE}/discard`) return ok({ batchId: BATCH_ID, status: "descartado" });
        throw new Error(`POST inesperado ${path}`);
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: matchMediaOriginal });
  });

  it("mostra o cabeçalho, as linhas e marca a duvidosa com o motivo em português", async () => {
    setup();
    expect(await screen.findByRole("heading", { name: "Conferir extrato em PDF" })).toBeInTheDocument();
    expect(screen.getByText(/leiaute reconhecido: valor com C\/D/u)).toBeInTheDocument();
    expect(screen.getByText(/período de 01\/12\/2026 a 31\/12\/2026/u)).toBeInTheDocument();
    expect(screen.getByText(/3 páginas/u)).toBeInTheDocument();
    expect(screen.getByText(/Lido em 07\/12\/2026 10:00/u)).toBeInTheDocument();
    expect(screen.getByText(/some em 30 dias \(06\/01\/2027\)/u)).toBeInTheDocument();
    const duvidosa = rowOf(3);
    expect(duvidosa).toHaveAttribute("data-flagged", "true");
    expect(within(duvidosa).getByText("Não deu para saber se é entrada ou saída")).toBeInTheDocument();
    expect(within(duvidosa).getByRole("radio", { name: "Importar" })).not.toBeChecked();
    expect(within(duvidosa).getByRole("radio", { name: "Não importar" })).not.toBeChecked();
    expect(within(rowOf(1)).getByRole("radio", { name: "Importar" })).toBeChecked();
    expect(rowOf(1)).not.toHaveAttribute("data-flagged");
  });

  it("caixa de totais: só conta as linhas marcadas para importar e a diferença usa os saldos do PDF", async () => {
    setup();
    const caixa = await screen.findByRole("region", { name: "Totais do extrato em PDF" });
    expect(within(caixa).getByText("Saldo inicial do PDF").nextElementSibling).toHaveTextContent("R$ 1.000,00");
    expect(within(caixa).getByText("Saldo final do PDF").nextElementSibling).toHaveTextContent("R$ 1.150,00");
    expect(within(caixa).getByText("Soma das linhas marcadas para importar").nextElementSibling).toHaveTextContent("+R$ 150,00");
    expect(within(caixa).getByText("Diferença").nextElementSibling).toHaveTextContent("R$ 0,00");
    expect(within(caixa).getByRole("status")).toHaveTextContent("Bate com os saldos do PDF.");
  });

  it("Conferir e importar fica desligado até decidir a linha marcada, e diz quantas faltam", async () => {
    const { user } = setup();
    const botao = await screen.findByRole("button", { name: "Conferir e importar" });
    expect(botao).toBeDisabled();
    expect(screen.getByText("Faltam 1 linha para decidir ou completar.")).toBeInTheDocument();
    await user.click(within(rowOf(3)).getByRole("radio", { name: "Não importar" }));
    expect(botao).toBeEnabled();
    expect(screen.getByText("2 linhas prontas para importar.")).toBeInTheDocument();
  });

  it("soma que bate: importa sem pedir confirmação e manda só a decisão da linha marcada", async () => {
    const { user, onImported } = setup();
    await screen.findByRole("table");
    await user.click(within(rowOf(3)).getByRole("radio", { name: "Não importar" }));
    await user.click(screen.getByRole("button", { name: "Conferir e importar" }));
    await waitFor(() => expect(reviewPosts()).toHaveLength(1));
    expect(reviewPosts()[0]).toEqual({ lines: [{ id: LINE3, decision: "excluir" }] });
    expect(await screen.findByText("2 lançamentos entraram no extrato (1 já existia e não foi repetido).")).toBeInTheDocument();
    expect(screen.getByText(/A conciliação automática já rodou/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ir para a conciliação" }));
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it("soma que não bate: avisa o valor, pede 'Importar mesmo assim' e envia acceptDifference", async () => {
    const { user } = setup();
    await screen.findByRole("table");
    await user.click(within(rowOf(3)).getByRole("radio", { name: "Importar" }));
    const caixa = screen.getByRole("region", { name: "Totais do extrato em PDF" });
    expect(within(caixa).getByRole("status")).toHaveTextContent("A soma não bate com os saldos do PDF por R$ 30,00");
    expect(within(caixa).getByText("Diferença").nextElementSibling).toHaveTextContent("-R$ 30,00");
    await user.click(screen.getByRole("button", { name: "Conferir e importar" }));
    const aviso = await screen.findByRole("alertdialog");
    expect(aviso).toHaveTextContent("A soma não bate com os saldos do PDF por R$ 30,00. Importar mesmo assim?");
    expect(reviewPosts()).toHaveLength(0);
    await user.click(within(aviso).getByRole("button", { name: "Importar mesmo assim" }));
    await waitFor(() => expect(reviewPosts()).toHaveLength(1));
    expect(reviewPosts()[0]).toEqual({ lines: [{ id: LINE3, decision: "importar" }], acceptDifference: true });
  });

  it("corrigir o valor da linha marca 'corrigido', refaz a soma na hora e envia o valor em centavos", async () => {
    const { user } = setup();
    await screen.findByRole("table");
    const valor = screen.getByLabelText("Valor da linha 3");
    await user.clear(valor);
    await user.type(valor, "-30,00");
    await user.click(within(rowOf(3)).getByRole("radio", { name: "Importar" }));
    expect(within(rowOf(3)).getByText("corrigido")).toBeInTheDocument();
    const caixa = screen.getByRole("region", { name: "Totais do extrato em PDF" });
    // 200,00 − 50,00 − 30,00 = 120,00; o PDF espera +150,00: faltam 30,00.
    expect(within(caixa).getByText("Soma das linhas marcadas para importar").nextElementSibling).toHaveTextContent("+R$ 120,00");
    expect(within(caixa).getByText("Diferença").nextElementSibling).toHaveTextContent("R$ 30,00");
    await user.click(screen.getByRole("button", { name: "Conferir e importar" }));
    await user.click(await screen.findByRole("button", { name: "Importar mesmo assim" }));
    await waitFor(() => expect(reviewPosts()).toHaveLength(1));
    expect(reviewPosts()[0]).toEqual({ lines: [{ id: LINE3, decision: "importar", amountCents: -3_000 }], acceptDifference: true });
  });

  it("valor que não é número é recusado na linha", async () => {
    const { user } = setup();
    await screen.findByRole("table");
    const valor = screen.getByLabelText("Valor da linha 1");
    await user.clear(valor);
    await user.type(valor, "abc");
    expect(valor).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/Valor inválido/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Conferir e importar" })).toBeDisabled();
  });

  it("servidor recusa linhas (422): destaca cada uma com o problema", async () => {
    const { user } = setup();
    mockedApi.post.mockImplementation(async () => {
      throw apiError(422, "STATEMENT_PDF_REVIEW_INVALID", "Algumas linhas precisam da sua decisão ou de correção antes de importar. Confira as linhas indicadas.", { lines: [{ lineNo: 3, problem: "valor_ou_data_ausente" }] });
    });
    await screen.findByRole("table");
    await user.click(within(rowOf(3)).getByRole("radio", { name: "Importar" }));
    await user.click(screen.getByRole("button", { name: "Conferir e importar" }));
    await user.click(await screen.findByRole("button", { name: "Importar mesmo assim" }));
    expect(await within(rowOf(3)).findByText("Falta a data ou o valor")).toBeInTheDocument();
    expect(screen.getAllByRole("alert")[0]).toHaveTextContent("Algumas linhas precisam da sua decisão");
  });

  it("alguém já conferiu (409): avisa e recarrega a tela", async () => {
    const { user } = setup();
    mockedApi.post.mockImplementation(async () => { throw apiError(409, "STATEMENT_PDF_BATCH_CLOSED", "Este extrato em PDF já foi conferido ou descartado. Atualize a tela."); });
    await screen.findByRole("table");
    await user.click(within(rowOf(3)).getByRole("radio", { name: "Não importar" }));
    const antes = mockedApi.get.mock.calls.length;
    await user.click(screen.getByRole("button", { name: "Conferir e importar" }));
    expect(await screen.findByText(/Alguém já conferiu ou descartou este extrato/u)).toBeInTheDocument();
    await waitFor(() => expect(mockedApi.get.mock.calls.length).toBeGreaterThan(antes));
  });

  it("Descartar pede confirmação e não importa nada", async () => {
    const { user, onClose } = setup();
    await screen.findByRole("table");
    await user.click(screen.getByRole("button", { name: "Descartar" }));
    const aviso = await screen.findByRole("alertdialog");
    expect(aviso).toHaveTextContent("Descartar este extrato em PDF? Nada será importado.");
    expect(mockedApi.post).not.toHaveBeenCalled();
    await user.click(within(aviso).getByRole("button", { name: "Descartar" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith(`${BASE}/discard`, {}, expect.anything()));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(reviewPosts()).toHaveLength(0);
  });

  it("'Só as marcadas' mostra só a linha duvidosa", async () => {
    const { user } = setup();
    await screen.findByRole("table");
    await user.click(screen.getByRole("button", { name: "Só as marcadas (1)" }));
    expect(screen.getByLabelText("Descrição da linha 3")).toBeInTheDocument();
    expect(screen.queryByLabelText("Descrição da linha 1")).not.toBeInTheDocument();
  });

  it("PDF sem saldos: diz que não dá para conferir a soma e não pede confirmação", async () => {
    const { user } = setup({ batch: makeBatch({ openingBalanceCents: null, closingBalanceCents: null }) });
    await screen.findByRole("table");
    expect(screen.getByText("O PDF não trouxe saldos: confira as linhas uma a uma.")).toBeInTheDocument();
    await user.click(within(rowOf(3)).getByRole("radio", { name: "Importar" }));
    await user.click(screen.getByRole("button", { name: "Conferir e importar" }));
    await waitFor(() => expect(reviewPosts()).toHaveLength(1));
    expect(reviewPosts()[0]).toEqual({ lines: [{ id: LINE3, decision: "importar" }] });
  });

  it("perfil só com 'ver' (contador) enxerga o rascunho e os totais, sem campos nem botões", async () => {
    accessState.options = { allow: ["reconciliation"], denyActions: [["reconciliation", "create"]] };
    setup();
    await screen.findByRole("table");
    expect(screen.getByText(/o seu perfil não confere nem importa extratos/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Descrição da linha 1")).toBeDisabled();
    expect(screen.getByLabelText("Valor da linha 1")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Conferir e importar" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Descartar" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Totais do extrato em PDF" })).toBeInTheDocument();
  });

  it("lote já importado: só os números, sem editar", async () => {
    setup({ batch: makeBatch({ status: "importado", importedLines: 3, lines: [] }) });
    expect(await screen.findByText(/já foi conferido e importado \(3 linhas\)/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Conferir e importar" })).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("em 390 px cada linha vira um cartão, com os mesmos campos e a marca da dúvida", async () => {
    setViewport(390);
    setup();
    const lista = await screen.findByRole("list", { name: "Linhas lidas do extrato em PDF para conferir" });
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    const cartoes = Array.from(lista.querySelectorAll<HTMLElement>(":scope > li"));
    expect(cartoes).toHaveLength(3);
    expect(cartoes[2]).toHaveAttribute("data-flagged", "true");
    expect(within(cartoes[2]!).getByText("Não deu para saber se é entrada ou saída")).toBeInTheDocument();
    expect(within(cartoes[2]!).getByLabelText("Data da linha 3")).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe), larga e estreita", async () => {
    const wide = setup();
    await screen.findByRole("table");
    await expectNoAxeViolations(document.body);
    wide.view.unmount();
    setViewport(390);
    setup();
    await screen.findByRole("list", { name: "Linhas lidas do extrato em PDF para conferir" });
    await expectNoAxeViolations(document.body);
  });
});

describe("totais da conferência (centavos inteiros)", () => {
  const batch = makeBatch();
  const effective = (edits: Record<string, LineEdit> = {}) => batch.lines!.map((line) => effectiveLine(line, edits[line.id]));

  it("linha marcada sem decisão não entra na soma e conta como pendente", () => {
    const totals = computeTotals(batch, effective());
    expect(totals).toMatchObject({ importCount: 2, sumCents: 15_000, differenceCents: 0, undecided: 1, incomplete: 0 });
  });

  it("sem saldos no PDF a diferença é null", () => {
    expect(computeTotals({ openingBalanceCents: null, closingBalanceCents: 1 }, effective()).differenceCents).toBeNull();
  });

  it("linha a importar sem data ou valor conta como incompleta", () => {
    const edits: Record<string, LineEdit> = { [LINE3]: { decision: "importar", amountCents: null } };
    expect(computeTotals(batch, effective(edits)).incomplete).toBe(1);
  });

  it("só vão ao servidor as linhas marcadas ou corrigidas", () => {
    const lines = [
      makePdfLine({ id: "a", lineNo: 1 }),
      makePdfLine({ id: "b", lineNo: 2 }),
      makePdfLine({ id: "c", lineNo: 3, reasons: ["valor_ilegivel"], amountCents: null }),
    ];
    const edits: Record<string, LineEdit> = { b: { amountCents: -123 }, c: { decision: "importar", amountCents: 4_550, postedOn: "2026-12-02" } };
    const effectiveLines = lines.map((line) => effectiveLine(line, edits[line.id]));
    expect(buildReviewLines(effectiveLines, edits)).toEqual([
      { id: "b", decision: "importar", amountCents: -123 },
      { id: "c", decision: "importar", amountCents: 4_550, postedOn: "2026-12-02" },
    ]);
  });
});
