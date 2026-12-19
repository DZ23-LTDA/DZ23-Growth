import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { TransferDialog } from "./TransferDialog";
import { LOC_LOJA, LOC_PRINCIPAL, NEW_HASH, PROD_CAFE, id, inventoryRoutes, newFake, transferRow, type FakeInventory } from "./test-fixtures";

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

const INITIAL = { fromLocationId: LOC_PRINCIPAL.id, productId: PROD_CAFE.id, productName: PROD_CAFE.name };

function setup(partial: Partial<FakeInventory> = {}, props: Partial<Parameters<typeof TransferDialog>[0]> = {}) {
  server = newFake({ transfers: [], ...partial });
  routeApi(mocked, inventoryRoutes(server));
  setViewport(1280);
  return renderWithClient(<TransferDialog open onOpenChange={onOpenChange} initial={INITIAL} {...props} />);
}

const posts = (pattern: RegExp) => server.calls.filter((call) => call.method === "POST" && pattern.test(call.path));

async function fillAndPreview(user: ReturnType<typeof userEvent.setup>, qty = "5") {
  const dialog = await screen.findByRole("dialog", { name: "Nova transferência" });
  await within(dialog).findAllByRole("option", { name: "Loja Centro" });
  await user.selectOptions(within(dialog).getByLabelText("Depósito de destino"), LOC_LOJA.id);
  await user.clear(within(dialog).getByLabelText("Quantidade"));
  await user.type(within(dialog).getByLabelText("Quantidade"), qty);
  await user.click(within(dialog).getByRole("button", { name: "Ver prévia" }));
  return dialog;
}

