import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { BlocksPanel } from "./BlocksPanel";
import { HoldsTab } from "./HoldsTab";
import { ReservationsList } from "./ReservationsList";
import { LOC_LOJA, LOC_PRINCIPAL, PROD_CAFE, id, blockRow, inventoryRoutes, newFake, reservationRow, type FakeInventory } from "./test-fixtures";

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

const DA_VENDA = reservationRow({ id: id(410), owner: { kind: "venda", id: id(520), lineId: id(521) }, reason: null, qtyMilli: 4_000 });

function setup(ui: ReactElement, partial: Partial<FakeInventory> = {}, width = 1280) {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(ui);
}

const posts = (pattern: RegExp) => server.calls.filter((call) => call.method === "POST" && pattern.test(call.path));

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Reservas (F5-F2)", () => {
  it("lista com produto, depósito, quantidade, dono e situação; reserva de venda leva à venda", async () => {
    setup(<ReservationsList />, { reservations: [reservationRow(), DA_VENDA] });
    const manual = await screen.findByRole("row", { name: /Separado para o cliente Maria/u });
    expect(within(manual).getByText("Manual")).toBeInTheDocument();
    expect(within(manual).getByText("Ativa")).toBeInTheDocument();
    const sale = screen.getAllByRole("row").find((row) => within(row).queryByRole("link", { name: "Venda" }));
    expect(within(sale!).getByRole("link", { name: "Venda" })).toHaveAttribute("href", `/dashboard/vendas?documento=${id(520)}`);
  });

  it("só reserva manual ativa tem Liberar; a de venda é liberada pelo documento", async () => {
    setup(<ReservationsList />, { reservations: [reservationRow(), DA_VENDA] });
    await screen.findByRole("row", { name: /Separado para o cliente Maria/u });
    expect(screen.getAllByRole("button", { name: /^Liberar reserva/u })).toHaveLength(1);
    expect(screen.getByText(/Liberada pela venda/u)).toBeInTheDocument();
  });

  it("liberar pede o motivo e manda só o motivo (liberar já é idempotente pelo estado)", async () => {
    setup(<ReservationsList />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Liberar reserva/u }));
    const dialog = await screen.findByRole("dialog", { name: "Liberar esta reserva?" });
    await user.type(within(dialog).getByLabelText("Motivo"), "Cliente desistiu");
    await user.click(within(dialog).getByRole("button", { name: "Sim, liberar" }));
    await waitFor(() => expect(posts(/reservations\/[^/]+\/release$/u)).toHaveLength(1));
    expect(posts(/release$/u)[0]!.body).toEqual({ reason: "Cliente desistiu" });
    expect(toasts.success).toHaveBeenCalled();
  });

  it("nova reserva manual manda chave de idempotência e quantidade em milésimos", async () => {
    setup(<ReservationsList />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Nova reserva" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova reserva" });
    await user.type(within(dialog).getByLabelText("Produto"), "Café");
    await user.click(await within(dialog).findByRole("button", { name: /Café torrado/u }));
    await user.selectOptions(within(dialog).getByLabelText("Depósito"), LOC_PRINCIPAL.id);
    await user.type(within(dialog).getByLabelText("Quantidade"), "2,5");
    await user.type(within(dialog).getByLabelText("Motivo"), "Separado para retirada");
    await user.click(within(dialog).getByRole("button", { name: "Reservar" }));
    await waitFor(() => expect(posts(/\/reservations$/u)).toHaveLength(1));
    const body = posts(/\/reservations$/u)[0]!.body;
    expect(body).toMatchObject({ productId: PROD_CAFE.id, locationId: LOC_PRINCIPAL.id, qtyMilli: 2_500, reason: "Separado para retirada" });
    expect(String(body?.idempotencyKey).length).toBeGreaterThanOrEqual(16);
    expect(body).not.toHaveProperty("expiresAt");
  });

  it("disponível insuficiente: mostra a mensagem do servidor e não fecha", async () => {
    setup(<ReservationsList />, { failures: { "POST /reservations": apiError(409, "INVENTORY_INSUFFICIENT_STOCK", "Estoque insuficiente para esta saída. Lance uma entrada, transfira de outro depósito ou reduza a quantidade.") } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Nova reserva" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova reserva" });
    await user.type(within(dialog).getByLabelText("Produto"), "Café");
    await user.click(await within(dialog).findByRole("button", { name: /Café torrado/u }));
    await user.selectOptions(within(dialog).getByLabelText("Depósito"), LOC_LOJA.id);
    await user.type(within(dialog).getByLabelText("Quantidade"), "999");
    await user.type(within(dialog).getByLabelText("Motivo"), "Teste");
    await user.click(within(dialog).getByRole("button", { name: "Reservar" }));
    expect(await within(dialog).findByText(/Estoque insuficiente para esta saída/u)).toBeInTheDocument();
  });

  it("quem só consulta não vê Nova reserva nem Liberar", async () => {
    accessState.options = { denyActions: [["inventory", "create"], ["inventory", "delete"]] };
    setup(<ReservationsList />);
    await screen.findByRole("row", { name: /Separado para o cliente Maria/u });
    expect(screen.queryByRole("button", { name: "Nova reserva" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Liberar reserva/u })).not.toBeInTheDocument();
  });

  it("vazio: diz o passo seguinte", async () => {
    setup(<ReservationsList />, { reservations: [] });
    expect(await screen.findByText("Nenhuma reserva ativa")).toBeInTheDocument();
  });
});

