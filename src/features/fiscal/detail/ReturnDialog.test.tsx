import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { makeDetail, newDetailFake, type DetailFake } from "./detail-test-support";
import { ReturnDialog, type ReturnDialogProps } from "./ReturnDialog";
import { RETURN_DOCUMENT_ID, RETURN_RULE_NAME, makeHeld, makeRelated, newReturnsFake, returnHashFor, returnRoutes, type ReturnsFake } from "./returns-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let detail: DetailFake;
let returns: ReturnsFake;

function renderDialog(extra: Partial<ReturnDialogProps> = {}) {
  const props: ReturnDialogProps = { open: true, onOpenChange: vi.fn(), document: detail.detail, recipientName: "Padaria Sol", establishmentName: "Matriz", ...extra };
  return { ...renderFiscal(<ReturnDialog {...props} />, `/dashboard/fiscal/${detail.detail.id}`), props };
}

const posts = (suffix: string) => mockedApi.post.mock.calls.filter((call) => String(call[0]).endsWith(suffix));

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  detail = newDetailFake(makeDetail());
  returns = newReturnsFake();
  routeApi(mockedApi, returnRoutes(detail, returns));
});

describe("ReturnDialog — devolução (F4-E4)", () => {
  it("mostra o saldo por item do servidor e a prévia (valor, natureza, CFOP) e manda as quantidades com o previewHash", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Devolver itens da nota" });
    expect(await within(dialog).findByText("Mesa SINTETICA")).toBeInTheDocument();
    expect(within(dialog).getByText("Faturado 5 · Já devolvido 1 · Disponível 4")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Confirmar devolução" })).toBeDisabled();

    await user.type(within(dialog).getByLabelText("Quantidade a devolver de Mesa SINTETICA"), "2");
    const summary = await within(dialog).findByRole("group", { name: "Prévia da devolução" });
    expect(await within(summary).findByText(/R\$\s*123,45/u)).toBeInTheDocument();
    expect(within(summary).getByText(RETURN_RULE_NAME)).toBeInTheDocument();
    expect(within(summary).getByText(/CFOP 1202/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/O financeiro abate o título aberto/u)).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Confirmar devolução" }));
    await waitFor(() => expect(posts("/returns")).toHaveLength(1));
    const body = posts("/returns")[0]![1] as { lines: Array<{ itemId: string; quantity: string }>; previewHash: string; idempotencyKey: string };
    expect(body.lines).toEqual([{ itemId: "linha-1", quantity: "2" }]);
    expect(body.previewHash).toBe(returnHashFor([{ itemId: "linha-1", quantity: "2" }]));
    expect(body).not.toHaveProperty("settledByHandCents");
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect((posts("/returns")[0]![2] as { idempotencyKey?: string }).idempotencyKey).toBe(body.idempotencyKey);
    const done = await within(dialog).findByRole("status", { name: "Resultado da devolução" });
    expect(within(done).getByText(/Devolução autorizada/u)).toBeInTheDocument();
    expect(within(done).getByRole("link", { name: "Abrir a nota de devolução" })).toHaveAttribute("href", `/dashboard/fiscal/${RETURN_DOCUMENT_ID}`);
  });

  it("devolver tudo preenche o disponível de cada item; acima do saldo o servidor recusa e nada é enviado", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Devolver itens da nota" });
    await user.click(await within(dialog).findByRole("button", { name: "Devolver tudo o que está disponível" }));
    expect(within(dialog).getByLabelText("Quantidade a devolver de Mesa SINTETICA")).toHaveValue("4");
    expect(within(dialog).getByLabelText("Quantidade a devolver de Cadeira SINTETICA")).toHaveValue("2");
    await waitFor(() => expect(posts("/returns/preview").at(-1)?.[1]).toEqual({ lines: [{ itemId: "linha-1", quantity: "4" }, { itemId: "linha-2", quantity: "2" }] }));

    const field = within(dialog).getByLabelText("Quantidade a devolver de Mesa SINTETICA");
    await user.clear(field);
    await user.type(field, "9");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/passa do que foi faturado/u);
    expect(within(dialog).getByRole("button", { name: "Confirmar devolução" })).toBeDisabled();
    expect(posts("/returns")).toHaveLength(0);
  });

  it("R27: a última devolução que não soma o pago mostra a diferença antes de confirmar; centavo de arredondamento e imposto que mudou têm textos próprios", async () => {
    const user = userEvent.setup();
    returns.closing = { paidCents: 10_001, returnedCents: 10_000, rounding: true };
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Devolver itens da nota" });
    await user.click(await within(dialog).findByRole("button", { name: "Devolver tudo o que está disponível" }));
    const notice = await within(dialog).findByRole("note", { name: "Diferença para o que o cliente pagou" });
    expect(notice).toHaveTextContent(/O cliente pagou R\$\s*100,01.*somam R\$\s*100,00.*R\$\s*0,01 a menos.*arredondamento/u);
    expect(within(dialog).getByRole("button", { name: "Confirmar devolução" })).toBeEnabled();

    returns.closing = { paidCents: 10_000, returnedCents: 10_650, rounding: false };
    await user.clear(within(dialog).getByLabelText("Quantidade a devolver de Cadeira SINTETICA"));
    await waitFor(() => expect(within(dialog).getByRole("note", { name: "Diferença para o que o cliente pagou" })).toHaveTextContent(/R\$\s*6,50 a mais.*imposto.*contador/u));
  });

  it("quantidade fora do formato fica no campo, sem pedir prévia", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Devolver itens da nota" });
    await user.type(await within(dialog).findByLabelText("Quantidade a devolver de Mesa SINTETICA"), "1,5");
    expect(await within(dialog).findByText(/Use ponto e até 4 casas/u)).toBeInTheDocument();
    expect(posts("/returns/preview")).toHaveLength(0);
  });

  it("emissor sem devolução: o motivo do servidor aparece e não há como confirmar", async () => {
    returns.capability = { available: false, reason: "O emissor SINTETICO não emite NF-e de devolução." };
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Devolver itens da nota" });
    await user.type(await within(dialog).findByLabelText("Quantidade a devolver de Mesa SINTETICA"), "1");
    expect(await within(dialog).findByText("O emissor SINTETICO não emite NF-e de devolução.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Confirmar devolução" })).toBeDisabled();
  });

  it("R-27-25: devolução que a trava vai recusar mostra o aviso e não oferece a confirmação", async () => {
    const notice = "Este documento (NF-e) não vai sair pelo DZ23: a data da nota original é 31/12/2026, a nota sairia em 04/01/2027. Fale com o seu contador.";
    const post = mockedApi.post.getMockImplementation()!;
    mockedApi.post.mockImplementation(async (...args: Parameters<typeof post>) => {
      const answer = await post(...args) as { data: { preview: { blocked?: true; preview: { warnings: string[] } } } };
      if (String(args[0]).endsWith("/returns/preview")) Object.assign(answer.data.preview, { blocked: true, preview: { ...answer.data.preview.preview, warnings: [notice] } });
      return answer;
    });
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Devolver itens da nota" });
    await user.type(await within(dialog).findByLabelText("Quantidade a devolver de Mesa SINTETICA"), "1");
    expect(await within(dialog).findByText(notice)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar devolução" })).not.toBeInTheDocument();
    detail.forced.set(`POST /api/fiscal/v2/documents/${detail.detail.id}/returns`, () => { throw apiError(409, "FISCAL_RELEASE_BLOCKED", "A devolução ficou guardada em Tarefas.", { taskId: "tarefa-SINTETICA" }); });
    await user.click(within(dialog).getByRole("button", { name: "Guardar a devolução" }));
    expect(await within(dialog).findByRole("status", { name: "Devolução guardada" })).toHaveTextContent("A devolução ficou guardada em Tarefas.");
    expect(within(dialog).getByRole("link", { name: "Abrir Tarefas" })).toHaveAttribute("href", "/tasks");
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("R27: guardada mostra o que já foi feito e o que falta", async () => {
    const held = makeHeld();
    detail.forced.set(`POST /api/fiscal/v2/documents/${detail.detail.id}/returns`, () => { throw apiError(409, "FISCAL_RELEASE_BLOCKED", "A devolução ficou guardada.", { taskId: held.taskId, held }); });
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Devolver itens da nota" });
    await user.type(await within(dialog).findByLabelText("Quantidade a devolver de Mesa SINTETICA"), "1");
    const confirm = within(dialog).getByRole("button", { name: "Confirmar devolução" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(confirm);
    const kept = await within(dialog).findByRole("status", { name: "Devolução guardada" });
    expect(within(within(kept).getByRole("list", { name: "Já feito" })).getAllByRole("listitem").map((line) => line.textContent)).toEqual(held.done);
    expect(within(within(kept).getByRole("list", { name: "Falta" })).getAllByRole("listitem").map((line) => line.textContent)).toEqual(held.missing);
  });

  it("R27: desconto já lançado na venda pede o valor antes de confirmar, recusa o que passa da devolução e manda em centavos", async () => {
    returns.handDiscountCents = 30_000;
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Devolver itens da nota" });
    await user.type(await within(dialog).findByLabelText("Quantidade a devolver de Mesa SINTETICA"), "1");
    expect(await within(dialog).findByRole("note", { name: "Desconto já lançado nesta venda" })).toHaveTextContent(/R\$\s*300,00 de desconto.*não abater duas vezes/u);
    const confirm = within(dialog).getByRole("button", { name: "Confirmar devolução" });
    expect(confirm).toBeDisabled();
    const field = within(dialog).getByLabelText(/já descontou ou devolveu por fora/u);
    await user.type(field, "123,46");
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/até R\$\s*123,45/u);
    expect(confirm).toBeDisabled();
    await user.clear(field);
    await user.type(field, "100,50");
    await user.click(confirm);
    await waitFor(() => expect(posts("/returns")).toHaveLength(1));
    expect(posts("/returns")[0]![1]).toMatchObject({ settledByHandCents: 10_050 });
  });

  it("prévia velha na confirmação → pede para ver a prévia de novo; tentar de novo usa a MESMA chave", async () => {
    detail.forced.set(`POST /api/fiscal/v2/documents/${detail.detail.id}/returns`, () => { throw apiError(409, "FISCAL_PREVIEW_STALE", "A operação mudou depois da prévia dos impostos."); });
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Devolver itens da nota" });
    await user.type(await within(dialog).findByLabelText("Quantidade a devolver de Mesa SINTETICA"), "1");
    const confirm = within(dialog).getByRole("button", { name: "Confirmar devolução" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(confirm);
    expect(await within(dialog).findByRole("button", { name: "Ver a prévia de novo" })).toBeInTheDocument();
    await user.click(confirm);
    await waitFor(() => expect(posts("/returns")).toHaveLength(2));
    const [first, second] = posts("/returns").map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey);
    expect(second).toBe(first);
  });

  it("saldo indisponível (emissão avulsa) mostra o motivo do servidor", async () => {
    returns.related = makeRelated({ balance: null, balanceUnavailable: "O DZ23 não tem os itens faturados desta nota (emissão avulsa)." });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Devolver itens da nota" });
    expect(await within(dialog).findByText(/não tem os itens faturados desta nota/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar devolução" })).toBeNull();
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Devolver itens da nota" });
    await user.type(await within(dialog).findByLabelText("Quantidade a devolver de Mesa SINTETICA"), "1");
    await within(dialog).findByRole("group", { name: "Prévia da devolução" });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });
});
