import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { CorrectionLetterDialog, type CorrectionLetterDialogProps } from "./CorrectionLetterDialog";
import { CCE_CONDITION, cceHashFor, detailRoutes, makeCorrection, makeDetail, makeLetter, newDetailFake, type DetailFake } from "./detail-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let fake: DetailFake;

const TEXT = "Corrigir o endereço de entrega para Rua das Flores, 100, Centro.";

function renderDialog(extra: Partial<CorrectionLetterDialogProps> = {}) {
  const props: CorrectionLetterDialogProps = {
    open: true,
    onOpenChange: vi.fn(),
    document: fake.detail,
    recipientName: "Padaria Sol",
    establishmentName: "Matriz",
    ...extra,
  };
  return { ...renderFiscal(<CorrectionLetterDialog {...props} />, `/dashboard/fiscal/${fake.detail.id}`), props };
}

const letterCalls = () => mockedApi.post.mock.calls.filter((call) => /\/correction-letters$/u.test(String(call[0])));
const previewCalls = () => mockedApi.post.mock.calls.filter((call) => /\/correction-letters\/preview$/u.test(String(call[0])));
const sendButton = () => screen.getByRole("button", { name: "Enviar carta de correção" });
const textBox = () => screen.findByLabelText(/Texto da correção/u);

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  fake = newDetailFake(makeDetail());
  routeApi(mockedApi, detailRoutes(fake));
});

