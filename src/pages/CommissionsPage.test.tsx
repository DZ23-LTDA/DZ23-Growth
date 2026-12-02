import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient, restoreViewport, setViewport } from "@/features/catalog/test-utils";
import type { CommissionEntry, CommissionSummary } from "@/features/commissions/api";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";

import { CommissionsPage } from "./CommissionsPage";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  summary: vi.fn(),
  create: vi.fn(),
  cancel: vi.fn(),
  rules: vi.fn(),
  exportCsv: vi.fn(),
  access: { current: null as unknown },
}));

vi.mock("@/features/commissions/api", async (original) => ({
  ...(await original<typeof import("@/features/commissions/api")>()),
  listCommissions: mocks.list,
  getCommissionSummary: mocks.summary,
  createPayout: mocks.create,
  cancelPayout: mocks.cancel,
}));
vi.mock("@/features/pricing/api", async (original) => ({
  ...(await original<typeof import("@/features/pricing/api")>()),
  listCommissionRules: mocks.rules,
}));
vi.mock("@/lib/csv", async (original) => ({ ...(await original<typeof import("@/lib/csv")>()), exportCsv: mocks.exportCsv }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", () => ({
  useAccess: () => {
    const access = mocks.access.current as { isOwner: boolean; grants: Array<{ resource: string; actions: string[]; ownOnly: boolean }> };
    return {
      status: "ready",
      access,
      can: (resource: string, action = "view") => access.isOwner || access.grants.some((g) => g.resource === resource && g.actions.includes(action)),
    };
  },
}));

const GERENTE = { profileId: "p-gerente", profileName: "Gerente", isOwner: false, grants: [{ resource: "commissions", actions: ["view", "approve"], ownOnly: false }], scopes: { bankAccountIds: "all", costCenterIds: "all" } };
const VENDEDOR = { profileId: "p-vendedor", profileName: "Vendedor", isOwner: false, grants: [{ resource: "commissions", actions: ["view"], ownOnly: true }], scopes: { bankAccountIds: "all", costCenterIds: "all" } };

const ANA_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BRUNO_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function entry(over: Partial<CommissionEntry> = {}): CommissionEntry {
  return {
    id: "e1", saleId: "s1", saleNumber: 42, saleIssueDate: "2026-12-03", saleItemId: "i1", itemId: "p1",
    salespersonId: ANA_ID, ruleId: "r1", kind: "comissao", baseMode: "faturamento", baseCents: 100_000, percentBp: 1000,
    amountCents: 10_000, ownerId: "u-ana", reversedEntryId: null, paidCents: 0, status: "prevista",
    createdAt: "", updatedAt: "", releasedCents: 10_000, payableCents: 10_000, ...over,
  };
}

const SUMMARY: CommissionSummary = {
  items: [
    { salespersonId: ANA_ID, salespersonName: "Ana Souza", entryCount: 1, expectedCents: 10_000, releasedCents: 10_000, paidCents: 0, payableCents: 10_000 },
    { salespersonId: BRUNO_ID, salespersonName: "Bruno Lima", entryCount: 1, expectedCents: 5_000, releasedCents: 0, paidCents: 0, payableCents: 0 },
  ],
  totals: { expectedCents: 15_000, releasedCents: 10_000, paidCents: 0, payableCents: 10_000 },
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-15T15:00:00.000Z"));
  mocks.access.current = GERENTE;
  mocks.list.mockReset().mockResolvedValue({ items: [entry(), entry({ id: "e2", saleNumber: 43, salespersonId: BRUNO_ID, amountCents: 5_000, releasedCents: 0, payableCents: 5_000, ruleId: null, percentBp: 500 })], total: 2, page: 1, pageSize: 20 });
  mocks.summary.mockReset().mockResolvedValue(SUMMARY);
  mocks.create.mockReset();
  mocks.cancel.mockReset();
  mocks.rules.mockReset().mockResolvedValue([{ id: "r1", salespersonId: null, scope: "item", itemId: "p1", percentBp: 1000, base: "faturamento", active: true }]);
  mocks.exportCsv.mockReset();
  setViewport(1280);
});

afterEach(() => {
  vi.useRealTimers();
  restoreViewport();
});

