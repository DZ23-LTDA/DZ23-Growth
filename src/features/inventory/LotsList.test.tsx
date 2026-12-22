import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { LotsList } from "./LotsList";
import { id, inventoryRoutes, lotRow, newFake, type FakeInventory } from "./test-fixtures";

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
const TODAY = "2026-12-15";

const VENCIDO = lotRow({ id: id(311), code: "L-VENCIDO", expiresOn: "2026-12-01", expired: true });
const SETE = lotRow({ id: id(312), code: "L-7DIAS", expiresOn: "2026-12-20" });
const TRINTA = lotRow({ id: id(313), code: "L-30DIAS", expiresOn: "2027-01-09" });
const EM_DIA = lotRow({ id: id(314), code: "L-EMDIA", expiresOn: "2027-06-01" });
const SEM_VALIDADE = lotRow({ id: id(315), code: "L-SEM", expiresOn: null });

function setup(partial: Partial<FakeInventory> = {}, width = 1280) {
  server = newFake({ lots: [VENCIDO, SETE, TRINTA, EM_DIA, SEM_VALIDADE], ...partial });
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<LotsList today={TODAY} />);
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Lotes e validade (F5-F2)", () => {
  it("FIX-O7 P-e: as quantidades do lote aparecem com a unidade de medida do catálogo", async () => {
    setup();
    const row = await screen.findByRole("row", { name: /L-EMDIA/u });
    const cells = within(row).getAllByRole("cell");
    expect(cells[4]).toHaveTextContent("12 UN");
    expect(cells[7]).toHaveTextContent("12 UN");
  });

  it("lote vencido em destaque", async () => {
    setup();
    const row = await screen.findByRole("row", { name: /L-VENCIDO/u });
    expect(within(row).getByText("Vencido")).toHaveAttribute("data-urgency", "vencido");
    expect(within(row).getByText("01/12/2026")).toBeInTheDocument();
  });

  it("vence em até 7 dias e em até 30 dias, com texto (não só cor)", async () => {
    setup();
    expect(within(await screen.findByRole("row", { name: /L-7DIAS/u })).getByText("Vence em até 7 dias")).toBeInTheDocument();
    expect(within(screen.getByRole("row", { name: /L-30DIAS/u })).getByText("Vence em até 30 dias")).toBeInTheDocument();
    expect(within(screen.getByRole("row", { name: /L-EMDIA/u })).getByText("Em dia")).toBeInTheDocument();
    expect(within(screen.getByRole("row", { name: /L-SEM/u })).getByText("Sem validade")).toBeInTheDocument();
  });

  it("disponível, reservado e bloqueado vêm do servidor", async () => {
    setup({ lots: [lotRow({ onHandMilli: 12_000, reservedMilli: 2_000, blockedMilli: 1_000, availableMilli: 9_250 })] });
    const row = await screen.findByRole("row", { name: /L2026-12/u });
    const cells = within(row).getAllByRole("cell");
    expect(cells[4]).toHaveTextContent("12");
    expect(cells[5]).toHaveTextContent("2");
    expect(cells[6]).toHaveTextContent("1");
    expect(cells[7]).toHaveTextContent("9,25");
  });

  it("o filtro de vencimento chama o servidor com a data limite (hoje de negócio do estabelecimento)", async () => {
    setup();
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /L-VENCIDO/u });
    await user.selectOptions(screen.getByLabelText("Vencimento"), "30");
    await waitFor(() => expect(server.calls.some((call) => call.path === "/api/inventory/v2/lots" && call.query?.expiringBefore === "2027-01-14")).toBe(true));
    await user.selectOptions(screen.getByLabelText("Vencimento"), "vencidos");
    await waitFor(() => expect(server.calls.some((call) => call.path === "/api/inventory/v2/lots" && call.query?.expiringBefore === "2026-12-14")).toBe(true));
  });

  it("Bloquear lote abre o bloqueio já com o produto, o depósito e o lote (quem edita)", async () => {
    setup();
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /L-VENCIDO/u });
    await user.click(within(row).getByRole("button", { name: /Bloquear lote L-VENCIDO/u }));
    const dialog = await screen.findByRole("dialog", { name: "Novo bloqueio" });
    expect(within(dialog).getByText("Leite integral 1 L")).toBeInTheDocument();
    await waitFor(() => expect(within(dialog).getByLabelText("Lote")).toHaveValue(VENCIDO.id));
  });

  it("quem só consulta não vê Bloquear lote", async () => {
    accessState.options = { denyActions: [["inventory", "edit"]] };
    setup();
    await screen.findByRole("row", { name: /L-VENCIDO/u });
    expect(screen.queryByRole("button", { name: /Bloquear lote/u })).not.toBeInTheDocument();
  });

  it("vazio: explica como um lote nasce", async () => {
    setup({ lots: [] });
    expect(await screen.findByText("Nenhum lote com saldo")).toBeInTheDocument();
    expect(screen.getByText(/O lote nasce na entrada/u)).toBeInTheDocument();
  });

  it("erro: 'Tentar de novo' busca outra vez", async () => {
    setup({ failures: { "GET /lots": apiError(500, "INTERNAL", "Falha.") } });
    const user = userEvent.setup();
    const retry = await screen.findByRole("button", { name: "Tentar de novo" });
    server.failures = {};
    await user.click(retry);
    expect(await screen.findByRole("row", { name: /L-VENCIDO/u })).toBeInTheDocument();
  });

  it("390 px vira cartões, sem tabela", async () => {
    setup({}, 390);
    expect(await screen.findByRole("list", { name: "Lotes" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("row", { name: /L-VENCIDO/u });
    await expectNoAxeViolations(document.body);
  });
});
