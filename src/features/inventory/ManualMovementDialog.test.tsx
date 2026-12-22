import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { ManualMovementDialog } from "./ManualMovementDialog";
import { LOC_PRINCIPAL, PROD_CAFE, id, inventoryRoutes, lotRow, newFake, type FakeInventory } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/features/catalog/lookups", async () => (await import("./test-fixtures")).catalogLookupsMock());
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const mocked = apiMock(api);
let server: FakeInventory;
const onOpenChange = vi.fn();

const INITIAL = { productId: PROD_CAFE.id, productName: PROD_CAFE.name, locationId: LOC_PRINCIPAL.id };

function setup(partial: Partial<FakeInventory> = {}, initial: Parameters<typeof ManualMovementDialog>[0]["initial"] = INITIAL) {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(1280);
  return renderWithClient(<ManualMovementDialog open onOpenChange={onOpenChange} initial={initial} />);
}

const posts = () => server.calls.filter((call) => call.method === "POST" && call.path === "/api/inventory/v2/movements");

beforeEach(() => {
  accessState.options = {};
  onOpenChange.mockReset();
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Lançar movimento manual (F5-F2)", () => {
  it("entrada exige o custo total e manda centavos, milésimos e chave de idempotência", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    await user.type(within(dialog).getByLabelText("Quantidade"), "5");
    await user.type(within(dialog).getByLabelText("Motivo"), "Compra no balcão");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    expect(await within(dialog).findByText(/Informe o custo total/u)).toBeInTheDocument();
    expect(posts()).toHaveLength(0);
    await user.type(within(dialog).getByLabelText("Custo total (R$)"), "20,50");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const body = posts()[0]!.body;
    expect(body).toMatchObject({ kind: "entry", productId: PROD_CAFE.id, locationId: LOC_PRINCIPAL.id, qtyMilli: 5_000, valueCents: 2_050, reason: "Compra no balcão" });
    expect(String(body?.idempotencyKey).length).toBeGreaterThanOrEqual(16);
    expect(body).not.toHaveProperty("lotId");
  });

  it("entrada com lote novo manda código e validade", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    await user.type(within(dialog).getByLabelText("Quantidade"), "2");
    await user.type(within(dialog).getByLabelText("Custo total (R$)"), "10");
    await user.type(within(dialog).getByLabelText("Código do lote novo"), "L-99");
    await user.type(within(dialog).getByLabelText("Validade do lote novo"), "2027-05-31");
    await user.type(within(dialog).getByLabelText("Motivo"), "Compra");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toMatchObject({ newLot: { code: "L-99", expiresOn: "2027-05-31" } });
  });

  it("saída não pede custo: o servidor calcula, e o resultado mostra o valor real", async () => {
    setup({ realCents: 1_234 });
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    await user.selectOptions(within(dialog).getByLabelText("Tipo"), "output");
    expect(within(dialog).queryByLabelText("Custo total (R$)")).not.toBeInTheDocument();
    await user.type(within(dialog).getByLabelText("Quantidade"), "1,5");
    await user.type(within(dialog).getByLabelText("Motivo"), "Quebra na prateleira");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toMatchObject({ kind: "output", qtyMilli: 1_500 });
    expect(posts()[0]!.body).not.toHaveProperty("valueCents");
    const real = await within(dialog).findByTestId("valor-real");
    expect(real).toHaveTextContent(/R\$\s*12,34/u);
    expect(toasts.success).toHaveBeenCalled();
  });

  it("ajuste pede o sentido (entrada ou saída)", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    await user.selectOptions(within(dialog).getByLabelText("Tipo"), "adjustment");
    await user.type(within(dialog).getByLabelText("Quantidade"), "1");
    await user.type(within(dialog).getByLabelText("Motivo"), "Contagem");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    expect(await within(dialog).findByText(/Escolha se o ajuste é uma entrada ou uma saída/u)).toBeInTheDocument();
    await user.selectOptions(within(dialog).getByLabelText("Sentido do ajuste"), "out");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toMatchObject({ kind: "adjustment", direction: "out", qtyMilli: 1_000 });
  });

  it("quantidade com ponto é recusada com a orientação", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    await user.type(within(dialog).getByLabelText("Quantidade"), "1.500");
    await user.type(within(dialog).getByLabelText("Custo total (R$)"), "10");
    await user.type(within(dialog).getByLabelText("Motivo"), "Compra");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    expect(await within(dialog).findByText(/use vírgula para decimais/iu)).toBeInTheDocument();
    expect(posts()).toHaveLength(0);
  });

  it("saída sem saldo: a mensagem do servidor aparece e o formulário continua", async () => {
    setup({ failures: { "POST /movements": apiError(409, "INVENTORY_INSUFFICIENT_STOCK", "Estoque insuficiente para esta saída. Lance uma entrada, transfira de outro depósito ou reduza a quantidade.") } });
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    await user.selectOptions(within(dialog).getByLabelText("Tipo"), "output");
    await user.type(within(dialog).getByLabelText("Quantidade"), "999");
    await user.type(within(dialog).getByLabelText("Motivo"), "Teste");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    expect(await within(dialog).findByText(/Estoque insuficiente para esta saída/u)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Lançar" })).toBeEnabled();
  });

  it("repetir depois de um erro reaproveita a mesma chave de idempotência", async () => {
    setup({ failures: { "POST /movements": apiError(500, "INTERNAL", "Falha de rede.") } });
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    await user.selectOptions(within(dialog).getByLabelText("Tipo"), "output");
    await user.type(within(dialog).getByLabelText("Quantidade"), "1");
    await user.type(within(dialog).getByLabelText("Motivo"), "Quebra");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    await within(dialog).findByText(/Falha de rede/u);
    server.failures = {};
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1]!.body?.idempotencyKey).toBe(posts()[0]!.body?.idempotencyKey);
  });

  it("sem produto escolhido pede o produto antes de enviar", async () => {
    setup({}, {});
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    expect(await within(dialog).findByText(/Escolha o produto/u)).toBeInTheDocument();
    expect(posts()).toHaveLength(0);
  });

  it("FIX-O7 G-13: lote novo digitado na entrada não trava a saída depois de trocar o tipo", async () => {
    const LOTE_CAFE = lotRow({ id: id(302), productId: PROD_CAFE.id, productName: PROD_CAFE.name, code: "C-2026" });
    setup({ lots: [LOTE_CAFE] });
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    await user.type(within(dialog).getByLabelText("Código do lote novo"), "L-NOVO");
    await user.type(within(dialog).getByLabelText("Validade do lote novo"), "2027-05-31");
    await user.selectOptions(within(dialog).getByLabelText("Tipo"), "output");
    await within(dialog).findByRole("option", { name: /C-2026/u });
    await user.selectOptions(within(dialog).getByLabelText("Lote existente"), LOTE_CAFE.id);
    await user.type(within(dialog).getByLabelText("Quantidade"), "1");
    await user.type(within(dialog).getByLabelText("Motivo"), "Quebra");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(within(dialog).queryByText(/não os dois/u)).not.toBeInTheDocument();
    expect(posts()[0]!.body).toMatchObject({ kind: "output", lotId: LOTE_CAFE.id });
    expect(posts()[0]!.body).not.toHaveProperty("newLot");
  });

  it("FIX-O7 P-e: o resultado mostra a quantidade com a unidade do catálogo", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Lançar movimento" });
    await user.selectOptions(within(dialog).getByLabelText("Tipo"), "output");
    await user.type(within(dialog).getByLabelText("Quantidade"), "2");
    await user.type(within(dialog).getByLabelText("Motivo"), "Quebra");
    await user.click(within(dialog).getByRole("button", { name: "Lançar" }));
    expect(await within(dialog).findByText(/Saldo da empresa depois: 5 PCT/u)).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("dialog", { name: "Lançar movimento" });
    await expectNoAxeViolations(document.body);
  });
});
