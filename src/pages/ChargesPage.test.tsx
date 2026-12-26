import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { financeKeys } from "@/features/finance/keys";
import { ChargesPage } from "@/pages/ChargesPage";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

import {
  CHARGE_ATIVA, CHARGE_CANCELADA, CHARGE_ENCERRADA, CHARGE_PAGA, CH_ATIVA, chargesRoutes, makeCharge, makeUnapplied, newFake, type FakeCharges,
} from "@/features/charges/test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const mocked = apiMock(api);
let server: FakeCharges;

function setup(partial: Parameters<typeof newFake>[0] = {}, url = "/dashboard/cobrancas", prepare?: (fake: FakeCharges) => void) {
  server = newFake(partial);
  prepare?.(server);
  routeApi(mocked, chargesRoutes(server));
  return renderWithClient(<ChargesPage />, url);
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
  setViewport(1280);
});

describe("Cobranças — lista (F3-I4)", () => {
  it("mostra as cobranças ativas por padrão, com cliente, tipo, vencimento, valor e situação", async () => {
    setup();
    const row = await screen.findByRole("row", { name: /Padaria Sol Ltda/u });
    expect(within(row).getByText("Boleto com Pix")).toBeInTheDocument();
    expect(within(row).getByText("15/12/2026")).toBeInTheDocument();
    expect(within(row).getByText(/R\$\s*400,00/u)).toBeInTheDocument();
    expect(within(row).getByText("Ativa")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Ativas/u })).toHaveAttribute("aria-selected", "true");
    expect(document.title).toBe("Cobranças — DZ23");
    expect(screen.getByText("As cobranças aparecem com a situação de hoje, também as de meses já fechados.")).toBeInTheDocument();
  });

  it("FIX-TELAS3: cobrança paga na lista mostra a tarifa e o líquido quando o servidor informa", async () => {
    setup({ charges: [CHARGE_ATIVA, makeCharge({ ...CHARGE_PAGA, providerFeeCents: 199, netCents: 24_801 })] });
    await userEvent.setup().click(await screen.findByRole("tab", { name: /Pagas/u }));
    const row = await screen.findByRole("row", { name: /Maria Souza/u });
    expect(within(row).getByText(/Tarifa R\$\s*1,99/u)).toBeInTheDocument();
    expect(within(row).getByText(/líquido R\$\s*248,01/u)).toBeInTheDocument();
  });

  it("FIX-TELAS3: cobrança paga sem tarifa informada não mostra tarifa na lista", async () => {
    setup();
    await userEvent.setup().click(await screen.findByRole("tab", { name: /Pagas/u }));
    const row = await screen.findByRole("row", { name: /Maria Souza/u });
    expect(within(row).queryByText(/Tarifa/u)).not.toBeInTheDocument();
  });

  it("cobrança paga sai de Ativas e aparece em Pagas", async () => {
    setup();
    await screen.findByRole("row", { name: /Padaria Sol Ltda/u });
    expect(screen.queryByRole("row", { name: /Maria Souza/u })).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("tab", { name: /Pagas/u }));
    expect(await screen.findByRole("row", { name: /Maria Souza/u })).toBeInTheDocument();
  });

  it("'criando' diz 'Aguardando confirmação do banco' (não é erro) e fica em Ativas", async () => {
    setup();
    const row = await screen.findByRole("row", { name: /Plano mensal/u });
    expect(within(row).getByText("Aguardando confirmação do banco")).toBeInTheDocument();
  });

  it("'encerrada' é informativa e 'cancelada' diz o motivo; as duas ficam em Encerradas", async () => {
    setup({ charges: [CHARGE_ATIVA, CHARGE_ENCERRADA, CHARGE_CANCELADA] });
    await screen.findByRole("row", { name: /Padaria Sol Ltda/u });
    await userEvent.setup().click(screen.getByRole("tab", { name: /Encerradas/u }));
    const closed = await screen.findByRole("row", { name: /Tentativa antiga/u });
    expect(within(closed).getByText("Encerrada")).toBeInTheDocument();
    expect(within(closed).getByText(/sem resposta do banco, já resolvida/u)).toBeInTheDocument();
    expect(within(screen.getByRole("row", { name: /Venda cancelada/u })).getByText("Cancelada")).toBeInTheDocument();
  });

  it("'Atualizar situação' consulta cada cobrança ativa; a que foi paga some de Ativas e a parcela do Financeiro é revalidada", async () => {
    const { client } = setup();
    client.setQueryData(financeKeys.titles("empresa-a"), { items: [] });
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Padaria Sol Ltda/u });
    server.refreshTo.set(CH_ATIVA, { status: "paga", paidCents: 40_000, paidAt: "2026-12-09T14:00:00.000Z" });
    await user.click(screen.getByRole("button", { name: "Atualizar situação" }));
    await waitFor(() => expect(screen.queryByRole("row", { name: /Padaria Sol Ltda/u })).not.toBeInTheDocument());
    expect(server.calls.some((call) => call.method === "POST" && call.path === `/api/finance/charges/${CH_ATIVA}/refresh`)).toBe(true);
    expect(client.getQueryState(financeKeys.titles("empresa-a"))?.isInvalidated).toBe(true);
    expect(toasts.success).toHaveBeenCalledWith(expect.stringMatching(/1 cobrança paga/u));
  });

  it("a lista avisa quando o servidor tem mais do que cabe na página", async () => {
    setup({}, "/dashboard/cobrancas", (fake) => fake.overrides.set("GET /api/finance/charges", () => ok({ items: [CHARGE_ATIVA], total: 340, page: 1, pageSize: 200 })));
    await screen.findByText(/Mostrando as primeiras 1 de 340/u);
  });

  it("vazio: explica e mostra a próxima ação", async () => {
    setup({ charges: [] });
    expect(await screen.findByText("Nenhuma cobrança ainda")).toBeInTheDocument();
    expect(screen.getByText(/Gere a primeira a partir de uma conta a receber/u)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Nova cobrança" }).length).toBeGreaterThan(0);
  });

  it("erro do servidor: mostra a mensagem e 'Tentar de novo' que refaz a leitura", async () => {
    setup({}, "/dashboard/cobrancas", (fake) => fake.overrides.set("GET /api/finance/charges", () => { throw apiError(500, "INTERNAL", "O servidor tropeçou."); }));
    const user = userEvent.setup();
    const alert = await screen.findByText(/Não foi possível carregar/u);
    expect(alert).toBeInTheDocument();
    server.overrides.delete("GET /api/finance/charges");
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("row", { name: /Padaria Sol Ltda/u })).toBeInTheDocument();
  });

  it("sem charges.view: tela de sem permissão e nenhuma leitura", async () => {
    accessState.options = { deny: ["charges"] };
    setup();
    expect(await screen.findByText(/não inclui esta tela/u)).toBeInTheDocument();
    expect(mocked.get).not.toHaveBeenCalled();
  });

  it("sem charges.create não há 'Nova cobrança'", async () => {
    accessState.options = { denyActions: [["charges", "create"]] };
    setup();
    await screen.findByRole("row", { name: /Padaria Sol Ltda/u });
    expect(screen.queryByRole("button", { name: "Nova cobrança" })).not.toBeInTheDocument();
  });

  it("filtra por tipo e por texto", async () => {
    setup({ charges: [CHARGE_ATIVA, makeCharge({ id: "c1000000-0000-4000-8000-0000000000aa", kind: "pix", description: "Taxa de adesão", payer: { name: "Zeca Lima", documentKind: "cpf" } })] });
    const user = userEvent.setup();
    await screen.findByRole("row", { name: /Padaria Sol Ltda/u });
    await user.type(screen.getByRole("searchbox", { name: "Buscar cobrança" }), "zeca");
    expect(screen.queryByRole("row", { name: /Padaria Sol Ltda/u })).not.toBeInTheDocument();
    expect(screen.getByRole("row", { name: /Zeca Lima/u })).toBeInTheDocument();
  });

  it("390 px: sem tabela, cada cobrança vira um cartão que abre o detalhe", async () => {
    setViewport(390);
    setup();
    const card = await screen.findByRole("button", { name: /Padaria Sol Ltda/u });
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await userEvent.setup().click(card);
    expect(await screen.findByRole("dialog", { name: /Cobrança/u })).toBeInTheDocument();
  });

  it("abre o detalhe ao clicar na linha e fecha com Esc devolvendo o foco", async () => {
    setup();
    const user = userEvent.setup();
    const open = await screen.findByRole("button", { name: /Ver cobrança de Padaria Sol Ltda/u });
    await user.click(open);
    expect(await screen.findByRole("dialog", { name: /Cobrança/u })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(open).toHaveFocus();
  });

  it("pagamentos sem título: aba com a contagem quando o perfil aprova recebimentos", async () => {
    setup({ unapplied: [makeUnapplied()] });
    expect(await screen.findByRole("tab", { name: /Pagamentos sem título \(1\)/u })).toBeInTheDocument();
  });

  it("sem finance_receivables.approve a aba de pagamentos sem título não aparece nem lê", async () => {
    accessState.options = { denyActions: [["finance_receivables", "approve"]] };
    setup({ unapplied: [makeUnapplied()] });
    await screen.findByRole("row", { name: /Padaria Sol Ltda/u });
    expect(screen.queryByRole("tab", { name: /Pagamentos sem título/u })).not.toBeInTheDocument();
    expect(server.calls.some((call) => call.path === "/api/finance/unapplied-payments")).toBe(false);
  });

  it("sem violação de acessibilidade (axe), em lista e em cartões", async () => {
    const { container, unmount } = setup();
    await screen.findByRole("row", { name: /Padaria Sol Ltda/u });
    await expectNoAxeViolations(container);
    unmount();
    setViewport(390);
    const mobile = setup();
    await screen.findByRole("button", { name: /Padaria Sol Ltda/u });
    await expectNoAxeViolations(mobile.container);
  });

  it("a lista não mostra CPF nem CNPJ de ninguém", async () => {
    setup();
    await screen.findByRole("row", { name: /Padaria Sol Ltda/u });
    expect(document.body.textContent).not.toMatch(/\d{3}\.\d{3}\.\d{3}-\d{2}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/u);
  });
});

