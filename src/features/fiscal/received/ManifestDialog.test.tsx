import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { ManifestDialog, type ManifestDialogProps } from "./ManifestDialog";
import { NOTE_1, NOW, PREVIEW_HASH, makePreview, makeReceived, newReceivedFake, receivedRoutes, type FakeReceived } from "./received-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let fake: FakeReceived;

const JUSTIFICATION = "A mercadoria não chegou ao nosso estabelecimento.";
const CONCLUSIVE = "Entendo que esta manifestação é conclusiva e não pode ser desfeita.";

function renderDialog(kind: ManifestDialogProps["kind"], extra: Partial<ManifestDialogProps> = {}) {
  const props: ManifestDialogProps = {
    open: true,
    onOpenChange: vi.fn(),
    note: fake.notes[0]!,
    kind,
    establishmentName: "Matriz",
    ...extra,
  };
  return { ...renderFiscal(<ManifestDialog {...props} />, "/dashboard/fiscal?aba=recebidas"), props };
}

const manifestCalls = () => mockedApi.post.mock.calls.filter((call) => String(call[0]).endsWith("/manifestation"));

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  fake = newReceivedFake({ notes: [makeReceived({ id: NOTE_1 })] });
  routeApi(mockedApi, receivedRoutes(fake));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ManifestDialog — manifestação do destinatário (F4-I4)", () => {
  it("mostra o resumo, o prazo com a fonte e as consequências que o servidor mandou", async () => {
    renderDialog("confirmacao");
    const dialog = await screen.findByRole("dialog", { name: "Confirmação da operação" });
    const summary = await within(dialog).findByRole("group", { name: "Resumo da ação" });
    expect(within(summary).getByText("Moinho Sul Ltda")).toBeInTheDocument();
    expect(within(summary).getByText(/R\$\s*1\.250,50/u)).toBeInTheDocument();
    expect(within(summary).getByText("Matriz")).toBeInTheDocument();
    expect(within(dialog).getByText(/até 13\/12\/2026/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Ajuste SINIEF 07\/05, cláusula 15-C/u)).toBeInTheDocument();
    expect(within(dialog).getByText("A manifestação conclusiva não pode ser desfeita.")).toBeInTheDocument();
  });

  it("a ciência não é conclusiva: confirma direto, com o previewHash e a chave de idempotência", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDialog("ciencia");
    const dialog = await screen.findByRole("dialog", { name: "Ciência da operação" });
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    await user.click(await within(dialog).findByRole("button", { name: "Registrar ciência" }));
    await waitFor(() => expect(manifestCalls()).toHaveLength(1));
    const body = manifestCalls()[0]![1] as { kind: string; previewHash: string; idempotencyKey: string; justification?: string };
    expect(body).toMatchObject({ kind: "ciencia", previewHash: PREVIEW_HASH });
    expect(body.justification).toBeUndefined();
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect(await screen.findByText(/Manifestação registrada\. Protocolo 891260000000123/u)).toBeInTheDocument();
  });

  it("manifestação conclusiva pede confirmação: o botão só liga depois de a pessoa marcar que entendeu", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDialog("confirmacao");
    const dialog = await screen.findByRole("dialog", { name: "Confirmação da operação" });
    const confirm = await within(dialog).findByRole("button", { name: "Confirmar a operação" });
    expect(confirm).toBeDisabled();
    await user.click(within(dialog).getByRole("checkbox", { name: CONCLUSIVE }));
    expect(confirm).toBeEnabled();
    expect(manifestCalls()).toHaveLength(0);
    await user.click(confirm);
    await waitFor(() => expect(manifestCalls()).toHaveLength(1));
    expect(manifestCalls()[0]![1]).toMatchObject({ kind: "confirmacao", previewHash: PREVIEW_HASH });
  });

  it("desconhecer também é conclusivo e pede a mesma confirmação", async () => {
    renderDialog("desconhecimento");
    const dialog = await screen.findByRole("dialog", { name: "Desconhecimento da operação" });
    expect(await within(dialog).findByRole("button", { name: "Desconhecer a operação" })).toBeDisabled();
    expect(within(dialog).getByRole("checkbox", { name: CONCLUSIVE })).not.toBeChecked();
  });

  it("operação não realizada exige justificativa de 15 a 255 caracteres, além da confirmação", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDialog("nao_realizada");
    const dialog = await screen.findByRole("dialog", { name: "Operação não realizada" });
    const confirm = await within(dialog).findByRole("button", { name: "Registrar operação não realizada" });
    await user.click(within(dialog).getByRole("checkbox", { name: CONCLUSIVE }));
    expect(confirm).toBeDisabled();
    const field = within(dialog).getByLabelText(/Justificativa da operação não realizada/u);
    await user.type(field, "curta demais");
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByText(/12 de 255/u)).toBeInTheDocument();
    await user.clear(field);
    await user.type(field, JUSTIFICATION);
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(manifestCalls()).toHaveLength(1));
    expect(manifestCalls()[0]![1]).toMatchObject({ kind: "nao_realizada", justification: JUSTIFICATION });
  });

  it("clique duplo manda uma requisição só", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const base = receivedRoutes(fake);
    routeApi(mockedApi, { ...base, post: async (path, body) => { await gate; return base.post!(path, body); } });
    renderDialog("ciencia");
    const button = await screen.findByRole("button", { name: "Registrar ciência" });
    await user.dblClick(button);
    release?.();
    await waitFor(() => expect(manifestCalls()).toHaveLength(1));
  });

  it("situação incerta (202): diz que a nota não mudou e deixa tentar de novo com a mesma chave", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    fake.manifestResult = "situacao_incerta";
    renderDialog("ciencia");
    await user.click(await screen.findByRole("button", { name: "Registrar ciência" }));
    expect(await screen.findByText(/O emissor ainda não devolveu a prova do evento/u)).toBeInTheDocument();
    expect(screen.queryByText(/Manifestação registrada/u)).toBeNull();
    fake.manifestResult = "registrado";
    await user.click(screen.getByRole("button", { name: "Registrar ciência" }));
    await waitFor(() => expect(manifestCalls()).toHaveLength(2));
    const [first, second] = manifestCalls().map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey);
    expect(second).toBe(first);
    expect(await screen.findByText(/Manifestação registrada/u)).toBeInTheDocument();
  });

  it("a nota mudou depois da prévia: mostra o aviso do servidor e deixa ver a prévia de novo", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderDialog("ciencia");
    const button = await screen.findByRole("button", { name: "Registrar ciência" });
    fake.forced.set(`POST /api/fiscal/v2/received/${NOTE_1}/manifestation`, () => {
      throw apiError(409, "FISCAL_MANIFEST_PREVIEW_STALE", "A nota mudou depois da prévia da manifestação. Abra a prévia de novo, confira o prazo e confirme.");
    });
    await user.click(button);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("A nota mudou depois da prévia da manifestação");
    await user.click(within(alert).getByRole("button", { name: "Ver a prévia de novo" }));
    await waitFor(() => expect(mockedApi.get.mock.calls.filter((call) => String(call[0]).endsWith("/manifestation/preview"))).toHaveLength(2));
  });

  it("prazo vencido ou manifestação que não cabe: mostra o motivo do servidor e não oferece confirmar", async () => {
    fake.previews.confirmacao = makePreview("confirmacao", { allowed: false, reason: "O prazo legal desta manifestação já passou. Veja o prazo e a fonte; fale com o contador sobre como seguir.", code: "FISCAL_MANIFEST_DEADLINE_PASSED" });
    renderDialog("confirmacao");
    const dialog = await screen.findByRole("dialog", { name: "Confirmação da operação" });
    expect(await within(dialog).findByText(/O prazo legal desta manifestação já passou/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar a operação" })).toBeNull();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
  });

  it("erro ao buscar a prévia: mensagem e 'Tentar de novo'", async () => {
    const user = userEvent.setup({ advanceTimers: () => undefined });
    let fail = true;
    fake.forced.set(`GET /api/fiscal/v2/received/${NOTE_1}/manifestation/preview`, () => {
      if (fail) throw apiError(503, "FISCAL_RECEIVED_SOURCE_UNAVAILABLE", "O emissor fiscal não respondeu. Nada foi alterado.");
      return { success: true, data: { preview: makePreview("ciencia") } };
    });
    renderDialog("ciencia");
    expect(await screen.findByText("O emissor fiscal não respondeu. Nada foi alterado.")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("button", { name: "Registrar ciência" })).toBeInTheDocument();
  });

  it("sem violações de acessibilidade, com a prévia e com o resultado", async () => {
    const view = renderDialog("nao_realizada");
    await screen.findByRole("button", { name: "Registrar operação não realizada" });
    await expectNoAxeViolations(view.container);
  });
});