describe("CommissionsPage (F2-G6)", () => {
  it("gestor: resumo por vendedor (prevista, liberada, paga), regra na linha e período padrão do mês", async () => {
    const { container } = renderWithClient(<CommissionsPage />, "/dashboard/comissoes");
    expect(screen.getByRole("heading", { level: 1, name: "Comissões" })).toBeInTheDocument();
    const ana = await screen.findByRole("region", { name: "Ana Souza" });
    expect(within(ana).getByText("Prevista")).toBeInTheDocument();
    expect(within(ana).getByText("Liberada")).toBeInTheDocument();
    expect(within(ana).getByText("Paga")).toBeInTheDocument();
    expect(within(ana).getByRole("button", { name: "Pagar comissões de Ana Souza" })).toBeEnabled();
    const bruno = screen.getByRole("region", { name: "Bruno Lima" });
    expect(within(bruno).getByRole("button", { name: "Pagar comissões de Bruno Lima" })).toBeDisabled();
    expect(within(bruno).getByText("Nada liberado a pagar no período.")).toBeInTheDocument();
    const tabela = await screen.findByRole("table", { name: "Comissões por venda" });
    expect(within(tabela).getByText("Regra: item, 10 %")).toBeInTheDocument();
    expect(within(tabela).getByText("Bruno Lima")).toBeInTheDocument();
    expect(mocks.summary).toHaveBeenCalledWith({ from: "2026-12-01", to: "2026-12-15" });
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({ from: "2026-12-01", to: "2026-12-15", page: 1 }));
    expect(screen.getByLabelText("Vendedor")).toBeInTheDocument();
    expect(screen.queryByText("Você vê só as suas comissões.")).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("vendedor (só as suas): aviso, sem seletor de vendedor e sem botão pagar", async () => {
    mocks.access.current = VENDEDOR;
    mocks.summary.mockResolvedValue({ items: [SUMMARY.items[0]!], totals: { ...SUMMARY.totals, expectedCents: 10_000 } });
    mocks.list.mockResolvedValue({ items: [entry()], total: 1, page: 1, pageSize: 20 });
    const { container } = renderWithClient(<CommissionsPage />, "/dashboard/comissoes");
    expect(await screen.findByText("Você vê só as suas comissões.")).toBeInTheDocument();
    await screen.findByRole("table", { name: "Comissões por venda" });
    expect(screen.queryByLabelText("Vendedor")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Pagar comissões/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Vendedor" })).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("pagar: mostra o liberado do vendedor e envia idempotencyKey; resumo e lista recarregam", async () => {
    mocks.create.mockResolvedValue({ id: "pg1", salespersonId: ANA_ID, periodFrom: "2026-12-01", periodTo: "2026-12-15", dueDate: "2026-12-15", totalCents: 10_000, payableRecordId: "fin-9", status: "aberto", entryCount: 1 });
    const user = userEvent.setup();
    renderWithClient(<CommissionsPage />, "/dashboard/comissoes");
    const ana = await screen.findByRole("region", { name: "Ana Souza" });
    await user.click(within(ana).getByRole("button", { name: "Pagar comissões de Ana Souza" }));
    const dialogo = await screen.findByRole("dialog", { name: "Pagar comissões de Ana Souza" });
    expect(within(dialogo).getByText("R$ 100,00")).toBeInTheDocument();
    await user.click(within(dialogo).getByRole("button", { name: "Confirmar pagamento" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    expect(mocks.create.mock.calls[0]![0]).toEqual({ salespersonId: ANA_ID, from: "2026-12-01", to: "2026-12-15", dueDate: "2026-12-15" });
    expect(mocks.create.mock.calls[0]![1]).toMatch(/^comissao-pagamento_/u);
    expect(await within(dialogo).findByRole("link", { name: "Ver o título no Financeiro" })).toHaveAttribute("href", "/dashboard/financeiro?registro=fin-9");
    await waitFor(() => expect(mocks.summary).toHaveBeenCalledTimes(2));
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it("422 nada a pagar vira mensagem no diálogo", async () => {
    mocks.create.mockRejectedValue(new ApiError({ code: "validation", httpStatus: 422, message: "Não há comissão liberada a pagar neste período. Confira o período ou espere o recebimento das vendas.", details: { serverCode: "COMMISSION_NOTHING_TO_PAY" } }));
    const user = userEvent.setup();
    renderWithClient(<CommissionsPage />, "/dashboard/comissoes");
    const ana = await screen.findByRole("region", { name: "Ana Souza" });
    await user.click(within(ana).getByRole("button", { name: "Pagar comissões de Ana Souza" }));
    const dialogo = await screen.findByRole("dialog", { name: "Pagar comissões de Ana Souza" });
    await user.click(within(dialogo).getByRole("button", { name: "Confirmar pagamento" }));
    expect(await within(dialogo).findByRole("alert")).toHaveTextContent("Não há comissão liberada a pagar neste período.");
  });

  it("filtros: vendedor e situação vão à lista; período invertido é barrado sem consultar", async () => {
    const user = userEvent.setup();
    renderWithClient(<CommissionsPage />, "/dashboard/comissoes");
    await screen.findByRole("table", { name: "Comissões por venda" });
    await user.selectOptions(screen.getByLabelText("Vendedor"), BRUNO_ID);
    await user.selectOptions(screen.getByLabelText("Situação"), "paga");
    await waitFor(() => expect(mocks.list).toHaveBeenLastCalledWith(expect.objectContaining({ salespersonId: BRUNO_ID, status: "paga", page: 1 })));
    const calls = mocks.summary.mock.calls.length;
    const ate = screen.getByLabelText("Até");
    await user.clear(ate);
    await user.type(ate, "2026-11-01");
    expect(await screen.findByText("O fim do período vem antes do início.")).toBeInTheDocument();
    expect(ate).toHaveAttribute("aria-invalid", "true");
    expect(mocks.summary.mock.calls.length).toBe(calls);
  });

  it("baixar CSV exporta as linhas da página com valores em reais", async () => {
    const user = userEvent.setup();
    renderWithClient(<CommissionsPage />, "/dashboard/comissoes");
    await screen.findByRole("table", { name: "Comissões por venda" });
    await user.click(screen.getByRole("button", { name: "Baixar CSV" }));
    expect(mocks.exportCsv).toHaveBeenCalledTimes(1);
    const [nome, linhas] = mocks.exportCsv.mock.calls[0]!;
    expect(nome).toBe("comissoes-2026-12-01-a-2026-12-15");
    expect(linhas[0]).toMatchObject({ Venda: 42, Vendedor: "Ana Souza", Regra: "Regra: item, 10 %", "Comissão (R$)": "100,00", Situação: "Prevista" });
  });

  it("vazio: explica de onde vêm as comissões e leva às regras (quem abre Configurações)", async () => {
    mocks.access.current = { ...GERENTE, isOwner: true };
    mocks.summary.mockResolvedValue({ items: [], totals: { expectedCents: 0, releasedCents: 0, paidCents: 0, payableCents: 0 } });
    mocks.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
    renderWithClient(<CommissionsPage />, "/dashboard/comissoes");
    expect(await screen.findByText("Nenhuma comissão no período")).toBeInTheDocument();
    // F2-J1: a ação fica dentro do estado vazio (mesma região que o leitor de tela anuncia).
    const vazio = screen.getByText("Nenhuma comissão no período").closest<HTMLElement>('[role="status"]')!;
    expect(within(vazio).getByRole("link", { name: "Ver regras de comissão" })).toHaveAttribute("href", "/dashboard/configuracoes/vendas?aba=comissoes");
  });

  it("vazio sem acesso às configurações: sem link morto", async () => {
    mocks.summary.mockResolvedValue({ items: [], totals: { expectedCents: 0, releasedCents: 0, paidCents: 0, payableCents: 0 } });
    mocks.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
    renderWithClient(<CommissionsPage />, "/dashboard/comissoes");
    expect(await screen.findByText("Nenhuma comissão no período")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Ver regras de comissão" })).not.toBeInTheDocument();
  });

  it("erro ao carregar: tentar de novo", async () => {
    mocks.list.mockRejectedValue(new ApiError({ code: "server", httpStatus: 500, message: "x" }));
    mocks.summary.mockRejectedValue(new ApiError({ code: "server", httpStatus: 500, message: "x" }));
    const user = userEvent.setup();
    renderWithClient(<CommissionsPage />, "/dashboard/comissoes");
    expect(await screen.findByText("Não foi possível carregar o resumo")).toBeInTheDocument();
    // F2-J1: cada botão diz o que recarrega (dois "Tentar de novo" iguais confundem o leitor de tela).
    const resumo = await screen.findByRole("button", { name: "Recarregar o resumo" });
    const lista = await screen.findByRole("button", { name: "Tentar de novo" });
    await user.click(resumo);
    await waitFor(() => expect(mocks.summary).toHaveBeenCalledTimes(2));
    await user.click(lista);
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
  });

  it("390 px: cartões, sem tabela larga", async () => {
    setViewport(390);
    const { container } = renderWithClient(<CommissionsPage />, "/dashboard/comissoes");
    expect(await screen.findByRole("list", { name: "Comissões por venda" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});
