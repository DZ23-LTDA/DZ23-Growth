import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { CountReview } from "./CountReview";
import { COUNT_IN_REVIEW, HASH, inventoryRoutes, NEW_HASH, newFake, PROD_CAFE, type FakeInventory } from "./test-fixtures";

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
const APPROVE = `/api/inventory/v2/counts/${COUNT_IN_REVIEW.id}/approve`;

function setup(partial: Partial<FakeInventory> = {}, width = 1280) {
  server = newFake(partial);
  routeApi(mocked, inventoryRoutes(server));
  setViewport(width);
  return renderWithClient(<CountReview countId={COUNT_IN_REVIEW.id} />, "/dashboard/estoque?aba=inventario");
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Inventário — revisão e aprovação (F5-F3)", () => {
  it("revisão mostra diferença em valor do servidor", async () => {
    setup({ estimatedCents: 4_321 });
    const coffee = await screen.findByRole("listitem", { name: /Café torrado/u });
    expect(within(coffee).getByText(/Esperado: 10 PCT/u)).toBeInTheDocument();
    expect(within(coffee).getByText(/Contado: 9 PCT/u)).toBeInTheDocument();
    expect(within(coffee).getByText(/Diferença: -1 PCT \(falta\)/u)).toBeInTheDocument();
    expect(within(coffee).getByText(/R\$\s*43,21/u)).toBeInTheDocument();
    const milk = screen.getByRole("listitem", { name: /Leite integral/u });
    expect(within(milk).getByText(/Sem diferença/u)).toBeInTheDocument();
  });

  it("FIX-O10C 1B-M-02: falta sobre mercadoria reservada é avisada na linha ANTES de aprovar e o botão fica travado", async () => {
    setup({ countHolds: { [PROD_CAFE.id]: { availableQtyMilli: 0, reservedQtyMilli: 8_000, blockedQtyMilli: 0, releasesBlockedQtyMilli: 0, shortageOnReservedQtyMilli: 1_000 } } });
    const coffee = await screen.findByRole("listitem", { name: /Café torrado/u });
    expect(within(coffee).getByText(/cai em mercadoria reservada/u)).toBeInTheDocument();
    expect(within(coffee).getByText(/Reservado: 8 PCT/u)).toBeInTheDocument();
    expect(await screen.findByRole("alert", { name: /Reserva impede a aprovação/u })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Aprovar ajuste" })).toBeDisabled());
  });

  it("FIX-O10C 1B-M-02: falta sobre mercadoria bloqueada avisa que a aprovação libera o bloqueio e lança junto", async () => {
    setup({ countHolds: { [PROD_CAFE.id]: { availableQtyMilli: 0, reservedQtyMilli: 0, blockedQtyMilli: 1_000, releasesBlockedQtyMilli: 1_000, shortageOnReservedQtyMilli: 0 } } });
    const coffee = await screen.findByRole("listitem", { name: /Café torrado/u });
    expect(within(coffee).getByText(/Aprovar libera 1 PCT bloqueado/u)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Aprovar ajuste" })).toBeEnabled());
  });

  it("FIX-O8 G-23: a sobra também diz que é estimada ao custo médio", async () => {
    setup();
    expect(await screen.findByTestId("sobra-estimada")).toHaveTextContent(/estimad.*custo médio/u);
  });

  it("aprovar exige prévia: o botão só libera com a prévia e manda o previewHash", async () => {
    setup();
    const user = userEvent.setup();
    const approve = screen.getByRole("button", { name: "Aprovar ajuste" });
    expect(approve).toBeDisabled();
    await screen.findByRole("listitem", { name: /Café torrado/u });
    await waitFor(() => expect(screen.getByRole("button", { name: "Aprovar ajuste" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Aprovar ajuste" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Aprovar o ajuste do inventário?" });
    expect(within(confirm).getByText(/Não dá para desfazer/u)).toBeInTheDocument();
    await user.click(within(confirm).getByRole("button", { name: "Sim, aprovar" }));
    await waitFor(() => expect(server.calls.some((call) => call.path === APPROVE)).toBe(true));
    const body = server.calls.find((call) => call.path === APPROVE)?.body;
    expect(body?.previewHash).toBe(HASH);
    expect(String(body?.idempotencyKey).length).toBeGreaterThanOrEqual(16);
  });

  it("valor derivado aparece como estimado e o resultado mostra o real", async () => {
    setup({ estimatedCents: 2_000, realCents: 2_150 });
    const user = userEvent.setup();
    const estimate = await screen.findByTestId("falta-estimada");
    expect(estimate).toHaveTextContent(/R\$\s*20,00/u);
    expect(estimate).toHaveTextContent(/estimad/u);
    await waitFor(() => expect(screen.getByRole("button", { name: "Aprovar ajuste" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Aprovar ajuste" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Sim, aprovar" }));
    const real = await screen.findByTestId("falta-real");
    expect(real).toHaveTextContent(/R\$\s*21,50/u);
    expect(real).not.toHaveTextContent(/estimad/u);
    expect(toasts.success).toHaveBeenCalled();
  });

  it("prévia vencida (409): recarrega a prévia e pede nova confirmação", async () => {
    setup();
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByRole("button", { name: "Aprovar ajuste" })).toBeEnabled());
    server.hash = NEW_HASH;
    await user.click(screen.getByRole("button", { name: "Aprovar ajuste" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Sim, aprovar" }));
    expect(await screen.findByText(/mudou depois da prévia/u)).toBeInTheDocument();
    await waitFor(() => expect(server.calls.filter((call) => call.path.endsWith("/review")).length).toBeGreaterThanOrEqual(2));
  });

  it("quem contou não aprova quando há outro aprovador: mostra o motivo do servidor", async () => {
    setup({ failures: { "POST /counts/:id/approve": apiError(403, "INVENTORY_COUNT_SELF_APPROVAL_FORBIDDEN", "Quem contou itens deste inventário não pode aprovar o ajuste. Peça a outra pessoa.") } });
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByRole("button", { name: "Aprovar ajuste" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Aprovar ajuste" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Sim, aprovar" }));
    expect(await screen.findByText(/não pode aprovar o ajuste/u)).toBeInTheDocument();
  });

  it("sem permissão de custo: diferença só em quantidade, sem R$", async () => {
    setup({ costVisible: false });
    await screen.findByRole("listitem", { name: /Café torrado/u });
    expect(document.body.textContent ?? "").not.toMatch(/R\$/u);
    expect(screen.getByText(/Custo: sem permissão para ver/u)).toBeInTheDocument();
  });

  it("quem não aprova vê a revisão sem o botão Aprovar", async () => {
    accessState.options = { denyActions: [["inventory", "approve"]] };
    setup();
    expect(await screen.findByText(/Aguardando quem aprova/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Aprovar ajuste" })).not.toBeInTheDocument();
  });

  it("390 px: a revisão vira cartões", async () => {
    setup({}, 390);
    expect(await screen.findByRole("list", { name: "Diferenças do inventário" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    setup();
    await screen.findByRole("listitem", { name: /Café torrado/u });
    await expectNoAxeViolations(document.body);
  });
});
