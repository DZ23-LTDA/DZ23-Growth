import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import { AccountMovements } from "./AccountMovements";
import { account, ASAAS_ID } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const mocked = apiMock(api);
const ASAAS = account({ id: ASAAS_ID, name: "Cobranças Asaas", kind: "pagamento" });

function title(over: Record<string, unknown> = {}) {
  return {
    installmentId: "i1", documentId: "d1", direction: "receber", number: 1, installments: 1, partyId: "p1", partyName: "Maria Souza",
    description: "Mensalidade de dezembro", dueDate: "2026-12-05", amountCents: 20_000, paidCents: 20_000, openCents: 0, status: "paga",
    origin: "venda", originLabel: "Venda", ...over,
  };
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
});

describe("Movimentos da conta (F3-I2, F3-TARIFA)", () => {
  it("lista o que entrou e saiu, com sinal e valor", async () => {
    routeApi(mocked, { get: () => ok({ items: [title(), title({ installmentId: "i2", direction: "pagar", description: "Aluguel", partyName: "Imobiliária Sol", paidCents: 150_000, amountCents: 150_000 })], total: 2, page: 1, pageSize: 30 }) });
    renderWithClient(<AccountMovements open onOpenChange={() => undefined} account={ASAAS} />);
    const dialog = await screen.findByRole("dialog", { name: "Movimentos de Cobranças Asaas" });
    const list = await within(dialog).findByRole("list", { name: "Movimentos" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText("Mensalidade de dezembro")).toBeInTheDocument();
    expect(within(items[0]!).getByText("+ R$ 200,00")).toBeInTheDocument();
    expect(within(items[1]!).getByText("− R$ 1.500,00")).toBeInTheDocument();
  });

  it("FIX-TELAS1 item 10: recebimento de origem 'cobranca' não leva o selo de tarifa", async () => {
    routeApi(mocked, {
      get: () => ok({ items: [title({ installmentId: "i9", direction: "receber", origin: "cobranca", originLabel: "Cobrança", description: "Boleto pago pelo cliente" })], total: 1, page: 1, pageSize: 30 }),
    });
    renderWithClient(<AccountMovements open onOpenChange={() => undefined} account={ASAAS} />);
    const dialog = await screen.findByRole("dialog", { name: "Movimentos de Cobranças Asaas" });
    expect(await within(dialog).findByText("Boleto pago pelo cliente")).toBeInTheDocument();
    expect(within(dialog).queryByText("Tarifa do provedor")).not.toBeInTheDocument();
  });

  it("a tarifa do provedor de cobrança aparece como 'Tarifa do provedor'", async () => {
    routeApi(mocked, {
      get: () => ok({
        items: [title({ installmentId: "i3", direction: "pagar", origin: "cobranca", originLabel: "Tarifa do provedor de cobrança", description: "Tarifa do boleto 123", partyName: null, paidCents: 349, amountCents: 349 })],
        total: 1, page: 1, pageSize: 30,
      }),
    });
    renderWithClient(<AccountMovements open onOpenChange={() => undefined} account={ASAAS} />);
    const dialog = await screen.findByRole("dialog", { name: "Movimentos de Cobranças Asaas" });
    const item = await within(dialog).findByRole("listitem");
    expect(within(item).getByText("Tarifa do provedor")).toBeInTheDocument();
    expect(within(item).getByText("− R$ 3,49")).toBeInTheDocument();
  });

  it("vazio: explica e não inventa linha", async () => {
    routeApi(mocked, { get: () => ok({ items: [], total: 0, page: 1, pageSize: 30 }) });
    renderWithClient(<AccountMovements open onOpenChange={() => undefined} account={ASAAS} />);
    expect(await screen.findByText("Nenhum pagamento ou recebimento nesta conta ainda.")).toBeInTheDocument();
  });

  it("perfil sem acesso aos títulos: aviso de permissão", async () => {
    routeApi(mocked, { get: () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."); } });
    renderWithClient(<AccountMovements open onOpenChange={() => undefined} account={ASAAS} />);
    expect(await screen.findByText("O seu perfil não vê os pagamentos e recebimentos.")).toBeInTheDocument();
  });

  it("erro: 'Tentar de novo' busca outra vez", async () => {
    let calls = 0;
    routeApi(mocked, { get: () => { calls += 1; if (calls === 1) throw apiError(500, "INTERNAL", "Falha."); return ok({ items: [title()], total: 1, page: 1, pageSize: 30 }); } });
    renderWithClient(<AccountMovements open onOpenChange={() => undefined} account={ASAAS} />);
    await userEvent.click(await screen.findByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Mensalidade de dezembro")).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    routeApi(mocked, { get: () => ok({ items: [title()], total: 1, page: 1, pageSize: 30 }) });
    const { container } = renderWithClient(<AccountMovements open onOpenChange={() => undefined} account={ASAAS} />);
    await screen.findByText("Mensalidade de dezembro");
    await expectNoAxeViolations(container.ownerDocument.body);
  });
});
