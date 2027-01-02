import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import type { BillingPreview } from "./api";
import { ServiceOrderDetail } from "./ServiceOrderDetail";
import { ORDER_ID, installFake, makeBilling, makeOrder, newFake, renderOs, type FakeServiceOrders, type OsApiMock } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({}) };
});

/* R27-D1: quem fatura a OS vê preço, imposto e total antes de confirmar, e por que a nota não sai. Tudo vem do servidor. Dados SINTETICOS. */
const mockedApi = api as unknown as OsApiMock;
const HASH = "a".repeat(64);
const posts = () => fake.bodies.filter((call) => call.method === "POST" && call.path.endsWith("/billing"));
let fake: FakeServiceOrders;

async function abrir(extra: Partial<BillingPreview>, width = 1280) {
  setViewport(width);
  fake = newFake({ orders: [makeOrder({ status: "concluida" })] });
  installFake(mockedApi, fake);
  fake.forced.set(`GET /api/service-orders/${ORDER_ID}/billing/preview`, () => ({ success: true, data: { ...makeBilling(), ...extra } }));
  const user = userEvent.setup();
  renderOs(<ServiceOrderDetail id={ORDER_ID} />, `/dashboard/ordens-de-servico/${ORDER_ID}`);
  await user.click(await screen.findByRole("button", { name: "Faturar" }));
  const dialog = await screen.findByRole("dialog", { name: "Faturar a ordem de serviço" });
  await within(dialog).findByText(extra.totalPending ? "Total (ainda pode mudar)" : "Cliente paga");
  return { user, dialog };
}

beforeEach(() => vi.clearAllMocks());

describe("BillDialog: preço, impostos por fora e total (R27-D1)", () => {
  it.each([1280, 390])("em %i px mostra as três linhas do servidor", async (width) => {
    const { dialog } = await abrir({ agreedCents: 100_000, taxesOnTopCents: 8_610, totalCents: 108_610 }, width);
    const linhas = within(dialog).getByRole("group", { name: "Linhas da venda" });
    expect(linhas).toHaveTextContent(/Preço combinado\s*R\$\s1\.000,00/u);
    expect(linhas).toHaveTextContent(/Impostos por fora\s*R\$\s86,10/u);
    expect(linhas).toHaveTextContent(/Cliente paga\s*R\$\s1\.086,10/u);
    await expectNoAxeViolations(dialog);
  });

  it("R-R27-B6-04: serviço sem conta exata: mostra o ajuste de centavo", async () => {
    const { dialog } = await abrir({ agreedCents: 3_200, taxesOnTopCents: -1, totalCents: 3_199 });
    expect(dialog).toHaveTextContent(/Preço combinado\s*R\$\s32,00\s*Ajuste de centavo da nota\s*-R\$\s0,01\s*Cliente paga\s*R\$\s31,99/u);
    expect(dialog).not.toHaveTextContent("Impostos por fora");
  });

  it("sem imposto por fora, a tela é a de sempre", async () => {
    const { dialog } = await abrir({});
    expect(dialog).not.toHaveTextContent(/Preço combinado|Impostos por fora/u);
  });

  it("nota que não vai sair: diz o motivo e só fatura depois de a pessoa marcar que está ciente", async () => {
    const { user, dialog } = await abrir({ agreedCents: 100_000, taxesOnTopCents: 0, totalCents: 100_000,
      fiscalBlock: { readinessHash: HASH, reasons: [{ code: "FISCAL_RELEASE_BLOCKED", model: "nfe", message: "A nota de 2027 ainda não está liberada.", nextStep: "Emita por outro sistema." }] } });
    expect(dialog).toHaveTextContent("A nota de 2027 ainda não está liberada. Emita por outro sistema.");
    const confirmar = within(dialog).getByRole("button", { name: "Confirmar faturamento" });
    expect(confirmar).toBeDisabled();
    await user.click(within(dialog).getByRole("checkbox", { name: "Entendi: faturar sem emitir a nota pelo DZ23" }));
    await user.click(confirmar);
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toMatchObject({ acknowledgeFiscalBlock: { readinessHash: HASH } });
  });

  it("total ainda não fechado: avisa que o valor pode mudar", async () => {
    const { dialog } = await abrir({ totalPending: true });
    expect(dialog).toHaveTextContent("O total ainda pode mudar com os impostos da nota.");
  });
});
