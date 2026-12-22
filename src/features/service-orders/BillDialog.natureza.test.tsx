import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { ServiceOrderDetail } from "./ServiceOrderDetail";
import { ORDER_ID, installFake, makeBilling, makeOrder, newFake, renderOs, type FakeServiceOrders, type OsApiMock } from "./test-utils";
import type { ProductFiscalOperation } from "./api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

/*
 * F5-J2-FIX (natureza da operação da peça): o diálogo "Faturar a ordem de serviço" mostra o campo "Natureza da operação da
 * peça" quando a OS tem peça, com as regras de NF-e que o SERVIDOR oferece na prévia (a tela não filtra nem calcula nada); a
 * escolha volta para a prévia (o servidor devolve outro previewHash) e vai no POST. Com mais de uma regra e sem escolha, a
 * confirmação fica bloqueada com a próxima ação. Dados SINTETICOS.
 */
const mockedApi = api as unknown as OsApiMock;
let fake: FakeServiceOrders;

const MERCADORIA = { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "Venda de mercadoria" };
const PRODUCAO = { id: "aaaaaaaa-0000-4000-8000-000000000002", name: "Venda de produção própria" };
const HASH_SEM = "c".repeat(64);
const HASH_PRODUCAO = "d".repeat(64);

const previewCalls = () => fake.calls.filter((call) => call.method === "GET" && call.path.endsWith("/billing/preview"));
const posts = () => fake.bodies.filter((call) => call.method === "POST" && call.path.endsWith("/billing"));

/** Prévia do servidor: a escolha informada na consulta volta em `chosen`, com outro hash. */
function serverWithTwoRules() {
  fake.forced.set(`GET /api/service-orders/${ORDER_ID}/billing/preview`, () => {
    const query = previewCalls().at(-1)?.query ?? {};
    const chosen = query.fiscalOperationRuleId === PRODUCAO.id ? PRODUCAO : null;
    const productFiscalOperation: ProductFiscalOperation = { required: true, options: [MERCADORIA, PRODUCAO], chosen };
    fake.billing = makeBilling({ productFiscalOperation, previewHash: chosen ? HASH_PRODUCAO : HASH_SEM });
    return { success: true, data: fake.billing };
  });
}

async function openDialog() {
  const user = userEvent.setup();
  mocks.access.options = {};
  renderOs(<ServiceOrderDetail id={ORDER_ID} />, `/dashboard/ordens-de-servico/${ORDER_ID}`);
  await user.click(await screen.findByRole("button", { name: "Faturar" }));
  const dialog = await screen.findByRole("dialog", { name: "Faturar a ordem de serviço" });
  await within(dialog).findByText("R$ 313,37");
  return { user, dialog };
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  fake = newFake({ orders: [makeOrder({ status: "concluida" })] });
  installFake(mockedApi, fake);
});

describe("BillDialog — natureza da operação da peça (F5-J2-FIX)", () => {
  it("OS com peça e duas regras de NF-e: o campo aparece com as regras do servidor e a confirmação espera a escolha", async () => {
    serverWithTwoRules();
    const { dialog } = await openDialog();
    const field = within(dialog).getByLabelText("Natureza da operação da peça");
    expect(within(field).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Escolha a natureza da operação", "Venda de mercadoria", "Venda de produção própria",
    ]);
    expect(field).toHaveValue("");
    expect(within(dialog).getByText(/escolha a natureza da operação da peça/iu)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Confirmar faturamento" })).toBeDisabled();
    await expectNoAxeViolations(dialog);
  });

  it("a escolha volta para a prévia do servidor e vai no faturamento com o previewHash da prévia nova", async () => {
    serverWithTwoRules();
    const { user, dialog } = await openDialog();
    await user.selectOptions(within(dialog).getByLabelText("Natureza da operação da peça"), PRODUCAO.id);
    // Mudou a decisão: a confirmação espera a prévia nova.
    expect(within(dialog).getByRole("button", { name: "Confirmar faturamento" })).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "Atualizar a prévia" }));
    await waitFor(() => expect(previewCalls().at(-1)?.query).toMatchObject({ fiscalOperationRuleId: PRODUCAO.id }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Confirmar faturamento" })).toBeEnabled());
    await user.click(within(dialog).getByRole("button", { name: "Confirmar faturamento" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toMatchObject({ previewHash: HASH_PRODUCAO, fiscalOperationRuleId: PRODUCAO.id });
    expect(await within(dialog).findByRole("link", { name: /Ver a venda/u })).toBeInTheDocument();
  });

  it("uma única regra de NF-e: vem escolhida pelo servidor e a confirmação segue sem pedir nada", async () => {
    fake.billing = makeBilling({ productFiscalOperation: { required: false, options: [MERCADORIA], chosen: MERCADORIA } });
    const { user, dialog } = await openDialog();
    const field = within(dialog).getByLabelText("Natureza da operação da peça");
    expect(field).toHaveValue(MERCADORIA.id);
    await user.click(within(dialog).getByRole("button", { name: "Confirmar faturamento" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).not.toHaveProperty("fiscalOperationRuleId");
  });

  it("OS sem peça: nenhum campo de natureza e o faturamento não manda a escolha", async () => {
    fake.billing = makeBilling({ productFiscalOperation: null });
    const { user, dialog } = await openDialog();
    expect(within(dialog).queryByLabelText("Natureza da operação da peça")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Confirmar faturamento" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).not.toHaveProperty("fiscalOperationRuleId");
  });

  it("sem regra de NF-e vigente: avisa onde cadastrar, sem campo e sem travar o faturamento", async () => {
    fake.billing = makeBilling({ productFiscalOperation: { required: false, options: [], chosen: null } });
    const { dialog } = await openDialog();
    expect(within(dialog).queryByLabelText("Natureza da operação da peça")).toBeNull();
    expect(within(dialog).getByText(/Não há regra de operação de NF-e vigente/u)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Confirmar faturamento" })).toBeEnabled();
  });
});