describe("Bloqueios (F5-F2)", () => {
  it("lista o bloqueio com o motivo e a situação", async () => {
    setup(<BlocksPanel />);
    const row = await screen.findByRole("row", { name: /Embalagem amassada/u });
    expect(within(row).getByText("Bloqueado")).toBeInTheDocument();
  });

  it("liberar exige aprovar, pede o motivo e manda chave de idempotência", async () => {
    setup(<BlocksPanel />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Liberar bloqueio/u }));
    const dialog = await screen.findByRole("dialog", { name: "Liberar este bloqueio?" });
    await user.type(within(dialog).getByLabelText("Motivo"), "Embalagem trocada");
    await user.click(within(dialog).getByRole("button", { name: "Sim, liberar" }));
    await waitFor(() => expect(posts(/blocks\/[^/]+\/release$/u)).toHaveLength(1));
    const body = posts(/release$/u)[0]!.body;
    expect(body).toMatchObject({ reason: "Embalagem trocada" });
    expect(String(body?.idempotencyKey).length).toBeGreaterThanOrEqual(16);
    expect(await screen.findByText(/Liberado em/u)).toBeInTheDocument();
  });

  it("quem não aprova vê o bloqueio mas não vê Liberar", async () => {
    accessState.options = { denyActions: [["inventory", "approve"]] };
    setup(<BlocksPanel />);
    await screen.findByRole("row", { name: /Embalagem amassada/u });
    expect(screen.queryByRole("button", { name: /^Liberar bloqueio/u })).not.toBeInTheDocument();
  });

  it("novo bloqueio manda produto, depósito, quantidade e motivo", async () => {
    setup(<BlocksPanel />, { blocks: [] });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Novo bloqueio" }));
    const dialog = await screen.findByRole("dialog", { name: "Novo bloqueio" });
    await user.type(within(dialog).getByLabelText("Produto"), "Café");
    await user.click(await within(dialog).findByRole("button", { name: /Café torrado/u }));
    await user.selectOptions(within(dialog).getByLabelText("Depósito"), LOC_PRINCIPAL.id);
    await user.type(within(dialog).getByLabelText("Quantidade"), "1");
    await user.type(within(dialog).getByLabelText("Motivo"), "Validade vencida");
    await user.click(within(dialog).getByRole("button", { name: "Bloquear" }));
    await waitFor(() => expect(posts(/\/blocks$/u)).toHaveLength(1));
    expect(posts(/\/blocks$/u)[0]!.body).toMatchObject({ productId: PROD_CAFE.id, locationId: LOC_PRINCIPAL.id, qtyMilli: 1_000, reason: "Validade vencida" });
  });

  it("vazio: diz o passo seguinte", async () => {
    setup(<BlocksPanel />, { blocks: [] });
    expect(await screen.findByText("Nenhum bloqueio")).toBeInTheDocument();
  });
});

describe("FIX-O7 G-15 e P-e: nomes acessíveis distintos e unidade de medida", () => {
  it("duas reservas do mesmo produto em depósitos diferentes têm 'Liberar' com nomes diferentes", async () => {
    setup(<ReservationsList />, { reservations: [reservationRow(), reservationRow({ id: id(403), locationId: LOC_LOJA.id, reason: "Separado na loja" })] });
    await screen.findByRole("row", { name: /Separado na loja/u });
    const names = screen.getAllByRole("button", { name: /^Liberar reserva/u }).map((button) => button.getAttribute("aria-label"));
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    expect(screen.getByRole("button", { name: /Liberar reserva de Café torrado.* — Loja Centro/u })).toBeInTheDocument();
  });

  it("dois bloqueios do mesmo produto em depósitos diferentes têm 'Liberar' com nomes diferentes", async () => {
    setup(<BlocksPanel />, { blocks: [blockRow(), blockRow({ id: id(504), locationId: LOC_LOJA.id, reason: "Caixa molhada" })] });
    await screen.findByRole("row", { name: /Caixa molhada/u });
    const names = screen.getAllByRole("button", { name: /^Liberar bloqueio/u }).map((button) => button.getAttribute("aria-label"));
    expect(new Set(names).size).toBe(2);
    expect(screen.getByRole("button", { name: /Liberar bloqueio de Café torrado.* — Loja Centro/u })).toBeInTheDocument();
  });

  it("reserva e bloqueio mostram a quantidade com a unidade do catálogo", async () => {
    setup(<HoldsTab />);
    const reservation = await screen.findByRole("row", { name: /Separado para o cliente Maria/u });
    expect(within(reservation).getByText("2 PCT")).toBeInTheDocument();
    const block = await screen.findByRole("row", { name: /Embalagem amassada/u });
    expect(within(block).getByText("1 PCT")).toBeInTheDocument();
  });
});

describe("Aba Reservas e bloqueios (F5-F2)", () => {
  it("390 px vira cartões, sem tabela", async () => {
    setup(<HoldsTab />, { blocks: [blockRow()] }, 390);
    expect(await screen.findByRole("list", { name: "Reservas" })).toBeInTheDocument();
    expect(await screen.findByRole("list", { name: "Bloqueios" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup(<HoldsTab />, { reservations: [reservationRow(), DA_VENDA] });
    await screen.findByRole("row", { name: /Separado para o cliente Maria/u });
    await screen.findByRole("row", { name: /Embalagem amassada/u });
    await expectNoAxeViolations(document.body);
  });
});
