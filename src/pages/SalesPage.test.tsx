import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";
import { preencher } from "@/test/preencher";

import { callsTo, holdConvert, newServer, salesRoutes, type FakeSalesServer } from "@/features/sales/g5-fake-server";
import { currentUrl, makeContract, makeDoc, makeSale, renderSalesPage } from "@/features/sales/g5-test-utils";

import { SalesPage } from "./SalesPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
let server: FakeSalesServer;

function start(partial: Parameters<typeof newServer>[0] = {}) {
  server = newServer(partial);
  routeApi(mockedApi, salesRoutes(server));
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  accessState.options = {};
  setViewport(1280);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SalesPage (F2-G5)", () => {
  it("abre na aba Vendas com cliente, situação e total do filtro", async () => {
    start({ docs: [makeSale()] });
    renderSalesPage(<SalesPage />);
    expect(screen.getByRole("heading", { level: 1, name: "Vendas" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Vendas" })).toHaveAttribute("aria-selected", "true");
    const table = await screen.findByRole("table", { name: "Vendas" });
    expect(within(table).getByText("40")).toBeInTheDocument();
    expect(await within(table).findByText("Maria Silva Comércio")).toBeInTheDocument();
    expect(within(table).getByText("Confirmada")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Totais do filtro" })).toHaveTextContent(/1 venda.*R\$\s90,00/u);
    expect(callsTo(server, "GET", /^\/api\/sales\/documents$/u)[0]?.query).toMatchObject({ kind: "venda", page: 1 });
  });

  it("filtro de situação e período vão para a API", async () => {
    start({ docs: [makeSale()] });
    const user = userEvent.setup();
    renderSalesPage(<SalesPage />);
    await screen.findByRole("table", { name: "Vendas" });
    await user.selectOptions(screen.getByLabelText("Situação"), "cancelada");
    await preencher(user, screen.getByLabelText("De"), "2026-12-01");
    await waitFor(() => {
      const last = callsTo(server, "GET", /^\/api\/sales\/documents$/u).at(-1);
      expect(last?.query).toMatchObject({ kind: "venda", status: "cancelada", from: "2026-12-01" });
    });
  });

  it("sem nenhum documento: três caminhos (orçamento, venda, contrato) para o formulário único", async () => {
    start();
    renderSalesPage(<SalesPage />);
    const empty = await screen.findByRole("heading", { name: "Nenhuma venda ainda" });
    const box = empty.closest("section") ?? document.body;
    expect(within(box as HTMLElement).getByRole("link", { name: "Novo orçamento" })).toHaveAttribute("href", "/dashboard/vendas/novo?novo=orcamento");
    expect(within(box as HTMLElement).getByRole("link", { name: "Nova venda" })).toHaveAttribute("href", "/dashboard/vendas/novo?novo=venda");
    expect(within(box as HTMLElement).getByRole("link", { name: "Novo contrato" })).toHaveAttribute("href", "/dashboard/vendas/novo?novo=contrato");
  });

  it("sem permissão para criar, o vazio não oferece formulário", async () => {
    start();
    accessState.options = { denyActions: [["sales", "create"], ["contracts", "create"]] };
    renderSalesPage(<SalesPage />);
    await screen.findByRole("heading", { name: "Nenhuma venda ainda" });
    expect(screen.queryByRole("link", { name: /Nov[oa] (orçamento|venda|contrato)/u })).not.toBeInTheDocument();
  });

  it("converter chama /convert UMA vez mesmo com dois cliques e abre a venda criada", async () => {
    start({ docs: [makeDoc()] });
    holdConvert(server);
    const user = userEvent.setup();
    renderSalesPage(<SalesPage />, "/dashboard/vendas?aba=orcamentos");
    await user.click(await screen.findByText("12"));
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 12" });
    const convert = within(panel).getByRole("button", { name: "Converter em venda" });
    await user.dblClick(convert);
    expect(convert).toBeDisabled();
    await act(async () => server.hold.release());
    await waitFor(() => expect(currentUrl()).toMatch(/documento=doc-venda-\d+/u));
    expect(callsTo(server, "POST", /\/convert$/u)).toHaveLength(1);
    expect(callsTo(server, "POST", /\/convert$/u)[0]?.body).toMatchObject({ to: "venda", idempotencyKey: expect.any(String) });
    expect(await screen.findByRole("dialog", { name: /^Venda nº \d+$/u })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Vendas", hidden: true })).toHaveAttribute("aria-selected", "true");
  });

  it("detalhe mostra a situação de cada título vinda da API ('paga', 'aberta')", async () => {
    start({ docs: [makeSale()] });
    renderSalesPage(<SalesPage />, "/dashboard/vendas?documento=doc-venda-1");
    const panel = await screen.findByRole("dialog", { name: "Venda nº 40" });
    const parcelas = within(panel).getByRole("list", { name: "Parcelas" });
    expect(within(parcelas).getByText(/Parcela 1\/3 · paga/u)).toBeInTheDocument();
    expect(within(parcelas).getByText(/Parcela 2\/3 · aberta/u)).toBeInTheDocument();
    expect(within(parcelas).getByText(/Parcela 3\/3 · aberta/u)).toBeInTheDocument();
  });

  it("cancelar venda com parcela paga mostra a mensagem do servidor e o link para o Financeiro", async () => {
    start({ docs: [makeSale()] });
    server.overrides.set("POST /api/sales/documents/doc-venda-1/cancel", () => {
      throw apiError(409, "SALE_HAS_PAYMENTS", "Há parcela recebida. Estorne o recebimento no Financeiro primeiro.");
    });
    const user = userEvent.setup();
    renderSalesPage(<SalesPage />, "/dashboard/vendas?documento=doc-venda-1");
    const panel = await screen.findByRole("dialog", { name: "Venda nº 40" });
    await user.click(within(panel).getByRole("button", { name: "Cancelar venda" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Cancelar a venda nº 40?" });
    await preencher(user, within(confirm).getByLabelText("Motivo do cancelamento"), "Cliente desistiu");
    await user.click(within(confirm).getByRole("button", { name: "Cancelar venda" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Há parcela recebida. Estorne o recebimento no Financeiro primeiro.");
    expect(within(alert).getByRole("link", { name: "Abrir no Financeiro" })).toHaveAttribute("href", "/dashboard/financeiro?registro=rec-1");
    expect(callsTo(server, "POST", /\/cancel$/u)[0]?.body).toEqual({ reason: "Cliente desistiu" });
  });

  it("409 de crédito na conversão: vendedor NÃO vê 'Aprovar mesmo assim'", async () => {
    start({ docs: [makeDoc()] });
    accessState.options = { denyActions: [["sales", "approve"]] };
    server.overrides.set("POST /api/sales/documents/doc-orc-1/convert", () => {
      throw apiError(409, "CREDIT_LIMIT_EXCEEDED", "Esta venda passa do limite de crédito do cliente.", { openCents: 80000, limitCents: 100000, reason: "limite_excedido" });
    });
    const user = userEvent.setup();
    renderSalesPage(<SalesPage />, "/dashboard/vendas?documento=doc-orc-1");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 12" });
    await user.click(within(panel).getByRole("button", { name: "Converter em venda" }));
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent("Esta venda passa do limite de crédito do cliente.");
    expect(alert).toHaveTextContent(/Em aberto: R\$\s800,00 · Limite: R\$\s1\.000,00/u);
    expect(within(alert).queryByRole("button", { name: "Aprovar mesmo assim" })).not.toBeInTheDocument();
  });

  it("409 de crédito: quem aprova vendas vê 'Aprovar mesmo assim', que repete com override e a MESMA chave", async () => {
    start({ docs: [makeDoc()] });
    let refused = false;
    server.overrides.set("POST /api/sales/documents/doc-orc-1/convert", (body) => {
      if (!refused) {
        refused = true;
        throw apiError(409, "CREDIT_LIMIT_EXCEEDED", "Esta venda passa do limite de crédito do cliente.", { openCents: 80000, limitCents: 100000 });
      }
      server.overrides.delete("POST /api/sales/documents/doc-orc-1/convert");
      return salesRoutes(server).post!("/api/sales/documents/doc-orc-1/convert", body);
    });
    const user = userEvent.setup();
    renderSalesPage(<SalesPage />, "/dashboard/vendas?documento=doc-orc-1");
    const panel = await screen.findByRole("dialog", { name: "Orçamento nº 12" });
    await user.click(within(panel).getByRole("button", { name: "Converter em venda" }));
    await user.click(await within(panel).findByRole("button", { name: "Aprovar mesmo assim" }));
    await waitFor(() => expect(currentUrl()).toMatch(/documento=doc-venda-\d+/u));
    const posts = callsTo(server, "POST", /\/convert$/u);
    expect(posts).toHaveLength(3); // recusa, override (redirecionado ao servidor falso) e o registro interno
    const [first, second] = posts.map((call) => call.body as { idempotencyKey: string; overrideCreditLimit?: boolean });
    expect(second?.overrideCreditLimit).toBe(true);
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
  });

  it("?documento=<id>&enviar=1 abre o envio do orçamento (vindo do 'Salvar e enviar' da G3)", async () => {
    start({ docs: [makeDoc()] });
    renderSalesPage(<SalesPage />, "/dashboard/vendas?documento=doc-orc-1&enviar=1");
    expect(await screen.findByRole("dialog", { name: "Enviar orçamento nº 12" })).toBeInTheDocument();
  });

  it("?contrato=<id> abre a aba Contratos e o contrato; reajuste proposto mostra 'Recusar reajuste'", async () => {
    start({
      contracts: [makeContract()],
      adjustments: { "contrato-1": [{ id: "aj-1", contractId: "contrato-1", competence: "2027-01", mode: "indice", index: "ipca", accumulatedPercent: "4.832100", beforeCents: 25000, afterCents: 26208, status: "proposto", version: "2026-12-26T15:00:00.000001Z" }] },
      preview: [{ dueDate: "2027-01-10", competence: "2027-01", amountCents: 26208, projected: true }],
    });
    const user = userEvent.setup();
    renderSalesPage(<SalesPage />, "/dashboard/vendas?contrato=contrato-1");
    expect(screen.getByRole("tab", { name: "Contratos", hidden: true })).toHaveAttribute("aria-selected", "true");
    const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
    expect(await within(panel).findByText(/Reajuste proposto para janeiro de 2027/u)).toBeInTheDocument();
    expect(within(panel).getByText(/R\$\s250,00 → R\$\s262,08 \(IPCA 4,83 %\)/u)).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Recusar reajuste" }));
    await waitFor(() => expect(callsTo(server, "POST", /\/adjustments\/aj-1\/reject$/u)).toHaveLength(1));
  });

  it("?novo=orcamento leva ao formulário único (atalhos antigos continuam funcionando)", async () => {
    start();
    renderSalesPage(<SalesPage />, "/dashboard/vendas?novo=orcamento");
    await waitFor(() => expect(currentUrl()).toBe("/dashboard/vendas/novo?novo=orcamento"));
  });

  it("?editar=<id> abre o mesmo formulário preenchido e salva por PATCH", async () => {
    start({ docs: [makeDoc()] });
    const user = userEvent.setup();
    renderSalesPage(<SalesPage />, "/dashboard/vendas?editar=doc-orc-1");
    const form = await screen.findByRole("form", { name: "Editar orçamento nº 12" });
    expect(await within(form).findByText("Maria Silva Comércio")).toBeInTheDocument();
    expect(within(form).getByLabelText("Quantidade do item 1")).toHaveValue("3");
    expect(within(form).queryByRole("radio", { name: "Venda recorrente" })).not.toBeInTheDocument();
    await preencher(user, within(form).getByLabelText("Quantidade do item 1"), "4");
    await user.click(within(form).getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(callsTo(server, "PATCH", /^\/api\/sales\/documents\/doc-orc-1$/u)).toHaveLength(1));
    const body = callsTo(server, "PATCH", /doc-orc-1$/u)[0]?.body as Record<string, unknown>;
    expect(body).not.toHaveProperty("kind");
    expect(body.items).toEqual([expect.objectContaining({ itemId: "item-arroz", quantity: "4", unitPriceCents: 1000 })]);
    await waitFor(() => expect(currentUrl()).toBe("/dashboard/vendas?documento=doc-orc-1"));
  });

  it("edição recusada com 409 SALE_LOCKED explica o que fazer", async () => {
    start({ docs: [makeDoc()] });
    server.overrides.set("PATCH /api/sales/documents/doc-orc-1", () => {
      throw apiError(409, "SALE_LOCKED", "Venda confirmada não muda valores.");
    });
    const user = userEvent.setup();
    renderSalesPage(<SalesPage />, "/dashboard/vendas?editar=doc-orc-1");
    const form = await screen.findByRole("form", { name: "Editar orçamento nº 12" });
    await within(form).findByText("Maria Silva Comércio");
    await user.click(within(form).getByRole("button", { name: "Salvar alterações" }));
    const alert = await within(form).findByRole("alert");
    expect(alert).toHaveTextContent("Este documento já foi confirmado. Atualize a tela; para mudar valores, cancele e faça outro.");
  });

  it("em 390 px a lista vira cartões e o cartão abre o detalhe", async () => {
    setViewport(390);
    start({ docs: [makeSale()] });
    const user = userEvent.setup();
    renderSalesPage(<SalesPage />);
    const list = await screen.findByRole("list", { name: "Vendas" });
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await user.click(within(list).getAllByRole("button")[0]!);
    expect(await screen.findByRole("dialog", { name: "Venda nº 40" })).toBeInTheDocument();
  });

  it("sem violações de acessibilidade (axe): lista, detalhe e em 390 px", async () => {
    start({ docs: [makeSale()] });
    // A tabela aparece antes do nome do cliente e do vendedor (consultas próprias do SalesLists).
    // O axe só roda com os dois na tela: sem isso, com a CPU carregada, a resposta caía no meio do
    // axe.run e virava "An update to SalesLists ... not wrapped in act(...)" (F3 FLAKY-ACT-RAIZ).
    const wide = renderSalesPage(<SalesPage />);
    const table = await screen.findByRole("table", { name: "Vendas" });
    await within(table).findByText("Maria Silva Comércio");
    await within(table).findByText("Joana Vendas");
    await expectNoAxeViolations(wide.container);
    wide.unmount();

    const detail = renderSalesPage(<SalesPage />, "/dashboard/vendas?documento=doc-venda-1");
    const panel = await screen.findByRole("dialog", { name: "Venda nº 40" });
    await within(panel).findByRole("list", { name: "Parcelas" });
    await expectNoAxeViolations(panel);
    detail.unmount();

    setViewport(390);
    const narrow = renderSalesPage(<SalesPage />);
    const list = await screen.findByRole("list", { name: "Vendas" });
    await within(list).findByText("Maria Silva Comércio");
    await expectNoAxeViolations(narrow.container);
  });
});
