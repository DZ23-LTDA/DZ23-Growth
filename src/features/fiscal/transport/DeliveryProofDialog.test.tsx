import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { DeliveryProofDialog } from "./DeliveryProofDialog";
import { CTE_DOC_ID, makeCte, newTransportFake, transportRoutes, type TransportFake } from "./transport-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let fake: TransportFake;

const proofCalls = () => mockedApi.post.mock.calls.filter((call) => String(call[0]).endsWith("/delivery-proof"));
const HASH = "Zm9vYmFyZm9vYmFyZm9vYmFyZm9=";

async function fill(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) {
  fireEvent.change(within(dialog).getByLabelText("Data e hora da entrega"), { target: { value: "2026-12-10T14:30" } });
  await user.type(within(dialog).getByLabelText("Documento de quem recebeu"), "12345678900");
  await user.type(within(dialog).getByLabelText("Nome de quem recebeu"), "Maria Souza");
  await user.type(within(dialog).getByLabelText(/Hash da entrega/u), HASH);
  fireEvent.change(within(dialog).getByLabelText("Data e hora do hash"), { target: { value: "2026-12-10T14:31" } });
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  fake = newTransportFake();
  routeApi(mockedApi, transportRoutes(fake));
});

describe("DeliveryProofDialog — comprovante de entrega do CT-e (F4-M8a)", () => {
  it("manda os dados do evento 110180 com a chave de idempotência e só afirma registrado quando o servidor diz", async () => {
    const user = userEvent.setup();
    renderFiscal(<DeliveryProofDialog open onOpenChange={vi.fn()} document={makeCte()} />);
    const dialog = await screen.findByRole("dialog", { name: "Comprovante de entrega" });
    await fill(user, dialog);
    await user.click(within(dialog).getByRole("button", { name: "Registrar comprovante" }));
    await waitFor(() => expect(proofCalls()).toHaveLength(1));
    const [path, body, options] = proofCalls()[0]!;
    expect(path).toBe(`/api/fiscal/v2/documents/${CTE_DOC_ID}/delivery-proof`);
    expect(body).toMatchObject({
      // FIX-O9 (17): data e hora LOCAIS; o servidor aplica o fuso do estabelecimento da nota (MT/AM/AC não são -03:00).
      deliveredAt: "2026-12-10T14:30", receiverDocument: "12345678900", receiverName: "Maria Souza", deliveryHash: HASH, deliveryHashAt: "2026-12-10T14:31",
    });
    expect((options as { idempotencyKey?: string }).idempotencyKey).toBe((body as { idempotencyKey: string }).idempotencyKey);
    expect(await within(dialog).findByRole("status", { name: "Resultado do comprovante" })).toHaveTextContent("Comprovante de entrega registrado.");
  });

  it("repetir o mesmo pedido depois de falha de rede usa a mesma chave", async () => {
    let first = true;
    fake.forced.set(`POST /api/fiscal/v2/documents/${CTE_DOC_ID}/delivery-proof`, () => {
      if (first) {
        first = false;
        throw apiError(503, "FISCAL_PROVIDER_UNAVAILABLE", "O emissor não respondeu.");
      }
      return ok({ document: makeCte(), event: { id: "e" }, outcome: { status: "registrado", protocol: "152260000000444", sequence: 1, rejection: null }, replayed: true });
    });
    const user = userEvent.setup();
    renderFiscal(<DeliveryProofDialog open onOpenChange={vi.fn()} document={makeCte()} />);
    const dialog = await screen.findByRole("dialog", { name: "Comprovante de entrega" });
    await fill(user, dialog);
    await user.click(within(dialog).getByRole("button", { name: "Registrar comprovante" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/não respondeu/u);
    await user.click(within(dialog).getByRole("button", { name: "Registrar comprovante" }));
    await waitFor(() => expect(proofCalls()).toHaveLength(2));
    const keys = proofCalls().map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
  });

  it("comprovante rejeitado mostra o motivo e não diz registrado", async () => {
    fake.forced.set(`POST /api/fiscal/v2/documents/${CTE_DOC_ID}/delivery-proof`, () => ok({
      document: makeCte(), event: { id: "e" }, outcome: { status: "rejeitado", protocol: null, sequence: null, rejection: { code: "670", message: "Rejeição: hash da entrega inválido." } }, replayed: false,
    }));
    const user = userEvent.setup();
    renderFiscal(<DeliveryProofDialog open onOpenChange={vi.fn()} document={makeCte()} />);
    const dialog = await screen.findByRole("dialog", { name: "Comprovante de entrega" });
    await fill(user, dialog);
    await user.click(within(dialog).getByRole("button", { name: "Registrar comprovante" }));
    const result = await within(dialog).findByRole("status", { name: "Resultado do comprovante" });
    expect(result).toHaveTextContent(/hash da entrega inválido/u);
    expect(result).not.toHaveTextContent("Comprovante de entrega registrado.");
  });

  it("campo obrigatório vazio é pedido na tela e nada é enviado", async () => {
    const user = userEvent.setup();
    renderFiscal(<DeliveryProofDialog open onOpenChange={vi.fn()} document={makeCte()} />);
    const dialog = await screen.findByRole("dialog", { name: "Comprovante de entrega" });
    await user.click(within(dialog).getByRole("button", { name: "Registrar comprovante" }));
    expect(await within(dialog).findByText("Informe quem recebeu a carga.")).toBeInTheDocument();
    expect(proofCalls()).toHaveLength(0);
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    renderFiscal(<DeliveryProofDialog open onOpenChange={vi.fn()} document={makeCte()} />);
    await screen.findByRole("dialog", { name: "Comprovante de entrega" });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });
});