describe("CorrectionLetterDialog — carta de correção (F4-I2)", () => {
  it("mostra a prévia do servidor: número, condição de uso literal, limites e o que a carta não corrige", async () => {
    fake.correction = makeCorrection({
      nextSequence: 3,
      previousLetters: [makeLetter({ sequence: 2, text: "Corrigir o bairro para Centro." })],
      warnings: [],
    });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Carta de correção" });
    const summary = await within(dialog).findByRole("group", { name: "Resumo da ação" });
    expect(within(summary).getByText(/carta de correção nº 3/u)).toBeInTheDocument();
    expect(within(summary).getByText(/R\$\s*150,00/u)).toBeInTheDocument();
    expect(within(summary).getByText("Padaria Sol")).toBeInTheDocument();
    expect(within(summary).getByText("Matriz")).toBeInTheDocument();
    expect(within(dialog).getByText(CCE_CONDITION)).toBeInTheDocument();
    expect(within(dialog).getByText(/o valor do imposto, base de cálculo e alíquota/u)).toBeInTheDocument();
    expect(within(dialog).getByText("A última carta deve consolidar as correções das anteriores.")).toBeInTheDocument();
    expect(within(dialog).getByText(/de 15 a 1000 caracteres/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Corrigir o bairro para Centro\./u)).toBeInTheDocument();
    expect(within(dialog).getByText(/3 de 20/u)).toBeInTheDocument();
  });

  it("manda o previewHash do texto que está na tela e a chave de idempotência", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Carta de correção" });
    await user.type(await textBox(), TEXT);
    await user.click(within(dialog).getByRole("checkbox", { name: /condição de uso/u }));
    await waitFor(() => expect(sendButton()).toBeEnabled());
    // A prévia que valeu foi a do texto inteiro (não a de uma letra só).
    expect(previewCalls().at(-1)![1]).toMatchObject({ text: TEXT });
    await user.click(sendButton());
    await waitFor(() => expect(letterCalls()).toHaveLength(1));
    const body = letterCalls()[0]![1] as { text: string; previewHash: string; idempotencyKey: string };
    expect(body).toMatchObject({ text: TEXT, previewHash: cceHashFor(TEXT) });
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect((letterCalls()[0]![2] as { idempotencyKey?: string }).idempotencyKey).toBe(body.idempotencyKey);
    const status = await within(dialog).findByRole("status");
    expect(status).toHaveTextContent("Carta de correção nº 1 registrada");
    expect(status).toHaveTextContent("135260000000999");
  });

  it("não envia sem marcar a condição de uso, nem com texto fora do tamanho do servidor", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Carta de correção" });
    await textBox();
    expect(sendButton()).toBeDisabled();
    await user.type(await textBox(), "curto");
    await user.click(within(dialog).getByRole("checkbox", { name: /condição de uso/u }));
    expect(sendButton()).toBeDisabled();
    await user.clear(await textBox());
    await user.type(await textBox(), TEXT);
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await user.click(within(dialog).getByRole("checkbox", { name: /condição de uso/u }));
    expect(sendButton()).toBeDisabled();
    expect(letterCalls()).toHaveLength(0);
  });

  it("CT-e pede as correções (grupo, campo e novo valor) e as manda junto", async () => {
    fake.detail = makeDetail({ type: "cte" });
    fake.correction = makeCorrection({ model: "cte", requiresChanges: true });
    routeApi(mockedApi, detailRoutes(fake));
    const user = userEvent.setup();
    renderDialog({ document: fake.detail });
    const dialog = await screen.findByRole("dialog", { name: "Carta de correção" });
    await user.type(await textBox(), TEXT);
    await user.click(within(dialog).getByRole("checkbox", { name: /condição de uso/u }));
    // Sem nenhuma correção estruturada, o servidor não aceita: o botão fica parado.
    expect(sendButton()).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "Adicionar correção" }));
    await user.type(within(dialog).getByLabelText("Grupo"), "toma3");
    await user.type(within(dialog).getByLabelText("Campo"), "xNome");
    await user.type(within(dialog).getByLabelText("Novo valor"), "Padaria Sol Ltda");
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await user.click(sendButton());
    await waitFor(() => expect(letterCalls()).toHaveLength(1));
    expect(letterCalls()[0]![1]).toMatchObject({
      text: TEXT,
      changes: [{ group: "toma3", field: "xNome", value: "Padaria Sol Ltda" }],
      previewHash: cceHashFor(TEXT, [{ group: "toma3", field: "xNome", value: "Padaria Sol Ltda" }]),
    });
  });

  it("linha de correção incompleta bloqueia o envio e aponta a linha; nada é descartado em silêncio", async () => {
    fake.detail = makeDetail({ type: "cte" });
    fake.correction = makeCorrection({ model: "cte", requiresChanges: true });
    routeApi(mockedApi, detailRoutes(fake));
    const user = userEvent.setup();
    renderDialog({ document: fake.detail });
    const dialog = await screen.findByRole("dialog", { name: "Carta de correção" });
    await user.type(await textBox(), TEXT);
    await user.click(within(dialog).getByRole("checkbox", { name: /condição de uso/u }));
    // Correção 1 completa; correção 2 só com o grupo.
    await user.click(within(dialog).getByRole("button", { name: "Adicionar correção" }));
    await user.click(within(dialog).getByRole("button", { name: "Adicionar correção" }));
    const groups = within(dialog).getAllByLabelText("Grupo");
    const fields = within(dialog).getAllByLabelText("Campo");
    const values = within(dialog).getAllByLabelText("Novo valor");
    await user.type(groups[0]!, "toma3");
    await user.type(fields[0]!, "xNome");
    await user.type(values[0]!, "Padaria Sol Ltda");
    await user.type(groups[1]!, "ide");
    const warning = await within(dialog).findByText(/Correção 2 está incompleta: preencha campo e novo valor/u);
    expect(warning).toBeInTheDocument();
    expect(within(dialog).getAllByRole("group", { name: /Correção/u })[1]).toHaveAccessibleDescription(/Correção 2 está incompleta/u);
    await waitFor(() => expect(sendButton()).toBeDisabled());
    expect(letterCalls()).toHaveLength(0);
    // Completar a linha libera o envio e a correção 2 vai junto.
    await user.type(fields[1]!, "cUF");
    await user.type(values[1]!, "35");
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(within(dialog).queryByText(/está incompleta/u)).toBeNull();
    await user.click(sendButton());
    await waitFor(() => expect(letterCalls()).toHaveLength(1));
    expect((letterCalls()[0]![1] as { changes: unknown[] }).changes).toHaveLength(2);
  });

  it("F7-FILA-EXTERNA: a carta anterior que está saindo, não saiu ou ficou sem resposta aparece com a situação", async () => {
    const sending = { action: "corrigir", code: null, since: "2026-12-26T12:00:00.000Z", responsibleId: "pessoa-sintetica" } as const;
    fake.correction = makeCorrection({ nextSequence: 4, previousLetters: [
      makeLetter({ id: "carta-1", sequence: 1, text: "Primeira SINTETICA." }), makeLetter({ id: "carta-2", sequence: 2, text: "Segunda SINTETICA.", sending: { ...sending, state: "enviando" } }),
      makeLetter({ id: "carta-3", sequence: 3, text: "Terceira SINTETICA.", sending: { ...sending, state: "nao_saiu" } }),
      makeLetter({ id: "carta-4", sequence: 4, text: "Quarta SINTETICA.", sending: { ...sending, state: "nao_saiu", code: "FISCAL_CCE_NOT_ALLOWED" } }),
    ] });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Carta de correção" });
    const item = async (text: string) => (await within(dialog).findByText(new RegExp(text, "u"))).closest("li")!;
    expect(await item("Primeira")).not.toHaveTextContent(/Enviando|Não saiu|Responsável/u);
    expect(await item("Segunda")).toHaveTextContent(/Enviando.*Não precisa enviar outra/u);
    expect(await item("Terceira")).toHaveTextContent(/Não saiu.*não vale.*Responsável: quem fez o pedido/u);
    expect(await item("Quarta")).toHaveTextContent(/Não saiu.*a nota não estava mais autorizada.*Responsável/u);
  });

  it("prévia vencida (FISCAL_CCE_PREVIEW_STALE): refaz a prévia, avisa e exige a confirmação de novo", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Carta de correção" });
    await user.type(await textBox(), TEXT);
    await user.click(within(dialog).getByRole("checkbox", { name: /condição de uso/u }));
    await waitFor(() => expect(sendButton()).toBeEnabled());
    // Entre a prévia e o envio outra carta foi registrada: o servidor recusa a prévia antiga.
    fake.forced.set(`POST /api/fiscal/v2/documents/${fake.detail.id}/correction-letters`, () => {
      throw apiError(409, "FISCAL_CCE_PREVIEW_STALE", "A nota ou as cartas mudaram desde a prévia.");
    });
    fake.correction = makeCorrection({ nextSequence: 2, previousLetters: [makeLetter({ sequence: 1, text: "Corrigir o bairro para Centro." })] });
    const previewsBefore = previewCalls().length;
    await user.click(sendButton());
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("A nota ou as cartas mudaram desde a prévia.");
    expect(alert).toHaveTextContent("A prévia foi atualizada");
    await waitFor(() => expect(previewCalls().length).toBeGreaterThan(previewsBefore));
    // A tela mostra a prévia nova (carta nº 2 e a carta anterior) e pede a concordância de novo.
    expect(await within(dialog).findByText(/Esta será a carta nº 2 de 20/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Corrigir o bairro para Centro\./u)).toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox", { name: /condição de uso/u })).not.toBeChecked();
    expect(sendButton()).toBeDisabled();
    // Confirmando de novo, a carta segue com o hash da prévia nova.
    fake.forced.clear();
    await user.click(within(dialog).getByRole("checkbox", { name: /condição de uso/u }));
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await user.click(sendButton());
    expect(await within(dialog).findByText(/Carta de correção nº 1 registrada/u)).toBeInTheDocument();
  });

  it("carta sem a prova do emissor aparece como pendente e a nova tentativa usa a mesma chave", async () => {
    const user = userEvent.setup();
    let attempts = 0;
    fake.forced.set(`POST /api/fiscal/v2/documents/${fake.detail.id}/correction-letters`, () => {
      attempts += 1;
      return {
        success: true,
        data: {
          letter: makeLetter({ state: attempts === 1 ? "pendente" : "registrada", protocol: attempts === 1 ? null : "135260000000777", text: TEXT }),
          document: fake.detail, warnings: [], archived: false,
          message: attempts === 1 ? "O emissor ainda não devolveu a prova do evento. Repita com a mesma chave." : null,
          sequenceDivergence: null,
        },
      };
    });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Carta de correção" });
    await user.type(await textBox(), TEXT);
    await user.click(within(dialog).getByRole("checkbox", { name: /condição de uso/u }));
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await user.click(sendButton());
    const pending = await within(dialog).findByRole("status");
    expect(pending).toHaveTextContent(/Carta de correção em andamento/u);
    expect(pending).toHaveTextContent("O emissor ainda não devolveu a prova do evento");
    expect(pending).not.toHaveTextContent(/registrada/u);
    await user.click(within(dialog).getByRole("button", { name: "Consultar de novo" }));
    expect(await within(dialog).findByText(/Carta de correção nº 1 registrada/u)).toBeInTheDocument();
    const keys = letterCalls().map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("avisa quando o emissor numerou a carta diferente do DZ23", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/fiscal/v2/documents/${fake.detail.id}/correction-letters`, () => ({
      success: true,
      data: { letter: makeLetter({ text: TEXT }), document: fake.detail, warnings: [], archived: true, message: null, sequenceDivergence: { expected: 1, provider: 2 } },
    }));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Carta de correção" });
    await user.type(await textBox(), TEXT);
    await user.click(within(dialog).getByRole("checkbox", { name: /condição de uso/u }));
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await user.click(sendButton());
    expect(await within(dialog).findByText(/o emissor numerou esta carta como 2/u)).toBeInTheDocument();
  });

  it("limite de cartas ou nota que não aceita: mostra o motivo do servidor e não deixa enviar", async () => {
    fake.correction = makeCorrection({ allowed: false, code: "FISCAL_CCE_LIMIT_REACHED", reason: "A nota já tem as 20 cartas permitidas.", nextSequence: null });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Carta de correção" });
    expect(await within(dialog).findByText("A nota já tem as 20 cartas permitidas.")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Enviar carta de correção" })).toBeNull();
  });

  it("mostra o aviso do servidor quando o texto parece corrigir valor ou imposto", async () => {
    fake.correction = makeCorrection({ warnings: [{ kind: "valor", match: "valor", message: "O texto parece corrigir valor. A carta não corrige valores." }] });
    const user = userEvent.setup();
    renderDialog();
    await user.type(await textBox(), "Corrigir o valor total do produto para outro.");
    expect(await screen.findByText("O texto parece corrigir valor. A carta não corrige valores.")).toBeInTheDocument();
  });

  it("prévia velha ou carta recusada: mostra o motivo do servidor", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/fiscal/v2/documents/${fake.detail.id}/correction-letters`, () => {
      throw apiError(422, "FISCAL_CCE_REJECTED", "A autoridade recusou a carta de correção. A nota continua autorizada e a carta não conta.");
    });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Carta de correção" });
    await user.type(await textBox(), TEXT);
    await user.click(within(dialog).getByRole("checkbox", { name: /condição de uso/u }));
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await user.click(sendButton());
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("A autoridade recusou a carta de correção");
  });

  it("sem violações de acessibilidade", async () => {
    renderDialog();
    await textBox();
    await expectNoAxeViolations(document.body);
  });
});
