import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EffectiveAccess } from "@/features/access/useAccess";
import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { LocationsSettings } from "./LocationsSettings";
import { LOC_LOJA, LOC_PRINCIPAL, UNIT_NORTE, inventoryRoutes, newFake, type FakeInventory } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions, owner: false }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  // Só o DONO enxerga todas as unidades (lição das ondas 1 e 2); os demais, só as dos depósitos que o servidor devolveu.
  const owner = { isOwner: true } as EffectiveAccess;
  return { useAccess: () => ({ ...fake(accessState.options), access: accessState.owner ? owner : null }) };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const mocked = apiMock(api);
let server: FakeInventory;

function setup(partial: Partial<FakeInventory> = {}, width = 1280) {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<LocationsSettings />);
}

const calls = (method: string) => server.calls.filter((call) => call.method === method);

beforeEach(() => {
  accessState.options = {};
  accessState.owner = false;
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Configurações do estoque — depósitos (F5-F2)", () => {
  it("lista os depósitos com código, padrão de venda e situação", async () => {
    setup();
    const row = await screen.findByRole("row", { name: /Depósito principal/u });
    expect(within(row).getByText("PRINCIPAL")).toBeInTheDocument();
    expect(within(row).getByText("Padrão de venda")).toBeInTheDocument();
    expect(within(row).getByText("Ativo")).toBeInTheDocument();
    expect(within(row).getByText("Da empresa")).toBeInTheDocument();
  });

  it("cadastra um depósito com chave de idempotência e o código em maiúsculas", async () => {
    setup();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Novo depósito" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo depósito" });
    await user.type(within(dialog).getByLabelText("Nome"), "Câmara fria");
    await user.type(within(dialog).getByLabelText("Código"), "frio-1");
    await user.click(within(dialog).getByRole("button", { name: "Salvar depósito" }));
    await waitFor(() => expect(calls("POST")).toHaveLength(1));
    const body = calls("POST")[0]!.body;
    expect(body).toMatchObject({ name: "Câmara fria", code: "FRIO-1", businessUnitId: null, isDefaultForSales: false });
    expect(String(body?.idempotencyKey).length).toBeGreaterThanOrEqual(16);
    expect(await screen.findByRole("row", { name: /Câmara fria/u })).toBeInTheDocument();
  });

  it("código repetido: mostra a mensagem do servidor no formulário", async () => {
    setup({ failures: { "POST /locations": apiError(409, "INVENTORY_LOCATION_CODE_DUPLICATE", "Já existe um depósito com este código. Use outro código.") } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Novo depósito" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo depósito" });
    await user.type(within(dialog).getByLabelText("Nome"), "Outro");
    await user.type(within(dialog).getByLabelText("Código"), "PRINCIPAL");
    await user.click(within(dialog).getByRole("button", { name: "Salvar depósito" }));
    expect(await within(dialog).findByText(/Já existe um depósito com este código/u)).toBeInTheDocument();
  });

  it("nome e código vazios não vão ao servidor", async () => {
    setup();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Novo depósito" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo depósito" });
    await user.click(within(dialog).getByRole("button", { name: "Salvar depósito" }));
    expect(await within(dialog).findByText(/Informe o nome do depósito/u)).toBeInTheDocument();
    expect(calls("POST")).toHaveLength(0);
  });

  it("torna outro depósito o padrão de venda", async () => {
    setup({ locations: [LOC_PRINCIPAL, { ...LOC_LOJA, businessUnitId: null, isDefaultForSales: false }] });
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /Loja Centro/u });
    await user.click(within(row).getByRole("button", { name: /Tornar padrão de venda: Loja Centro/u }));
    await waitFor(() => expect(calls("PATCH")).toHaveLength(1));
    expect(calls("PATCH")[0]!.body).toEqual({ isDefaultForSales: true });
  });

  it("desativar depósito com saldo: o servidor recusa e a mensagem aparece", async () => {
    setup({ failures: { "PATCH /locations/:id": apiError(409, "INVENTORY_LOCATION_HAS_STOCK", "Este depósito ainda tem saldo. Transfira o estoque para outro depósito antes de desativar.") } });
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /Loja Centro/u });
    await user.click(within(row).getByRole("button", { name: /Desativar Loja Centro/u }));
    expect(await screen.findByText(/Este depósito ainda tem saldo/u)).toBeInTheDocument();
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("renomeia o depósito", async () => {
    setup();
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /Loja Centro/u });
    await user.click(within(row).getByRole("button", { name: /Renomear Loja Centro/u }));
    const dialog = await screen.findByRole("dialog", { name: "Renomear depósito" });
    const name = within(dialog).getByLabelText("Nome");
    await user.clear(name);
    await user.type(name, "Loja Shopping");
    await user.click(within(dialog).getByRole("button", { name: "Salvar nome" }));
    await waitFor(() => expect(calls("PATCH")).toHaveLength(1));
    expect(calls("PATCH")[0]!.body).toEqual({ name: "Loja Shopping" });
  });

  it("quem não edita o estoque só lê a lista", async () => {
    accessState.options = { denyActions: [["inventory", "edit"]] };
    setup();
    await screen.findByRole("row", { name: /Depósito principal/u });
    expect(screen.queryByRole("button", { name: "Novo depósito" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Desativar/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Renomear/u })).not.toBeInTheDocument();
  });

  it("vazio: explica que é preciso um depósito para guardar estoque", async () => {
    setup({ locations: [] });
    expect(await screen.findByText("Nenhum depósito cadastrado")).toBeInTheDocument();
  });

  it("390 px vira cartões, sem tabela", async () => {
    setup({}, 390);
    expect(await screen.findByRole("list", { name: "Depósitos" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("FIX-O7 G-14: o código aparece em maiúsculas enquanto a pessoa digita", async () => {
    setup();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Novo depósito" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo depósito" });
    await user.type(within(dialog).getByLabelText("Código"), "dep");
    expect(within(dialog).getByLabelText("Código")).toHaveValue("DEP");
  });

  it("FIX-O7 P-e: a coluna de unidade mostra o nome da unidade do servidor, nunca 'Unidade N'", async () => {
    setup();
    const row = await screen.findByRole("row", { name: /Loja Centro/u });
    expect(await within(row).findByText("Filial Centro")).toBeInTheDocument();
    expect(within(row).queryByText(/Unidade 1/u)).not.toBeInTheDocument();
  });

  it("FIX-O7 P-e: o dono cria o primeiro depósito de uma unidade que ainda não tem depósito", async () => {
    accessState.owner = true;
    setup();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Novo depósito" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo depósito" });
    const unit = within(dialog).getByLabelText("Unidade");
    await within(unit).findByRole("option", { name: "Filial Norte" });
    await user.type(within(dialog).getByLabelText("Nome"), "Depósito Norte");
    await user.type(within(dialog).getByLabelText("Código"), "NORTE");
    await user.selectOptions(unit, UNIT_NORTE.id);
    await user.click(within(dialog).getByRole("button", { name: "Salvar depósito" }));
    await waitFor(() => expect(calls("POST")).toHaveLength(1));
    expect(calls("POST")[0]!.body).toMatchObject({ businessUnitId: UNIT_NORTE.id, code: "NORTE" });
  });

  it("FIX-O7 P-e: quem não é dono só escolhe unidades que já vê nos depósitos", async () => {
    setup();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Novo depósito" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo depósito" });
    const unit = within(dialog).getByLabelText("Unidade");
    expect(await within(unit).findByRole("option", { name: "Filial Centro" })).toBeInTheDocument();
    expect(within(unit).queryByRole("option", { name: "Filial Norte" })).not.toBeInTheDocument();
  });

  it("FIX-O7 P-e: sem a lista de unidades (erro), o nome cai para um texto neutro e a tela segue", async () => {
    setup({ failures: { "GET /business-units": apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso.") } });
    const row = await screen.findByRole("row", { name: /Loja Centro/u });
    expect(await within(row).findByText("Unidade 1")).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("row", { name: /Depósito principal/u });
    await expectNoAxeViolations(document.body);
  });
});
