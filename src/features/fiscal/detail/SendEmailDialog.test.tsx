import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { detailRoutes, makeDelivery, makeDetail, newDetailFake, type DetailFake } from "./detail-test-support";
import { SendEmailDialog, type SendEmailDialogProps } from "./SendEmailDialog";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let fake: DetailFake;

function renderDialog(extra: Partial<SendEmailDialogProps> = {}) {
  const props: SendEmailDialogProps = {
    open: true,
    onOpenChange: vi.fn(),
    document: fake.detail,
    recipientName: "Padaria Sol",
    establishmentName: "Matriz",
    ...extra,
  };
  return { ...renderFiscal(<SendEmailDialog {...props} />, `/dashboard/fiscal/${fake.detail.id}`), props };
}

const sendCalls = () => mockedApi.post.mock.calls.filter((call) => /\/deliveries$/u.test(String(call[0])));
const sendButton = () => screen.getByRole("button", { name: "Enviar e-mail" });

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  fake = newDetailFake(makeDetail());
  routeApi(mockedApi, detailRoutes(fake));
});

describe("SendEmailDialog — reenvio por e-mail (F4-I2)", () => {
  it("mostra o resumo e a consequência, e envia ao cliente com a chave de idempotência", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Reenviar por e-mail" });
    const summary = within(dialog).getByRole("group", { name: "Resumo da ação" });
    expect(within(summary).getByText(/NF-e nº 123/u)).toBeInTheDocument();
    expect(within(summary).getByText(/R\$\s*150,00/u)).toBeInTheDocument();
    expect(within(summary).getByText("Padaria Sol")).toBeInTheDocument();
    expect(within(summary).getByText("Matriz")).toBeInTheDocument();
    expect(within(dialog).getByText(/não dá para desfazer/u)).toBeInTheDocument();
    await user.click(sendButton());
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
    const body = sendCalls()[0]![1] as { recipient: string; to?: string; idempotencyKey: string };
    expect(body.recipient).toBe("cliente");
    expect(body.to).toBeUndefined();
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect((sendCalls()[0]![2] as { idempotencyKey?: string }).idempotencyKey).toBe(body.idempotencyKey);
    expect(await within(dialog).findByRole("status")).toHaveTextContent("E-mail enviado ao cliente (m***@padaria.com.br)");
  });

  it("envia para um e-mail digitado e para o contador", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Reenviar por e-mail" });
    await user.type(within(dialog).getByLabelText(/E-mail do cliente/u), "compras@padaria.com.br");
    await user.click(sendButton());
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
    expect(sendCalls()[0]![1]).toMatchObject({ recipient: "cliente", to: "compras@padaria.com.br" });
  });

  it("para o contador não pede e-mail: ele vem da configuração do estabelecimento", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/fiscal/v2/documents/${fake.detail.id}/deliveries`, () => ({
      success: true,
      data: { delivery: makeDelivery({ recipientKind: "contador", recipient: "c***@contabil.com.br" }), replay: false },
    }));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Reenviar por e-mail" });
    await user.click(within(dialog).getByRole("radio", { name: "Contador" }));
    expect(within(dialog).queryByLabelText(/E-mail do cliente/u)).toBeNull();
    await user.click(sendButton());
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
    const body = sendCalls()[0]![1] as { recipient: string; to?: string };
    expect(body.recipient).toBe("contador");
    expect(body.to).toBeUndefined();
    expect(await within(dialog).findByRole("status")).toHaveTextContent("E-mail enviado ao contador (c***@contabil.com.br)");
  });

  it("clique duplo manda um pedido só", async () => {
    const user = userEvent.setup();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    renderDialog();
    const original = mockedApi.post.getMockImplementation()!;
    mockedApi.post.mockImplementation(async (path: string, arg?: unknown, options?: unknown) => {
      if (path.endsWith("/deliveries")) await gate;
      return original(path, arg, options);
    });
    await user.dblClick(sendButton());
    release?.();
    await screen.findByRole("status");
    expect(sendCalls()).toHaveLength(1);
  });

  it("repetir depois de uma falha de rede usa a mesma chave", async () => {
    const user = userEvent.setup();
    let attempts = 0;
    fake.forced.set(`POST /api/fiscal/v2/documents/${fake.detail.id}/deliveries`, () => {
      attempts += 1;
      if (attempts === 1) throw new ApiError({ code: "network", message: "Failed to fetch" });
      return { success: true, data: { delivery: makeDelivery(), replay: true } };
    });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Reenviar por e-mail" });
    await user.click(sendButton());
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/Sem conexão/u);
    await user.click(sendButton());
    await within(dialog).findByRole("status");
    const keys = sendCalls().map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("mostra o motivo do servidor quando não dá para enviar", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/fiscal/v2/documents/${fake.detail.id}/deliveries`, () => {
      throw apiError(422, "FISCAL_DELIVERY_NO_RECIPIENT", "Esta nota não tem e-mail do cliente. Informe um e-mail para enviar.");
    });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Reenviar por e-mail" });
    await user.click(sendButton());
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Esta nota não tem e-mail do cliente. Informe um e-mail para enviar.");
  });

  it("nota de simulação avisa que o e-mail leva a faixa sem valor fiscal", async () => {
    fake.detail = makeDetail({ environment: "simulacao", legallyValid: false });
    renderDialog({ document: fake.detail });
    const dialog = await screen.findByRole("dialog", { name: "Reenviar por e-mail" });
    expect(within(dialog).getByText("Simulação — sem valor fiscal")).toBeInTheDocument();
  });

  it("sem violações de acessibilidade", async () => {
    renderDialog();
    await screen.findByRole("dialog", { name: "Reenviar por e-mail" });
    await expectNoAxeViolations(document.body);
  });
});