beforeEach(() => {
  accessState.options = {};
  onOpenChange.mockReset();
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Nova transferência entre depósitos (F5-F2)", () => {
  it("cria o rascunho com chave de idempotência e mostra a prévia com o efeito nos dois depósitos", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await fillAndPreview(user);
    expect(await within(dialog).findByText(/Disponível na origem/u)).toBeInTheDocument();
    const create = posts(/\/transfers$/u)[0]!;
    expect(String(create.body?.idempotencyKey).length).toBeGreaterThanOrEqual(16);
    expect(create.body).toMatchObject({ fromLocationId: LOC_PRINCIPAL.id, toLocationId: LOC_LOJA.id, items: [{ productId: PROD_CAFE.id, lotId: null, qtyMilli: 5_000 }] });
    expect(within(dialog).getByText(/Sai de Depósito principal/u)).toHaveTextContent("5");
    expect(within(dialog).getByText(/Entra em Loja Centro/u)).toHaveTextContent("5");
  });

  it("valor derivado aparece como estimado e o resultado mostra o real", async () => {
    setup({ estimatedCents: 2_000, realCents: 2_150 });
    const user = userEvent.setup();
    const dialog = await fillAndPreview(user);
    const estimated = await within(dialog).findByText(/estimado/iu, { selector: "[data-testid='valor-estimado']" });
    expect(estimated).toHaveTextContent(/R\$\s*20,00/u);
    expect(within(dialog).queryByText(/R\$\s*21,50/u)).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Confirmar transferência" }));
    const complete = await waitFor(() => posts(/\/complete$/u)[0]!);
    expect(complete.body).toMatchObject({ previewHash: "a".repeat(64) });
    expect(String(complete.body?.idempotencyKey).length).toBeGreaterThanOrEqual(16);
    const real = await within(dialog).findByText(/Valor real transferido/u);
    expect(real).toHaveTextContent(/R\$\s*21,50/u);
    expect(within(dialog).getByText("Transferência concluída")).toBeInTheDocument();
    expect(toasts.success).toHaveBeenCalled();
  });

  it("quantidade com ponto é recusada antes de ir ao servidor", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await fillAndPreview(user, "1.5");
    expect(await within(dialog).findByText(/use vírgula para decimais/iu)).toBeInTheDocument();
    expect(posts(/\/transfers$/u)).toHaveLength(0);
  });

  it("aceita quantidade com vírgula e até 3 casas (1,25 = 1250 milésimos)", async () => {
    setup();
    const user = userEvent.setup();
    await fillAndPreview(user, "1,25");
    await waitFor(() => expect(posts(/\/transfers$/u)).toHaveLength(1));
    expect(posts(/\/transfers$/u)[0]!.body).toMatchObject({ items: [{ qtyMilli: 1_250 }] });
  });

  it("origem igual ao destino não vai ao servidor", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Nova transferência" });
    await within(dialog).findAllByRole("option", { name: "Depósito principal" });
    await user.selectOptions(within(dialog).getByLabelText("Depósito de destino"), LOC_PRINCIPAL.id);
    await user.type(within(dialog).getByLabelText("Quantidade"), "1");
    await user.click(within(dialog).getByRole("button", { name: "Ver prévia" }));
    expect(await within(dialog).findByText(/Escolha depósitos diferentes/u)).toBeInTheDocument();
    expect(posts(/\/transfers$/u)).toHaveLength(0);
  });

  it("sem saldo suficiente na origem bloqueia a confirmação e diz o disponível", async () => {
    setup({ available: { [PROD_CAFE.id]: 2_000 } });
    const user = userEvent.setup();
    const dialog = await fillAndPreview(user, "5");
    expect(await within(dialog).findByText(/Sem saldo suficiente/u)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Confirmar transferência" })).toBeDisabled();
  });

  it("prévia que mudou (409): avisa, recarrega a prévia e confirma com o hash novo", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await fillAndPreview(user);
    await within(dialog).findByRole("button", { name: "Confirmar transferência" });
    // A tela ainda tem o hash antigo: o servidor recusa (409), a tela mostra o porquê e pede a prévia de novo.
    server.hash = NEW_HASH;
    await user.click(within(dialog).getByRole("button", { name: "Confirmar transferência" }));
    expect(await within(dialog).findByText(/mudou depois da prévia/u)).toBeInTheDocument();
    await waitFor(() => expect(server.calls.filter((call) => /\/preview$/u.test(call.path)).length).toBeGreaterThanOrEqual(2));
    await user.click(await within(dialog).findByRole("button", { name: "Confirmar transferência" }));
    await waitFor(() => expect(posts(/\/complete$/u)).toHaveLength(2));
    expect(posts(/\/complete$/u)[1]!.body).toMatchObject({ previewHash: NEW_HASH });
    expect(await within(dialog).findByText("Transferência concluída")).toBeInTheDocument();
  });

  it("saldo insuficiente na conclusão (409 do servidor): mostra a mensagem e nada fica concluído", async () => {
    setup({ failures: { "POST /transfers/:id/complete": apiError(409, "INVENTORY_INSUFFICIENT_STOCK", "Estoque insuficiente para esta saída. Lance uma entrada ou reduza a quantidade.") } });
    const user = userEvent.setup();
    const dialog = await fillAndPreview(user);
    await user.click(await within(dialog).findByRole("button", { name: "Confirmar transferência" }));
    expect(await within(dialog).findByText(/Estoque insuficiente para esta saída/u)).toBeInTheDocument();
    expect(within(dialog).queryByText("Transferência concluída")).not.toBeInTheDocument();
  });

  it("sem permissão de custo: a prévia diz isso e não mostra nenhum valor", async () => {
    setup({ costVisible: false });
    const user = userEvent.setup();
    const dialog = await fillAndPreview(user);
    expect(await within(dialog).findByText(/Custo: sem permissão para ver/u)).toBeInTheDocument();
    expect(dialog.textContent ?? "").not.toMatch(/R\$/u);
  });

  it("retoma um rascunho já salvo direto na prévia", async () => {
    const draft = transferRow({ id: id(703), items: [{ id: id(731), lineNo: 1, productId: PROD_CAFE.id, lotId: null, qtyMilli: 3_000 }] });
    setup({ transfers: [draft] }, { initial: undefined, draft });
    const dialog = await screen.findByRole("dialog", { name: "Nova transferência" });
    expect(await within(dialog).findByText(/Disponível na origem/u)).toBeInTheDocument();
    expect(posts(/\/transfers$/u)).toHaveLength(0);
  });

  it("FIX-O7 P-e: a prévia mostra as quantidades com a unidade de medida do catálogo", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await fillAndPreview(user, "5");
    expect(await within(dialog).findByText(/Sai de Depósito principal: 5 PCT/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Entra em Loja Centro: 5 PCT/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Disponível na origem: 7 PCT/u)).toBeInTheDocument();
  });

  it("FIX-O7 G-11: trocar o depósito de origem limpa o lote escolhido (o corpo nunca leva o lote do depósito antigo)", async () => {
    setup({}, { initial: { ...INITIAL, lotId: id(301) } });
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Nova transferência" });
    await within(dialog).findAllByRole("option", { name: "Loja Centro" });
    await user.selectOptions(within(dialog).getByLabelText("Depósito de origem"), LOC_LOJA.id);
    await user.selectOptions(within(dialog).getByLabelText("Depósito de destino"), LOC_PRINCIPAL.id);
    await user.type(within(dialog).getByLabelText("Quantidade"), "1");
    await user.click(within(dialog).getByRole("button", { name: "Ver prévia" }));
    await waitFor(() => expect(posts(/\/transfers$/u)).toHaveLength(1));
    expect(posts(/\/transfers$/u)[0]!.body).toMatchObject({ fromLocationId: LOC_LOJA.id, items: [{ productId: PROD_CAFE.id, lotId: null }] });
  });

  it("FIX-O7 G-11: prévia que falha ao recarregar depois do 409 deixa Confirmar travado (nunca com o hash vencido)", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await fillAndPreview(user);
    await within(dialog).findByText(/Disponível na origem/u);
    server.hash = NEW_HASH;
    server.failures = { "GET /transfers/:id/preview": apiError(500, "INTERNAL", "Falha ao montar a prévia.") };
    await user.click(within(dialog).getByRole("button", { name: /Confirmar transferência/u }));
    expect(await within(dialog).findByText(/mudou depois da prévia/u)).toBeInTheDocument();
    await waitFor(() => expect(server.calls.filter((call) => /\/preview$/u.test(call.path)).length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: /Confirmar transferência|Atualizando a prévia/u })).toBeDisabled());
    await waitFor(() => expect(within(dialog).queryByRole("button", { name: "Atualizando a prévia…" })).not.toBeInTheDocument());
    expect(within(dialog).getByRole("button", { name: "Confirmar transferência" })).toBeDisabled();
    expect(posts(/\/complete$/u)).toHaveLength(1);
  });

  it("FIX-O7 G-11: custo visível sem valor na prévia diz 'custo indisponível', não 'sem permissão'", async () => {
    setup({ estimateMissing: true });
    const user = userEvent.setup();
    const dialog = await fillAndPreview(user);
    expect(await within(dialog).findByText(/Custo indisponível nesta prévia/u)).toBeInTheDocument();
    expect(within(dialog).queryByText(/sem permissão/u)).not.toBeInTheDocument();
  });

  it("FIX-O7 G-11: na prévia, 'Voltar e corrigir' volta ao formulário com o que foi digitado", async () => {
    setup();
    const user = userEvent.setup();
    const dialog = await fillAndPreview(user, "5");
    await within(dialog).findByText(/Disponível na origem/u);
    await user.click(within(dialog).getByRole("button", { name: "Voltar e corrigir" }));
    expect(within(dialog).getByLabelText("Depósito de destino")).toHaveValue(LOC_LOJA.id);
    expect(within(dialog).getByLabelText("Quantidade")).toHaveValue("5");
    expect(within(dialog).getByText(/rascunho anterior continua na aba Transferências/u)).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe) no formulário e na prévia", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("dialog", { name: "Nova transferência" });
    await expectNoAxeViolations(document.body);
    await fillAndPreview(user);
    await screen.findByText(/Disponível na origem/u);
    await expectNoAxeViolations(document.body);
  });
});
