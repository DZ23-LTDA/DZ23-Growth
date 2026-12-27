import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { CancelDialog, type CancelDialogProps } from "./CancelDialog";
import { CANCEL_HASH, NOW, detailRoutes, makeCancellation, makeDetail, newDetailFake, type DetailFake } from "./detail-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let fake: DetailFake;

const JUSTIFICATION = "Venda desfeita a pedido do cliente antes da entrega.";

function renderDialog(extra: Partial<CancelDialogProps> = {}) {
  const props: CancelDialogProps = {
    open: true,
    onOpenChange: vi.fn(),
    document: fake.detail,
    recipientName: "Padaria Sol",
    establishmentName: "Matriz",
    ...extra,
  };
  return { ...renderFiscal(<CancelDialog {...props} />, `/dashboard/fiscal/${fake.detail.id}`), props };
}

const cancelCalls = () => mockedApi.post.mock.calls.filter((call) => String(call[0]).endsWith("/cancel"));
const confirmButton = () => screen.findByRole("button", { name: "Confirmar cancelamento" });

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  fake = newDetailFake(makeDetail());
  routeApi(mockedApi, detailRoutes(fake));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("CancelDialog — cancelamento (F4-I2)", () => {
  it("se dá para desfazer é o servidor quem diz: a frase da prévia aparece como veio (sem texto fixo na tela)", async () => {
    fake.cancellation = { ...fake.cancellation, reversibility: "Frase SINTETICA do servidor: depois de homologado, não volta." };
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    expect(await within(dialog).findByText("Frase SINTETICA do servidor: depois de homologado, não volta.")).toBeInTheDocument();
    expect(within(dialog).queryByText(/Se a venda continuar valendo/u)).toBeNull();
  });

  it("cancelar mostra prazo e consequência e manda o previewHash", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    // Resumo da ação: nota, valor, destinatário e estabelecimento.
    const summary = await within(dialog).findByRole("group", { name: "Resumo da ação" });
    expect(within(summary).getByText(/NF-e nº 123/u)).toBeInTheDocument();
    expect(within(summary).getByText(/R\$\s*150,00/u)).toBeInTheDocument();
    expect(within(summary).getByText("Padaria Sol")).toBeInTheDocument();
    expect(within(summary).getByText("Matriz")).toBeInTheDocument();
    // Prazo (do servidor) e consequências.
    expect(await within(dialog).findByText(/até 15\/12\/2026 12:00/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/restam 5 dias/u)).toBeInTheDocument();
    expect(within(dialog).getByText("O título no financeiro NÃO é cancelado: ajuste-o à parte.")).toBeInTheDocument();
    expect(within(dialog).getByText(/Ajuste SINIEF 07\/05, cláusula décima/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/não pode ser desfeito/u)).toBeInTheDocument();

    await user.type(within(dialog).getByLabelText(/Justificativa do cancelamento/u), JUSTIFICATION);
    await user.click(await confirmButton());
    await waitFor(() => expect(cancelCalls()).toHaveLength(1));
    const body = cancelCalls()[0]![1] as { justification: string; previewHash: string; idempotencyKey: string };
    expect(body.previewHash).toBe(CANCEL_HASH);
    expect(body.justification).toBe(JUSTIFICATION);
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect((cancelCalls()[0]![2] as { idempotencyKey?: string }).idempotencyKey).toBe(body.idempotencyKey);
    expect(await screen.findByText(/A nota foi cancelada/u)).toBeInTheDocument();
  });

  it("já havia um pedido em conferência: a tela diz isso e que nada novo foi enviado", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDialog();
    fake.forced.set(`POST /api/fiscal/v2/documents/${fake.detail.id}/cancel`, () => ({ success: true, data: { document: { ...fake.detail, status: "cancelamento_pendente", cancellationAlreadyRequested: true } } }));
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    await user.type(await within(dialog).findByLabelText(/Justificativa do cancelamento/u), JUSTIFICATION);
    await user.click(await confirmButton());
    expect(await screen.findByText(/Já existe um pedido de cancelamento desta nota em conferência.*Nada novo foi enviado/u)).toBeInTheDocument();
  });

  it("sem prazo conferido o servidor explica e a tela não inventa data", async () => {
    fake.cancellation = makeCancellation({ deadline: null, deadlineNote: "O prazo depende da prefeitura que emitiu a nota.", deadlineSource: "Sem ato nacional" });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    expect(await within(dialog).findByText("O prazo depende da prefeitura que emitiu a nota.")).toBeInTheDocument();
    expect(within(dialog).queryByText(/restam/u)).toBeNull();
  });

  it("justificativa curta não deixa confirmar", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    const confirm = await confirmButton();
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Justificativa do cancelamento/u), "curta demais");
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByText(/12 de 255/u)).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/Justificativa do cancelamento/u), " agora vai ficar bom");
    expect(confirm).toBeEnabled();
    expect(cancelCalls()).toHaveLength(0);
  });

  it("prazo vencido mostra o motivo do servidor e não deixa confirmar", async () => {
    fake.cancellation = makeCancellation({ allowed: false, reason: "O prazo para cancelar esta NF-e terminou em 05/12/2026. Peça a devolução ao cliente.", code: "FISCAL_CANCEL_DEADLINE_PASSED" });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    expect(await within(dialog).findByText(/O prazo para cancelar esta NF-e terminou em 05\/12\/2026/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar cancelamento" })).toBeNull();
    expect(within(dialog).queryByLabelText(/Justificativa do cancelamento/u)).toBeNull();
  });

  it("clique duplo manda uma requisição só, com a mesma chave", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    await user.type(await within(dialog).findByLabelText(/Justificativa do cancelamento/u), JUSTIFICATION);
    const original = mockedApi.post.getMockImplementation()!;
    mockedApi.post.mockImplementation(async (path: string, arg?: unknown, options?: unknown) => {
      if (path.endsWith("/cancel")) await gate;
      return original(path, arg, options);
    });
    const confirm = await confirmButton();
    await user.dblClick(confirm);
    release?.();
    await screen.findByText(/A nota foi cancelada/u);
    expect(cancelCalls()).toHaveLength(1);
  });

  it("a chave nasce com a janela: a mesma chave em toda tentativa do mesmo texto", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    let attempts = 0;
    fake.forced.set(`POST /api/fiscal/v2/documents/${fake.detail.id}/cancel`, () => {
      attempts += 1;
      if (attempts === 1) throw new ApiError({ code: "network", message: "Failed to fetch" });
      return { success: true, data: { document: fake.afterCancel(fake.detail) } };
    });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    await user.type(await within(dialog).findByLabelText(/Justificativa do cancelamento/u), JUSTIFICATION);
    await user.click(await confirmButton());
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/Sem conexão/u);
    await user.click(await confirmButton());
    await screen.findByText(/A nota foi cancelada/u);
    const keys = cancelCalls().map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("prévia velha: pede a prévia de novo e a chave é outra", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    await user.type(await within(dialog).findByLabelText(/Justificativa do cancelamento/u), JUSTIFICATION);
    fake.cancellation = makeCancellation({ previewHash: "f".repeat(64) });
    fake.forced.set(`POST /api/fiscal/v2/documents/${fake.detail.id}/cancel`, () => {
      throw apiError(409, "FISCAL_CANCEL_PREVIEW_STALE", "A nota mudou desde a prévia. Abra a prévia de novo.");
    });
    await user.click(await confirmButton());
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("A nota mudou desde a prévia");
    fake.forced.clear();
    await user.click(within(alert).getByRole("button", { name: "Ver a prévia de novo" }));
    await user.type(await within(dialog).findByLabelText(/Justificativa do cancelamento/u), JUSTIFICATION);
    await user.click(await confirmButton());
    await screen.findByText(/A nota foi cancelada/u);
    const calls = cancelCalls().map((call) => call[1] as { previewHash: string; idempotencyKey: string });
    expect(calls[0]!.previewHash).toBe(CANCEL_HASH);
    expect(calls[1]!.previewHash).toBe("f".repeat(64));
    expect(calls[1]!.idempotencyKey).not.toBe(calls[0]!.idempotencyKey);
  });

  it("cancelamento pendente aparece como Cancelamento em andamento", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    fake.afterCancel = (document) => ({ ...document, status: "cancelamento_pendente" });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    await user.type(await within(dialog).findByLabelText(/Justificativa do cancelamento/u), JUSTIFICATION);
    await user.click(await confirmButton());
    const result = await within(dialog).findByRole("status");
    expect(result).toHaveTextContent("Cancelamento em andamento");
    expect(result).not.toHaveTextContent("A nota foi cancelada");
  });

  it.each([
    ["autorizada", /continua Autorizada/u],
    ["situacao_incerta", /Situação incerta — consultando/u],
    ["rejeitada", /Rejeitada — veja o motivo/u],
  ] as const)("resposta com status %s nunca diz que a nota foi cancelada", async (status, expected) => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    fake.afterCancel = (document) => ({ ...document, status });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    await user.type(await within(dialog).findByLabelText(/Justificativa do cancelamento/u), JUSTIFICATION);
    await user.click(await confirmButton());
    const result = await within(dialog).findByRole("status");
    expect(result).toHaveTextContent(expected);
    expect(result).not.toHaveTextContent("A nota foi cancelada");
  });

  it("o servidor recusa: mostra o motivo e a nota continua autorizada", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    fake.forced.set(`POST /api/fiscal/v2/documents/${fake.detail.id}/cancel`, () => {
      throw apiError(422, "FISCAL_CANCEL_REJECTED", "A autoridade recusou o cancelamento. A nota continua autorizada.");
    });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    await user.type(await within(dialog).findByLabelText(/Justificativa do cancelamento/u), JUSTIFICATION);
    await user.click(await confirmButton());
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("A autoridade recusou o cancelamento. A nota continua autorizada.");
  });

  it("não deixa o erro da prévia sem saída: mostra o motivo e Tentar de novo", async () => {
    fake.forced.set(`GET /api/fiscal/v2/documents/${fake.detail.id}/cancellation`, () => {
      throw apiError(500, "INTERNAL", "Erro interno");
    });
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cancelar nota fiscal" });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Erro interno");
    fake.forced.clear();
    await user.click(within(dialog).getByRole("button", { name: "Tentar de novo" }));
    expect(await within(dialog).findByLabelText(/Justificativa do cancelamento/u)).toBeInTheDocument();
  });

  it("sem violações de acessibilidade", async () => {
    // Relógio real: com a data falsa o `esperarReactOcioso` do axe não espera as consultas que ainda chegam.
    vi.useRealTimers();
    renderDialog();
    await screen.findByLabelText(/Justificativa do cancelamento/u);
    await expectNoAxeViolations(document.body);
  });
});
