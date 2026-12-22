import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiError, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { ServiceOrderDetail } from "./ServiceOrderDetail";
import { ORDER_ID, installFake, makeOrder, newFake, renderOs, type FakeServiceOrders, type OsApiMock } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as OsApiMock;
let fake: FakeServiceOrders;

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  mocks.access.options = {};
});

/*
 * JUNCAO-O11 (REQ-F5-081): quem recusa concluir com item obrigatório do checklist em branco é o servidor (409
 * SERVICE_ORDER_CHECKLIST_REQUIRED_PENDING); a tela mostra a mensagem dele, com os itens, e a OS continua onde estava.
 */
describe("ServiceOrderDetail — concluir com item obrigatório do checklist em branco (JUNCAO-O11)", () => {
  it("o 409 do servidor aparece no aviso, com o item, e a OS segue em execução", async () => {
    const user = userEvent.setup();
    fake = newFake({ orders: [makeOrder({ status: "em_execucao", acceptanceRequired: false })] });
    installFake(mockedApi, fake);
    const message = 'Responda no checklist o item obrigatório "O equipamento liga?" antes de concluir a ordem de serviço.';
    fake.forced.set(`POST /api/service-orders/${ORDER_ID}/transition`, () => {
      throw apiError(409, "SERVICE_ORDER_CHECKLIST_REQUIRED_PENDING", message);
    });
    mocks.access.options = {};
    renderOs(<ServiceOrderDetail id={ORDER_ID} />, `/dashboard/ordens-de-servico/${ORDER_ID}`);
    await user.click(await screen.findByRole("button", { name: "Concluir OS" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(message);
    expect(alert).not.toHaveTextContent(/aguardando o aceite/iu);
    expect(screen.getByRole("button", { name: "Concluir OS" })).toBeInTheDocument();
  });
});
